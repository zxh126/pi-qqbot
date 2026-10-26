/**
 * 「把本机文件发到 QQ」的功能测试（全假 fetch，不联网）。
 *
 * 覆盖：file_type 映射、md5/sha1/md5_10m、预上传→分片 PUT→分片确认→合并、
 *       超限/空文件/不存在/目录、QQ 错误码翻译、msg_type=7 的发送体。
 *
 * 运行：node test/upload.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-qqbot-up-test-"));
process.env.USERPROFILE = tmpHome;
process.env.HOME = tmpHome;

const { createJiti } = await import("jiti");
const jiti = createJiti(import.meta.url, { interopDefault: true });
const mod = await jiti.import("../qq/upload.ts");
const {
  mediaFileTypeOf,
  hashFileBuffer,
  uploadRichMedia,
  explainUploadError,
  mediaKindLabel,
} = mod;
const apiMod = await jiti.import("../qq/api.ts");
const { QQApi } = apiMod;

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-qqbot-up-"));
const writeFile = (name, content) => {
  const file = path.join(workdir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
};
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });

// ---------------------------------------------------------------------------
// file_type 与校验值
// ---------------------------------------------------------------------------

test("file_type 映射：只认 png/jpg、mp4、silk，其余当文件", () => {
  assert.equal(mediaFileTypeOf("a.png"), 1);
  assert.equal(mediaFileTypeOf("a.JPG"), 1);
  assert.equal(mediaFileTypeOf("a.jpeg"), 1);
  assert.equal(mediaFileTypeOf("a.mp4"), 2);
  assert.equal(mediaFileTypeOf("a.silk"), 3);
  for (const name of ["a.gif", "a.webp", "a.mp3", "a.pdf", "a.zip", "a.exe", "noext"]) {
    assert.equal(mediaFileTypeOf(name), 4, name);
  }
});

test("md5 / sha1 / md5_10m 与独立计算一致", () => {
  const buf = Buffer.from("hello-agent-file");
  const got = hashFileBuffer(buf);
  assert.equal(got.md5, crypto.createHash("md5").update(buf).digest("hex"));
  assert.equal(got.sha1, crypto.createHash("sha1").update(buf).digest("hex"));
  // 小于 10MB 时 md5_10m 等于整文件 md5
  assert.equal(got.md5_10m, got.md5);
});

// ---------------------------------------------------------------------------
// 分片上传全链路
// ---------------------------------------------------------------------------

function makeFetch({ parts, merge = { file_info: "FILE_INFO_X", ttl: 3600 }, onPut, concurrency = 2 } = {}) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url, init });
    if (url.endsWith("/upload_prepare")) {
      return json({
        upload_id: "upload_1",
        block_size: String(parts[0].block_size),
        parts,
        upload_config: { concurrency, retry_timeout: 300, retry_delay: 1 },
      });
    }
    if (url.endsWith("/upload_part_finish")) return json({});
    if (url.endsWith("/files")) return json(merge);
    if (url.startsWith("https://cos.example.com/")) {
      onPut?.(url, init.body);
      return new Response("", { status: 200 });
    }
    throw new Error(`unexpected url: ${url}`);
  };
  fn.calls = calls;
  return fn;
}

test("分片上传：预上传→逐片 PUT→确认→合并，字节拼回来等于原文件", async () => {
  const content = crypto.randomBytes(11 * 1024); // 11KB，分两片
  const file = writeFile("报告 2026.pdf", content);
  const blockSize = 6 * 1024;
  const parts = [
    { index: 0, presigned_url: "https://cos.example.com/part0", block_size: String(blockSize) },
    { index: 1, presigned_url: "https://cos.example.com/part1", block_size: String(blockSize) },
  ];
  const uploads = [];
  const fetchFn = makeFetch({ parts, onPut: (url, body) => uploads.push({ url, body }) });

  const result = await uploadRichMedia({
    restBase: "https://sandbox.api.sgroup.qq.com",
    openid: "user-1",
    getToken: async () => "tok",
    filePath: file,
    fetchFn,
  });

  assert.equal(result.fileInfo, "FILE_INFO_X");
  assert.equal(result.ttl, 3600);
  assert.equal(result.fileType, 4);
  assert.equal(result.fileName, "报告 2026.pdf");
  assert.equal(result.size, content.length);

  // 预上传请求体
  const prepare = fetchFn.calls.find((c) => c.url.endsWith("/upload_prepare"));
  const body = JSON.parse(prepare.init.body);
  assert.equal(body.file_type, 4);
  assert.equal(body.file_size, String(content.length));
  assert.equal(body.file_name, "报告 2026.pdf");
  assert.equal(body.md5, crypto.createHash("md5").update(content).digest("hex"));
  assert.equal(body.sha1, crypto.createHash("sha1").update(content).digest("hex"));
  assert.ok(prepare.init.headers.Authorization.startsWith("QQBot "));

  // 两个分片按顺序拼回来
  uploads.sort((a, b) => a.url.localeCompare(b.url));
  assert.equal(uploads.length, 2);
  assert.deepEqual(Buffer.concat(uploads.map((u) => Buffer.from(u.body))), content);

  // 每片都有确认请求，且带分片 md5
  const finishes = fetchFn.calls.filter((c) => c.url.endsWith("/upload_part_finish"));
  assert.equal(finishes.length, 2);
  const finBody = JSON.parse(finishes[0].init.body);
  assert.equal(finBody.upload_id, "upload_1");
  assert.equal(finBody.part_index, 0);
  assert.equal(finBody.block_size, String(blockSize));
  assert.match(finBody.md5, /^[0-9a-f]{32}$/);

  // 合并请求体
  const mergeCall = fetchFn.calls.find((c) => c.url.endsWith("/files"));
  const mergeBody = JSON.parse(mergeCall.init.body);
  assert.equal(mergeBody.file_type, 4);
  assert.equal(mergeBody.upload_id, "upload_1");
  assert.equal(mergeBody.file_name, "报告 2026.pdf");
  assert.equal(mergeBody.srv_send_msg, false, "必须走被动消息，不能烧主动额度");
});

test("图片按 file_type=1 上传，进度回调按片推进", async () => {
  const file = writeFile("pic.png", Buffer.alloc(1024, 7));
  const progress = [];
  const fetchFn = makeFetch({
    parts: [{ index: 0, presigned_url: "https://cos.example.com/p0", block_size: "1024" }],
  });
  const result = await uploadRichMedia({
    restBase: "https://api.bot.qq.com",
    openid: "u",
    getToken: async () => "t",
    filePath: file,
    fetchFn,
    onProgress: (done, total) => progress.push([done, total]),
  });
  assert.equal(result.fileType, 1);
  assert.deepEqual(progress, [[1, 1]]);
});

test("分片 PUT 失败会重试，最终成功", async () => {
  const file = writeFile("retry.bin", Buffer.alloc(2048, 1));
  let attempts = 0;
  const base = makeFetch({
    parts: [{ index: 0, presigned_url: "https://cos.example.com/retry", block_size: "2048" }],
  });
  const fetchFn = async (url, init = {}) => {
    if (url.startsWith("https://cos.example.com/")) {
      attempts += 1;
      if (attempts === 1) return new Response("boom", { status: 500 });
    }
    return base(url, init);
  };
  const result = await uploadRichMedia({
    restBase: "https://api.bot.qq.com",
    openid: "u",
    getToken: async () => "t",
    filePath: file,
    fetchFn,
  });
  assert.equal(result.fileInfo, "FILE_INFO_X");
  assert.equal(attempts, 2);
});

// ---------------------------------------------------------------------------
// 本地校验与错误
// ---------------------------------------------------------------------------

test("拒绝：不存在 / 目录 / 空文件 / 超过上限", async () => {
  const dir = path.join(workdir, "adir");
  fs.mkdirSync(dir, { recursive: true });
  const empty = writeFile("empty.txt", "");
  const big = writeFile("big.bin", Buffer.alloc(4096, 0));
  const base = {
    restBase: "https://api.bot.qq.com",
    openid: "u",
    getToken: async () => "t",
    fetchFn: makeFetch({ parts: [{ index: 0, presigned_url: "https://cos.example.com/x", block_size: "1" }] }),
  };

  await assert.rejects(
    uploadRichMedia({ ...base, filePath: path.join(workdir, "nope.bin") }),
    /文件不存在/,
  );
  await assert.rejects(uploadRichMedia({ ...base, filePath: dir }), /不是普通文件/);
  await assert.rejects(uploadRichMedia({ ...base, filePath: empty }), /文件是空的/);
  await assert.rejects(uploadRichMedia({ ...base, filePath: big, maxBytes: 1024 }), /文件过大/);
});

test("合并没返回 file_info 时报错", async () => {
  const file = writeFile("x.bin", Buffer.from("abc"));
  const fetchFn = makeFetch({
    parts: [{ index: 0, presigned_url: "https://cos.example.com/x", block_size: "3" }],
    merge: { ttl: 10 },
  });
  await assert.rejects(
    uploadRichMedia({
      restBase: "https://api.bot.qq.com",
      openid: "u",
      getToken: async () => "t",
      filePath: file,
      fetchFn,
    }),
    /上传合并失败/,
  );
});

test("QQ 错误码翻译成可读文案", () => {
  assert.match(explainUploadError(new Error("HTTP 400 ... 850031 ...")), /超过 QQ 大小限制/);
  assert.match(explainUploadError(new Error("40093002")), /容量已达上限/);
  assert.match(explainUploadError(new Error("HTTP 400 {\"code\":850019}")), /不支持该文件格式/);
  assert.match(explainUploadError(new Error("something odd")), /something odd/);
  assert.equal(mediaKindLabel(1), "图片");
  assert.equal(mediaKindLabel(4), "文件卡片");
});

// ---------------------------------------------------------------------------
// msg_type=7 发送
// ---------------------------------------------------------------------------

test("QQApi.sendC2CMedia 发送 msg_type=7 + media.file_info（被动回复带 msg_id/seq）", async () => {
  const sent = [];
  const api = new QQApi({
    restBase: "https://api.bot.qq.com",
    getToken: async () => "t",
    fetchFn: async (url, init = {}) => {
      sent.push({ url, body: JSON.parse(init.body), headers: init.headers });
      return json({ id: "msg-1" });
    },
  });

  await api.sendC2CMedia("user-1", "FILE_INFO_X", { msgId: "m-42" });
  await api.sendC2CMedia("user-1", "FILE_INFO_Y");

  assert.equal(sent.length, 2);
  assert.equal(sent[0].body.msg_type, 7);
  assert.deepEqual(sent[0].body.media, { file_info: "FILE_INFO_X" });
  assert.equal(sent[0].body.msg_id, "m-42");
  assert.equal(sent[0].body.msg_seq, 1);
  assert.equal(sent[1].body.msg_id, undefined, "没有 msgId 时走主动消息");
  assert.ok(sent[0].headers.Authorization.startsWith("QQBot "));
});

// ---------------------------------------------------------------------------

let failedCount = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    console.log(`  ok  ${name}`);
  } catch (e) {
    failedCount += 1;
    console.error(`  FAIL ${name}`);
    console.error(`       ${e?.stack ?? e}`);
  }
}

try {
  fs.rmSync(workdir, { recursive: true, force: true });
  fs.rmSync(tmpHome, { recursive: true, force: true });
} catch {
  /* ignore */
}

console.log(failedCount === 0 ? `\n发送文件测试全部通过（${tests.length}）` : `\n${failedCount} 个测试失败`);
process.exit(failedCount === 0 ? 0 : 1);
