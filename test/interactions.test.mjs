/**
 * 按钮互动（内联键盘）测试：不联网、不需要 QQ 凭据。
 *
 * 覆盖：
 *   - 键盘构建（审批/选择）、button_data 编解码
 *   - QQApi 的 keyboard 透传（仅 markdown）、回退降级、interaction ACK
 *   - handleInteraction 的审批/选择点击路由（含过期、越权、越界、忙碌）
 *
 * 运行：node test/interactions.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-qqbot-test-"));
process.env.USERPROFILE = tmpHome;
process.env.HOME = tmpHome;

const { createJiti } = await import("jiti");
const jiti = createJiti(import.meta.url, { interopDefault: true });
const { createInitialState, handleInteraction } = await jiti.import("../index.ts");
const kb = await jiti.import("../qq/keyboard.ts");
const { buildApprovalKeyboard, buildPickerKeyboard, decodeButtonData, encodeButtonData } = kb;
const { QQApi } = await jiti.import("../qq/api.ts");

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// ---------------------------------------------------------------------------
// 工具函数

const fakeApi = (onSend) => ({
  sendC2C: async (openid, text, opts) => onSend?.({ openid, text, opts }),
});

/** 构造一个按钮点击事件（user_openid=u1） */
const click = (data, user = "u1") => ({
  id: "i-1",
  user_openid: user,
  data: { resolved: { button_data: encodeButtonData(data) } },
});

/** 最小可用的 state.cfg（handleInteraction 只读 allowlist / markdownReply） */
const minimalCfg = { allowlist: [], markdownReply: true };

const fakePi = () => {
  const sent = [];
  return {
    sent,
    sendUserMessage: async (text) => sent.push(text),
  };
};

const makeFetcher = () => {
  const calls = [];
  let mode = "ok"; // ok | fail
  const fetchFn = async (url, init) => {
    calls.push({ url, init });
    if (mode === "fail") {
      return { ok: false, status: 500, text: async () => "boom", headers: { get: () => null } };
    }
    return { ok: true, status: 200, text: async () => "{}", headers: { get: () => null } };
  };
  return { calls, fetchFn, setMode: (m) => (mode = m) };
};

// ---------------------------------------------------------------------------
// 键盘构建与编解码

test("审批键盘：默认 3 按钮，data 携带 seq 与动作", () => {
  const k = buildApprovalKeyboard(5);
  const buttons = k.content.rows[0].buttons;
  assert.equal(k.content.rows.length, 1);
  assert.equal(buttons.length, 3);
  assert.deepEqual(decodeButtonData(buttons[0].action.data), { t: "approval", d: "allow", s: 5 });
  assert.deepEqual(decodeButtonData(buttons[1].action.data), { t: "approval", d: "deny", s: 5 });
  assert.deepEqual(decodeButtonData(buttons[2].action.data), { t: "approval", d: "always", s: 5 });
  // 回调按钮 + 所有人可操作
  assert.equal(buttons[0].action.type, 1);
  assert.equal(buttons[0].action.permission.type, 2);
});

test("审批键盘：strict 只有允许/拒绝两个按钮", () => {
  const k = buildApprovalKeyboard(7, { strict: true });
  assert.equal(k.content.rows[0].buttons.length, 2);
});

test("选择键盘：2 列布局，编号从 1 起，label 截断", () => {
  const k = buildPickerKeyboard([
    { label: "x".repeat(30) },
    { label: "b" },
    { label: "c" },
  ]);
  assert.equal(k.content.rows.length, 2);
  const first = k.content.rows[0].buttons[0];
  assert.deepEqual(decodeButtonData(first.action.data), { t: "pick", i: 1 });
  assert.ok(first.render_data.label.length <= 10);
  assert.ok(first.render_data.label.endsWith("…"));
  assert.deepEqual(decodeButtonData(k.content.rows[1].buttons[0].action.data), { t: "pick", i: 3 });
});

test("选择键盘：超过 10 项只生成 5 行（正文编号仍可用）", () => {
  const items = Array.from({ length: 12 }, (_, i) => ({ label: `opt-${i}` }));
  const k = buildPickerKeyboard(items);
  assert.equal(k.content.rows.length, 5);
  const total = k.content.rows.reduce((n, r) => n + r.buttons.length, 0);
  assert.equal(total, 10);
});

