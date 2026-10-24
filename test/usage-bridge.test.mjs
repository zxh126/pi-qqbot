/**
 * `/usage` 类「输出只走 TUI」命令的桥接测试。
 *
 * 覆盖：
 *   1. 路由：/usage、/cost 改派 `/qq usage ...`；/mcp、/llama 明确回执不派发；未安装时退回普通文本
 *   2. 桥接：重跑 /usage 后从 session 里读回 usage-report，渲染成 QQ 文本
 *
 * 运行：node test/usage-bridge.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-qqbot-usage-test-"));
process.env.USERPROFILE = tmpHome;
process.env.HOME = tmpHome;
fs.mkdirSync(path.join(tmpHome, ".pi", "agent"), { recursive: true });

const { createJiti } = await import("jiti");
const jiti = createJiti(import.meta.url, { interopDefault: true });
const { routeSlash, runBridge } = await jiti.import("../slash.ts");

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const COMMANDS = [
	{ name: "usage", source: "extension" },
	{ name: "cost", source: "extension" },
	{ name: "mcp", source: "extension" },
	{ name: "llama", source: "extension" },
	{ name: "tpl", source: "prompt" },
];

function routeEnv(commands = COMMANDS) {
	const dispatched = [];
	const replies = [];
	return {
		dispatched,
		replies,
		deps: {
			listPiCommands: () => commands,
			dispatch: (text, options) => {
				dispatched.push({ text, options });
				return "dispatched";
			},
			reply: async (text) => {
				replies.push(text);
			},
			busy: false,
			cfg: { passthrough: true, allowReload: false, allowQuit: false, allowSession: true },
			log: () => {},
		},
	};
}

/** 假 pi-usage-report：收到 /usage 时往 session 里写一条 usage-report custom entry */
function bridgeEnv({ writeReport = true, withUsageCommand = true, sessionFile: filePath = undefined } = {}) {
	const entries = [];
	const replies = [];
	const sent = [];
	const sessionFilePath = filePath;
	if (sessionFilePath) fs.writeFileSync(sessionFilePath, "");
	// 与 pi-usage-report 的默认/缓存一致：无 settings 文件、有汇率缓存
	fs.writeFileSync(
		path.join(tmpHome, ".pi", "agent", "pi-usage-report-rate.json"),
		JSON.stringify({ code: "CNY", rate: 6.688225, fetchedAt: Date.now() }),
	);
	const data = {
		rangeLabel: "today",
		from: "2026-10-23T16:00:00.000Z", // 本地 2026-10-24 00:00
		to: "2026-10-24T00:20:00.000Z",
		money: { code: "CNY", symbol: "¥", rate: 6.688225, source: "cache", ageMinutes: 341 },
		totals: {
			requests: 789,
			input: 611087,
			output: 719637,
			cacheRead: 197955712,
			cacheWrite: 0,
			reasoning: 367688,
			totalTokens: 199286436,
			costUsd: 2.234624772,
			unpriced: 0,
		},
		byModel: [
			{ model: "deepseek-flash", bucket: { requests: 789, totalTokens: 199286436, costUsd: 2.234624772 } },
		],
		bySession: [{ session: "s1", bucket: { requests: 789 } }],
	};
	const pi = {
		getCommands: () => (withUsageCommand ? [{ name: "usage", source: "extension" }] : []),
		sendUserMessage: async (text) => {
			sent.push(text);
			if (writeReport) {
				const entry = {
					type: "custom",
					customType: "usage-report",
					id: `entry-${entries.length + 1}`,
					data: { ...data, generatedAt: new Date().toISOString() },
				};
				entries.push(entry);
				if (sessionFilePath) fs.appendFileSync(sessionFilePath, `${JSON.stringify(entry)}\n`);
			}
		},
	};
	const ctx = { sessionManager: { getEntries: () => entries, getSessionFile: () => sessionFilePath } };
	return { entries, replies, sent, pi, ctx, report: data, reply: (text) => replies.push(text) };
}

