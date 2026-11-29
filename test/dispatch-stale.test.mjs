/**
 * 「会话替换后旧实例还在跑」的回归测试。
 *
 * 真实事故（2026-11-29 11:26）：`/qq new` + `/reload` 之后，被 pi 判为 stale 的旧实例
 * 仍然抢到锁、开着 QQ 网关。它能用 REST 回「收到，正在处理」，但 `pi.sendUserMessage()`
 * 每次都抛 "This extension ctx is stale after session replacement or reload"，重试 3 次后
 * 才回一条「这条消息执行失败：…」。
 *
 * 这里锁住三件事：
 *   1. stale 判定要认得 pi 的原话，且 stale 不可重试（一次就回执，不刷屏）；
 *   2. session_shutdown 之后 state.closed=true，队列/网关/后续消息全部停摆；
 *   3. session_shutdown 会对「在飞的异步回调」生效（它们不能再用旧 pi 派发）。
 *
 * 运行：node test/dispatch-stale.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-qqbot-dispatch-stale-"));
process.env.USERPROFILE = tmpHome;
process.env.HOME = tmpHome;

const { createJiti } = await import("jiti");
const jiti = createJiti(import.meta.url, { interopDefault: true });
const mod = await jiti.import("../index.ts");
const extension = mod.default ?? mod;
const { createInitialState, handleMessage, isStaleRuntimeError } = mod;

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const STALE =
  "This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload().";

function makeCfg() {
  return {
    appId: "test-app",
    appSecret: "test-secret",
    sandbox: true,
    allowlist: [],
    markdownReply: false,
    streaming: false,
    toolProgress: false,
    approve: { tools: [], remember: false },
    commands: { passthrough: true, allowReload: false, allowQuit: true, allowSession: true },
    queue: { max: 3, ack: true },
    attachments: { enabled: false, dir: path.join(tmpHome, "att"), maxBytes: 1024, maxPerMessage: 5 },
    files: { enabled: true, maxBytes: 1024, forceApproval: false },
  };
}

/** 假 pi：sendUserMessage 抛 stale；记录每次派发尝试 */
function createFakePi(sendImpl) {
  const events = new Map();
  const attempts = [];
  let closedSendFails = 0;
  const pi = {
    on(event, handler) {
      const list = events.get(event) ?? [];
      list.push(handler);
      events.set(event, list);
      return () => {};
    },
    registerCommand() {},
    registerTool() {},
    registerProvider() {},
    getCommands() {
      return [];
    },
    getAllTools() {
      return [];
    },
    getThinkingLevel() {
      return "medium";
    },
    setThinkingLevel() {},
    async setModel() {
      return true;
    },
    sendUserMessage(text) {
      attempts.push(String(text));
      if (sendImpl) return sendImpl(text);
      return Promise.reject(new Error(STALE));
    },
    async emit(event, ...args) {
      for (const handler of events.get(event) ?? []) await handler(...args);
    },
    sendFails() {
      closedSendFails += 1;
      return closedSendFails;
    },
  };
  return { pi, attempts };
}

function createFakeApi(sent) {
  return {
    async sendC2C(openid, text) {
      sent.push({ openid, text });
    },
  };
}

function setup(sendImpl) {
  const sent = [];
  const api = createFakeApi(sent);
  const { pi, attempts } = createFakePi(sendImpl);
  const state = createInitialState();
  extension(pi, { state });
  const cfg = makeCfg();
  state.cfg = cfg;
  state.api = api;
  state.queue.setLimit(cfg.queue.max);
  const say = (content, openid = "user-1") =>
    handleMessage(pi, state, api, cfg, { openid, content, msgId: `m-${attempts.length}`, attachments: [] });
  return { pi, state, api, cfg, sent, attempts, say };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------

test("isStaleRuntimeError：认得 pi 的 stale 原话与扩展失效，不误判普通错误", () => {
  assert.equal(isStaleRuntimeError(new Error(STALE)), true);
  assert.equal(isStaleRuntimeError({ message: "Extension \"x\" failed to load and its API is no longer active." }), true);
  assert.equal(isStaleRuntimeError(new Error("Agent is already processing.")), false);
  assert.equal(isStaleRuntimeError(undefined), false);
});

test("stale 派发是终局：不重试、只回一条「请重发」，不刷「开始执行队列」", async () => {
  const env = setup();
  await env.say("看看显卡驱动");
  await wait(60);
  assert.equal(env.attempts.length, 1, "stale 不应重试（旧 pi 永远是错的）");
  const replies = env.sent.map((s) => s.text);
  assert.equal(replies.filter((t) => t.includes("开始执行队列")).length, 0, "不该有多余的队列回执");
  assert.equal(replies.filter((t) => t.includes("这条消息执行失败")).length, 0, "旧文案不再出现");
  assert.equal(replies.filter((t) => t.includes("请重发")).length, 1, "应提示重发一次");
  assert.equal(env.state.queue.size, 0, "队列要清干净");
});

test("session_shutdown 之后：置 closed、丢队列、停网关", async () => {
  const env = setup();
  let gatewayStopped = 0;
  env.state.gateway = { stop: () => (gatewayStopped += 1) };
  env.state.queue.push("user-1", "排队任务");
  await env.pi.emit("session_shutdown", { type: "session_shutdown", reason: "new" });
  assert.equal(env.state.closed, true, "shutdown 必须立刻把实例标死");
  assert.equal(env.state.queue.size, 0, "队列应被丢弃");
  assert.equal(gatewayStopped, 1, "网关应停下");
  assert.equal(env.state.gateway, null);
  assert.equal(env.state.api, null);
});

test("已 closed 的实例收到 QQ 消息：不派发、不回执", async () => {
  const env = setup();
  await env.pi.emit("session_shutdown", { type: "session_shutdown", reason: "reload" });
  const before = env.sent.length;
  await env.say("这条不该被处理");
  await wait(30);
  assert.equal(env.attempts.length, 0, "死实例不许再往旧 pi 里送消息");
  assert.equal(env.sent.length, before, "也不许再用旧 REST 通道回执");
});

test("shutdown 之后队列里的任务不会再用旧 pi 派发（在飞 retry 定时器）", async () => {
  // 第一次派发失败（普通错误）→ 排队重试；紧接着 session_shutdown
  const env = setup(() => Promise.reject(new Error("Agent is already processing.")));
  await env.say("普通失败");
  assert.equal(env.attempts.length, 1);
  await env.pi.emit("session_shutdown", { type: "session_shutdown", reason: "new" });
  const afterShutdown = env.attempts.length;
  await wait(3600); // DISPATCH_RETRY_MS = 3000
  assert.equal(env.attempts.length, afterShutdown, "重试定时器必须被 closed 拦住");
});

test("session_start 会把 closed 复位（宿主复用同一实例时不至于哑掉）", async () => {
  const env = setup();
  env.state.closed = true;
  await env.pi.emit("session_start", { type: "session_start", reason: "reload" }, null);
  assert.equal(env.state.closed, false, "收到 session_start 就说明本实例还是当前这个");
});

// ---------------------------------------------------------------------------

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