test("选择键盘：空列表不生成键盘", () => {
  assert.equal(buildPickerKeyboard([]), undefined);
});

test("decodeButtonData：非法输入一律 undefined", () => {
  assert.equal(decodeButtonData("not json"), undefined);
  assert.equal(decodeButtonData('{"t":"unknown"}'), undefined);
  assert.equal(decodeButtonData('{"t":"pick","i":"x"}'), undefined);
  assert.equal(decodeButtonData(""), undefined);
  assert.equal(decodeButtonData(null), undefined);
});

// ---------------------------------------------------------------------------
// QQApi：键盘透传 / 回退 / ACK

test("QQApi：markdown 发送带 keyboard，text 发送不带", async () => {
  const f = makeFetcher();
  const api = new QQApi({ restBase: "https://api.test", getToken: async () => "tok", fetchFn: f.fetchFn });
  const keyboard = buildApprovalKeyboard(1);
  await api.sendC2C("u1", "hi", { format: "markdown", keyboard });
  await api.sendC2C("u1", "hi", { format: "text", keyboard });
  const md = JSON.parse(f.calls[0].init.body);
  const tx = JSON.parse(f.calls[1].init.body);
  assert.equal(md.msg_type, 2);
  assert.deepEqual(md.keyboard, keyboard);
  assert.equal(tx.msg_type, 0);
  assert.equal(tx.keyboard, undefined);
});

test("QQApi：markdown 发送失败回退 text，且不带键盘", async () => {
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, init });
    const body = JSON.parse(init.body);
    // 只让 markdown（msg_type=2）失败：模拟 markdown 权限/键盘被拒，text 正常
    if (body.msg_type === 2) {
      return { ok: false, status: 400, text: async () => "md rejected", headers: { get: () => null } };
    }
    return { ok: true, status: 200, text: async () => "{}", headers: { get: () => null } };
  };
  const api = new QQApi({ restBase: "https://api.test", getToken: async () => "tok", fetchFn });
  const keyboard = buildApprovalKeyboard(1);
  await api.sendC2C("u1", "hi", { format: "markdown", keyboard });
  assert.equal(calls.length, 2);
  const md = JSON.parse(calls[0].init.body);
  const tx = JSON.parse(calls[1].init.body);
  assert.equal(md.msg_type, 2);
  assert.ok(md.keyboard);
  assert.equal(tx.msg_type, 0);
  assert.equal(tx.keyboard, undefined);
});

test("QQApi：acknowledgeInteraction 走 PUT /interactions/{id}", async () => {
  const f = makeFetcher();
  const api = new QQApi({ restBase: "https://api.test", getToken: async () => "tok", fetchFn: f.fetchFn });
  await api.acknowledgeInteraction("i-42", 0);
  const call = f.calls[0];
  assert.equal(call.url, "https://api.test/interactions/i-42");
  assert.equal(call.init.method, "PUT");
  assert.deepEqual(JSON.parse(call.init.body), { code: 0 });
});

// ---------------------------------------------------------------------------
// handleInteraction 路由

test("审批按钮「允许一次」settle pending 并返回命中", async () => {
  const state = createInitialState();
  state.cfg = minimalCfg;
  state.api = fakeApi();
  const { seq, done } = state.approver.register("bash ls", undefined, { openid: "u1" });
  const matched = handleInteraction(fakePi(), state, click({ t: "approval", d: "allow", s: seq }));
  assert.equal(matched, true);
  assert.equal(await done, "allow");
});

test("审批按钮「拒绝」settle 为 block", async () => {
  const state = createInitialState();
  state.cfg = minimalCfg;
  state.api = fakeApi();
  const { seq, done } = state.approver.register("write file", undefined, { openid: "u1" });
  const matched = handleInteraction(fakePi(), state, click({ t: "approval", d: "deny", s: seq }));
  assert.equal(matched, true);
  assert.equal(await done, "block");
});

test("审批按钮「以后都同意」放行全部并开启自动同意", async () => {
  const state = createInitialState();
  state.cfg = minimalCfg;
  state.api = fakeApi();
  const a = state.approver.register("bash a", undefined, { openid: "u1" });
  const b = state.approver.register("bash b", undefined, { openid: "u1" });
  const matched = handleInteraction(fakePi(), state, click({ t: "approval", d: "always", s: a.seq }));
  assert.equal(matched, true);
  assert.equal(await a.done, "allow");
  assert.equal(await b.done, "allow");
  assert.equal(state.approver.autoAllowed, true);
});

