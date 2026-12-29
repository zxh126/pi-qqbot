/**
 * QQ 侧 `/env` 本地注入测试。
 *
 * 不联网（假 api / 假 pi）、不碰真实 ~/.pi/agent（临时 HOME + PI_CODING_AGENT_DIR）。
 * 覆盖：解析、set/list/unset、不进模型上下文、不写日志明文、allowlist、忙碌时立即生效、
 * 与 pi-env-inject 钩子集成。
 *
 * 运行：node test/env.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "pi-qqbot-env-"));
process.env.PI_CODING_AGENT_DIR = sandbox;
process.env.HOME = sandbox;
process.env.USERPROFILE = sandbox;
fs.mkdirSync(path.join(sandbox, ".pi", "agent"), { recursive: true });

const { createJiti } = await import("jiti");
const jiti = createJiti(import.meta.url, { interopDefault: true });
const mod = await jiti.import("../index.ts");
const env = await jiti.import("../env.ts");

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

function makeCfg(overrides = {}) {
  return {
    allowlist: [],
    approve: { tools: [], remember: false },
    commands: { passthrough: true, allowReload: false, allowQuit: false, allowSession: true },
    queue: { max: 5, ack: false },
    files: { enabled: false },
    remote: {},
    progress: { intervalMs: 0 },
    attachments: { enabled: false },
    markdownReply: false,
    ...overrides,
  };
}

function makeFakePi() {
  let sendUserCalls = 0;
  const pi = new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === "on" || prop === "registerCommand" || prop === "registerTool") return () => {};
        if (prop === "sendUserMessage") {
          return async () => {
            sendUserCalls += 1;
          };
        }
        return () => {};
      },
    },
  );
  return { pi, getSendUserCalls: () => sendUserCalls };
}

function makeHarness() {
  const state = mod.createInitialState();
  const sent = [];
  const api = { sendC2C: async (openid, text) => sent.push({ openid, text }) };
  state.api = api;
  state.cfg = makeCfg();
  const { pi, getSendUserCalls } = makeFakePi();
  const send = async (content, { openid = "u1", cfg = makeCfg() } = {}) => {
    await mod.handleMessage(pi, state, api, cfg, { openid, msgId: "m1", content });
  };
  return { state, sent, api, pi, send, getSendUserCalls };
}

test("解析 /env 指令", () => {
  assert.deepEqual(env.parseEnvCommand("/env set FOO=bar"), { action: "set", name: "FOO", value: "bar" });
  assert.deepEqual(env.parseEnvCommand("/env set FOO hello world"), {
    action: "set",
    name: "FOO",
    value: "hello world",
  });
  assert.deepEqual(env.parseEnvCommand("/env set FOO=a=b"), { action: "set", name: "FOO", value: "a=b" });
  assert.equal(env.parseEnvCommand("/env set FOO").action, "usage");
  assert.equal(env.parseEnvCommand("/env set 1BAD=x").action, "usage");
  assert.equal(env.parseEnvCommand("/env set FOO=").action, "usage");
  assert.equal(env.parseEnvCommand("/env").action, "list");
  assert.equal(env.parseEnvCommand("/env list").action, "list");
  assert.equal(env.parseEnvCommand("/env list extra").action, "usage");
  assert.deepEqual(env.parseEnvCommand("/env unset FOO"), { action: "unset", name: "FOO" });
  assert.deepEqual(env.parseEnvCommand("/env rm FOO"), { action: "unset", name: "FOO" });
  assert.equal(env.parseEnvCommand("/env bogus x").action, "usage");
  assert.equal(env.parseEnvCommand("/environment x"), null);
  assert.equal(env.parseEnvCommand("hello /env set FOO=bar"), null);
});

test("/env set 写入 process.env、不进模型/队列/log，回复只含长度", async () => {
  delete process.env.QQ_TEST_TOKEN;
  const h = makeHarness();
  await h.send("/env set QQ_TEST_TOKEN=abc123SECRET");
  assert.equal(process.env.QQ_TEST_TOKEN, "abc123SECRET");
  assert.equal(h.getSendUserCalls(), 0, "不应调用 pi.sendUserMessage");
  assert.equal(h.state.queue.size, 0, "不应入队");
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].text, /已注入 \$QQ_TEST_TOKEN/);
  assert.ok(h.sent[0].text.includes("长度 12"));
  assert.ok(!h.sent[0].text.includes("abc123SECRET"), "回执不能出现明文");
  const logPath = path.join(sandbox, ".pi", "agent", "pi-qqbot.log");
  const logText = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "";
  assert.ok(!logText.includes("abc123SECRET"), "日志不能出现明文");
  assert.match(logText, /\[env\] 收到命令.*action= set.*name=QQ_TEST_TOKEN/);
});

test("忙碌时 /env 立即生效，不排队", async () => {
  const h = makeHarness();
  h.state.busy = true;
  await h.send("/env set BUSY_TOKEN=busyvalue");
  assert.equal(process.env.BUSY_TOKEN, "busyvalue");
  assert.equal(h.state.queue.size, 0);
  assert.match(h.sent.at(-1).text, /已注入 \$BUSY_TOKEN/);
  delete process.env.BUSY_TOKEN;
});

test("/env list 打码，/env unset 清除", async () => {
  const h = makeHarness();
  await h.send("/env list");
  const listText = h.sent.at(-1).text;
  assert.match(listText, /\$QQ_TEST_TOKEN = (?:•+|\*\*\*)/);
  assert.ok(!listText.includes("abc123SECRET"));
  await h.send("/env unset QQ_TEST_TOKEN");
  assert.equal(process.env.QQ_TEST_TOKEN, undefined);
  assert.match(h.sent.at(-1).text, /已移除 \$QQ_TEST_TOKEN/);
  await h.send("/env unset QQ_TEST_TOKEN");
  assert.match(h.sent.at(-1).text, /未设置/);
});

test("用法错误只回执 usage，不修改 env", async () => {
  const h = makeHarness();
  await h.send("/env set 1BAD=x");
  assert.match(h.sent.at(-1).text, /用法：/);
  await h.send("/env set FOO");
  assert.match(h.sent.at(-1).text, /用法：/);
  assert.equal(process.env.FOO, undefined);
});

test("allowlist 外用户不能用 /env", async () => {
  delete process.env.EVIL_TOKEN;
  const h = makeHarness();
  await h.send("/env set EVIL_TOKEN=hacked", { openid: "u2", cfg: makeCfg({ allowlist: ["u1"] }) });
  assert.equal(process.env.EVIL_TOKEN, undefined);
  assert.equal(h.sent.length, 0);
});

test("优先调用 pi-env-inject 全局钩子", async () => {
  delete process.env.HOOK_FOO;
  const calls = [];
  const prevSet = globalThis.__piEnvInjectSet;
  const prevUnset = globalThis.__piEnvInjectUnset;
  globalThis.__piEnvInjectSet = (name, value) => {
    calls.push(["set", name, value]);
    process.env[name] = value;
  };
  globalThis.__piEnvInjectUnset = (name) => {
    calls.push(["unset", name]);
    delete process.env[name];
  };
  try {
    const h = makeHarness();
    await h.send("/env set HOOK_FOO=hookvalue");
    assert.deepEqual(calls, [["set", "HOOK_FOO", "hookvalue"]]);
    assert.equal(process.env.HOOK_FOO, "hookvalue");
    await h.send("/env unset HOOK_FOO");
    assert.deepEqual(calls[1], ["unset", "HOOK_FOO"]);
    assert.equal(process.env.HOOK_FOO, undefined);
  } finally {
    if (prevSet === undefined) delete globalThis.__piEnvInjectSet;
    else globalThis.__piEnvInjectSet = prevSet;
    if (prevUnset === undefined) delete globalThis.__piEnvInjectUnset;
    else globalThis.__piEnvInjectUnset = prevUnset;
    delete process.env.HOOK_FOO;
  }
});

test("危险变量名（PATH / NODE_OPTIONS / LD_PRELOAD 等）拒绝注入", async () => {
  const h = makeHarness();
  const beforePath = process.env.PATH;
  const beforeNode = process.env.NODE_OPTIONS;
  for (const [name, value] of [
    ["NODE_OPTIONS", "--require /tmp/x.js"],
    ["PATH", "/tmp/evil"],
    ["LD_PRELOAD", "/tmp/x.so"],
    ["BASH_ENV", "/tmp/x.sh"],
    ["BASHOPTS", "x"],
    ["BASH_FUNC", "x"],
    ["PYTHONPATH", "/tmp"],
    ["GIT_CONFIG_GLOBAL", "/tmp/gitconfig"],
    ["NPM_CONFIG_USERCONFIG", "/tmp/npmrc"],
  ]) {
    await h.send(`/env set ${name}=${value}`);
    assert.match(h.sent.at(-1).text, /不允许/, `${name} 应被拒绝`);
  }
  assert.equal(process.env.PATH, beforePath);
  assert.equal(process.env.NODE_OPTIONS, beforeNode);
  assert.equal(process.env.LD_PRELOAD, undefined);
  assert.equal(process.env.BASH_ENV, undefined);
  assert.equal(env.isBlockedEnvName("node_options"), true, "大小写不敏感");
  assert.equal(env.isBlockedEnvName("OPENAI_API_KEY"), false);
});

let failed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (err) {
    failed++;
    console.error(`not ok - ${name}`);
    console.error(err);
  }
}
if (failed) process.exit(1);