test("/usage 改派为 /qq usage（用法不变）", async () => {
	const env = routeEnv();
	const result = await routeSlash(env.deps, "/usage today");
	assert.equal(result, "dispatched");
	assert.equal(env.dispatched.length, 1);
	assert.equal(env.dispatched[0].text, "/qq usage today");
});

test("/cost 也走同一个桥接，参数透传", async () => {
	const env = routeEnv();
	await routeSlash(env.deps, "/cost 7d");
	assert.equal(env.dispatched[0].text, "/qq usage 7d");
});

test("/usage 无参数时桥接不带多余空格", async () => {
	const env = routeEnv();
	await routeSlash(env.deps, "/usage");
	assert.equal(env.dispatched[0].text, "/qq usage");
});

test("/mcp 明确回执，不派发（避免黑洞）", async () => {
	const env = routeEnv();
	const result = await routeSlash(env.deps, "/mcp");
	assert.equal(result, "handled");
	assert.equal(env.dispatched.length, 0);
	assert.match(env.replies.at(-1), /MCP 管理需要主机 TUI/);
});

test("/llama 明确回执，不派发", async () => {
	const env = routeEnv();
	const result = await routeSlash(env.deps, "/llama");
	assert.equal(result, "handled");
	assert.equal(env.dispatched.length, 0);
	assert.match(env.replies.at(-1), /llama 管理需要主机 TUI/);
});

test("没装 pi-usage-report 时 /usage 退回普通文本", async () => {
	const env = routeEnv([{ name: "tpl", source: "prompt" }]);
	const result = await routeSlash(env.deps, "/usage today");
	assert.equal(result, "text");
	assert.equal(env.dispatched.length, 0);
});

test("提示模板仍然按 runsTurn 派发（不受影响）", async () => {
	const env = routeEnv();
	await routeSlash(env.deps, "/tpl hi");
	assert.equal(env.dispatched[0].text, "/tpl hi");
	assert.equal(env.dispatched[0].options.runsTurn, true);
});

test("桥接执行 /usage 后把报告渲染成 QQ 文本", async () => {
	const env = bridgeEnv();
	await runBridge("usage", "today", env.ctx, env.pi, env.reply, { picker: null, pickerOwner: null });
	assert.deepEqual(env.sent, ["/usage today"]);
	assert.match(env.replies[0], /正在统计用量（\/usage today）/);
	const report = env.replies.at(-1);
	assert.match(report, /用量统计：today/);
	assert.match(report, /请求 789 次/);
	assert.match(report, /199\.29M tokens/);
	assert.match(report, /¥14\.95（USD 2\.2346，汇率 6\.688225）/);
	assert.match(report, /缓存读 197,955,712（99\.3%）/);
	assert.match(report, /deepseek-flash/);
});

test("桥接时新报告必须来自本次命令（不重复渲染旧 entry）", async () => {
	const env = bridgeEnv({ writeReport: false });
	// 先放一条历史报告
	env.entries.push({ type: "custom", customType: "usage-report", id: "old", data: { totals: { requests: 1 } } });
	await runBridge("usage", "today", env.ctx, env.pi, env.reply, { picker: null, pickerOwner: null });
	assert.match(env.replies.at(-1), /没拿到用量报告/);
});

test("/qq usage rate 无参数：只读状态，不执行命令", async () => {
	const env = bridgeEnv();
	await runBridge("usage", "rate", env.ctx, env.pi, env.reply, { picker: null, pickerOwner: null });
	assert.equal(env.sent.length, 0, "查汇率不需要执行命令");
	assert.match(env.replies.at(-1), /USD\/CNY = 6\.688225（cache/);
});