test("过期/已 settle 的审批卡片点击：未命中（ACK 重复操作）", async () => {
  const state = createInitialState();
  state.cfg = minimalCfg;
  state.api = fakeApi();
  const { seq, done } = state.approver.register("bash x", undefined, { openid: "u1" });
  handleInteraction(fakePi(), state, click({ t: "approval", d: "allow", s: seq }));
  await done;
  const again = handleInteraction(fakePi(), state, click({ t: "approval", d: "allow", s: seq }));
  assert.equal(again, false);
});

test("白名单外的点击者：未命中", () => {
  const state = createInitialState();
  state.cfg = { allowlist: ["u2"], markdownReply: true };
  state.api = fakeApi();
  const { seq } = state.approver.register("bash y", undefined, { openid: "u1" });
  const matched = handleInteraction(fakePi(), state, click({ t: "approval", d: "allow", s: seq }, "u1"));
  assert.equal(matched, false);
  assert.equal(state.approver.pendingCount, 1);
  state.approver.terminateAll(); // 清掉审批定时器，避免进程被 10 分钟超时挂住
});

test("选择按钮：命中后派发 /qq pick，picker 保留给异步 bridge 消费", async () => {
  const state = createInitialState();
  state.cfg = minimalCfg;
  state.api = fakeApi();
  state.picker = {
    kind: "tree",
    items: [{ id: "a", label: "A" }, { id: "b", label: "B" }],
    openid: "u1",
    createdAt: Date.now(),
  };
  const pi = fakePi();
  const matched = handleInteraction(pi, state, click({ t: "pick", i: 2 }));
  assert.equal(matched, true);
  assert.deepEqual(pi.sent, ["/qq pick 2"]);
  // 修复 #2：不能提前清空 picker，否则稍后执行的 /qq pick 必然报「已失效」
  assert.ok(state.picker, "picker 应保留到 /qq pick 真正消费");
  assert.equal(state.pickerOwner, "u1");
});

test("选择按钮：非发起人点击未命中", () => {
  const state = createInitialState();
  state.cfg = minimalCfg;
  state.api = fakeApi();
  state.picker = {
    kind: "fork",
    items: [{ id: "a", label: "A" }],
    openid: "u1",
    createdAt: Date.now(),
  };
  const pi = fakePi();
  const matched = handleInteraction(pi, state, click({ t: "pick", i: 1 }, "u9"));
  assert.equal(matched, false);
  assert.equal(pi.sent.length, 0);
  assert.ok(state.picker);
});

test("选择按钮：picker 过期或编号越界未命中", () => {
  const state = createInitialState();
  state.cfg = minimalCfg;
  state.api = fakeApi();
  state.picker = {
    kind: "resume",
    items: [{ id: "a", label: "A" }],
    openid: "u1",
    createdAt: Date.now() - 11 * 60 * 1000,
  };
  const pi = fakePi();
  assert.equal(handleInteraction(pi, state, click({ t: "pick", i: 1 })), false);
  state.picker = {
    kind: "resume",
    items: [{ id: "a", label: "A" }],
    openid: "u1",
    createdAt: Date.now(),
  };
  assert.equal(handleInteraction(pi, state, click({ t: "pick", i: 9 })), false);
  assert.equal(pi.sent.length, 0);
});

test("选择按钮：忙碌时命中但不派发，回提示", () => {
  const state = createInitialState();
  state.cfg = minimalCfg;
  const sent = [];
  state.api = fakeApi((m) => sent.push(m));
  state.picker = {
    kind: "tree",
    items: [{ id: "a", label: "A" }],
    openid: "u1",
    createdAt: Date.now(),
  };
  state.busy = true;
  const pi = fakePi();
  const matched = handleInteraction(pi, state, click({ t: "pick", i: 1 }));
  assert.equal(matched, true);
  assert.equal(pi.sent.length, 0);
  assert.ok(state.picker);
  assert.ok(sent.some((m) => m.text.includes("当前有任务在跑")));
});

// ---------------------------------------------------------------------------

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
