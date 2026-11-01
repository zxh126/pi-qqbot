/**
 * 接口报错 → 中文回执 → 凭据接手的回归测试（不联网、不连 QQ 网关、不写真实 auth.json）。
 *
 * 覆盖：
 *   1. 402 欠费：回执带「当前模型」与三条恢复路径，并记下 billing 上下文；
 *   2. 401 key 失效：同样走「可恢复」分支（文案不同）；
 *   3. 有正文的错误 / 用户取消 / 正常结束 → 不发多余消息，billing 状态正确；
 *   4. 裸 key 只在欠费上下文里认，带 `key ` 前缀的总认。
 *
 * 运行：node test/error-notice.test.mjs
 */
import assert from "node:assert/strict";

const { createJiti } = await import("jiti");
const jiti = createJiti(import.meta.url, { interopDefault: true });
const mod = await jiti.import("../index.ts");
const billing = await jiti.import("../billing.ts");

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

/** 造一个假 ExtensionAPI：只收集事件处理器，其余方法一律 no-op */
function makeFakePi() {
	const handlers = new Map();
	const pi = new Proxy(
		{},
		{
			get(_t, prop) {
				if (prop === "on") {
					return (event, handler) => {
						handlers.set(event, handler);
						return () => handlers.delete(event);
					};
				}
				if (prop === "getAllTools") return () => [];
				if (prop === "registerCommand" || prop === "registerTool") return () => {};
				return () => {};
			},
		},
	);
	return { pi, handlers };
}

/** 起一份状态，把 sendC2C 换成收集器 */
function makeState() {
	const state = mod.createInitialState();
	const sent = [];
	state.api = { sendC2C: async (openid, text) => sent.push({ openid, text }) };
	state.cfg = { approve: { tools: [] }, remote: {}, progress: { intervalMs: 0 } };
	return { state, sent };
}

const ERROR_402 =
	'402: {"message":"Insufficient Balance (request_id: 5cbe8d50-c04c-436f-9be8-efe551367cfe)","type":"insufficient_balance_error","param":null,"code":"invalid_request_error"}';
const ERROR_401 = '401: {"message":"Authentication Fails, Your api key: ****0000 is invalid","type":"authentication_error"}';

const assistantError = (errorMessage, provider = "deepseek", model = "deepseek-flash") => ({
	message: { role: "assistant", provider, model, stopReason: "error", errorMessage, content: [], usage: {} },
});

test("402 欠费 → 回执含当前模型 + 三条恢复路径，并记下 billing 上下文", async () => {
	const { pi, handlers } = makeFakePi();
	const { state, sent } = makeState();
	mod.default(pi, { state, disableGateway: true });

	state.currentOpenid = "u1";
	state.busy = true;
	await handlers.get("agent_start")({ type: "agent_start" }, { abort() {}, model: { provider: "deepseek", id: "deepseek-flash", baseUrl: "https://api.deepseek.com" } });
	await handlers.get("message_end")(assistantError(ERROR_402));
	await handlers.get("agent_settled")({ type: "agent_settled", aborted: false });

	assert.equal(sent.length, 1, "应当恰好发一条错误提示");
	const text = sent[0].text;
	assert.match(text, /余额\/额度不足/, `要说明是欠费：${text}`);
	assert.match(text, /当前模型：deepseek\/deepseek-flash/, `要写明当前模型：${text}`);
	assert.match(text, /服务端原文：402/, "要带上服务端原文");
	assert.match(text, /只发 key/, "要给出发 key 的恢复方式");
	assert.match(text, /https:\/\/api\.xxx\.com\/v1 <你的 key>/, "要给出发 endpoint 的恢复方式");
	assert.match(text, /\/model/, "要给出先换现成模型的兜底");

	assert.deepEqual(state.billing, {
		kind: "billing",
		provider: "deepseek",
		modelId: "deepseek-flash",
		at: state.billing.at,
	});
	assert.equal(state.lastError, null, "发完要清掉，避免串到下一轮");
	assert.deepEqual(state.lastModel, { provider: "deepseek", modelId: "deepseek-flash", baseUrl: "https://api.deepseek.com" });
});

test("401 凭据失效 → 走可恢复分支，文案是「凭据不可用」", async () => {
	const { pi, handlers } = makeFakePi();
	const { state, sent } = makeState();
	mod.default(pi, { state, disableGateway: true });

	state.currentOpenid = "u1";
	state.busy = true;
	await handlers.get("agent_start")({ type: "agent_start" }, { abort() {} });
	await handlers.get("message_end")(assistantError(ERROR_401, "kimi", "kimi-k2"));
	await handlers.get("agent_settled")({ type: "agent_settled", aborted: false });

	assert.match(sent[0].text, /凭据不可用/);
	assert.match(sent[0].text, /kimi\/kimi-k2/);
	assert.equal(state.billing.kind, "auth");
	assert.equal(state.billing.provider, "kimi");
});

