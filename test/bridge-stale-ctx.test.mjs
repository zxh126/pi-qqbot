/**
 * `/qq` 桥接命令在「运行时被替换」之后不许再碰旧 ctx（pi 的 guard getter 会抛
 * "This extension ctx is stale after session replacement or reload"）。
 *
 * 回归的 bug：`/qq reload` 执行完 `ctx.reload()` 后，处理器还要 `syncModelFromCtx(state, ctx)`
 * 读一次 `ctx.model`，于是 QQ 里看到 `Extension "command:qq" error: This extension ctx is stale …`。
 *
 * 运行：node test/bridge-stale-ctx.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-qqbot-stale-ctx-"));
process.env.USERPROFILE = tmpHome;
process.env.HOME = tmpHome;

const { createJiti } = await import("jiti");
const jiti = createJiti(import.meta.url, { interopDefault: true });
const mod = await jiti.import("../index.ts");
const extension = mod.default ?? mod;
const { createInitialState } = mod;
const { REPLACES_RUNTIME } = await jiti.import("../slash.ts");

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const STALE = "This extension ctx is stale after session replacement or reload.";

/** 假 pi：只保留桥接命令用到的那一小部分，登记 /qq 的 handler 供测试直接调用 */
function createFakePi() {
  const commands = new Map();
  const models = [];
  const pi = {
    on() {
      return () => {};
    },
    registerCommand(name, options) {
      commands.set(name, options);
    },
    registerTool() {},
    registerProvider() {},
    getCommands() {
      return [];
    },
    getAllTools() {
      return [];
    },
    sendUserMessage() {
      return Promise.resolve();
    },
    async setModel(model) {
      models.push(model);
      return true;
    },
    getThinkingLevel() {
      return "medium";
    },
    setThinkingLevel() {},
    setSessionName() {},
    appendEntry() {},
    exec() {
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    },
  };
  return { pi, commands, models };
}

/**
 * 假 ExtensionCommandContext：跟 pi 一样，一旦发生会话替换 / reload，
 * 之后的**任何** getter 访问都抛 stale（真实实现见 runner.js 的 createCommandContext +
 * 「guarded getters stay lazy」注释）。
 */
function createFakeCtx({ model = { provider: "p", id: "m" } } = {}) {
  const ctx = { stale: false, reloads: 0, sessions: 0, forks: 0 };
  const assertActive = () => {
    if (ctx.stale) throw new Error(STALE);
  };
  const replace = (fn) => async (...args) => {
    assertActive();
    ctx.stale = true;
    return fn?.(...args);
  };
  ctx.reload = async () => {
    assertActive();
    ctx.reloads += 1;
    ctx.stale = true;
  };
  ctx.newSession = replace(() => {
    ctx.sessions += 1;
  });
  ctx.fork = replace(() => {
    ctx.forks += 1;
  });
  ctx.switchSession = replace();
  ctx.navigateTree = replace();
  ctx.clone = replace();
  ctx.shutdown = () => {
    assertActive();
  };
  ctx.compact = () => assertActive();
  ctx.getContextUsage = () => {
    assertActive();
    return { tokens: 1, percent: 1 };
  };
  ctx.modelRegistry = {
    getAvailable: () => [model],
    find: (provider, id) => (provider === model.provider && id === model.id ? model : undefined),
  };
  ctx.sessionManager = {
    getSessionName: () => "s",
    getSessionId: () => "id",
    getCwd: () => tmpHome,
    getEntries: () => [],
    getLeafId: () => "leaf",
  };
  Object.defineProperty(ctx, "model", {
    get() {
      assertActive();
      return model;
    },
  });
  Object.defineProperty(ctx, "thinkingLevel", {
    get() {
      assertActive();
      return "medium";
    },
  });
  return ctx;
}

function setup() {
  const { pi, commands, models } = createFakePi();
  const state = createInitialState();
  extension(pi, { state });
  const replies = [];
  state.bridgeReply = (text) => replies.push(text);
  const handler = commands.get("qq")?.handler;
  assert.equal(typeof handler, "function", "/qq 命令应已注册");
  return { state, handler, replies, models };
}

test("`/qq reload` 换掉运行时后不再碰旧 ctx（回归）", async () => {
  const env = setup();
  const ctx = createFakeCtx();
  await env.handler("reload", ctx); // 不许抛
  assert.equal(ctx.reloads, 1, "reload 应真的执行一次");
  assert.equal(env.replies.length, 0, "成功路径不该回执失败信息");
});

test("`/qq new` / `/qq clone` 同样安全", async () => {
  const env = setup();
  const fresh = createFakeCtx();
  await env.handler("new", fresh);
  assert.equal(fresh.sessions, 1);

  const cloneEnv = setup();
  const cloneCtx = createFakeCtx();
  await cloneEnv.handler("clone", cloneCtx);
  assert.equal(cloneCtx.forks, 1);
});

test("编号选择 tree/fork 走的是 pick 分支，也不能抛", async () => {
  const env = setup();
  const ctx = createFakeCtx();
  env.state.picker = {
    kind: "tree",
    items: [{ id: "entry-1", label: "第 1 个节点" }],
    openid: "u1",
    createdAt: Date.now(),
  };
  env.state.pickerOwner = "u1";
  await env.handler("pick 1", ctx); // pick 不在 REPLACES_RUNTIME 里，靠 syncModelFromCtx 的 try/catch
  assert.equal(ctx.stale, true, "navigateTree 之后 ctx 应已 stale");
  assert.match(env.replies.at(-1), /正在跳转/);
});

test("没换运行时（/qq model、/qq session）照旧同步当前模型", async () => {
  const env = setup();
  const ctx = createFakeCtx({ model: { provider: "ark", id: "glm-4.6", baseUrl: "https://x/v1" } });
  await env.handler("model", ctx);
  assert.equal(ctx.stale, false);
  assert.deepEqual(env.state.lastModel, { provider: "ark", modelId: "glm-4.6", baseUrl: "https://x/v1" });
});

test("REPLACES_RUNTIME 覆盖所有会换掉运行时的子命令", () => {
  for (const sub of ["reload", "update", "new", "quit", "clone"]) {
    assert.equal(REPLACES_RUNTIME.has(sub), true, `应包含 ${sub}`);
  }
  for (const sub of ["model", "session", "thinking", "name", "compact", "usage", "list", "pick"]) {
    assert.equal(REPLACES_RUNTIME.has(sub), false, `不应包含 ${sub}`);
  }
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
