/**
 * billing.ts（欠费识别 / 凭据接手）的纯逻辑测试：不联网、不碰真实 ~/.pi/agent。
 *
 * 运行：node test/billing.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { createJiti } = await import("jiti");
const jiti = createJiti(import.meta.url, { interopDefault: true });
const m = await jiti.import("../billing.ts");

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const ERROR_402 =
	'402: {"message":"Insufficient Balance (request_id: 5cbe8d50)","type":"insufficient_balance_error","param":null,"code":"invalid_request_error"}';

// ---------------------------------------------------------------------------
// 分类与文案
// ---------------------------------------------------------------------------

test("402 欠费 / 401 失效 / 429 限流 / 其它 各自归对类", () => {
	assert.equal(m.classifyProviderError(ERROR_402), "billing");
	assert.equal(m.classifyProviderError('429: {"message":"exceeded your current quota"}'), "billing");
	assert.equal(m.classifyProviderError('402: "Payment Required"'), "billing");
	assert.equal(m.classifyProviderError("账户余额不足，请充值"), "billing");
	assert.equal(m.classifyProviderError('401: {"message":"Authentication Fails"}'), "auth");
	assert.equal(m.classifyProviderError('401: {"error":{"type":"invalid_api_key"}}'), "auth");
	assert.equal(m.classifyProviderError("429: rate limit exceeded"), "rate");
	assert.equal(m.classifyProviderError('500: {"message":"internal error"}'), "other");
	assert.equal(m.classifyProviderError(""), "other");
});

test("1301/权限类：套餐未开放该模型 → 归为 permission 并可恢复", () => {
	assert.equal(m.classifyProviderError('1311: {"error":{"code":"1311","message":"当前订阅套餐暂未开放GLM-5.2-Highspeed权限"}}'), "permission");
	assert.equal(m.classifyProviderError("permission denied for model x"), "permission");
	const text = m.billingNotice({ kind: "permission", model: "glm/glm-5.2-highspeed", detail: "1311: 未开放权限" });
	assert.match(text, /不可用/);
	assert.match(text, /glm\/glm-5\.2-highspeed/);
	assert.match(text, /\/model/);
});

test("文案：欠费/失效都带当前模型 + 三条恢复路径，不出现明文 key", () => {
	const billing = m.billingNotice({ kind: "billing", model: "deepseek/deepseek-flash", detail: ERROR_402 });
	assert.match(billing, /余额\/额度不足/);
	assert.match(billing, /当前模型：deepseek\/deepseek-flash/);
	assert.match(billing, /服务端原文：402/);
	assert.match(billing, /只发 key/);
	assert.match(billing, /任意前缀都行/, "文案不能暗示只有 sk- 开头才是 key");
	assert.match(billing, /<你的 key>/);
	assert.match(billing, /\/model provider\/id/);

	const auth = m.billingNotice({ kind: "auth", model: "kimi/kimi-k2", detail: "401: bad key" });
	assert.match(auth, /凭据不可用/);
	assert.match(auth, /kimi\/kimi-k2/);

	const other = m.errorNotice({ kind: "other", model: "x/y", detail: "500: boom" });
	assert.match(other, /模型接口报错（接口报错）/);
	assert.match(other, /x\/y/);
});

test("模型选择回执：列出编号、说明有效期与兜底", () => {
	const models = [m.providerModelConfig("m-a", { contextWindow: 1_000_000 }), m.providerModelConfig("m-b")];
	const text = m.formatModelPicker("qq-api-example-com", "https://api.example.com/v1/", models);
	assert.match(text, /qq-api-example-com/);
	assert.match(text, /https:\/\/api\.example\.com\/v1/);
	assert.match(text, /1\. m-a（1M 上下文）/);
	assert.match(text, /2\. m-b/);
	assert.match(text, /回复编号/);
	assert.match(text, /取消/);
	assert.match(text, /保守默认值/, "没借到元数据时要说清楚是默认值");
});

// ---------------------------------------------------------------------------
// 从内置目录借元数据（另一个 pi 的实践：/models 只给 id，参数靠 pi 自带 catalog）
// ---------------------------------------------------------------------------

const CATALOG = [
	{
		id: "glm-5.3",
		provider: "zai",
		api: "openai-completions",
		baseUrl: "https://api.z.ai/api/paas/v4",
		contextWindow: 1_000_000,
		maxTokens: 131072,
		reasoning: true,
		input: ["text"],
		thinkingLevelMap: { minimal: null, high: "high", max: "max" },
		compat: { thinkingFormat: "zai", supportsReasoningEffort: true },
		cost: { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 },
	},
	{
		id: "glm-5.3",
		provider: "other-proxy",
		api: "anthropic-messages",
		baseUrl: "https://other.example.com/v1",
		contextWindow: 200_000,
		maxTokens: 8_192,
	},
	{
		id: "glm-4.6v",
		provider: "zai-coding-cn",
		api: "openai-completions",
		baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
		contextWindow: 131_072,
		maxTokens: 32_768,
		reasoning: true,
		input: ["text", "image"],
		inputLimits: { images: { resize: { maxWidth: 2000 } } },
	},
];

test("borrowModelMeta：同 id 优先 OpenAI 兼容/同厂商，带上下文窗与 compat", () => {
	const meta = m.borrowModelMeta("glm-5.3", CATALOG, "https://open.bigmodel.cn/api/paas/v4");
	assert.equal(meta.contextWindow, 1_000_000, "应选 zai 那份（openai-completions），不是代理那份");
	assert.equal(meta.maxTokens, 131072);
	assert.equal(meta.reasoning, true);
	assert.deepEqual(meta.input, ["text"]);
	assert.equal(meta.compat.thinkingFormat, "zai");
	assert.deepEqual(meta.thinkingLevelMap, { minimal: null, high: "high", max: "max" });
});

test("borrowModelMeta：host 同族优先", () => {
	const meta = m.borrowModelMeta("glm-4.6v", CATALOG, "https://open.bigmodel.cn/api/paas/v4");
	assert.equal(meta.contextWindow, 131_072);
	assert.deepEqual(meta.input, ["text", "image"]);
	assert.ok(meta.inputLimits, "inputLimits 也应一并借过来");
});

test("borrowModelMeta：目录里没有同 id 就返回 null（用保守默认）", () => {
	assert.equal(m.borrowModelMeta("unknown-model", CATALOG, "https://x.example/v1"), null);
	assert.equal(m.borrowModelMeta("glm-5.3", [], "https://x.example/v1"), null);
});

test("providerModelConfig：借到就用借的，没借到用保守默认", () => {
	const borrowed = m.providerModelConfig("glm-5.3", m.borrowModelMeta("glm-5.3", CATALOG));
	assert.equal(borrowed.contextWindow, 1_000_000);
	assert.equal(borrowed.maxTokens, 131072);
	assert.equal(borrowed.compat.thinkingFormat, "zai");

	const fallback = m.providerModelConfig("mystery");
	assert.equal(fallback.contextWindow, 128_000);
	assert.equal(fallback.maxTokens, 16_384);
	assert.equal(fallback.reasoning, false);
	assert.deepEqual(fallback.input, ["text"]);
});

test("filterChatModelIds：过滤 embedding/rerank/语音/生图", () => {
	assert.deepEqual(
		m.filterChatModelIds(["glm-5.3", "embedding-3", "rerank-v1", "cogview-4", "whisper-1", "glm-4.6v"]),
		["glm-5.3", "glm-4.6v"],
	);
});

test("modelLabel：1M / 128K 都按人能读的方式显示", () => {
	assert.equal(m.modelLabel("a", { contextWindow: 1_000_000 }), "a（1M 上下文）");
	assert.equal(m.modelLabel("a", { contextWindow: 131_072 }), "a（131K 上下文）");
	assert.equal(m.modelLabel("a"), "a");
});

// ---------------------------------------------------------------------------
// 消息解析
// ---------------------------------------------------------------------------

test("裸 key / key 前缀 / endpoint+key / endpoint+key+models 都能认出来", () => {
	const bare = m.parseCredentialMessage("  sk-abcdef0123456789abcd  ");
	assert.deepEqual({ kind: bare.kind, key: bare.key, explicit: bare.explicit }, {
		kind: "key",
		key: "sk-abcdef0123456789abcd",
		explicit: false,
	});

	const prefixed = m.parseCredentialMessage("key: sk-abcdef0123456789abcd");
	assert.equal(prefixed.kind, "key");
	assert.equal(prefixed.key, "sk-abcdef0123456789abcd");
	assert.equal(prefixed.explicit, true);

	const endpoint = m.parseCredentialMessage("https://api.example.com/v1 sk-abcdef0123456789abcd");
	assert.equal(endpoint.kind, "endpoint");
	assert.equal(endpoint.baseUrl, "https://api.example.com/v1");
	assert.equal(endpoint.key, "sk-abcdef0123456789abcd");
	assert.deepEqual(endpoint.models, []);
	assert.equal(endpoint.explicit, false);

	const withModels = m.parseCredentialMessage("endpoint https://api.example.com/v1 sk-abc0123456789xyz models gpt-4o-mini, qwen-max");
	assert.equal(withModels.kind, "endpoint");
	assert.equal(withModels.explicit, true);
	assert.deepEqual(withModels.models, ["gpt-4o-mini", "qwen-max"]);
});

test("普通正文不会被误认成凭据", () => {
	for (const text of [
		"帮我看看这个日志",
		"https://example.com",
		"sk-abc",
		"这个 key 是不是过期了 sk-abcdef0123456789abcd",
		"1",
		"/model",
		"",
	]) {
		assert.equal(m.parseCredentialMessage(text), null, `不该识别：${text}`);
	}
});

test("looksLikeSecret 不假设任何前缀：sk/ark/AIza/十六进制/base64/占位串都能认", () => {
	// 各类真实 key 形态（均不要求 sk- 开头）
	for (const key of [
		"sk-abcdef0123456789abcd",
		"ark-a104a68e-74f9-4b4a-8b04-b8f4877a2486-c9494",
		"AIzaSyD1234567890abcdefghijklmnopqrs",
		"0123456789abcdef0123456789abcdef",
		"044c8d4e8fdc49b0ac1cb2a572233490.908gbHtwQ2EXqYls",
		"AbCd+Ef/Gh1234==",
	]) {
		assert.equal(m.looksLikeSecret(key), true, `应认出来：${key}`);
	}

	// 非 ASCII / 带空白 / 短于 4 的不算
	assert.equal(m.looksLikeSecret("帮我看看这个日志"), false);
	assert.equal(m.looksLikeSecret("sk-abc def012345678"), false);
	assert.equal(m.looksLikeSecret(""), false);
	assert.equal(m.looksLikeSecret("abc"), false);
	assert.equal(m.looksLikeSecret("https://api.x.com/v1"), false, "URL 不是 key");
});

test("looksLikeSecret：显式前缀宽松（ollama 也认），裸串收紧（不吞正常正文与路径）", () => {
	// 显式 `key …`：只要是一串可打印字符就认
	assert.equal(m.looksLikeSecret("ollama", { bare: false }), true);
	assert.equal(m.looksLikeSecret("lmstudio-local", { bare: false }), true);

	// 裸串：太短、纯小写单词、带路径的都不认
	assert.equal(m.looksLikeSecret("ollama", { bare: true }), false, "裸的 6 位单词太容易撞车");
	assert.equal(m.looksLikeSecret("abcdefghijklmnop", { bare: true }), false, "纯小写单词不算 key");
	assert.equal(m.looksLikeSecret("configuresomething", { bare: true }), false);
	assert.equal(m.looksLikeSecret("docs/setup-guide", { bare: true }), false, "带路径的不算");

	// 裸串：有数字/大写/分隔符就认
	assert.equal(m.looksLikeSecret("0123456789abcdef", { bare: true }), true);
	assert.equal(m.looksLikeSecret("AIzaSyD1234567890abcdefghijklmnopqrs", { bare: true }), true);
});

test("stripWrapping：手机输入法带的引号/反引号/尖括号/中文引号都能剥掉", () => {
	for (const wrapped of ['"k-123456789abcd"', "'k-123456789abcd'", "`k-123456789abcd`", "“k-123456789abcd”", "<k-123456789abcd>", "【k-123456789abcd】"]) {
		assert.equal(m.stripWrapping(wrapped), "k-123456789abcd", `剥不掉：${wrapped}`);
	}
	assert.equal(m.stripWrapping("  k-123456789abcd  "), "k-123456789abcd");
	assert.equal(m.stripWrapping("abc"), "abc");
});

test("parseCredentialMessage：带引号的 key、非 sk 前缀的 key 都能识别", () => {
	const quoted = m.parseCredentialMessage('"0123456789abcdef"');
	assert.equal(quoted.kind, "key");
	assert.equal(quoted.key, "0123456789abcdef", "引号不应进 key");

	const glm = m.parseCredentialMessage("044c8d4e8fdc49b0ac1cb2a572233490.908gbHtwQ2EXqYls");
	assert.equal(glm.kind, "key");

	const explicitLocal = m.parseCredentialMessage("key ollama");
	assert.equal(explicitLocal.kind, "key");
	assert.equal(explicitLocal.key, "ollama", "本地服务的占位 key 也该认");

	const endpointWithShortKey = m.parseCredentialMessage("http://localhost:11434/v1 ollama");
	assert.equal(endpointWithShortKey.kind, "endpoint");
	assert.equal(endpointWithShortKey.key, "ollama", "跟在 URL 后面的 key 不按裸串收紧");
});

test("maskSecret 只留头尾", () => {
	const masked = m.maskSecret("sk-abcdef0123456789abcd");
	assert.ok(!masked.includes("abcdef0123456789"), `不该泄露中段：${masked}`);
	assert.match(masked, /^sk-ab…/);
	assert.equal(m.maskSecret("short"), "sh***");
});

// ---------------------------------------------------------------------------
// endpoint 探测
// ---------------------------------------------------------------------------

const jsonResponse = (status, body) => ({
	status,
	ok: status >= 200 && status < 300,
	json: async () => body,
});

test("normalizeBaseUrl / extractModelIds", () => {
	assert.equal(m.normalizeBaseUrl("https://api.x.com/v1/"), "https://api.x.com/v1");
	assert.equal(m.normalizeBaseUrl("https://api.x.com/v1/chat/completions"), "https://api.x.com/v1");
	assert.deepEqual(m.extractModelIds({ data: [{ id: "b" }, { id: "a" }, { id: "a" }] }), ["a", "b"]);
	assert.deepEqual(m.extractModelIds({ models: ["x", "y"] }), ["x", "y"]);
	assert.deepEqual(m.extractModelIds({}), []);
});

test("探测成功：拿到模型列表", async () => {
	const calls = [];
	const fakeFetch = async (url) => {
		calls.push(url);
		return jsonResponse(200, { data: [{ id: "m-1" }, { id: "m-2" }] });
	};
	const result = await m.probeEndpoint("https://api.x.com/v1", "sk-test", fakeFetch);
	assert.equal(result.ok, true);
	assert.deepEqual(result.ids, ["m-1", "m-2"]);
	assert.deepEqual(calls, ["https://api.x.com/v1/models"]);
});

test("baseUrl 不带版本号时回退试 /v1", async () => {
	const calls = [];
	const fakeFetch = async (url) => {
		calls.push(url);
		if (url.endsWith("/v1/models")) return jsonResponse(200, { data: [{ id: "m-1" }] });
		return jsonResponse(404, {});
	};
	const result = await m.probeEndpoint("https://api.x.com", "sk-test", fakeFetch);
	assert.equal(result.ok, true);
	assert.deepEqual(calls, ["https://api.x.com/models", "https://api.x.com/v1/models"]);
});

test("401 立刻判定 key 无效，不再继续试", async () => {
	const calls = [];
	const fakeFetch = async (url) => {
		calls.push(url);
		return jsonResponse(401, { message: "bad key" });
	};
	const result = await m.probeEndpoint("https://api.x.com", "sk-bad", fakeFetch);
	assert.equal(result.ok, false);
	assert.match(result.error, /key 无效/);
	assert.equal(calls.length, 1);
});

test("网络异常：返回结构化错误而不是抛异常", async () => {
	const fakeFetch = async () => {
		throw new Error("ECONNREFUSED");
	};
	const result = await m.probeEndpoint("https://api.x.com/v1", "sk-test", fakeFetch);
	assert.equal(result.ok, false);
	assert.match(result.error, /ECONNREFUSED/);
});

test("providerIdForEndpoint：按 host 生成、撞名加序号", () => {
	assert.equal(m.providerIdForEndpoint("https://api.example.com/v1"), "qq-api-example-com");
	assert.equal(m.providerIdForEndpoint("https://api.example.com/v1", ["qq-api-example-com"]), "qq-api-example-com-2");
	assert.match(m.providerIdForEndpoint("不是URL"), /^qq-/);
});

// ---------------------------------------------------------------------------
// 落盘（临时 PI_CODING_AGENT_DIR，不碰真实配置）
// ---------------------------------------------------------------------------

test("updateProviderKey 写 auth.json：保留其它 provider 与字段", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-qqbot-auth-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		fs.writeFileSync(path.join(dir, "auth.json"), JSON.stringify({ kimi: { type: "api_key", key: "old-1" } }, null, 2));
		const result = await m.updateProviderKey("kimi", "new-key-123456");
		assert.equal(result.ok, true);
		const data = JSON.parse(fs.readFileSync(path.join(dir, "auth.json"), "utf8"));
		assert.deepEqual(data.kimi, { type: "api_key", key: "new-key-123456" });
	} finally {
		process.env.PI_CODING_AGENT_DIR = previous;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("upsertEndpointProvider 写 models.json：新增 provider 且不动别人", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-qqbot-models-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		fs.writeFileSync(
			path.join(dir, "models.json"),
			JSON.stringify({ providers: { existing: { baseUrl: "https://keep.me/v1", api: "openai-completions" } } }, null, 2),
		);
		const result = await m.upsertEndpointProvider({
			providerId: "qq-api-example-com",
			baseUrl: "https://api.example.com/v1/",
			apiKey: "sk-eff0123456789abcd",
			models: [m.providerModelConfig("m-1"), m.providerModelConfig("m-2", { contextWindow: 1_000_000, maxTokens: 131_072 })],
		});
		assert.equal(result.ok, true);
		const data = JSON.parse(fs.readFileSync(path.join(dir, "models.json"), "utf8"));
		assert.equal(data.providers.existing.baseUrl, "https://keep.me/v1");
		assert.equal(data.providers["qq-api-example-com"].baseUrl, "https://api.example.com/v1");
		assert.equal(data.providers["qq-api-example-com"].api, "openai-completions");
		const entries = data.providers["qq-api-example-com"].models;
		assert.deepEqual(entries.map((entry) => entry.id), ["m-1", "m-2"]);
		assert.equal(entries[0].contextWindow, 128_000, "没借到元数据的写保守默认值");
		assert.equal(entries[1].contextWindow, 1_000_000, "借到的元数据要落盘");
		assert.deepEqual(m.existingProviderIds(), ["existing", "qq-api-example-com"]);
	} finally {
		process.env.PI_CODING_AGENT_DIR = previous;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("文件不存在时也能建（auth.json 从 {} 起）", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-qqbot-empty-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		const result = await m.updateProviderKey("glm", "sk-fresh0123456789ab");
		assert.equal(result.ok, true);
		const data = JSON.parse(fs.readFileSync(path.join(dir, "auth.json"), "utf8"));
		assert.deepEqual(data.glm, { type: "api_key", key: "sk-fresh0123456789ab" });
	} finally {
		process.env.PI_CODING_AGENT_DIR = previous;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("looksLikeEndpoint：https 任意，明文 http 只允许本机", () => {
	assert.equal(m.looksLikeEndpoint("https://api.x.com/v1"), true);
	assert.equal(m.looksLikeEndpoint("http://api.x.com/v1"), false, "公网明文 http 会把 key 暴露在路上");
	assert.equal(m.looksLikeEndpoint("http://localhost:11434/v1"), true);
	assert.equal(m.looksLikeEndpoint("http://127.0.0.1:8080/v1"), true);
	assert.equal(m.looksLikeEndpoint("http://evil.example.com/v1"), false);
});

test("损坏的 auth.json：拒绝写入，不抹掉其它 provider", async () => {
	const previous = process.env.PI_CODING_AGENT_DIR;
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qqbot-billing-"));
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		const file = path.join(dir, "auth.json");
		const broken = '{ "glm": { "type": "api_key", "key": "sk-old",' + "\n";
		fs.writeFileSync(file, broken, { encoding: "utf8", mode: 0o600 });
		const result = await m.updateProviderKey("glm", "sk-new0123456789abcd");
		assert.equal(result.ok, false);
		assert.match(String(result.error), /解析失败/);
		assert.equal(fs.readFileSync(file, "utf8"), broken);
	} finally {
		process.env.PI_CODING_AGENT_DIR = previous;
		fs.rmSync(dir, { recursive: true, force: true });
	}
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
