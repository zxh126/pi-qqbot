/**
 * `/qq model` 模糊匹配与多候选二次选择测试
 *
 * 运行：node test/model-fuzzy.test.mjs
 */
import assert from "node:assert/strict";

const { createJiti } = await import("jiti");
const jiti = createJiti(import.meta.url, { interopDefault: true });
const slash = await jiti.import("../slash.ts");

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const MODELS = [
	{ provider: "deepseek", id: "deepseek-chat" },
	{ provider: "deepseek", id: "deepseek-reasoner" },
	{ provider: "qwen", id: "qwen3-vl" },
	{ provider: "qwen", id: "qwen3-coder" },
	{ provider: "zai", id: "glm-5.3" },
];

function makeEnv(models = MODELS) {
	const replies = [];
	const switched = [];
	const ctx = {
		model: models[0],
		modelRegistry: {
			getAvailable: () => models,
			find: (provider, id) => models.find((m) => m.provider === provider && m.id === id),
		},
	};
	const pi = { setModel: async (model) => (switched.push(model), true) };
	const store = { picker: null, pickerOwner: "u1" };
	const reply = (text, keyboard) => replies.push({ text, keyboard });
	return { ctx, pi, store, replies, switched, reply };
}

test("/model 不带参数：编号分行展示，并建立可回复编号的 picker", async () => {
	const env = makeEnv();
	await slash.runBridge("model", "", env.ctx, env.pi, env.reply, env.store);
	assert.ok(env.store.picker, "要建立 picker");
	assert.equal(env.store.picker.kind, "model");
	assert.equal(env.store.picker.items.length, MODELS.length);
	const reply = env.replies.at(-1);
	assert.match(reply.text, /当前模型：deepseek\/deepseek-chat/);
	assert.match(reply.text, /\n1\. deepseek\/deepseek-chat\n2\. deepseek\/deepseek-reasoner\n/);
	assert.ok(reply.keyboard, "同时带内联选择按钮");

	await slash.runBridge("pick", "3", env.ctx, env.pi, env.reply, env.store);
	assert.equal(env.switched.length, 1);
	assert.equal(env.switched[0].id, "qwen3-vl");
	assert.equal(env.store.picker, null);
});

test("精确匹配：唯一命中直接切换", async () => {
	const env = makeEnv();
	await slash.runBridge("model", "deepseek/deepseek-chat", env.ctx, env.pi, env.reply, env.store);
	assert.equal(env.switched.length, 1);
	assert.equal(env.switched[0].id, "deepseek-chat");
	assert.match(env.replies.at(-1).text, /模型已切换为 deepseek\/deepseek-chat/);
	assert.equal(env.store.picker, null);
});

test("模糊匹配：唯一命中直接切换", async () => {
	const env = makeEnv();
	await slash.runBridge("model", "reason", env.ctx, env.pi, env.reply, env.store);
	assert.equal(env.switched.length, 1);
	assert.equal(env.switched[0].id, "deepseek-reasoner");
	assert.equal(env.store.picker, null);
});

test("模糊匹配忽略分隔符：glm53 命中 glm-5.3", async () => {
	const env = makeEnv();
	await slash.runBridge("model", "glm53", env.ctx, env.pi, env.reply, env.store);
	assert.equal(env.switched.length, 1);
	assert.equal(env.switched[0].id, "glm-5.3");
});

test("匹配多个：列候选并建立 picker，回编号后切换", async () => {
	const env = makeEnv();
	await slash.runBridge("model", "qwen", env.ctx, env.pi, env.reply, env.store);
	assert.equal(env.switched.length, 0, "多个候选不自动切换");
	assert.ok(env.store.picker, "要建立 picker");
	assert.equal(env.store.picker.kind, "model");
	assert.equal(env.store.picker.openid, "u1");
	assert.deepEqual(
		env.store.picker.items.map((item) => item.id),
		["qwen/qwen3-vl", "qwen/qwen3-coder"],
	);
	const reply = env.replies.at(-1);
	assert.match(reply.text, /1\. qwen\/qwen3-vl/);
	assert.match(reply.text, /2\. qwen\/qwen3-coder/);
	assert.ok(reply.keyboard, "同时带内联选择按钮");

	// 二次选择
	await slash.runBridge("pick", "2", env.ctx, env.pi, env.reply, env.store);
	assert.equal(env.switched.length, 1);
	assert.equal(env.switched[0].id, "qwen3-coder");
	assert.equal(env.store.picker, null);
	assert.match(env.replies.at(-1).text, /已切换到 qwen\/qwen3-coder/);
});

test("模型超过 10 个分页：每页 10 个，回复下一页继续显示", async () => {
	const many = Array.from({ length: 15 }, (_, i) => ({ provider: "p", id: `model-${i + 1}` }));
	const env = makeEnv(many);
	await slash.runBridge("model", "", env.ctx, env.pi, env.reply, env.store);
	assert.equal(env.store.picker.items.length, 10);
	assert.equal(env.store.picker.allItems.length, 15);
	const first = env.replies.at(-1).text;
	assert.match(first, /第 1\/2 页/);
	assert.match(first, /\n1\. p\/model-1\n/);
	assert.match(first, /\n10\. p\/model-10\n/);
	assert.doesNotMatch(first, /model-11/);
	assert.match(first, /下一页/);

	// 翻到第二页
	await slash.runBridge("pick", "next", env.ctx, env.pi, env.reply, env.store);
	assert.equal(env.store.picker.page, 2);
	assert.deepEqual(env.store.picker.items.map((item) => item.id), [
		"p/model-11",
		"p/model-12",
		"p/model-13",
		"p/model-14",
		"p/model-15",
	]);
	const second = env.replies.at(-1).text;
	assert.match(second, /第 2\/2 页/);
	assert.match(second, /\n1\. p\/model-11\n/);

	// 第二页回编号 2 → 切换到 model-12
	await slash.runBridge("pick", "2", env.ctx, env.pi, env.reply, env.store);
	assert.equal(env.switched.at(-1).id, "model-12");
	assert.equal(env.store.picker, null);
});

test("模糊匹配超过 10 个也分页并提示总数", async () => {
	const many = Array.from({ length: 15 }, (_, i) => ({ provider: "p", id: `model-${i + 1}` }));
	const env = makeEnv(many);
	await slash.runBridge("model", "model", env.ctx, env.pi, env.reply, env.store);
	assert.equal(env.store.picker.items.length, 10);
	assert.match(env.replies.at(-1).text, /匹配到 15 个模型/);
	assert.match(env.replies.at(-1).text, /第 1\/2 页/);
});

test("找不到：提示 /model 查看列表", async () => {
	const env = makeEnv();
	await slash.runBridge("model", "no-such-model", env.ctx, env.pi, env.reply, env.store);
	assert.equal(env.switched.length, 0);
	assert.equal(env.store.picker, null);
	assert.match(env.replies.at(-1).text, /找不到模型 no-such-model/);
});

let failed = 0;
for (const { name, fn } of tests) {
	try {
		await fn();
		console.log("ok -", name);
	} catch (error) {
		failed += 1;
		console.error("FAIL -", name);
		console.error(error);
	}
}
console.log(`\n${tests.length - failed}/${tests.length} passed`);
if (failed > 0) process.exit(1);