test("/qq usage rate 7.15：真的执行命令并读回确认", async () => {
	const env = bridgeEnv();
	// pi-usage-report 收到 /usage rate 时会写 settings，这里模拟该副作用
	env.pi.sendUserMessage = async (text) => {
		env.sent.push(text);
		fs.writeFileSync(
			path.join(tmpHome, ".pi", "agent", "pi-usage-report.json"),
			JSON.stringify({ currency: "CNY", usdRate: 7.15, rateMode: "fixed" }),
		);
	};
	await runBridge("usage", "rate 7.15", env.ctx, env.pi, env.reply, { picker: null, pickerOwner: null });
	assert.deepEqual(env.sent, ["/usage rate 7.15"]);
	assert.match(env.replies.at(-1), /已执行 \/usage rate 7\.15/);
	assert.match(env.replies.at(-1), /USD\/CNY = 7\.15（fixed/);
});

test("/qq usage help：本地回帮助，不执行命令", async () => {
	const env = bridgeEnv();
	await runBridge("usage", "help", env.ctx, env.pi, env.reply, { picker: null, pickerOwner: null });
	assert.equal(env.sent.length, 0);
	assert.match(env.replies.at(-1), /\/usage today \| yesterday/);
});

test("appendEntry 晚于 sendUserMessage resolve（150ms）时，轮询仍能拿到报告", async () => {
	const env = bridgeEnv({ writeReport: false });
	// 真实时序：promise 立即 resolve，entry 150ms 后才出现
	env.pi.sendUserMessage = (text) => {
		env.sent.push(text);
		setTimeout(() => {
			env.entries.push({
				type: "custom",
				customType: "usage-report",
				id: "late-entry",
				data: { ...env.report, generatedAt: Date.now() },
			});
		}, 150);
		return Promise.resolve();
	};
	const started = Date.now();
	await runBridge("usage", "today", env.ctx, env.pi, env.reply, { picker: null, pickerOwner: null });
	const elapsed = Date.now() - started;
	assert.match(env.replies.at(-1), /请求 789 次/, "轮询应该等到延迟出现的报告");
	assert.ok(elapsed >= 100 && elapsed < 2000, `耗时应落在轮询窗口内，实际 ${elapsed}ms`);
});

test("没装 pi-usage-report 时桥接给出明确回执", async () => {
	const env = bridgeEnv({ withUsageCommand: false });
	await runBridge("usage", "today", env.ctx, env.pi, env.reply, { picker: null, pickerOwner: null });
	assert.equal(env.sent.length, 0);
	assert.match(env.replies.at(-1), /没有 \/usage 命令/);
});

test("getEntries 未反映新条目时，退回读会话文件仍能拿到报告（真实数据里 generatedAt 是数字时间戳）", async () => {
	// 模拟真实情况：appendEntry 写进了会话文件，但命令上下文里的 getEntries 看不到
	const sessionFilePath = path.join(tmpHome, "session.jsonl");
	const env = bridgeEnv({ sessionFile: sessionFilePath });
	const realEntries = env.entries;
	env.ctx.sessionManager.getEntries = () => realEntries.slice(0, 0); // 视图永远是空的
	// 真实 entry 的 data.generatedAt 是毫秒 number，不是 ISO 字符串
	env.pi.sendUserMessage = async (text) => {
		env.sent.push(text);
		const entry = {
			type: "custom",
			customType: "usage-report",
			id: "file-entry",
			data: { ...(env.report ?? {}), generatedAt: Date.now() },
			timestamp: new Date().toISOString(),
		};
		fs.appendFileSync(sessionFilePath, `${JSON.stringify(entry)}\n`);
	};
	// 先写一条旧的 usage-report，确认不会误取旧的
	fs.appendFileSync(
		sessionFilePath,
		`${JSON.stringify({ type: "custom", customType: "usage-report", id: "old", data: { generatedAt: Date.now() - 3600_000, totals: { requests: 1 } } })}\n`,
	);
	await runBridge("usage", "today", env.ctx, env.pi, env.reply, { picker: null, pickerOwner: null });
	const report = env.replies.at(-1);
	assert.match(report, /用量统计：today/);
	assert.match(report, /请求 789 次/);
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
