/**
 * 附件落盘的功能测试（不联网：fetch 全用假的）。
 *
 * 覆盖：六类判定、临时文件命名、下载大小限制、401 重试、回执文案、目录清理。
 *
 * 运行：node test/attachment.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// constants.ts 在 import 时就会读 homedir，先指到临时目录
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-qqbot-att-test-"));
process.env.USERPROFILE = tmpHome;
process.env.HOME = tmpHome;

const { createJiti } = await import("jiti");
const jiti = createJiti(import.meta.url, { interopDefault: true });
const mod = await jiti.import("../attachment.ts");
const {
  classifyAttachment,
  extFromName,
  saveIncoming,
  renderAttachmentLines,
  renderAttachmentFailureLines,
  renderAttachmentAck,
  sweepAttachmentDir,
} = mod;

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-qqbot-att-"));
const dirOf = (name) => {
  const dir = path.join(workdir, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

/** 返回固定字节的假 fetch；记录每次请求 */
function fakeFetch({ bytes = Buffer.from("hello"), status = 200, headers = {}, fail401 = false } = {}) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url, headers: init.headers ?? {} });
    const authorized = !!init.headers?.Authorization;
    if (fail401 && !authorized) {
      return new Response("denied", { status: 401 });
    }
    if (status !== 200) return new Response("err", { status });
    return new Response(bytes, {
      status: 200,
      headers: { "content-type": "application/octet-stream", ...headers },
    });
  };
  fn.calls = calls;
  return fn;
}

// ---------------------------------------------------------------------------
// 分类与扩展名
// ---------------------------------------------------------------------------

test("六类判定：图片/语音/视频/文档/压缩包/普通文件", () => {
  assert.equal(classifyAttachment({ url: "https://x/a.jpg" }), "image");
  assert.equal(classifyAttachment({ url: "https://x/a", contentType: "image/png" }), "image");
  assert.equal(classifyAttachment({ url: "https://x/a.silk", contentType: "voice" }), "voice");
  assert.equal(classifyAttachment({ url: "https://x/a", contentType: "audio/amr" }), "voice");
  assert.equal(classifyAttachment({ url: "https://x/a.mp4", contentType: "video" }), "video");
  assert.equal(classifyAttachment({ url: "https://x/报表.pdf" }), "document");
  assert.equal(classifyAttachment({ url: "https://x/a", contentType: "text/plain" }), "document");
  assert.equal(classifyAttachment({ url: "https://x/a.zip" }), "archive");
  assert.equal(classifyAttachment({ url: "https://x/a", contentType: "application/x-7z-compressed" }), "archive");
  assert.equal(classifyAttachment({ url: "https://x/a.exe" }), "file");
  assert.equal(classifyAttachment({ url: "https://x/download?fileid=1&rkey=abc" }), "file");
});

test("扩展名：优先 content_type，其次文件名，最后 URL", () => {
  assert.equal(extFromName("https://x/a.PNG?rkey=1#frag"), "png");
  assert.equal(extFromName("https://x/download?fileid=1"), "");
  assert.equal(extFromName(undefined), "");
});

// ---------------------------------------------------------------------------
// 落盘
// ---------------------------------------------------------------------------

test("图片落盘后给出「图片路径」标记行，文件内容一致", async () => {
  const dir = dirOf("image");
  const bytes = Buffer.from("fake-png-bytes");
  const fetchFn = fakeFetch({ bytes });
  const { saved, failed } = await saveIncoming(
    [{ url: "https://gchat.qpic.cn/a", contentType: "image/jpeg", size: bytes.length }],
    { dir, fetchFn, prefix: "msg-1" },
  );

  assert.deepEqual(failed, []);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].kind, "image");
  assert.ok(saved[0].path.endsWith(".jpg"), saved[0].path);
  assert.ok(path.isAbsolute(saved[0].path));
  assert.deepEqual(fs.readFileSync(saved[0].path), bytes);

  const lines = renderAttachmentLines(saved);
  assert.equal(lines.length, 1);
  assert.equal(lines[0], `图片路径 ${saved[0].path}`);
});

