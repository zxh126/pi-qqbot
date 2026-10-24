/**
 * 任务进度推送测试。
 *
 * 覆盖：15s 定时推送内容 / 发送失败后暂停 / 用户问询恢复 / 最终答案补发 /
 * `/progress` 与 `/status` / 关闭开关后不推送。
 *
 * 运行：node test/progress.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-qqbot-progress-test-"));
process.env.USERPROFILE = tmpHome;
process.env.HOME = tmpHome;
fs.mkdirSync(path.join(tmpHome, ".pi", "agent"), { recursive: true });

const { createJiti } = await import("jiti");
const jiti = createJiti(import.meta.url, { interopDefault: true });
const mod = await jiti.import("../index.ts");

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** 搭一套假的 pi / QQApi / state，返回事件触发函数与记录 */
function createHarness({ intervalMs = 60, enabled = true } = {}) {
	const handlers = new Map();
	const sent = [];
	const forwarded = [];
	let failFrom = Number.POSITIVE_INFINITY;

	const api = {
		sendC2C: async (openid, text) => {
			if (sent.length >= failFrom) throw new Error("HTTP 400 主动消息配额已用完");
			sent.push({ openid, text });
		},
	};
	const pi = {
		registerCommand() {},
		registerTool() {},
		appendEntry() {},
		getAllTools: () => [],
		getCommands: () => [],
		sendUserMessage: (content, options) => forwarded.push({ content, options }),
		on(name, handler) {
			if (!handlers.has(name)) handlers.set(name, []);
			handlers.get(name).push(handler);
			return () => {};
		},
	};

	const state = mod.createInitialState();
	state.cfg = {
		allowlist: [],
		approve: { tools: [], remember: true },
		commands: { passthrough: true, allowReload: false, allowQuit: false, allowSession: true },
		queue: { max: 10, ack: true },
		progress: { enabled, intervalMs },
	};
	state.api = api;
	mod.default(pi, { state });

	const emit = async (name, event = {}) => {
		for (const handler of handlers.get(name) ?? []) await handler({ type: name, ...event }, { sessionManager: {} });
	};
	const msg = (content, openid = "u1") => ({ openid, content, msgId: `m-${Math.random()}` });
	const send = (content, openid = "u1") => mod.handleMessage(pi, state, api, state.cfg, msg(content, openid));

	return {
		state,
		sent,
		forwarded,
		emit,
		send,
		setFailFrom: (n) => {
			failFrom = n;
		},
		resetFailures: () => {
			failFrom = Number.POSITIVE_INFINITY;
		},
	};
}

/** 让一个 run 看起来正在进行 */
async function startRun(h, openid = "u1") {
	h.state.currentOpenid = openid;
	h.state.lastOpenid = openid;
	h.state.busy = true;
	await h.emit("agent_start");
}

// ---------------------------------------------------------------------------

test("run 期间按间隔推送进度摘要，内容包含耗时/轮次/工具/用量", async () => {
	const h = createHarness();
	await startRun(h);
	await h.emit("tool_execution_start", { toolCallId: "c1", toolName: "bash", args: { command: "npm test" } });
	await wait(30);
	await h.emit("tool_execution_end", { toolCallId: "c1", toolName: "bash", isError: false, durationMs: 6200 });
	await h.emit("turn_end");
	await h.emit("message_end", { message: { role: "assistant", usage: { totalTokens: 12345 } } });
	await h.emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: "正在分析测试输出" } });
	await wait(220);

	assert.ok(h.sent.length >= 2, `应推送多条进度，实际 ${h.sent.length}`);
	const text = h.sent.at(-1).text;
	assert.match(text, /\[进度 \d\d:\d\d\]/);
	assert.match(text, /第 1 轮/);
	assert.match(text, /bash 1/);
	assert.match(text, /最近: bash "npm test" · 6\.2s/);
	assert.match(text, /12\.3k tok/);
	await h.emit("agent_settled");
	assert.equal(h.state.progressTimer, null, "settle 后应停掉定时器");
});