test("非欠费类报错（500）→ 只报错，不进入凭据接手模式", async () => {
	const { pi, handlers } = makeFakePi();
	const { state, sent } = makeState();
	mod.default(pi, { state, disableGateway: true });

	state.currentOpenid = "u1";
	state.busy = true;
	await handlers.get("agent_start")({ type: "agent_start" }, { abort() {} });
	await handlers.get("message_end")(assistantError('500: {"message":"internal error"}'));
	await handlers.get("agent_settled")({ type: "agent_settled", aborted: false });

	assert.equal(sent.length, 1);
	assert.match(sent[0].text, /模型接口报错（接口报错）/);
	assert.equal(state.billing, null, "500 不该开凭据接手");
});

test("接口报错但已有正文 → 只发正文，不开 billing", async () => {
	const { pi, handlers } = makeFakePi();
	const { state, sent } = makeState();
	mod.default(pi, { state, disableGateway: true });

	state.currentOpenid = "u1";
	state.busy = true;
	await handlers.get("agent_start")({ type: "agent_start" }, { abort() {} });
	state.replyBuffer.append("半截答案");
	await handlers.get("message_end")(assistantError(ERROR_402));
	await handlers.get("agent_settled")({ type: "agent_settled", aborted: false });

	assert.equal(sent.length, 1);
	assert.ok(!sent[0].text.includes("余额/额度不足"), "有正文时不追加错误提示");
	assert.ok(sent[0].text.includes("半截答案"));
});

test("用户取消的 run → 不发错误提示", async () => {
	const { pi, handlers } = makeFakePi();
	const { state, sent } = makeState();
	mod.default(pi, { state, disableGateway: true });

	state.currentOpenid = "u1";
	state.busy = true;
	await handlers.get("agent_start")({ type: "agent_start" }, { abort() {} });
	await handlers.get("message_end")(assistantError(ERROR_402));
	state.cancelled = true;
	await handlers.get("agent_settled")({ type: "agent_settled", aborted: true });

	assert.equal(sent.length, 0, "取消后不该再发任何东西");
});

test("下一轮跑通 → billing 状态作废（避免把正文误当 key）", async () => {
	const { pi, handlers } = makeFakePi();
	const { state } = makeState();
	mod.default(pi, { state, disableGateway: true });

	state.currentOpenid = "u1";
	state.busy = true;
	await handlers.get("agent_start")({ type: "agent_start" }, { abort() {} });
	await handlers.get("message_end")(assistantError(ERROR_402));
	await handlers.get("agent_settled")({ type: "agent_settled", aborted: false });
	assert.equal(state.billing.kind, "billing");

	state.busy = true;
	await handlers.get("agent_start")({ type: "agent_start" }, { abort() {} });
	state.replyBuffer.append("好了");
	await handlers.get("message_end")({ message: { role: "assistant", stopReason: "stop", content: [], usage: {} } });
	await handlers.get("agent_settled")({ type: "agent_settled", aborted: false });
	assert.equal(state.billing, null);
});

test("凭据识别闸门：裸 key 只在欠费时认，显式前缀总认", () => {
	const bare = billing.parseCredentialMessage("sk-abcdef1234567890abcd");
	assert.equal(bare.kind, "key");
	assert.equal(bare.explicit, false);
	assert.equal(mod.shouldAcceptCredential(false, bare), false, "没欠费时裸 key 不该被吞掉");
	assert.equal(mod.shouldAcceptCredential(true, bare), true);

	const explicit = billing.parseCredentialMessage("key sk-abcdef1234567890abcd");
	assert.equal(explicit.kind, "key");
	assert.equal(explicit.explicit, true);
	assert.equal(mod.shouldAcceptCredential(false, explicit), true);

	assert.equal(mod.shouldAcceptCredential(true, billing.parseCredentialMessage("帮我看看这个日志")), false);
});

test("凭据类报错要脱敏后才发出去", async () => {
	const { pi, handlers } = makeFakePi();
	const { state, sent } = makeState();
	mod.default(pi, { state, disableGateway: true });

	state.currentOpenid = "u1";
	state.busy = true;
	await handlers.get("agent_start")({ type: "agent_start" }, { abort() {} });
	await handlers.get("message_end")(
		assistantError('401: {"message":"bad key","api_key":"sk-abcdef123456"}'),
	);
	assert.ok(!state.lastError.detail.includes("sk-abcdef123456"), `errorMessage 未脱敏：${state.lastError.detail}`);
	await handlers.get("agent_settled")({ type: "agent_settled", aborted: false });
	assert.ok(!sent[0].text.includes("sk-abcdef123456"));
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

console.log(`\n${tests.length - failed}/${tests.length} passed`);
if (failed > 0) process.exit(1);
