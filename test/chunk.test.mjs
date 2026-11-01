/**
 * splitText 的 Markdown 感知切分测试（不需要 QQ 凭据、不联网）：
 *   - GFM 表格整块保留，不拦腰截断
 *   - 代码块边界处理
 *   - 按行切分不产生超预算分片
 *   - CRLF 行尾的表格行也能识别
 *
 * 运行：node test/chunk.test.mjs
 */
import assert from "node:assert/strict";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { splitText } = await jiti.import("../util/chunk.ts");

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test("短文本原样返回；空文本返回空数组", () => {
  assert.deepEqual(splitText("hello"), ["hello"]);
  assert.deepEqual(splitText(""), []);
});

test("长文本按行切分，分片不超预算且无损还原", () => {
  const line = "x".repeat(1000);
  const text = [line, line, line, line].join("\n"); // 4006 字节 > 1900
  const parts = splitText(text, 1900);
  assert.ok(parts.length > 1);
  for (const p of parts) {
    assert.ok(Buffer.byteLength(p, "utf8") <= 1900, `分片超预算: ${Buffer.byteLength(p, "utf8")}`);
  }
  assert.equal(parts.join("\n"), text);
});

test("前置正文放不下时，表格整块挪到下一条消息", () => {
  const intro = "A".repeat(1880);
  const table = ["| a | b |", "| --- | --- |", "| 1 | 2 |"].join("\n");
  const text = `${intro}\n${table}\ntail`;
  const parts = splitText(text, 1900);
  const holder = parts.find((p) => p.includes("| a | b |"));
  assert.ok(holder, "应有一个分片包含表格");
  const lines = holder.split("\n");
  const i = lines.indexOf("| a | b |");
  assert.ok(i >= 0);
  // 表格三行必须连续、完整
  assert.deepEqual(lines.slice(i, i + 3), ["| a | b |", "| --- | --- |", "| 1 | 2 |"]);
});

test("表格本身超过预算时仍整块保留（宁超预算不拆表）", () => {
  const row = `| ${"x".repeat(600)} | ${"y".repeat(600)} |`;
  const text = ["| a | b |", "| --- | --- |", row, row, "tail"].join("\n");
  const parts = splitText(text, 1900);
  const holder = parts.find((p) => p.includes("| a | b |"));
  assert.ok(holder);
  assert.equal(holder.split("\n").filter((l) => l.startsWith("|")).length, 4);
});

test("代码块之后的表格仍然整块保留", () => {
  const intro = "D".repeat(1890);
  const fence = "```\ncode\n```";
  const table = ["| a | b |", "| --- | --- |", "| 1 | 2 |"].join("\n");
  const text = `${intro}\n${fence}\n${table}\nend`;
  const parts = splitText(text, 1900);
  assert.equal(parts.join("\n"), text);
  const holder = parts.find((p) => p.includes("| a | b |"));
  assert.ok(holder);
  const lines = holder.split("\n");
  const i = lines.indexOf("| a | b |");
  assert.deepEqual(lines.slice(i, i + 3), ["| a | b |", "| --- | --- |", "| 1 | 2 |"]);
});

test("CRLF 行尾的表格行也能整块识别", () => {
  const text = "E".repeat(1890) + "\r\n" + "| a | b |\r\n| --- | --- |\r\n| 1 | 2 |\r\n" + "end";
  const parts = splitText(text, 1900);
  const holder = parts.find((p) => p.includes("| a | b |"));
  assert.ok(holder);
  const lines = holder.split("\n");
  const i = lines.indexOf("| a | b |");
  assert.deepEqual(lines.slice(i, i + 3), ["| a | b |", "| --- | --- |", "| 1 | 2 |"]);
});

let failed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (e) {
    failed += 1;
    console.error(`FAIL - ${name}`);
    console.error(e);
  }
}
if (failed > 0) {
  console.error(`${failed} test(s) failed`);
  process.exit(1);
}
console.log(`all ${tests.length} tests passed`);