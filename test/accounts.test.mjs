/**
 * 多 QQ bot 接入测试（P3）：抢占顺序 / 身份提示 / 换进程提示（含工作目录）/
 * reload 临时释放不被抢 / 全在线待命 / PI_QQBOT_ACCOUNT 钉选。
 *
 * 用真配置文件 + 真 lockfile；只把「连 QQ 网关」这一步关掉（options.disableGateway），
 * 所以抢锁、身份、提示都是真的在跑。
 *
 * 运行：node test/accounts.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-qqbot-accounts-test-"));
process.env.USERPROFILE = tmpHome;
process.env.HOME = tmpHome;
const agentDir = path.join(tmpHome, ".pi", "agent");
fs.mkdirSync(agentDir, { recursive: true });
const configPath = path.join(agentDir, "pi-qqbot.json");

const { createJiti } = await import("jiti");
const jiti = createJiti(import.meta.url, { interopDefault: true });
const mod = await jiti.import("../index.ts");
const lock = await jiti.import("../lock.ts");

const writeConfig = (value) => fs.writeFileSync(configPath, JSON.stringify(value), "utf8");
const ownerPath = (appId) => path.join(agentDir, `pi-qqbot-${appId}.owner.json`);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

/** 搭一个「真抢锁、不连网关」的扩展实例。`verify` 可注入凭据校验行为 */
function createHarness(verify) {
	const handlers = new Map();
	const sent = [];
	const api = { sendC2C: async (openid, text) => void sent.push({ openid, text }) };
	const pi = {
		registerCommand() {},
		registerTool() {},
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
	// 抢锁成功后 applyClaim 会覆盖 state.cfg；但 handleMessage 需要它先存在
	state.cfg = {
		allowlist: [],
		approve: { tools: [], remember: true },
		commands: { passthrough: true, allowReload: false, allowQuit: false, allowSession: true },
		queue: { max: 10, ack: true },
		progress: { enabled: false, intervalMs: 60000 },
	};
	state.api = api;
	mod.default(pi, {
		state,
		disableGateway: true,
		// 默认凭据校验：直接通过（不联网）；个别用例传进去的 verify 会抛错
		verifyCredentials: verify ?? (async () => ({ getToken: async () => "fake-token" })),
	});

	const emit = async (name, event = {}) => {
		for (const handler of handlers.get(name) ?? []) await handler({ type: name, ...event }, { sessionManager: {} });
	};
	const send = (content, openid = "u1") =>
		mod.handleMessage(pi, state, api, state.cfg, { openid, content, msgId: `m-${Math.random()}` });

	return { state, sent, emit, send, pi, api };
}

const startSession = (h, reason = "startup") => h.emit("session_start", { reason });
const stop = async (h, reason = "quit") => {
	await h.emit("session_shutdown", { reason });
	if (h.state.stopRetry) h.state.stopRetry();
};

// ---------------------------------------------------------------------------

test("按配置顺序抢占：第一个空闲 bot 优先，第二个实例拿下一个", async () => {
	writeConfig({
		qqbots: [
			{ name: "alpha", appId: "810001", appSecret: "a" },
			{ name: "beta", appId: "810002", appSecret: "b" },
		],
	});
	const first = createHarness();
	await startSession(first);
	assert.equal(first.state.account?.name, "alpha");
	assert.equal(first.state.cfg.appId, "810001");

	const second = createHarness();
	await startSession(second);
	assert.equal(second.state.account?.name, "beta", "第二个进程应接下一个 bot");

	// 第一个实例的身份提示只发一次
	first.sent.length = 0;
	await first.send("/status");
	assert.match(first.sent.at(-1).text, /^（已接入 qqbot「alpha」）/, "首条回执应带接入提示");
	first.sent.length = 0;
	await first.send("/status");
	assert.doesNotMatch(first.sent.at(-1).text, /已接入 qqbot/, "提示只应出现一次");

	await stop(second);
	await stop(first);
});

test("/status 显示当前 bot 与工作目录", async () => {
	writeConfig({ qqbots: [{ name: "gamma", appId: "810011", appSecret: "a" }] });
	const h = createHarness();
	await startSession(h);
	h.state.claimNote = null;
	h.sent.length = 0;
	await h.send("/status");
	const text = h.sent.at(-1).text;
	assert.match(text, /bot: gamma \(…0011\) · cwd: /);
	assert.ok(text.includes(process.cwd()), "应带上当前工作目录");
	await stop(h, "quit");
});

test("换进程接管：提示里带新实例的工作目录，日志里有新旧 cwd", async () => {
	writeConfig({ qqbots: [{ name: "delta", appId: "810021", appSecret: "a" }] });
	// 伪造「上一个进程」留下的 owner 记录
	fs.writeFileSync(
		ownerPath("810021"),
		JSON.stringify({
			account: "delta",
			appId: "810021",
			pid: 999999,
			cwd: "D:\\old\\repo",
			claimedAt: new Date().toISOString(),
		}),
		"utf8",
	);
	const h = createHarness();
	await startSession(h);
	assert.equal(h.state.account?.name, "delta");
	h.sent.length = 0;
	await h.send("/status");
	const text = h.sent.at(-1).text;
	assert.match(text, /已由新实例接管/);
	assert.ok(text.includes(`当前工作目录 ${process.cwd()}`), "换进程提示必须包含工作目录");
	await stop(h, "quit");
});

test("别人 reload 留下的预约窗口内不抢，改抢下一个", async () => {
	writeConfig({
		qqbots: [
			{ name: "busy", appId: "810031", appSecret: "a" },
			{ name: "free", appId: "810032", appSecret: "b" },
		],
	});
	fs.writeFileSync(
		ownerPath("810031"),
		JSON.stringify({
			account: "busy",
			appId: "810031",
			pid: 999998,
			cwd: "D:\\other",
			claimedAt: new Date().toISOString(),
			releasedAt: new Date().toISOString(),
			releaseReason: "reload",
			reservedUntil: Date.now() + 30000,
		}),
		"utf8",
	);
	const h = createHarness();
	await startSession(h);
	assert.equal(h.state.account?.name, "free", "预约中的 bot 不许抢");
	await stop(h, "quit");
});

test("全部在线 → 本进程不接入，但保留重扫", async () => {
	writeConfig({
		qqbots: [
			{ name: "x", appId: "810041", appSecret: "a" },
			{ name: "y", appId: "810042", appSecret: "b" },
		],
	});
	const holderA = await lock.tryAcquireLock(path.join(agentDir, "pi-qqbot-810041.lock"));
	const holderB = await lock.tryAcquireLock(path.join(agentDir, "pi-qqbot-810042.lock"));
	assert.ok(holderA && holderB, "测试前置：先占住两个 bot");

	const h = createHarness();
	await startSession(h);
	assert.equal(h.state.account, null, "全在线时不应接入");
	assert.ok(h.state.stopRetry, "应保留重扫，否则别人退出后没人接管");
	assert.equal(h.state.gateway, null);

	h.state.stopRetry?.();
	await holderA();
	await holderB();
});

test("session_shutdown：reload 留预约、quit 不留", async () => {
	writeConfig({ qqbots: [{ name: "eps", appId: "810051", appSecret: "a" }] });

	const reloader = createHarness();
	await startSession(reloader);
	await stop(reloader, "reload");
	const reserved = lock.readOwner("810051");
	assert.equal(reserved?.releaseReason, "reload");
	assert.ok(reserved.reservedUntil > Date.now(), "reload 后应留预约窗口");
	assert.equal(reloader.state.releaseLock, null, "锁应已释放");

	const quitter = createHarness();
	await startSession(quitter);
	assert.equal(quitter.state.account?.name, "eps", "同一进程（同 pid）可以直接拿回预约中的自己的 bot");
	await stop(quitter, "quit");
	const afterQuit = lock.readOwner("810051");
	assert.equal(afterQuit?.reservedUntil, undefined, "真正退出不应留预约");
});

test("PI_QQBOT_ACCOUNT 钉选：只接指定账号；名字不存在则不接", async () => {
	writeConfig({
		qqbots: [
			{ name: "one", appId: "810061", appSecret: "a" },
			{ name: "two", appId: "810062", appSecret: "b" },
		],
	});

	process.env.PI_QQBOT_ACCOUNT = "two";
	const pinned = createHarness();
	await startSession(pinned);
	assert.equal(pinned.state.account?.name, "two", "钉选应跳过列表顺序");
	await stop(pinned, "quit");

	process.env.PI_QQBOT_ACCOUNT = "no-such-bot";
	const missing = createHarness();
	await startSession(missing);
	assert.equal(missing.state.account, null, "名字不存在时不应乱接");
	delete process.env.PI_QQBOT_ACCOUNT;
});

test("第一个 bot 凭据无效 → 放锁、跳过、改接下一个", async () => {
	writeConfig({
		qqbots: [
			{ name: "bad", appId: "810071", appSecret: "x" },
			{ name: "good", appId: "810072", appSecret: "y" },
		],
	});
	const h = createHarness(async (account) => {
		if (account.name === "bad") throw new Error("getAppAccessToken 被拒: code=100016 invalid appid or secret");
		return { getToken: async () => "fake-token" };
	});
	await startSession(h);
	assert.equal(h.state.account?.name, "good", "凭据坏的 bot 应被跳过，而不是占着槽位");

	// 坏 bot 的锁必须已经放掉（否则别的进程也接不上）
	const lockPath = path.join(agentDir, "pi-qqbot-810071.lock");
	const probe = await lock.tryAcquireLock(lockPath);
	assert.ok(probe, "凭据无效时应该放锁");
	await probe();

	assert.equal(h.state.stopRetry, null, "已经接上了就不该再重扫");
	await stop(h, "quit");
});

test("所有 bot 凭据都无效 → 不接入、也不空转重扫", async () => {
	writeConfig({
		qqbots: [
			{ name: "bad1", appId: "810081", appSecret: "x" },
			{ name: "bad2", appId: "810082", appSecret: "y" },
		],
	});
	const h = createHarness(async () => {
		throw new Error("getAppAccessToken 被拒: code=100016 invalid appid or secret");
	});
	await startSession(h);
	assert.equal(h.state.account, null);
	assert.equal(h.state.stopRetry, null, "全废了就不该留重扫定时器空转");
	await stop(h, "quit");
});

test("本机直接对话不注入；第一条 QQ 消息的 run 才注入说明，且每会话一次", async () => {
	writeConfig({ qqbots: [{ name: "rp", appId: "810091", appSecret: "a" }] });
	const h = createHarness();
	await startSession(h);
	h.state.claimNote = null;

	// 扩展刚载入 / 本机 TUI 自己跟 pi 对话：什么都不加
	const local = { promptGuidelines: [], sections: {} };
	await h.emit("before_agent_start", { messageType: "user", prompt: "本机的问题", systemPromptOptions: local });
	assert.deepEqual(local.promptGuidelines, []);
	assert.deepEqual(local.sections, {});

	// 本地指令不派发给 pi，也不该注入
	await h.send("/status");
	assert.equal(h.state.remoteNotified, false);

	// 第一条 QQ 消息：pi 真正开跑时才注入
	await h.send("你好");
	const first = { promptGuidelines: [], sections: {} };
	await h.emit("before_agent_start", { messageType: "user", prompt: "你好", systemPromptOptions: first });
	assert.equal(first.promptGuidelines.length, 3);
	assert.match(first.sections["qq-remote-context"], /远程 QQ 私聊用户/);
	assert.match(first.sections["qq-remote-context"], /mcp__screenshot/);
	assert.equal(h.state.remoteNotified, true);

	// 同一轮重复触发（如压缩后重试）：不叠加
	await h.emit("before_agent_start", { messageType: "user", prompt: "你好", systemPromptOptions: first });
	assert.equal(first.promptGuidelines.length, 3);
	assert.equal(Object.keys(first.sections).length, 1);

	// 第二条消息：只带规则，不再带说明
	await h.emit("agent_settled", {});
	await h.send("再问一句");
	const second = { promptGuidelines: [], sections: {} };
	await h.emit("before_agent_start", { messageType: "user", prompt: "再问一句", systemPromptOptions: second });
	assert.equal(second.promptGuidelines.length, 3);
	assert.deepEqual(second.sections, {}, "每会话只提醒一次");

	// 压缩后重新注入
	await h.emit("agent_settled", {});
	await h.emit("session_compact", { reason: "threshold" });
	await h.send("压缩之后");
	const third = { promptGuidelines: [], sections: {} };
	await h.emit("before_agent_start", { messageType: "user", prompt: "压缩之后", systemPromptOptions: third });
	assert.match(third.sections["qq-remote-context"], /远程 QQ 私聊用户/);

	await h.emit("agent_settled", {});
	await stop(h, "quit");
});

test("remote.notice=false 只关说明；remote.extra 追加在说明末尾", async () => {
	writeConfig({ qqbots: [{ name: "rp2", appId: "810092", appSecret: "a" }], remote: { notice: false } });
	const off = createHarness();
	await startSession(off);
	await off.send("你好");
	const offFirst = { promptGuidelines: [], sections: {} };
	await off.emit("before_agent_start", { messageType: "user", prompt: "你好", systemPromptOptions: offFirst });
	assert.deepEqual(offFirst.sections, {}, "notice=false 时不该有说明");
	assert.equal(offFirst.promptGuidelines.length, 3, "规则仍生效");
	await off.emit("agent_settled", {});
	await stop(off, "quit");

	writeConfig({ qqbots: [{ name: "rp3", appId: "810093", appSecret: "a" }], remote: { extra: "别的都听用户的。" } });
	const h = createHarness();
	await startSession(h);
	await h.send("你好");
	const first = { promptGuidelines: [], sections: {} };
	await h.emit("before_agent_start", { messageType: "user", prompt: "你好", systemPromptOptions: first });
	assert.match(first.sections["qq-remote-context"], /别的都听用户的。$/);
	await h.emit("agent_settled", {});
	await stop(h, "quit");
});

test("remote.guidelines=false 只关规则；本机对话始终不注入", async () => {
	writeConfig({ qqbots: [{ name: "rp4", appId: "810094", appSecret: "a" }], remote: { guidelines: false } });
	const h = createHarness();
	await startSession(h);

	const local = { promptGuidelines: [], sections: {} };
	await h.emit("before_agent_start", { messageType: "user", prompt: "本机", systemPromptOptions: local });
	assert.deepEqual(local.promptGuidelines, []);
	assert.deepEqual(local.sections, {});

	await h.send("你好");
	const first = { promptGuidelines: [], sections: {} };
	await h.emit("before_agent_start", { messageType: "user", prompt: "你好", systemPromptOptions: first });
	assert.equal(first.promptGuidelines.length, 0);
	assert.match(first.sections["qq-remote-context"], /远程 QQ 私聊用户/);

	await h.emit("agent_settled", {});
	await stop(h, "quit");
});

test("同一会话内本机接管：下一轮更正一次「远程前提作废」，之后不再加", async () => {
	writeConfig({ qqbots: [{ name: "rp5", appId: "810095", appSecret: "a" }] });
	const h = createHarness();
	await startSession(h);

	// 第一轮来自 QQ
	await h.send("你好");
	const qqRun = { promptGuidelines: [], sections: {} };
	await h.emit("before_agent_start", { messageType: "user", prompt: "你好", systemPromptOptions: qqRun });
	assert.match(qqRun.sections["qq-remote-context"], /远程 QQ 私聊用户/);
	assert.equal(h.state.lastRunOrigin, "qq");

	h.sent.length = 0;
	await h.send("/status");
	assert.match(h.sent.at(-1).text, /来源: QQ（远程）/);

	// QQ run 还在跑时插话：不算接管（没有新的 run）
	await h.emit("input", { text: "中途插一句", source: "interactive" });
	assert.equal(h.state.localHandoffPending, false);

	await h.emit("agent_settled", {});

	// 用户回到电脑前，TUI 直接打字：下一轮更正一次
	await h.emit("input", { text: "本机继续", source: "interactive" });
	assert.equal(h.state.localHandoffPending, true);

	const local1 = { promptGuidelines: [], sections: {} };
	await h.emit("before_agent_start", { messageType: "user", prompt: "本机继续", systemPromptOptions: local1 });
	assert.match(local1.sections["qq-local-handoff"], /本机用户/);
	assert.equal(local1.sections["qq-remote-context"], undefined, "远程前提不应再注入");
	assert.deepEqual(local1.promptGuidelines, [], "本机轮不加远程规则");
	assert.equal(h.state.localHandoffPending, false);
	assert.equal(h.state.lastRunOrigin, "local");

	// 连续本机对话：只更正一次
	await h.emit("agent_settled", {});
	await h.emit("input", { text: "再来一句", source: "interactive" });
	const local2 = { promptGuidelines: [], sections: {} };
	await h.emit("before_agent_start", { messageType: "user", prompt: "再来一句", systemPromptOptions: local2 });
	assert.deepEqual(local2.sections, {}, "只更正一次");
	assert.deepEqual(local2.promptGuidelines, []);

	await h.emit("agent_settled", {});
	await stop(h, "quit");
});

test("交接待定会被新的 QQ 轮覆盖；扩展来源的 input 不算本机接管", async () => {
	writeConfig({ qqbots: [{ name: "rp6", appId: "810096", appSecret: "a" }] });
	const h = createHarness();
	await startSession(h);

	await h.send("你好");
	await h.emit("before_agent_start", {
		messageType: "user",
		prompt: "你好",
		systemPromptOptions: { promptGuidelines: [], sections: {} },
	});
	await h.emit("agent_settled", {});
	assert.equal(h.state.lastRunOrigin, "qq");

	// 本机输入待定，但用户紧接着又发了 QQ 消息
	await h.emit("input", { text: "本机草稿", source: "interactive" });
	assert.equal(h.state.localHandoffPending, true);
	await h.send("QQ 又来");
	const qq2 = { promptGuidelines: [], sections: {} };
	await h.emit("before_agent_start", { messageType: "user", prompt: "QQ 又来", systemPromptOptions: qq2 });
	assert.equal(h.state.localHandoffPending, false, "新的 QQ 轮应作废本机更正");
	assert.equal(qq2.sections["qq-local-handoff"], undefined);
	assert.equal(qq2.sections["qq-remote-context"], undefined, "完整说明每会话一次");
	assert.equal(qq2.promptGuidelines.length, 3);
	await h.emit("agent_settled", {});

	// 扩展自己派发的消息（source=extension）不算接管
	await h.emit("input", { text: "/qq pick 1", source: "extension" });
	assert.equal(h.state.localHandoffPending, false);

	await stop(h, "quit");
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
