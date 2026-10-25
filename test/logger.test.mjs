/**
 * 日志时间戳测试：必须是「本地时间 + 时区偏移」，而不是 UTC。
 *
 * 运行：node test/logger.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// 隔离日志目录：logger 写 ~/.pi/agent/pi-qqbot.log
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-qqbot-logger-test-"));
process.env.USERPROFILE = tmpHome;
process.env.HOME = tmpHome;
// logger 不会建目录（真实环境里 ~/.pi/agent 已存在）
fs.mkdirSync(path.join(tmpHome, ".pi", "agent"), { recursive: true });

const { createJiti } = await import("jiti");
const jiti = createJiti(import.meta.url, { interopDefault: true });
const logger = await jiti.import("../logger.ts");
const { log, timestamp, configureLog, currentLogPath } = logger;

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const OFFSET_RE = /^\[(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{3})([+-])(\d{2}):(\d{2})\]/;

function localOffsetLabel() {
  const offsetMinutes = -new Date().getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMinutes);
  return `${sign}${String(Math.trunc(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

test("timestamp() 输出本地时间 + 偏移", () => {
  const value = timestamp();
  const match = OFFSET_RE.exec(`[${value}]`);
  assert.ok(match, `格式不对: ${value}`);
  assert.equal(`${match[8]}${match[9]}:${match[10]}`, localOffsetLabel(), `偏移应为本机时区: ${value}`);

  // 本地墙上时间要与 Date 的本地读法一致（不是 UTC）
  const now = new Date();
  assert.equal(`${match[1]}-${match[2]}-${match[3]}`, `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`);
  assert.equal(Number(match[4]), now.getHours());
  assert.equal(Number(match[5]), now.getMinutes());
});

test("timestamp() 不与 UTC 混用（除非本机就是 UTC）", () => {
  const value = timestamp();
  const iso = new Date().toISOString().slice(0, 19);
  const local = value.slice(0, 19);
  if (new Date().getTimezoneOffset() === 0) {
    assert.equal(local, iso);
  } else {
    assert.notEqual(local, iso, "本地时间不应等于 UTC 时间");
  }
});

test("timestamp(date) 支持指定时间，且跨日/跨时区正确", () => {
  // 固定时刻：UTC 2026-10-23T23:39:09.762Z
  const fixed = new Date(Date.UTC(2026, 9, 23, 23, 39, 9, 762));
  const value = timestamp(fixed);
  const match = OFFSET_RE.exec(`[${value}]`);
  assert.ok(match, `格式不对: ${value}`);
  // 北京时间应为 2026-10-24 07:39:09.762+08:00
  if (new Date().getTimezoneOffset() === -480) {
    assert.equal(value, "2026-10-24T07:39:09.762+08:00");
  }
});

test("log() 写出的行以本地时间戳开头，并指向隔离目录里的文件", () => {
  assert.equal(os.homedir(), tmpHome, "homedir 应该指向临时目录，避免写真实日志");
  log("hello", { a: 1 });
  const file = path.join(tmpHome, ".pi", "agent", "pi-qqbot.log");
  const line = fs.readFileSync(file, "utf8").trimEnd().split(/\r?\n/).at(-1);
  const match = OFFSET_RE.exec(line);
  assert.ok(match, `日志行时间戳格式不对: ${line}`);
  assert.ok(line.endsWith(' hello {"a":1}'), `日志内容不对: ${line}`);
  assert.equal(`${match[8]}${match[9]}:${match[10]}`, localOffsetLabel());
});

test("configureLog(账号) → 改写到按账号分文件；configureLog(null) → 回到旧文件名", () => {
  configureLog(null);
  assert.equal(currentLogPath(), path.join(tmpHome, ".pi", "agent", "pi-qqbot.log"), "单 bot 应继续用旧文件名");

  configureLog("work");
  const expected = path.join(tmpHome, ".pi", "agent", "pi-qqbot-work.log");
  assert.equal(currentLogPath(), expected);
  log("per-account");
  const line = fs.readFileSync(expected, "utf8").trimEnd().split(/\r?\n/).at(-1);
  assert.ok(line.endsWith(" per-account"), `应写进按账号分文件: ${line}`);

  // 另一个账号互不影响
  configureLog("home");
  log("another");
  const other = path.join(tmpHome, ".pi", "agent", "pi-qqbot-home.log");
  assert.ok(fs.readFileSync(other, "utf8").includes("another"));
  assert.ok(!fs.readFileSync(expected, "utf8").includes("another"), "不应写回上一个账号的文件");
});

let failed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    console.log(`  ok  ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`  FAIL ${name}`);
    console.error(error);
  }
}

fs.rmSync(tmpHome, { recursive: true, force: true });

console.log(`\n${tests.length - failed}/${tests.length} passed`);
if (failed > 0) process.exit(1);