test("发送失败后暂停自动推送，且不再继续尝试", async () => {
	const h = createHarness();
	await startRun(h);
	await wait(150);
	h.setFailFrom(h.sent.length); // 之后全失败
	await wait(200);
	assert.equal(h.state.progressPaused, true, "失败后应进入暂停");
	const frozen = h.sent.length;
	await wait(150);
	assert.equal(h.sent.length, frozen, "暂停期间不应再发");
	await h.emit("agent_settled");
});

test("用户问「进度」→ 立即回摘要并恢复自动推送", async () => {
	const h = createHarness();
	await startRun(h);
	await wait(120);
	h.setFailFrom(h.sent.length);
	await wait(200);
	assert.equal(h.state.progressPaused, true);

	h.resetFailures();
	h.sent.length = 0;
	await h.send("进度");
	assert.match(h.sent.at(-1).text, /\[进度/);
	assert.equal(h.state.progressPaused, false, "问询后应恢复推送");

	h.sent.length = 0;
	await wait(200);
	assert.ok(h.sent.length >= 2, `恢复后应继续推送，实际 ${h.sent.length}`);
	await h.emit("agent_settled");
});

test("最终答案发送失败 → 缓存 → 下一条消息补发", async () => {
	const h = createHarness({ enabled: false });
	h.state.busy = true;
	h.state.currentOpenid = "u1";
	h.state.lastOpenid = "u1";
	h.state.replyBuffer.append("最终答案正文");
	h.setFailFrom(0);
	await h.emit("agent_settled");
	assert.equal(h.state.undelivered?.text, "最终答案正文");

	h.resetFailures();
	h.sent.length = 0;
	h.forwarded.length = 0;
	await h.send("继续");
	const joined = h.sent.map((s) => s.text).join("\n");
	assert.match(joined, /上一条回复发送失败，补发如下/);
	assert.match(joined, /最终答案正文/);
	assert.equal(h.state.undelivered, null, "补发后应清空缓存");
	assert.equal(h.forwarded.length, 1, "新消息仍应正常处理");
});

test("/progress（含 /p、裸「进度」）与 /status 的行为", async () => {
	const h = createHarness({ enabled: false });
	await h.send("/progress");
	assert.match(h.sent.at(-1).text, /没有正在运行的任务/);

	h.sent.length = 0;
	await h.send("/p");
	assert.match(h.sent.at(-1).text, /没有正在运行的任务/);

	// 忙碌时 /status 附带进度段
	await startRun(h);
	await h.emit("tool_execution_start", { toolCallId: "c9", toolName: "read", args: { path: "D:\\a.txt" } });
	h.sent.length = 0;
	await h.send("/status");
	const statusText = h.sent.at(-1).text;
	assert.match(statusText, /状态: 处理中/);
	assert.match(statusText, /\[进度/);
	assert.match(statusText, /read/);

	await h.emit("agent_settled");
});

test("忙碌时发「进度」不会入队，而是直接回摘要", async () => {
	const h = createHarness({ enabled: false });
	await startRun(h);
	await h.emit("tool_execution_start", { toolCallId: "c1", toolName: "bash", args: { command: "npm test" } });
	h.sent.length = 0;
	await h.send("现在进度如何");
	assert.match(h.sent.at(-1).text, /\[进度/);
	assert.equal(h.state.queue.size, 0, "不应进入队列");
	await h.emit("agent_settled");
});

test("progress.enabled=false 时不建定时器、不推送", async () => {
	const h = createHarness({ enabled: false });
	await startRun(h);
	await wait(250);
	assert.equal(h.state.progressTimer, null);
	assert.equal(h.sent.length, 0);
	await h.emit("agent_settled");
});

test("裸 \"p\" 不会被当成 /progress 命令（避免误伤聊天）", async () => {
	const h = createHarness({ enabled: false });
	await h.send("p");
	assert.equal(h.forwarded.length, 1, "应作为普通消息送入 pi");
	assert.equal(h.forwarded[0].content, "p");
});

test("取消时停掉进度定时器", async () => {
	const h = createHarness();
	await startRun(h);
	assert.ok(h.state.progressTimer !== null);
	await h.send("/cancel");
	await wait(50);
	assert.equal(h.state.progressTimer, null, "/cancel 后应停表");
	assert.equal(h.state.progress.running, false);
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