test("非图片按类别给出「文档路径」「压缩包路径」「文件路径」", async () => {
  const dir = dirOf("mixed");
  const fetchFn = fakeFetch();
  const { saved } = await saveIncoming(
    [
      { url: "https://x/doc", contentType: "application/pdf", filename: "报告 v2.pdf" },
      { url: "https://x/a.zip" },
      { url: "https://x/a.exe" },
      { url: "https://x/a.mp4", contentType: "video/mp4" },
      { url: "https://x/a.silk", contentType: "audio/silk" },
    ],
    { dir, fetchFn, prefix: "msg-2" },
  );

  const lines = renderAttachmentLines(saved);
  assert.equal(lines.length, 5);
  assert.ok(lines[0].startsWith("文档路径 "), lines[0]);
  assert.ok(lines[0].endsWith(".pdf"), lines[0]);
  assert.ok(lines[1].startsWith("压缩包路径 "), lines[1]);
  assert.ok(lines[2].startsWith("文件路径 "), lines[2]);
  assert.ok(lines[3].startsWith("视频路径 "), lines[3]);
  assert.ok(lines[4].startsWith("语音路径 "), lines[4]);
  // 落盘名只含安全字符（不含空格/中文）
  for (const item of saved) assert.match(path.basename(item.path), /^[0-9a-zA-Z._-]+$/);
});

test("超过大小上限的附件记失败，不落盘", async () => {
  const dir = dirOf("oversize");
  const fetchFn = fakeFetch({ bytes: Buffer.alloc(2048), headers: { "content-length": "2048" } });
  const { saved, failed } = await saveIncoming([{ url: "https://x/big", filename: "big.bin" }], {
    dir,
    fetchFn,
    maxBytes: 1024,
  });

  assert.equal(saved.length, 0);
  assert.equal(failed.length, 1);
  assert.equal(failed[0].name, "big.bin");
  assert.match(failed[0].reason, /文件过大/);
  const dayDirs = fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory());
  for (const day of dayDirs) assert.deepEqual(fs.readdirSync(path.join(dir, day.name)), []);
  assert.equal(renderAttachmentFailureLines(failed)[0], `附件下载失败：big.bin（${failed[0].reason}）`);
});

test("401 时带凭据重试一次", async () => {
  const dir = dirOf("auth");
  const fetchFn = fakeFetch({ fail401: true, bytes: Buffer.from("ok") });
  const { saved, failed } = await saveIncoming([{ url: "https://multimedia.nt.qq.com.cn/protected", filename: "p.txt" }], {
    dir,
    fetchFn,
    credential: async () => "the-token",
  });

  assert.deepEqual(failed, []);
  assert.equal(saved.length, 1);
  assert.equal(fetchFn.calls.length, 2);
  assert.equal(fetchFn.calls[0].headers.Authorization, undefined);
  assert.equal(fetchFn.calls[1].headers.Authorization, "QQBot the-token");
});

test("401 重试只对受信 QQ 域名出示凭据（恶意/被篡改 URL 不泄 token）", async () => {
  const dir = dirOf("untrusted");
  const fetchFn = fakeFetch({ fail401: true });
  const { saved, failed } = await saveIncoming([{ url: "https://evil.example/protected" }], {
    dir,
    fetchFn,
    credential: async () => "the-token",
  });
  assert.equal(saved.length, 0);
  assert.equal(failed.length, 1);
  assert.equal(fetchFn.calls.length, 1, "不应带凭据重试");
  assert.match(failed[0].reason, /不受信任/);
});

test("401 且没有可用凭据 → 失败但不抛异常", async () => {
  const dir = dirOf("noauth");
  const fetchFn = fakeFetch({ fail401: true });
  const { saved, failed } = await saveIncoming([{ url: "https://multimedia.nt.qq.com.cn/protected" }], {
    dir,
    fetchFn,
    credential: null,
  });
  assert.equal(saved.length, 0);
  assert.equal(failed.length, 1);
  assert.match(failed[0].reason, /401|403/);
});

