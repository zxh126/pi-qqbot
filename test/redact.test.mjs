/**
 * 敏感信息脱敏测试。
 *
 * 覆盖：redact 规则集（该打码的必须打码、正常内容不能被误伤）+ 四个真实出口
 * （进度摘要 / 审批提示 / 队列预览 / 日志落盘）。
 *
 * 运行：node test/redact.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// homedir 指到临时目录：logger 会写 ~/.pi/agent/pi-qqbot.log
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-qqbot-redact-test-"));
process.env.USERPROFILE = tmpHome;
process.env.HOME = tmpHome;
fs.mkdirSync(path.join(tmpHome, ".pi", "agent"), { recursive: true });

const { createJiti } = await import("jiti");
const jiti = createJiti(import.meta.url, { interopDefault: true });
const mod = await jiti.import("../index.ts");
const { redactSecrets, redactDeep } = await jiti.import("../redact.ts");
const { toolPreview } = await jiti.import("../progress.ts");
const { previewText } = await jiti.import("../queue.ts");
const { log } = await jiti.import("../logger.ts");

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// ---------------------------------------------------------------------------
// 1. 必须打码
// ---------------------------------------------------------------------------
const MUST_REDACT = [
	["Authorization Bearer", 'curl -H "Authorization: Bearer abcdef123456xyz" https://api.x.com', "abcdef123456xyz"],
	["QQ bot token", "curl -H 'Authorization: QQBot ROBOT1.0_abcdefghijklmnop' https://api.bot.qq.com", "ROBOT1.0_abcdefghijklmnop"],
	["OpenAI key", "export OPENAI=sk-proj-abcdefghijklmnop1234", "sk-proj-abcdefghijklmnop1234"],
	["GitHub token", "https://ghp_abcdefghijklmnopqrstuvwxyz0123@github.com/a/b", "ghp_abcdefghijklmnopqrstuvwxyz0123"],
	["npm token", "//registry.npmjs.org/:_authToken=npm_abcdefghijklmnopqrstuvwxyz0123456789", "npm_abcdefghijklmnopqrstuvwxyz0123456789"],
	["URL userinfo", "git clone https://user:pass1234@git.example.com/repo.git", "pass1234"],
	["query token", "https://x.com/cb?access_token=abc123def456&state=1", "abc123def456"],
	["JSON secret", '{"api_key": "abcd1234efgh", "name": "ok"}', "abcd1234efgh"],
	["CLI flag", "tool --api-key abcd1234efgh --verbose", "abcd1234efgh"],
	["key=value", "password=abc123def", "abc123def"],
	["appSecret", "appSecret: xra7UecMtDKRO9h3", "xra7UecMtDKRO9h3"],
	["中文键名", "我的密码：123456789", "123456789"],
	["AWS key id", "aws AKIAIOSFODNN7EXAMPLE used", "AKIAIOSFODNN7EXAMPLE"],
	["JWT", "token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.abcdefghijkl", "eyJhbGciOiJIUzI1NiJ9"],
	["PEM", "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234\n-----END RSA PRIVATE KEY-----", "MIIEowIBAAKCAQEA1234"],
	["高熵串", "blob AO1uFJZ4Rk2mXy8QpLw3Tn7Vb5Hd9Ks1Ef6Gj0Co4Ta2Wq8Yr5Um3Np7Ah1Bl9 end", "AO1uFJZ4Rk2mXy8QpLw3Tn7Vb5Hd9Ks1Ef6Gj0Co4Ta2Wq8Yr5Um3Np7Ah1Bl9"],
];
for (const [label, input, secret] of MUST_REDACT) {
	test(`打码：${label}`, () => {
		const out = redactSecrets(input);
		assert.ok(!out.includes(secret), `原文未被打码: ${out}`);
	});
}

// ---------------------------------------------------------------------------
// 2. 不能误伤
// ---------------------------------------------------------------------------
const MUST_KEEP = [
	"npm test",
	"D:\\Tools\\a.ts",
	'git commit -m "fix(usage): 轮询等待"',
	"018f3c2a4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f90",
	"550e8400-e29b-41d4-a716-446655440000",
	"进度：第 3 轮 · 工具 2 次",
	"https://example.com/api?page=1&size=20",
	"Authorization 这个头我已经删了",
];
for (const input of MUST_KEEP) {
	test(`保留：${input.slice(0, 32)}`, () => {
		assert.equal(redactSecrets(input), input);
	});
}

test("幂等：已脱敏文本再跑一次不变", () => {
	const once = redactSecrets("password=abc123def");
	assert.equal(redactSecrets(once), once);
});

test("redactDeep：敏感键名与值里的凭据都处理", () => {
	const deep = redactDeep({
		env: { GITHUB_TOKEN: "ghp_abcdefghijklmnopqrstuvwxyz0123" },
		note: "password=abc123def",
		nested: [{ Authorization: "Bearer abcdef123456" }],
	});
	assert.deepEqual(deep.env, { GITHUB_TOKEN: "***" });
	assert.equal(deep.note, "password=***");
	assert.equal(deep.nested[0].Authorization, "***");
});

// ---------------------------------------------------------------------------
// 3. 出口：进度摘要 / 队列预览
// ---------------------------------------------------------------------------
const SECRET_CMD = 'curl -H "Authorization: Bearer abcdef123456xyz" https://api.x.com?access_token=zzz111222333';

test("出口·进度摘要：工具参数里的凭据被打码", () => {
	const preview = toolPreview("bash", { command: SECRET_CMD });
	assert.ok(!preview.includes("abcdef123456xyz"));
	assert.ok(!preview.includes("zzz111222333"));
});

test("出口·队列预览：回显文本里的凭据被打码", () => {
	const preview = previewText(`帮我 ${SECRET_CMD} 看看`);
	assert.ok(!preview.includes("abcdef123456xyz"));
	assert.ok(!preview.includes("zzz111222333"));
});

// ---------------------------------------------------------------------------
// 4. 出口：审批提示（发到 QQ 的文本）
// ---------------------------------------------------------------------------
test("出口·审批提示：发给 QQ 的摘要不含凭据", async () => {
	const handlers = new Map();
	const sent = [];
	const api = { sendC2C: async (openid, text) => sent.push({ openid, text }) };
	const fakePi = {
		registerCommand() {},
		registerTool() {},
		appendEntry() {},
		getAllTools: () => [{ name: "bash", annotations: {} }],
		getCommands: () => [],
		sendUserMessage: () => {},
		on(name, handler) {
			if (!handlers.has(name)) handlers.set(name, []);
			handlers.get(name).push(handler);
			return () => {};
		},
	};
	const state = mod.createInitialState();
	state.cfg = {
		allowlist: [],
		approve: { tools: ["bash"], remember: false },
		commands: { passthrough: true, allowReload: false, allowQuit: false, allowSession: true },
		queue: { max: 10, ack: true },
		progress: { enabled: false, intervalMs: 15000 },
	};
	state.api = api;
	state.currentOpenid = "u1";
	mod.default(fakePi, { state });

	const pending = handlers.get("tool_call")[0]({ toolName: "bash", input: { command: SECRET_CMD } });
	await new Promise((r) => setTimeout(r, 60));
	const text = sent.at(-1)?.text ?? "";
	assert.match(text, /\[审批 #\d+\]/, "应发出审批提示");
	assert.ok(!text.includes("abcdef123456xyz"), `审批提示泄露了 token: ${text}`);
	assert.ok(!text.includes("zzz111222333"), `审批提示泄露了 access_token: ${text}`);
	state.approver.confirm(1, "block");
	await pending;
});

test("JSON 引号形式（含 Bearer 前缀）也完整打码，且幂等", () => {
	for (const [input, secret] of [
		['{"Authorization": "Bearer abc123def456"}', "abc123def456"],
		['{"headers":{"authorization":"Bearer 1234567890"}}', "1234567890"],
		['{"apiKey": "Bearer shortkey"}', "shortkey"],
	]) {
		const out = redactSecrets(input);
		assert.ok(!out.includes(secret), `泄露了 ${secret}: ${out}`);
		assert.equal(redactSecrets(out), out, `不幂等: ${out}`);
	}
});

test("redactDeep：超过深度仍脱敏、共享引用不误判成循环引用", () => {
	let nested = { note: "password=deepsecret123" };
	for (let i = 0; i < 8; i += 1) nested = { next: nested };
	const deepOut = JSON.stringify(redactDeep(nested));
	assert.ok(!deepOut.includes("deepsecret123"), `深层嵌套泄露: ${deepOut}`);

	const shared = { note: "token=sharedsecret123" };
	const dag = redactDeep({ x: shared, y: shared });
	assert.ok(!JSON.stringify(dag).includes("sharedsecret123"));
	assert.notEqual(dag.y, "[Circular]");
	assert.equal(dag.y.note, dag.x.note);
});

// ---------------------------------------------------------------------------
// 5. 出口：日志落盘
// ---------------------------------------------------------------------------
test("出口·日志：落盘内容被打码", () => {
	const marker = `[redact-test] ${Date.now()}`;
	log(`${marker} ${SECRET_CMD} password=abc123def sk-proj-abcdefghijklmnop1234`);
	const file = path.join(tmpHome, ".pi", "agent", "pi-qqbot.log");
	const all = fs.readFileSync(file, "utf8");
	const start = all.lastIndexOf(marker);
	assert.ok(start >= 0, "日志应写入");
	const line = all.slice(start);
	assert.ok(!line.includes("abcdef123456xyz"), `日志泄露 Bearer: ${line}`);
	assert.ok(!line.includes("zzz111222333"), `日志泄露 access_token: ${line}`);
	assert.ok(!line.includes("abc123def"), `日志泄露 password: ${line}`);
	assert.ok(!line.includes("sk-proj-abcdefghijklmnop1234"), `日志泄露 sk-: ${line}`);
});

test("取消宽限期（currentOpenid 已清空）仍按 QQ run 走审批；通道不可用则 fail closed", async () => {
	const handlers = new Map();
	const fakePi = {
		on(name, handler) {
			if (!handlers.has(name)) handlers.set(name, []);
			handlers.get(name).push(handler);
			return () => {};
		},
		registerCommand() {},
		registerTool() {},
		sendUserMessage: async () => {},
		getAllTools: () => [],
	};
	const state = mod.createInitialState();
	state.cfg = {
		allowlist: [],
		approve: { tools: ["bash"], remember: false },
		commands: { passthrough: true, allowReload: false, allowQuit: false, allowSession: true },
		queue: { max: 10, ack: true },
		progress: { enabled: false, intervalMs: 15000 },
	};
	state.api = null; // 审批通道不可用（未接入/失锁）
	state.currentOpenid = null; // /cancel 后已清空
	state.runOpenid = "u1"; // 但 run 还在收尾
	mod.default(fakePi, { state });

	const result = await handlers.get("tool_call")[0]({ toolName: "bash", input: { command: "rm -rf /" } });
	assert.equal(result?.block, true, "QQ run 中通道不可用必须拒绝而不是静默放行");
	assert.match(String(result?.reason ?? ""), /审批/);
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
