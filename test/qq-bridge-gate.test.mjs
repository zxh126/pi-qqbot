/**
 * `/qq <sub>` 桥接命令的路由门禁测试（纯逻辑，不联网）。
 *
 * 背景：`/qq` 本身是扩展命令（`pi.registerCommand("qq", …)`），会出现在
 * `pi.getCommands()` 里。改动前它落进 `routeSlash` 的 passthrough 分支：
 *   1. 回执是通用模板「已派发 /qq 给 pi。」——`parseSlash` 只取首段当 name，
 *      所以用户发的 `reload` 参数看起来被吞掉了；
 *   2. passthrough 分支**不查** `commands.allow*`，也不查 `needsIdle`，
 *      于是 `/qq quit` 可以绕过 `commands.allowQuit`（默认 false）直接关掉主机 pi。
 *
 * 现在 `/qq` 在 passthrough 之前分流：子命令翻回内置命令名复用同一套门禁，
 * 自毁类动作（reload/new/quit/clone）**先回执再派发**。
 *
 * 运行：node test/qq-bridge-gate.test.mjs
 */
import assert from "node:assert/strict";

const { createJiti } = await import("jiti");
const jiti = createJiti(import.meta.url, { interopDefault: true });
const { routeSlash, bridgeGate, gateConfigKey, DEFAULT_COMMANDS } = await jiti.import("../slash.ts");

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

/** pi 的命令清单：`/qq` 一定在里面（桥接命令就是扩展命令），另外挂一个普通扩展命令 */
const PI_COMMANDS = [
	{ name: "qq", source: "extension" },
	{ name: "deploy", source: "extension" },
];

function env({ cfg = {}, busy = false, commands = PI_COMMANDS } = {}) {
	const events = [];
	return {
		events,
		deps: {
			listPiCommands: () => commands,
			dispatch: (text, options) => {
				events.push({ kind: "dispatch", text, options });
				return "dispatched";
			},
			reply: async (text) => {
				events.push({ kind: "reply", text });
			},
			busy,
			cfg: { ...DEFAULT_COMMANDS, ...cfg },
			log: () => {},
		},
		dispatched: () => events.filter((e) => e.kind === "dispatch"),
		replies: () => events.filter((e) => e.kind === "reply").map((e) => e.text),
	};
}

// ---------------------------------------------------------------------------
// bridgeGate / gateConfigKey
// ---------------------------------------------------------------------------

test("bridgeGate: 单词子命令映射回内置命令名", () => {
	assert.equal(bridgeGate("reload")?.name, "reload");
	assert.equal(bridgeGate("quit")?.name, "quit");
	assert.equal(bridgeGate("update")?.name, "update");
	assert.equal(bridgeGate("session")?.name, "session");
});

test("bridgeGate: 大小写与首尾空白不敏感", () => {
	assert.equal(bridgeGate("  RELOAD ")?.name, "reload");
	assert.equal(bridgeGate("New")?.name, "new");
});

test("bridgeGate: 带参数时按首词匹配（compact 自定义指令）", () => {
	assert.equal(bridgeGate("compact 保留结论")?.name, "compact");
});

test("bridgeGate: 多词 sub 先整体匹配（list tree/fork/resume 各有自己的门禁）", () => {
	assert.equal(bridgeGate("list tree")?.name, "tree");
	assert.equal(bridgeGate("list fork")?.name, "fork");
	assert.equal(bridgeGate("list resume")?.name, "resume");
});

test("bridgeGate: 未知子命令/空参数返回 undefined（交给 runBridge 自己回未知）", () => {
	assert.equal(bridgeGate(""), undefined);
	assert.equal(bridgeGate("   "), undefined);
	assert.equal(bridgeGate("nope"), undefined);
});

test("gateConfigKey: reload/quit/update 各有专属开关，其余走 allowSession", () => {
	assert.equal(gateConfigKey("reload"), "allowReload");
	assert.equal(gateConfigKey("quit"), "allowQuit");
	assert.equal(gateConfigKey("update"), "allowUpdate");
	assert.equal(gateConfigKey("new"), "allowSession");
	assert.equal(gateConfigKey("model"), "allowSession");
});

// ---------------------------------------------------------------------------
// 门禁：/qq … 不能绕过 commands.allow*
// ---------------------------------------------------------------------------

test("/qq reload 默认配置（allowReload=false）被拒，不派发", async () => {
	const { deps, dispatched, replies } = env();
	assert.equal(await routeSlash(deps, "/qq reload"), "handled");
	assert.deepEqual(dispatched(), []);
	assert.deepEqual(replies(), ["/reload 在 QQ 侧被禁用（配置 commands.allowReload）。"]);
});

test("/qq quit 默认配置（allowQuit=false）被拒，不派发", async () => {
	const { deps, dispatched, replies } = env();
	assert.equal(await routeSlash(deps, "/qq quit"), "handled");
	assert.deepEqual(dispatched(), []);
	assert.deepEqual(replies(), ["/quit 在 QQ 侧被禁用（配置 commands.allowQuit）。"]);
});

test("/qq update 默认配置（allowUpdate=false）被拒，不派发", async () => {
	const { deps, dispatched } = env();
	assert.equal(await routeSlash(deps, "/qq update"), "handled");
	assert.deepEqual(dispatched(), []);
});

test("/qq new 在 allowSession=false 时被拒", async () => {
	const { deps, dispatched, replies } = env({ cfg: { allowSession: false } });
	assert.equal(await routeSlash(deps, "/qq new"), "handled");
	assert.deepEqual(dispatched(), []);
	assert.deepEqual(replies(), ["/new 在 QQ 侧被禁用（配置 commands.allowSession）。"]);
});