test("下载失败（HTTP 500）只影响该附件，其它照常落盘", async () => {
  const dir = dirOf("partial");
  let n = 0;
  const fetchFn = async () => {
    n += 1;
    if (n === 1) return new Response("boom", { status: 500 });
    return new Response(Buffer.from("ok"), { status: 200 });
  };
  const { saved, failed } = await saveIncoming(
    [{ url: "https://x/bad", filename: "bad.bin" }, { url: "https://x/good", filename: "good.png" }],
    { dir, fetchFn, prefix: "msg-3" },
  );
  assert.equal(saved.length, 1);
  assert.equal(saved[0].kind, "image");
  assert.equal(failed.length, 1);
  assert.match(failed[0].reason, /HTTP 500/);
});

test("单条消息超出 maxPerMessage 的附件记为失败", async () => {
  const dir = dirOf("cap");
  const fetchFn = fakeFetch();
  const { saved, failed } = await saveIncoming(
    Array.from({ length: 4 }, (_, i) => ({ url: `https://x/${i}.png` })),
    { dir, fetchFn, maxPerMessage: 2 },
  );
  assert.equal(saved.length, 2);
  assert.equal(failed.length, 1);
  assert.match(failed[0].reason, /最多处理 2 个/);
});

test("回执文案：类别计数 + 路径 + 失败原因", async () => {
  const dir = dirOf("ack");
  const fetchFn = fakeFetch();
  const { saved, failed } = await saveIncoming(
    [{ url: "https://x/a.png" }, { url: "https://x/b.jpg" }, { url: "https://x/c.pdf", filename: "c.pdf" }],
    { dir, fetchFn, prefix: "msg-4" },
  );
  const ack = renderAttachmentAck(saved, failed);
  assert.match(ack, /已收到 3 个附件（图片 ×2、文档 ×1）/);
  assert.equal(ack.split("\n").filter((l) => l.startsWith("图片路径 ")).length, 2);
  assert.equal(ack.split("\n").filter((l) => l.startsWith("文档路径 ")).length, 1);
});

// ---------------------------------------------------------------------------
// 目录清理
// ---------------------------------------------------------------------------

test("清理：过期文件删除、超过 maxFiles 删最旧、非日期目录不动", async () => {
  const dir = dirOf("sweep");
  const older = new Date(Date.now() - 48 * 3600 * 1000);
  const dayOld = path.join(dir, "2020-01-01");
  const dayNew = path.join(dir, "2099-01-01");
  fs.mkdirSync(dayOld, { recursive: true });
  fs.mkdirSync(dayNew, { recursive: true });
  fs.writeFileSync(path.join(dir, "keep-me.txt"), "not ours");

  const expired = path.join(dayOld, "a.png");
  fs.writeFileSync(expired, "x");
  fs.utimesSync(expired, older, older);

  for (let i = 0; i < 5; i += 1) {
    const file = path.join(dayNew, `f${i}.png`);
    fs.writeFileSync(file, "x");
    const t = new Date(Date.now() - (10 - i) * 1000);
    fs.utimesSync(file, t, t);
  }

  const result = await sweepAttachmentDir(dir, { retentionHours: 24, maxFiles: 3 });
  assert.equal(result.removed, 3); // 1 个过期 + 2 个超额
  assert.equal(fs.existsSync(expired), false);
  assert.equal(fs.existsSync(path.join(dir, "keep-me.txt")), true);
  const left = fs.readdirSync(dayNew);
  assert.deepEqual(left.sort(), ["f2.png", "f3.png", "f4.png"]);
});

test("清理：目录不存在时安静返回", async () => {
  const result = await sweepAttachmentDir(path.join(workdir, "nope"), {});
  assert.equal(result.removed, 0);
});

test("清理：maxFiles=0 表示不限制数量（仅清过期）", async () => {
  const dir = dirOf("sweep-unlimited");
  const day = path.join(dir, "2099-01-01");
  fs.mkdirSync(day, { recursive: true });
  for (let i = 0; i < 5; i += 1) fs.writeFileSync(path.join(day, `g${i}.png`), "x");
  const result = await sweepAttachmentDir(dir, { retentionHours: 24, maxFiles: 0 });
  assert.equal(result.removed, 0);
  assert.equal(fs.readdirSync(day).length, 5);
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

console.log(failedCount === 0 ? `\n附件测试全部通过（${tests.length}）` : `\n${failedCount} 个测试失败`);
process.exit(failedCount === 0 ? 0 : 1);
