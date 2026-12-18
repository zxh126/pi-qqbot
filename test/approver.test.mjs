/**
 * 审批回复解析的测试（纯函数，不需要 QQ）。
 *
 * 重点：**文案不能当指令**——用户把审批提示整段引回来、或在句子里提到
 * 「取消自动同意」，都不能被当成真的审批动作。
 *
 * 运行：node test/approver.test.mjs
 */
import assert from "node:assert/strict";

const { createJiti } = await import("jiti");
const jiti = createJiti(import.meta.url, { interopDefault: true });
const mod = await jiti.import("../approver.ts");
const { Approver } = mod;

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const approver = () => new Approver(10 * 60 * 1000);

// ---------------------------------------------------------------------------
// 真正是审批回复的写法
// ---------------------------------------------------------------------------

test("批准 / 拒绝：带不带编号、带标点引号都认", () => {
  const a = approver();
  for (const text of ["同意", "同意。", " 同意 ", "同意2", "同意 2", "「同意」", "批准", "allow"]) {
    const r = a.parseReply(text);
    assert.equal(r?.decision, "allow", text);
  }
  assert.equal(a.parseReply("同意 2").seq, 2);
  assert.equal(a.parseReply("同意2").seq, 2);
  assert.equal(a.parseReply("同意").seq, undefined);

  for (const text of ["拒绝", "拒绝 3", "驳回", "deny"]) {
    assert.equal(a.parseReply(text)?.decision, "block", text);
  }
  assert.equal(a.parseReply("拒绝 3").seq, 3);
});

test("停止 / 以后都同意 / 取消自动同意", () => {
  const a = approver();
  assert.equal(a.parseReply("停止")?.decision, "terminate");
  assert.equal(a.parseReply("停止。")?.decision, "terminate");
  for (const text of ["以后都同意", "之后都允许", "别再问了", "always allow"]) {
    assert.equal(a.parseReply(text)?.decision, "always", text);
  }
  for (const text of ["取消自动同意", "关闭自动同意", "恢复审批", "以后都不同意"]) {
    assert.equal(a.parseReply(text)?.decision, "revoke", text);
  }
});

// ---------------------------------------------------------------------------
// 文案 / 聊天，不能被当成指令
// ---------------------------------------------------------------------------

test("引用审批提示整段回来 → 不解析", () => {
  const a = approver();
  const quoted = [
    "[审批 #2] 发送文件到 QQ: E:\\Projects\\pi-qqbot\\docs\\README.zh-CN.md（显示名 README.zh-CN.md）",
    "回「同意 2」或「拒绝 2」（发文件每次都要单独确认）。",
  ].join("\n");
  assert.equal(a.parseReply(quoted), null);

  assert.equal(
    a.parseReply("你发送文件时要求审批文案太啰嗦：回「同意 2」批准，「拒绝 2」拒绝。要本会话内全部放行，回「以后都同意」（可用「取消自动同意」关闭）。"),
    null,
  );
});

test("句子里提到关键词、但不是指令 → 不解析", () => {
  const a = approver();
  const cases = [
    "同意这个方案吗？",
    "我同意，但能不能先看看内容",
    "别老问「同意 2」这种，直接发不行吗",
    "取消自动同意的开关在哪里",
    "停止汇报", // 静音进度，不是中断任务
    "以后都同意的话会怎样",
    "好的",
    "",
    "   ",
  ];
  for (const text of cases) {
    assert.equal(a.parseReply(text), null, text);
  }
});

test("超长整句直接不解析（防止把长文误当审批）", () => {
  const a = approver();
  assert.equal(a.parseReply("同意，但请你先把剩下的步骤都列出来给我看看再决定"), null);
});

// ---------------------------------------------------------------------------
// 提示文案要短
// ---------------------------------------------------------------------------

test("审批提示最多两行，strict 版不提「以后都同意」", () => {
  const a = approver();
  const { seq } = a.register("发送文件到 QQ: D:\\a.pdf", () => {});
  const normal = a.render(seq);
  const strict = a.render(seq, { strict: true });

  for (const text of [normal, strict]) {
    assert.ok(text.split("\n").length <= 2, text);
    assert.ok(text.includes(`同意 ${seq}`), text);
  }
  assert.match(normal, /以后都同意/);
  assert.ok(!strict.includes("以后都同意"), "发文件不支持「以后都同意」，别在提示里提");
  assert.match(strict, /单独确认/);
  a.terminateAll();
});

test("strict 审批不吃 allowAll；审批只能由发起人处理", () => {
  const a = approver();
  const strict = a.register("发送文件", undefined, { strict: true, openid: "u1" });
  const normal = a.register("bash ls", undefined, { openid: "u1" });
  // u2 不能批准/放行 u1 的请求
  assert.equal(a.confirm(normal.seq, "allow", "u2"), false);
  assert.equal(a.allowAll("u2"), 0);
  // allowAll 只放行非 strict
  assert.equal(a.allowAll("u1"), 1);
  assert.equal(a.pendingCount, 1);
  assert.equal(a.isStrict(strict.seq), true);
  assert.equal(a.confirm(strict.seq, "allow", "u1"), true);
  assert.equal(a.pendingCount, 0);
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

console.log(failedCount === 0 ? `\n审批解析测试全部通过（${tests.length}）` : `\n${failedCount} 个测试失败`);
process.exit(failedCount === 0 ? 0 : 1);
