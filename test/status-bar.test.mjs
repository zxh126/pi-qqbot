/**
 * 状态栏图标回归测试：图标必须是企鹅 emoji 🐧（不是旧版 "QQ" 文字）。
 *
 * 运行：node test/status-bar.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-qqbot-status-bar-"));
process.env.USERPROFILE = tmpHome;
process.env.HOME = tmpHome;
const agentDir = path.join(tmpHome, ".pi", "agent");
fs.mkdirSync(agentDir, { recursive: true });
fs.writeFileSync(
	path.join(agentDir, "pi-qqbot.json"),
	JSON.stringify({ qqbots: [{ name: "penguin", appId: "810001", appSecret: "a" }] }),
	"utf8",
);

const { createJiti } = await import("jiti");
const jiti = createJiti(import.meta.url, { interopDefault: true });
const mod = await jiti.import("../index.ts");

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

function createHarness() {
	const handlers = new Map();
	const statuses = [];
	const themeCalls = [];
	const pi = {
		registerCommand() {},
		registerTool() {},
		registerProvider() {},
		appendEntry() {},
		getAllTools: () => [],
		getCommands: () => [],
		sendUserMessage() {},
		on(name, handler) {
			if (!handlers.has(name)) handlers.set(name, []);
			handlers.get(name).push(handler);
			return () => {};
		},
	};
	const state = mod.createInitialState();
	mod.default(pi, {
		state,
		disableGateway: true,
		verifyCredentials: async () => ({ getToken: async () => "fake-token" }),
	});
	const ctx = {
		hasUI: true,
		sessionManager: {},
		ui: {
			setStatus(key, text) {
				statuses.push({ key, text });
			},
			theme: {
				fg(color, text) {
					themeCalls.push({ color, text });
					return `[${color}:${text}]`;
				},
			},
		},
	};
	const emit = async (name, event = {}) => {
		for (const handler of handlers.get(name) ?? []) await handler({ type: name, ...event }, ctx);
	};
	return { state, statuses, themeCalls, emit };
}

test("状态栏使用企鹅 emoji 🐧 并带当前 bot 名称", async () => {
	const h = createHarness();
	await h.emit("session_start", { reason: "startup" });
	const last = h.statuses.filter((s) => s.key === "pi-qqbot").at(-1);
	assert.ok(last, "session_start 后应写入状态栏");
	assert.ok(last.text.includes("🐧"), "状态栏图标必须是企鹅 emoji");
	assert.ok(!last.text.includes("QQ"), "不应再出现旧的 QQ 文字图标");
	assert.ok(last.text.includes("penguin"), "应带当前接入的 bot 名称");
	await h.emit("session_shutdown", { reason: "quit" });
});

test("未连接时状态栏走 dim 样式，关闭会话后清除", async () => {
	const h = createHarness();
	await h.emit("session_start", { reason: "startup" });
	const last = h.statuses.filter((s) => s.key === "pi-qqbot").at(-1);
	assert.ok(last.text.startsWith("[dim:"), "未连接时应对状态栏文字使用 dim 样式");
	assert.ok(h.themeCalls.some((c) => c.color === "dim" && c.text.includes("🐧")), "dim 应作用于含 🐧 的标签");
	await h.emit("session_shutdown", { reason: "quit" });
	const cleared = h.statuses.filter((s) => s.key === "pi-qqbot").at(-1);
	assert.equal(cleared.text, undefined, "session_shutdown 应清除状态栏");
});

for (const { name, fn } of tests) {
	try {
		await fn();
		console.log("ok -", name);
	} catch (e) {
		console.error("not ok -", name);
		console.error(e);
		process.exitCode = 1;
	}
}
