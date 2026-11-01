/**
 * 欠费后「发新 key / 发 endpoint+key」的端到端路径测试（走真实 handleMessage）。
 *
 * 不联网（注入 fetch）、不连 QQ（假 api）、不碰真实 ~/.pi/agent（临时 PI_CODING_AGENT_DIR）。
 *
 * 运行：node test/credential-intake.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "pi-qqbot-intake-"));
process.env.PI_CODING_AGENT_DIR = sandbox;

const { createJiti } = await import("jiti");
const jiti = createJiti(import.meta.url, { interopDefault: true });
const mod = await jiti.import("../index.ts");

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const NEW_KEY = "sk-newkey0123456789abcd";

function makeCfg() {
	return {
		allowlist: [],
		approve: { tools: [], remember: false },
		commands: { passthrough: true, allowReload: false, allowQuit: false, allowSession: true },
		queue: { max: 5, ack: false },
		files: { enabled: false },
		remote: {},
		progress: { intervalMs: 0 },
		attachments: { enabled: false },
	};
}

function makeFakePi() {
	const handlers = new Map();
	const registered = [];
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
				if (prop === "registerCommand" || prop === "registerTool") return () => {};
				if (prop === "registerProvider") return (name, config) => registered.push({ name, config });
				if (prop === "getAllTools") return () => [];
				if (prop === "getCommands") return () => [];
				if (prop === "sendUserMessage") return async () => {};
				return () => {};
			},
		},
	);
	return { pi, handlers, registered };
}

function makeState({ billing = true } = {}) {
	const state = mod.createInitialState();
	const sent = [];
	state.api = { sendC2C: async (openid, text) => sent.push({ openid, text }) };
	state.cfg = makeCfg();
	state.lastModel = { provider: "deepseek", modelId: "deepseek-flash", baseUrl: "https://api.deepseek.com" };
	if (billing) state.billing = { kind: "billing", provider: "deepseek", modelId: "deepseek-flash", at: Date.now() };
	return { state, sent };
}

const msg = (content) => ({ openid: "u1", msgId: "m1", content });

const jsonResponse = (status, body) => ({
	status,
	ok: status >= 200 && status < 300,
	json: async () => body,
});

const readAuth = () => JSON.parse(fs.readFileSync(path.join(sandbox, "auth.json"), "utf8"));
const readModels = () => JSON.parse(fs.readFileSync(path.join(sandbox, "models.json"), "utf8"));
const resetFiles = () => {
	for (const name of ["auth.json", "models.json"]) {
		fs.rmSync(path.join(sandbox, name), { force: true });
	}
};

test("欠费时发裸 key → 写 auth.json 并探测，回执打码", async () => {
	resetFiles();
	const { pi } = makeFakePi();
	const { state, sent } = makeState();
	state.attachmentFetch = async (url) => {
		assert.match(String(url), /\/models$/);
		return jsonResponse(200, { data: [{ id: "deepseek-chat" }] });
	};

	await mod.handleMessage(pi, state, state.api, makeCfg(), msg(NEW_KEY));

	assert.equal(sent.length, 1, "应当只回一条结果");
	assert.match(sent[0].text, /已更新 deepseek 的 key/);
	assert.ok(!sent[0].text.includes(NEW_KEY), "回执不能出现明文 key");
	assert.match(sent[0].text, /探测通过/);
	assert.match(sent[0].text, /当前模型：deepseek\/deepseek-flash/);
	assert.deepEqual(readAuth().deepseek, { type: "api_key", key: NEW_KEY });
	assert.equal(state.billing, null, "更新成功后欠费状态作废");
});

test("没欠费时发裸 key → 不吞掉（不写文件、不回复）", async () => {
	resetFiles();
	const { pi } = makeFakePi();
	const { state, sent } = makeState({ billing: false });

	await mod.handleMessage(pi, state, state.api, makeCfg(), msg(NEW_KEY));

	assert.equal(fs.existsSync(path.join(sandbox, "auth.json")), false, "不该写 auth.json");
	assert.equal(sent.length, 1);
	assert.match(sent[0].text, /收到|正在处理/, "应当当普通对话继续走（只回普通回执）");
	assert.ok(!sent[0].text.includes("key"), "不该出现换 key 的回执");
});

test("显式 `key xxx` 没欠费也认", async () => {
	resetFiles();
	const { pi } = makeFakePi();
	const { state, sent } = makeState({ billing: false });
	state.attachmentFetch = async () => jsonResponse(200, { data: [] });

	await mod.handleMessage(pi, state, state.api, makeCfg(), msg(`key ${NEW_KEY}`));

	assert.equal(sent.length, 1);
	assert.match(sent[0].text, /已更新 deepseek 的 key/);
});

test("发 endpoint + key → 注册 provider、写 models.json、发编号列表", async () => {
	resetFiles();
	const { pi, registered } = makeFakePi();
	const { state, sent } = makeState();
	state.attachmentFetch = async (url) => {
		assert.equal(String(url), "https://api.example.com/v1/models");
		return jsonResponse(200, { data: [{ id: "m-a" }, { id: "m-b" }, { id: "text-embedding-3" }] });
	};

	await mod.handleMessage(pi, state, state.api, makeCfg(), msg(`https://api.example.com/v1 ${NEW_KEY}`));

	const text = sent.at(-1).text;
	assert.match(text, /已接入新服务：qq-api-example-com/);
	assert.match(text, /1\. m-a/);
	assert.match(text, /2\. m-b/);
	assert.ok(!text.includes("text-embedding-3"), "非对话模型不该出现在列表里");

	const written = readModels();
	assert.equal(written.providers["qq-api-example-com"].baseUrl, "https://api.example.com/v1");
	assert.equal(written.providers["qq-api-example-com"].apiKey, NEW_KEY);
	assert.deepEqual(
		written.providers["qq-api-example-com"].models.map((model) => model.id),
		["m-a", "m-b"],
	);

	assert.equal(registered.length, 1, "要通过 registerProvider 让当前进程立刻可用");
	assert.equal(registered[0].name, "qq-api-example-com");
	assert.equal(registered[0].config.models.length, 2);

	assert.equal(state.picker.kind, "model");
	assert.deepEqual(
		state.picker.items.map((item) => item.id),
		["qq-api-example-com/m-a", "qq-api-example-com/m-b"],
	);
	assert.equal(state.picker.openid, "u1", "只有发指令的人能回编号");
});

test("元数据向内置目录看齐：同 id 模型借来 contextWindow/compat，并在标签里显示", async () => {
	resetFiles();
	const { pi, registered } = makeFakePi();
	const { state, sent } = makeState();
	// 模拟 pi 内置 catalog：glm-5.3 在 zai 下已带完整元数据
	state.registryCtx = {
		modelRegistry: {
			getAll: () => [
				{
					id: "glm-5.3",
					provider: "zai",
					api: "openai-completions",
					baseUrl: "https://api.z.ai/api/paas/v4",
					contextWindow: 1_000_000,
					maxTokens: 131_072,
					reasoning: true,
					input: ["text"],
					compat: { thinkingFormat: "zai" },
				},
			],
		},
	};
	state.attachmentFetch = async () => jsonResponse(200, { data: [{ id: "glm-5.3" }, { id: "mystery" }] });

	await mod.handleMessage(pi, state, state.api, makeCfg(), msg(`https://open.bigmodel.cn/api/paas/v4 ${NEW_KEY}`));

	const entries = readModels().providers["qq-open-bigmodel-cn"].models;
	assert.equal(entries[0].contextWindow, 1_000_000, "同 id 模型的上下文窗应被借过来");
	assert.equal(entries[0].maxTokens, 131_072);
	assert.deepEqual(entries[0].compat, { thinkingFormat: "zai" });
	assert.equal(entries[1].contextWindow, 128_000, "借不到的继续用保守默认");

	assert.equal(registered[0].config.models[0].contextWindow, 1_000_000, "registerProvider 也要带上借来的参数");
	assert.match(sent.at(-1).text, /glm-5\.3（1M 上下文）/, "编号列表要显示上下文大小");
	assert.match(sent.at(-1).text, /其中 1 个模型.*内置目录/);
});

test("endpoint 探测 401 → 报错、不写文件、不建 picker", async () => {
	resetFiles();
	const { pi, registered } = makeFakePi();
	const { state, sent } = makeState();
	state.attachmentFetch = async () => jsonResponse(401, { message: "bad key" });

	await mod.handleMessage(pi, state, state.api, makeCfg(), msg(`https://api.example.com/v1 ${NEW_KEY}`));

	assert.match(sent.at(-1).text, /暂时用不了/);
	assert.match(sent.at(-1).text, /key 无效/);
	assert.equal(fs.existsSync(path.join(sandbox, "models.json")), false);
	assert.equal(registered.length, 0);
	assert.equal(state.picker, null);
});

test("endpoint 拿不到模型列表时，允许带上 models 重发", async () => {
	resetFiles();
	const { pi, registered } = makeFakePi();
	const { state, sent } = makeState();
	state.attachmentFetch = async () => jsonResponse(404, {});

	await mod.handleMessage(
		pi,
		state,
		state.api,
		makeCfg(),
		msg(`endpoint https://api.example.com/v1 ${NEW_KEY} models custom-1,custom-2`),
	);

	assert.match(sent.at(-1).text, /已接入新服务/);
	assert.deepEqual(
		readModels().providers["qq-api-example-com"].models.map((model) => model.id),
		["custom-1", "custom-2"],
	);
	assert.equal(registered.length, 1);
});

test("编号选择（picker kind=model）→ setModel 真的切过去", async () => {
	const slash = await jiti.import("../slash.ts");
	const store = {
		picker: { kind: "model", items: [{ id: "qq-api-example-com/m-a", label: "m-a" }], openid: "u1", createdAt: Date.now() },
		pickerOwner: "u1",
	};
	const setCalls = [];
	const pi = { setModel: async (model) => (setCalls.push(model), true) };
	const ctx = { modelRegistry: { find: (provider, id) => ({ provider, id }) } };
	const replies = [];

	await slash.runBridge("pick", "1", ctx, pi, (text) => replies.push(text), store);

	assert.deepEqual(setCalls, [{ provider: "qq-api-example-com", id: "m-a" }]);
	assert.match(replies.at(-1), /已切换到 qq-api-example-com\/m-a/);
	assert.equal(store.picker, null, "选完要清掉 picker");
});

test("欠费时发**不以 sk- 开头**的 key（如 glm 的点号 key）也照样生效", async () => {
	resetFiles();
	const { pi } = makeFakePi();
	const { state, sent } = makeState();
	state.attachmentFetch = async () => jsonResponse(200, { data: [] });
	const glmKey = "044c8d4e8fdc49b0ac1cb2a572233490.908gbHtwQ2EXqYls";

	await mod.handleMessage(pi, state, state.api, makeCfg(), msg(glmKey));

	assert.match(sent[0].text, /已更新 deepseek 的 key/);
	assert.ok(!sent[0].text.includes(glmKey), "回执不能出现明文 key");
	assert.deepEqual(readAuth().deepseek, { type: "api_key", key: glmKey });
});

test("带引号的 key 也能直接用（引号不进 auth.json）", async () => {
	resetFiles();
	const { pi } = makeFakePi();
	const { state, sent } = makeState();
	state.attachmentFetch = async () => jsonResponse(200, { data: [] });

	await mod.handleMessage(pi, state, state.api, makeCfg(), msg('"0123456789abcdef"'));

	assert.match(sent[0].text, /已更新 deepseek 的 key/);
	assert.deepEqual(readAuth().deepseek, { type: "api_key", key: "0123456789abcdef" });
});

test("编号选择：模型已不在目录里 → 不静默，提示重新 /model", async () => {
	const slash = await jiti.import("../slash.ts");
	const store = {
		picker: { kind: "model", items: [{ id: "qq-gone/m-x", label: "m-x" }], openid: "u1", createdAt: Date.now() },
		pickerOwner: "u1",
	};
	const replies = [];
	await slash.runBridge("pick", "1", { modelRegistry: { find: () => undefined } }, { setModel: async () => true }, (t) => replies.push(t), store);
	assert.match(replies.at(-1), /已不在目录里/);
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

fs.rmSync(sandbox, { recursive: true, force: true });
console.log(`\n${tests.length - failed}/${tests.length} passed`);
if (failed > 0) process.exit(1);