// ---------------------------------------------------------------------------
// needsIdle：忙碌时拒绝换运行时的动作
// ---------------------------------------------------------------------------

test("/qq reload 忙碌时回执提示 /cancel，不派发", async () => {
	const { deps, dispatched, replies } = env({ cfg: { allowReload: true }, busy: true });
	assert.equal(await routeSlash(deps, "/qq reload"), "handled");
	assert.deepEqual(dispatched(), []);
	assert.deepEqual(replies(), ["当前有任务在跑，先发 /cancel 取消，再执行 /reload。"]);
});

test("/qq list tree 忙碌时同样被 needsIdle 拦住（多词 sub）", async () => {
	const { deps, dispatched, replies } = env({ busy: true });
	assert.equal(await routeSlash(deps, "/qq list tree"), "handled");
	assert.deepEqual(dispatched(), []);
	assert.deepEqual(replies(), ["当前有任务在跑，先发 /cancel 取消，再执行 /tree。"]);
});

test("/qq session 不要求空闲，忙碌时也放行", async () => {
	const { deps, dispatched } = env({ busy: true });
	assert.equal(await routeSlash(deps, "/qq session"), "dispatched");
	assert.deepEqual(
		dispatched().map((e) => e.text),
		["/qq session"],
	);
});

test("/qq pick 同样受 allowSession 门禁，忙碌时被 needsIdle 拦住", async () => {
	const denied = env({ cfg: { allowSession: false } });
	assert.equal(await routeSlash(denied.deps, "/qq pick 1"), "handled");
	assert.deepEqual(denied.dispatched(), []);

	const busy = env({ busy: true });
	assert.equal(await routeSlash(busy.deps, "/qq pick 1"), "handled");
	assert.deepEqual(busy.dispatched(), []);
});

test("/qq sendfile 缺少参数时不派发", async () => {
	const { deps, dispatched, replies } = env({ cfg: { allowSession: false } });
	assert.equal(await routeSlash(deps, "/qq sendfile"), "handled");
	assert.deepEqual(dispatched(), []);
	assert.match(replies()[0], /需要参数/);
});

// ---------------------------------------------------------------------------
// 回执语义：自毁类先回执，其余交给 /qq 自己回
// ---------------------------------------------------------------------------

test("/qq reload 允许时先回执再派发原文（参数不丢）", async () => {
	const { deps, events } = env({ cfg: { allowReload: true } });
	assert.equal(await routeSlash(deps, "/qq reload"), "dispatched");
	assert.deepEqual(
		events.map((e) => e.kind),
		["reply", "dispatch"],
	);
	assert.equal(events[0].text, "已请求 /reload（重新加载扩展/技能/模板/主题）…");
	assert.equal(events[1].text, "/qq reload");
});

test("/qq quit 允许时同样是先回执再派发", async () => {
	const { deps, events } = env({ cfg: { allowQuit: true } });
	assert.equal(await routeSlash(deps, "/qq quit"), "dispatched");
	assert.deepEqual(
		events.map((e) => e.kind),
		["reply", "dispatch"],
	);
	assert.equal(events[1].text, "/qq quit");
});

test("/qq sendfile 不再发通用回执（子命令自己回执）", async () => {
	const { deps, events } = env({ cfg: { allowSession: false } });
	assert.equal(await routeSlash(deps, "/qq sendfile D:\\a.txt"), "dispatched");
	assert.deepEqual(
		events.map((e) => e.kind),
		["dispatch"],
	);
	assert.equal(events[0].text, "/qq sendfile D:\\a.txt");
});

test("/qq usage today 透传原文，不被回执噪音干扰", async () => {
	const { deps, events } = env();
	assert.equal(await routeSlash(deps, "/qq usage today"), "dispatched");
	assert.deepEqual(
		events.map((e) => e.kind),
		["dispatch"],
	);
	assert.equal(events[0].text, "/qq usage today");
});

test("/qq 未知子命令原样派发，由 runBridge 回未知提示", async () => {
	const { deps, events } = env();
	assert.equal(await routeSlash(deps, "/qq nope"), "dispatched");
	assert.deepEqual(
		events.map((e) => e.kind),
		["dispatch"],
	);
	assert.equal(events[0].text, "/qq nope");
});

// ---------------------------------------------------------------------------
// 回归：普通扩展命令的派发回执要显示完整命令
// ---------------------------------------------------------------------------

test("扩展命令回执显示完整命令（不再只显示首段）", async () => {
	const { deps, replies } = env();
	assert.equal(await routeSlash(deps, "/deploy prod 2号机"), "dispatched");
	assert.deepEqual(replies(), ["已派发 /deploy prod 2号机 给 pi。"]);
});

test("参数过长时回执截断到 80 字", async () => {
	const { deps, replies } = env();
	const long = "x".repeat(200);
	await routeSlash(deps, `/deploy ${long}`);
	const [text] = replies();
	assert.equal(text.length, "已派发 ".length + 81 + " 给 pi。".length);
	assert.ok(text.includes("…"));
});

test("直接发 /reload 仍走内置接管路径（未回归）", async () => {
	const { deps, events } = env({ cfg: { allowReload: true } });
	assert.equal(await routeSlash(deps, "/reload"), "dispatched");
	assert.deepEqual(
		events.map((e) => e.kind),
		["reply", "dispatch"],
	);
	assert.equal(events[1].text, "/qq reload");
});

// ---------------------------------------------------------------------------

let failed = 0;
for (const { name, fn } of tests) {
	try {
		await fn();
		console.log(`  ok  ${name}`);
	} catch (error) {
		failed += 1;
		console.error(`  FAIL  ${name}\n        ${error?.message ?? error}`);
	}
}
console.log(`\n${tests.length - failed}/${tests.length} passed`);
if (failed > 0) process.exit(1);
