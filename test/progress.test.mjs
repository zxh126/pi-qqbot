/**
 * 任务进度推送测试。
 *
 * 覆盖：15s 定时推送内容 / 发送失败后暂停 / 用户问询恢复 / 最终答案补发 /
 * `/progress` 与 `/status` / 关闭开关后不推送 /
 * 手动暂停与恢复（/progress off|on、「暂停汇报」「恢复汇报」，会话内有效）/ "当前进度" 只回一次不影响暂停。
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

test("/progress off 暂停自动推送、/progress on 恢复（run 期间即时生效）", async () => {
	const h = createHarness();
	await startRun(h);
	await wait(150);
	assert.ok(h.sent.length >= 1, "先确认本来在推");

	h.sent.length = 0;
	await h.send("/progress off");
	assert.equal(h.state.progressMuted, true, "应记下已暂停");
	assert.match(h.sent.at(-1).text, /已暂停自动进度汇报/);

	h.sent.length = 0;
	await wait(220);
	assert.equal(h.sent.length, 0, `暂停期间不应再推，实际 ${h.sent.length}`);

	h.sent.length = 0;
	await h.send("/progress on");
	assert.equal(h.state.progressMuted, false);
	assert.match(h.sent.at(-1).text, /已恢复自动进度汇报/);

	h.sent.length = 0;
	await wait(220);
	assert.ok(h.sent.length >= 2, `恢复后应继续推，实际 ${h.sent.length}`);
	await h.emit("agent_settled");
});

test("暂停跨 run 有效（agent_start 不复位），新会话才复位", async () => {
	const h = createHarness();
	await startRun(h);
	await h.send("/progress off");
	assert.equal(h.state.progressMuted, true);
	await h.emit("agent_settled");

	// 第二个 run：agent_start 会把配额暂停清掉，但不能清掉手动暂停
	h.sent.length = 0;
	await startRun(h);
	assert.equal(h.state.progressMuted, true, "手动暂停不应被 agent_start 复位");
	await wait(220);
	assert.equal(h.sent.length, 0, "第二个 run 仍不应推送");
	await h.emit("agent_settled");

	// 新会话（session_start 重新加载配置）才恢复默认开启
	h.sent.length = 0;
	await h.send("/progress on");
	assert.equal(h.state.progressMuted, false);
});

test("暂停后手动问进度：仍回摘要，但不解除暂停", async () => {
	const h = createHarness();
	await startRun(h);
	await h.emit("tool_execution_start", { toolCallId: "c1", toolName: "bash", args: { command: "npm test" } });
	await h.send("/progress off");

	h.sent.length = 0;
	await h.send("/progress");
	const text = h.sent.at(-1).text;
	assert.match(text, /\[进度/);
	assert.match(text, /自动汇报已暂停/);
	assert.equal(h.state.progressMuted, true, "看一次不应解除暂停");

	h.sent.length = 0;
	await wait(220);
	assert.equal(h.sent.length, 0, "看完一次仍应静默");
	await h.emit("agent_settled");
});

test("暂停后「当前进度」「现在进度」也只回一次，且不解除暂停", async () => {
	const h = createHarness();
	await startRun(h);
	await h.emit("tool_execution_start", { toolCallId: "c1", toolName: "bash", args: { command: "npm test" } });
	await h.send("暂停汇报");

	for (const ask of ["当前进度", "现在进度", "进度"]) {
		h.sent.length = 0;
		await h.send(ask);
		const text = h.sent.at(-1).text;
		assert.match(text, /\[进度/, `「${ask}」应附当前进度摘要`);
		assert.match(text, /自动汇报已暂停/, `「${ask}」应提醒仍处于暂停`);
		assert.equal(h.state.progressMuted, true, `「${ask}」不应解除暂停`);
		assert.equal(h.state.queue.size, 0, `「${ask}」不应入队`);
	}

	h.sent.length = 0;
	await wait(220);
	assert.equal(h.sent.length, 0, "问完仍应静默（定时汇报没被打开）");

	// 只有「恢复汇报」/ /progress on 才重新打开定时汇报
	await h.send("恢复汇报");
	assert.equal(h.state.progressMuted, false);
	h.sent.length = 0;
	await wait(220);
	assert.ok(h.sent.length >= 2, `「恢复汇报」后定时汇报应重新开跑，实际 ${h.sent.length}`);
	await h.emit("agent_settled");
});

test("空闲时问「当前进度」→ 直说没任务在跑（不当聊天转给 pi）", async () => {
	const h = createHarness({ enabled: false });
	await h.send("当前进度");
	assert.match(h.sent.at(-1).text, /没有正在运行的任务/);
	assert.equal(h.forwarded.length, 0, "不应作为聊天转给 pi");

	// 只是包含「进度」的任务句仍要正常转给 pi
	await h.send("给我看看 build 的进度报告怎么写");
	assert.equal(h.forwarded.length, 1);
});

test("不带斜杠的「暂停汇报」/「恢复汇报」生效，普通聊天不被误伤", async () => {
	const h = createHarness();
	await startRun(h);
	await h.send("暂停汇报");
	assert.equal(h.state.progressMuted, true);
	assert.match(h.sent.at(-1).text, /已暂停自动进度汇报/);

	h.sent.length = 0;
	await h.send("恢复自动进度汇报");
	assert.equal(h.state.progressMuted, false);
	assert.match(h.sent.at(-1).text, /已恢复自动进度汇报/);
	await h.emit("agent_settled");

	// 「帮我加个进度条」这类任务不该被当成口令
	h.forwarded.length = 0;
	await h.send("帮我加个进度条");
	assert.equal(h.forwarded.length, 1, "应作为普通消息送入 pi");
	assert.equal(h.state.progressMuted, false);
});

test("/progress 未知子命令 → 回用法；/status 显示自动汇报状态", async () => {
	const h = createHarness({ enabled: false });
	await h.send("/progress 哗哗");
	assert.match(h.sent.at(-1).text, /用法: \/progress/);

	h.sent.length = 0;
	await h.send("/status");
	assert.match(h.sent.at(-1).text, /自动汇报: 未启用/);

	await h.send("/progress off");
	h.sent.length = 0;
	await h.send("/status");
	assert.match(h.sent.at(-1).text, /自动汇报: 已暂停/);
});

test("口令语序两边都认：暂停汇报进度 / 恢复汇报进度，且不误伤任务句", async () => {
	const h = createHarness();
	await startRun(h);

	// 两种语序 + 口语尾都要能暂停
	for (const phrase of ["暂停汇报进度", "暂停进度汇报", "暂停定时汇报", "别汇报了吧", "暂时别汇报进度"]) {
		h.state.progressMuted = false;
		await h.send(phrase);
		assert.equal(h.state.progressMuted, true, `「${phrase}」应被识别为暂停`);
	}

	// 恢复同理
	for (const phrase of ["恢复汇报进度", "恢复进度汇报", "恢复定时汇报"]) {
		h.state.progressMuted = true;
		await h.send(phrase);
		assert.equal(h.state.progressMuted, false, `「${phrase}」应被识别为恢复`);
	}
	await h.emit("agent_settled");

	// 任务句不能被吞成口令（每次发前把 busy 清掉，否则第二句会被排进队列）
	for (const task of ["进度汇报怎么写", "帮我加个进度条", "进度条太长"]) {
		h.state.busy = false;
		h.state.dispatching = false;
		h.forwarded.length = 0;
		await h.send(task);
		assert.equal(h.forwarded.length, 1, `「${task}」应作为普通消息转给 pi`);
	}
});

test("口语静音词：别汇报了 / 别说了 / 闭嘴 / 安静 / 打住 / 停止汇报都算暂停汇报", async () => {
	const h = createHarness({ enabled: false });
	for (const phrase of ["别汇报了", "别说了", "闭嘴", "安静", "别推了", "打住", "暂停汇报进度", "停止汇报"]) {
		h.state.progressMuted = false;
		h.forwarded.length = 0;
		await h.send(phrase);
		assert.equal(h.state.progressMuted, true, `「${phrase}」应暂停汇报`);
		assert.equal(h.forwarded.length, 0, `「${phrase}」不应转给 pi`);
		assert.match(h.sent.at(-1).text, /已暂停自动进度汇报/);
	}
	await h.emit("agent_settled");
});

test("「停/停下/停一下/停止/取消」都是中断任务，不是静音", async () => {
	const h = createHarness({ enabled: false });
	for (const phrase of ["停止", "取消", "停", "停下", "停一下", "停停", "别跑了"]) {
		h.state.cancelled = false;
		h.state.progressMuted = false;
		await startRun(h);
		await h.send(phrase);
		assert.equal(h.state.cancelled, true, `「${phrase}」应中断任务`);
		assert.equal(h.state.progressMuted, false, `「${phrase}」不应被当成静音指令`);
		await wait(20);
		assert.equal(h.state.progressTimer, null, `「${phrase}」应停掉进度定时器`);
	}
	await h.emit("agent_settled");
});

test("「停止汇报」带名词，仍然是静音而不是中断任务", async () => {
	const h = createHarness({ enabled: false });
	await startRun(h);
	await h.send("停止汇报");
	assert.equal(h.state.progressMuted, true);
	assert.equal(h.state.cancelled, false, "带「汇报」的不是取消");
	await h.emit("agent_settled");
});

test("主动问进度：「汇报一下当前进度」「看一下进度」「进度如何」都是指令", async () => {
	const h = createHarness({ enabled: false });
	// 空闲时：直接回「没有正在运行的任务」，不当作聊天转给 pi
	for (const phrase of ["汇报一下当前进度", "看一下进度", "进度如何", "进度怎么样", "当前进度"]) {
		h.state.busy = false;
		h.state.dispatching = false;
		h.forwarded.length = 0;
		await h.send(phrase);
		assert.equal(h.forwarded.length, 0, `「${phrase}」不应转给 pi`);
		assert.match(h.sent.at(-1).text, /没有正在运行的任务/);
	}

	// 忙碌时：回一次摘要，且不进队列
	await startRun(h);
	await h.emit("tool_execution_start", { toolCallId: "c1", toolName: "bash", args: { command: "npm test" } });
	h.sent.length = 0;
	await h.send("汇报一下当前进度");
	assert.match(h.sent.at(-1).text, /\[进度/);
	assert.equal(h.state.queue.size, 0, "问进度不应入队");
	await h.emit("agent_settled");
});

test("新口令不误伤：别说笑了 / 停下来想想 / 汇报一下这份文档 仍转给 pi", async () => {
	const h = createHarness({ enabled: false });
	for (const phrase of ["别说笑了", "停下来想想", "闭嘴不会说话", "汇报一下这份文档", "帮我加个进度条"]) {
		h.state.busy = false;
		h.state.dispatching = false;
		h.forwarded.length = 0;
		await h.send(phrase);
		assert.equal(h.forwarded.length, 1, `「${phrase}」应作为普通消息转给 pi`);
		assert.equal(h.state.progressMuted, false);
	}
});

test("等审批期间暂缓自动进度推送；审批处理完自动恢复", async () => {
	const h = createHarness();
	await startRun(h);
	await h.emit("tool_execution_start", { toolCallId: "c1", toolName: "bash", args: { command: "rm -rf /tmp/x" } });

	// 模拟一个待审批请求（真实 Approver）
	const { seq, done } = h.state.approver.register("bash: rm -rf /tmp/x");
	assert.equal(h.state.approver.pendingCount, 1);

	h.sent.length = 0;
	await wait(220);
	assert.equal(h.sent.length, 0, "等审批期间不应推自动进度");
	assert.equal(h.state.progressHeldForApproval, true);

	// /status 说明「等审批期间暂缓」
	h.sent.length = 0;
	await h.send("/status");
	assert.match(h.sent.at(-1).text, /等审批期间暂缓/);

	// 手动问进度仍回（用户主动要看），且只回一条
	h.sent.length = 0;
	await h.send("/progress");
	assert.match(h.sent.at(-1).text, /\[进度/);
	assert.equal(h.sent.filter((m) => m.text.includes("[进度")).length, 1, "手动问只回一次");

	// 处理掉审批 → 下一拍自动恢复
	h.sent.length = 0;
	h.state.approver.confirm(seq, "allow");
	await done;
	await wait(220);
	assert.ok(h.sent.length >= 2, `审批处理完应恢复推送，实际 ${h.sent.length}`);
	assert.equal(h.state.progressHeldForApproval, false);
	await h.emit("agent_settled");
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
