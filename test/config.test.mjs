/**
 * 配置层测试：v1 单 bot 兼容 / v2 多 bot 数组 / 逐键覆盖 / 去重与错误处理。
 *
 * 运行：node test/config.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-qqbot-config-test-"));
process.env.USERPROFILE = tmpHome;
process.env.HOME = tmpHome;
const agentDir = path.join(tmpHome, ".pi", "agent");
fs.mkdirSync(agentDir, { recursive: true });
const configPath = path.join(agentDir, "pi-qqbot.json");

const { createJiti } = await import("jiti");
const jiti = createJiti(import.meta.url, { interopDefault: true });
const mod = await jiti.import("../config.ts");

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const write = (value) => {
	if (value === null) {
		fs.rmSync(configPath, { force: true });
		return;
	}
	fs.writeFileSync(configPath, JSON.stringify(value, null, 2), "utf8");
};

const clearEnv = () => {
	delete process.env.PI_QQBOT_APPID;
	delete process.env.PI_QQBOT_APPSECRET;
	delete process.env.QQ_BOT_APPID;
	delete process.env.QQ_BOT_APPSECRET;
	delete process.env.PI_QQBOT_ACCOUNT;
	delete process.env.PI_QQBOT_PROGRESS_MS;
};

// ---------------------------------------------------------------------------

test("v1 单 bot 格式 → 一个 default 账号，行为与 1.x 一致", () => {
	clearEnv();
	write({
		appId: "1903340143",
		appSecret: "s1",
		sandbox: true,
		allowlist: ["u1"],
		queue: { max: 3 },
		progress: { enabled: false, intervalMs: 5000 },
	});
	const { accounts, errors } = mod.loadAccounts();
	assert.deepEqual(errors, []);
	assert.equal(accounts.length, 1);
	assert.equal(accounts[0].name, "default");
	assert.equal(accounts[0].appId, "1903340143");
	const cfg = accounts[0].config;
	assert.equal(cfg.appSecret, "s1");
	assert.equal(cfg.sandbox, true);
	assert.deepEqual(cfg.allowlist, ["u1"]);
	assert.equal(cfg.queue.max, 3);
	assert.equal(cfg.queue.ack, true, "未覆盖的队列字段应保留默认值");
	assert.equal(cfg.progress.enabled, false);
	assert.equal(cfg.progress.intervalMs, 5000);
	assert.deepEqual(cfg.approve.tools, ["bash", "powershell", "write", "edit"]);
});

test("v1 格式仅靠环境变量也能起来（且 env 覆盖文件）", () => {
	clearEnv();
	write({ appId: "file-id", appSecret: "file-secret" });
	process.env.PI_QQBOT_APPID = "env-id";
	process.env.PI_QQBOT_APPSECRET = "env-secret";
	const { accounts } = mod.loadAccounts();
	assert.equal(accounts.length, 1);
	assert.equal(accounts[0].appId, "env-id");
	assert.equal(accounts[0].config.appSecret, "env-secret");
	clearEnv();
});

test("旧名 QQ_BOT_APPID/SECRET 作为弃用别名仍可用，但 PI_QQBOT_ 优先", () => {
	clearEnv();
	write(null);
	process.env.QQ_BOT_APPID = "legacy-id";
	process.env.QQ_BOT_APPSECRET = "legacy-secret";
	let { accounts } = mod.loadAccounts();
	assert.equal(accounts.length, 1, "旧名不应直接断掉");
	assert.equal(accounts[0].appId, "legacy-id");
	assert.equal(accounts[0].config.appSecret, "legacy-secret");

	// 两个都设：自带前缀的赢（避免「设了新名却没生效」的困惑）
	process.env.PI_QQBOT_APPID = "new-id";
	process.env.PI_QQBOT_APPSECRET = "new-secret";
	({ accounts } = mod.loadAccounts());
	assert.equal(accounts[0].appId, "new-id");
	assert.equal(accounts[0].config.appSecret, "new-secret");
	clearEnv();
});

test("v2 多 bot：保持配置顺序，name 缺省为 bot-<appId 后6位>", () => {
	clearEnv();
	write({
		qqbots: [
			{ appId: "1903340143", appSecret: "a" },
			{ name: "work", appId: "1020123456", appSecret: "b" },
		],
	});
	const { accounts, errors } = mod.loadAccounts();
	assert.deepEqual(errors, []);
	assert.deepEqual(accounts.map((a) => a.name), ["bot-340143", "work"]);
	assert.deepEqual(accounts.map((a) => a.appId), ["1903340143", "1020123456"]);
});

test("v2 逐键覆盖：账号写了 queue.ack 不会弄丢全局 queue.max", () => {
	clearEnv();
	write({
		queue: { max: 7, ack: true },
		progress: { enabled: true, intervalMs: 12000 },
		sandbox: false,
		qqbots: [
			{ name: "a", appId: "1", appSecret: "x", queue: { ack: false }, sandbox: true },
			{ name: "b", appId: "2", appSecret: "y" },
		],
	});
	const { accounts } = mod.loadAccounts();
	const a = accounts[0].config;
	const b = accounts[1].config;
	assert.equal(a.queue.ack, false, "账号覆盖生效");
	assert.equal(a.queue.max, 7, "全局值应保留");
	assert.equal(a.sandbox, true);
	assert.equal(b.queue.ack, true, "另一个账号不受影响");
	assert.equal(b.sandbox, false);
	assert.equal(b.progress.intervalMs, 12000);
});

test("files.forceApproval：默认 false，全局与账号逐键覆盖", () => {
	clearEnv();
	write({
		files: { forceApproval: true },
		qqbots: [
			{ name: "a", appId: "1", appSecret: "x", files: { forceApproval: false } },
			{ name: "b", appId: "2", appSecret: "y" },
		],
	});
	const { accounts } = mod.loadAccounts();
	const a = accounts[0].config;
	const b = accounts[1].config;
	assert.equal(a.files.forceApproval, false, "账号覆盖生效");
	assert.equal(a.files.enabled, true, "同节其他键继承默认");
	assert.equal(b.files.forceApproval, true, "全局默认生效");
});

test("remote：全局默认 + 账号逐键覆盖", () => {
	clearEnv();
	write({
		remote: { notice: false, extra: "全局补充" },
		qqbots: [
			{ name: "a", appId: "1", appSecret: "x", remote: { guidelines: false } },
			{ name: "b", appId: "2", appSecret: "y" },
		],
	});
	const { accounts } = mod.loadAccounts();
	const a = accounts[0].config.remote;
	const b = accounts[1].config.remote;
	assert.deepEqual(a, { notice: false, guidelines: false, extra: "全局补充" });
	assert.deepEqual(b, { notice: false, guidelines: true, extra: "全局补充" });
});

test("v2 凭据缺失/重复 appId/重名 → 跳过该条并报错，其余仍可用", () => {
	clearEnv();
	write({
		qqbots: [
			{ name: "ok", appId: "1", appSecret: "x" },
			{ name: "no-secret", appId: "2" },
			{ name: "dup-appid", appId: "1", appSecret: "z" },
			{ name: "ok", appId: "3", appSecret: "w" },
			{ name: "ok2", appId: "4", appSecret: "v" },
		],
	});
	const { accounts, errors } = mod.loadAccounts();
	assert.deepEqual(accounts.map((a) => a.name), ["ok", "ok2"]);
	assert.equal(errors.length, 3, `应报 3 条错误，实际: ${JSON.stringify(errors)}`);
	assert.ok(errors.some((e) => e.includes("缺少 appId 或 appSecret")));
	assert.ok(errors.some((e) => e.includes("重复")));
});

test("v2 与顶层 appId 混写、空数组 → 报错且不返回账号（不静默空转）", () => {
	clearEnv();
	write({ appId: "1", appSecret: "x", qqbots: [{ appId: "2", appSecret: "y" }] });
	let r = mod.loadAccounts();
	assert.equal(r.accounts.length, 0);
	assert.equal(r.errors.length, 1);
	assert.match(r.errors[0], /同时出现/);

	write({ qqbots: [] });
	r = mod.loadAccounts();
	assert.equal(r.accounts.length, 0);
	assert.match(r.errors[0], /空数组/);
});

test("什么都没配 → 空列表（插件不启用）", () => {
	clearEnv();
	write(null);
	const { accounts, errors } = mod.loadAccounts();
	assert.deepEqual(accounts, []);
	assert.deepEqual(errors, []);
	assert.equal(mod.loadConfig(), null);
});

test("loadConfig() 兼容旧调用，返回首个账号" , () => {
	clearEnv();
	write({ qqbots: [{ name: "first", appId: "1", appSecret: "x" }, { name: "second", appId: "2", appSecret: "y" }] });
	const cfg = mod.loadConfig();
	assert.equal(cfg.appId, "1");
});

test("PI_QQBOT_PROGRESS_MS 仍能覆盖 push 间隔；pinnedAccountName 读 PI_QQBOT_ACCOUNT", () => {
	clearEnv();
	write({ appId: "1", appSecret: "x", progress: { intervalMs: 9000 } });
	assert.equal(mod.loadAccounts().accounts[0].config.progress.intervalMs, 9000);
	process.env.PI_QQBOT_PROGRESS_MS = "1234";
	assert.equal(mod.loadAccounts().accounts[0].config.progress.intervalMs, 1234);
	clearEnv();
	assert.equal(mod.pinnedAccountName(), null);
	process.env.PI_QQBOT_ACCOUNT = " work ";
	assert.equal(mod.pinnedAccountName(), "work");
	clearEnv();
});

test("配置 JSON 损坏 → 报错并拒绝启动（不静默用默认值）", () => {
	clearEnv();
	fs.writeFileSync(configPath, "{ bad json", "utf8");
	process.env.PI_QQBOT_APPID = "env-id";
	process.env.PI_QQBOT_APPSECRET = "env-secret";
	const { accounts, errors } = mod.loadAccounts();
	assert.equal(accounts.length, 0);
	assert.equal(errors.length, 1);
	assert.match(errors[0], /JSON/);
	clearEnv();
});

test("非法 allowlist 跳过该账号；NaN/非法数值回退默认值", () => {
	clearEnv();
	write({ qqbots: [{ name: "bad", appId: "1", appSecret: "x", allowlist: "u1" }] });
	let r = mod.loadAccounts();
	assert.equal(r.accounts.length, 0);
	assert.match(r.errors[0], /allowlist/);

	write({
		attachments: { maxBytes: "abc" },
		files: { maxBytes: NaN },
		qqbots: [{ name: "ok", appId: "2", appSecret: "y", allowlist: ["u1"] }],
	});
	r = mod.loadAccounts();
	assert.equal(r.accounts.length, 1);
	const cfg = r.accounts[0].config;
	assert.ok(Number.isFinite(cfg.attachments.maxBytes) && cfg.attachments.maxBytes > 0);
	assert.ok(Number.isFinite(cfg.files.maxBytes) && cfg.files.maxBytes > 0);
	assert.deepEqual(cfg.allowlist, ["u1"]);
	assert.deepEqual(r.errors, []);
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
