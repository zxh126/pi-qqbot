/**
 * 自我更新（selfupdate.ts）的纯逻辑测试：版本比较、输出解析、流程编排、意图识别、路由门禁。
 * 不联网、不真跑 pi update（runner 全部注入）。
 *
 * 运行：node test/selfupdate.test.mjs
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";

const { createJiti } = await import("jiti");
const jiti = createJiti(import.meta.url, { interopDefault: true });
const m = await jiti.import("../selfupdate.ts");
const slash = await jiti.import("../slash.ts");

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// ---------------------------------------------------------------------------
// 版本比较与解析
// ---------------------------------------------------------------------------

test("compareVersions：逐段比较，prerelease < 正式版", () => {
	assert.ok(m.compareVersions("2.4.0", "2.3.0") > 0);
	assert.ok(m.compareVersions("2.10.0", "2.9.9") > 0, "数字比较不是字符串比较");
	assert.ok(m.compareVersions("3.0.0", "2.99.99") > 0);
	assert.equal(m.compareVersions("2.3.0", "2.3.0"), 0);
	assert.ok(m.compareVersions("2.3.0-beta.1", "2.3.0") < 0);
	assert.ok(m.compareVersions("2.3.0", "2.3.0-beta.1") > 0);
	assert.ok(m.compareVersions("2.4.0-beta.2", "2.4.0-beta.1") > 0);
});

test("parseVersionOutput：能从 npm 的 warning 噪声里捞出版本", () => {
	assert.equal(m.parseVersionOutput("2.4.0\n"), "2.4.0");
	assert.equal(m.parseVersionOutput("npm warn Unknown config \"home\"\n2.4.1"), "2.4.1");
	assert.equal(m.parseVersionOutput("2.4.0-beta.3"), "2.4.0-beta.3");
	assert.equal(m.parseVersionOutput(""), null);
});

test("installedVersion：读到的是本包 package.json 的版本", () => {
	const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
	const version = m.installedVersion(root);
	assert.match(version ?? "", /^\d+\.\d+\.\d+$/, `仓库版本应是合法 semver：${version}`);
	assert.equal(m.installedVersion(path.join(root, "不存在的目录")), null);
});

// ---------------------------------------------------------------------------
// 流程编排（deps 注入）
// ---------------------------------------------------------------------------

function makeDeps({ current = "2.3.0", latest = "2.4.0", afterVersion = null, updateOk = true } = {}) {
	const replies = [];
	let reloads = 0;
	let updateCalls = 0;
	const deps = {
		currentVersion: current,
		checkLatest: async () => (latest === null ? { ok: false, error: "ECONNREFUSED" } : { ok: true, version: latest }),
		applyUpdate: async () => {
			updateCalls += 1;
			return updateOk ? { ok: true } : { ok: false, error: "pi update 失败（exit 1）" };
		},
		versionAfterUpdate: () => afterVersion ?? current,
		reply: async (text) => replies.push(text),
		reload: async () => {
			reloads += 1;
		},
	};
	return { deps, replies, get reloads() { return reloads; }, get updateCalls() { return updateCalls; } };
}

test("已是最新 → 不调 update、不 reload", async () => {
	const env = makeDeps({ current: "2.4.0", latest: "2.4.0" });
	const outcome = await m.runSelfUpdate(env.deps);
	assert.equal(outcome, "already-latest");
	assert.equal(env.updateCalls, 0);
	assert.equal(env.reloads, 0);
	assert.match(env.replies.at(-1), /已是最新/);
});

test("有新版 → update + reload，回复带版本号", async () => {
	const env = makeDeps({ current: "2.3.0", latest: "2.4.0", afterVersion: "2.4.0" });
	const outcome = await m.runSelfUpdate(env.deps);
	assert.equal(outcome, "updated");
	assert.equal(env.updateCalls, 1);
	assert.equal(env.reloads, 1, "版本校验通过后必须重载");
	assert.ok(env.replies.some((text) => text.includes("2.3.0 → v2.4.0")));
	assert.ok(env.replies.at(-1).includes("重载"));
});

test("检查失败 → 不 update、不 reload", async () => {
	const env = makeDeps({ latest: null });
	const outcome = await m.runSelfUpdate(env.deps);
	assert.equal(outcome, "check-failed");
	assert.equal(env.updateCalls, 0);
	assert.equal(env.reloads, 0);
	assert.match(env.replies.at(-1), /查询最新版本失败/);
});

test("update 失败 → 不 reload，错误回给用户", async () => {
	const env = makeDeps({ latest: "2.4.0", updateOk: false });
	const outcome = await m.runSelfUpdate(env.deps);
	assert.equal(outcome, "update-failed");
	assert.equal(env.reloads, 0);
	assert.match(env.replies.at(-1), /更新失败/);
});

test("版本不一致（比如 package.json 被提前改过导致 pi update 跳过）→ 不 reload", async () => {
	const env = makeDeps({ latest: "2.4.0", afterVersion: "2.3.0" });
	const outcome = await m.runSelfUpdate(env.deps);
	assert.equal(outcome, "version-mismatch");
	assert.equal(env.reloads, 0);
	assert.match(env.replies.at(-1), /不重载/);
});

test("applyUpdate：pi update 说「已是最新」时不算成功", async () => {
	const runner = async (command) => {
		assert.equal(command, "pi update npm:@zxh126/pi-qqbot");
		return { code: 0, stdout: "Skipping update: already at latest version", stderr: "" };
	};
	const result = await m.applyUpdate(runner);
	assert.equal(result.ok, false);
	assert.match(result.error, /已是最新/);
});

test("checkLatestVersion：runner 抛异常时返回结构化错误", async () => {
	const result = await m.checkLatestVersion(async () => {
		throw new Error("boom");
	});
	assert.equal(result.ok, false);
	assert.match(result.error, /boom/);
});

// ---------------------------------------------------------------------------
// 意图识别与路由门禁
// ---------------------------------------------------------------------------

test("isUpdateSelfIntent：认口令，不认单字「更新」", () => {
	for (const text of ["更新自己", "升级自己", "帮我更新一下插件", "自更新", "更新pi-qqbot", "升级qqbot"]) {
		assert.equal(m.isUpdateSelfIntent(text), true, `应识别：${text}`);
	}
	for (const text of ["更新", "更新一下这个文件", "升级固件", "帮我更新 models.json", "/update"]) {
		assert.equal(m.isUpdateSelfIntent(text), false, `不该识别：${text}`);
	}
});

test("路由门禁：/update 受 commands.allowUpdate 控制", async () => {
	const sent = [];
	const deps = {
		listPiCommands: () => [],
		dispatch: (text) => {
			sent.push(text);
			return "dispatched";
		},
		reply: async (text) => sent.push(text),
		busy: false,
		cfg: { ...slash.DEFAULT_COMMANDS, allowUpdate: false },
		log: () => {},
	};
	await slash.routeSlash(deps, "/update");
	assert.match(sent.at(-1), /被禁用/, "默认关闭时要拒绝");
	assert.equal(sent.filter((text) => text === "/qq update").length, 0);

	await slash.routeSlash({ ...deps, cfg: { ...slash.DEFAULT_COMMANDS, allowUpdate: true } }, "/update");
	assert.equal(sent.at(-1), "/qq update", "开启后改派 /qq update");
});

test("TAKEOVER 注册了 update 且需要空闲", () => {
	assert.equal(slash.TAKEOVER.update.sub, "update");
	assert.equal(slash.TAKEOVER.update.needsIdle, true);
	assert.equal(slash.DEFAULT_COMMANDS.allowUpdate, false);
});

// ---------------------------------------------------------------------------

test("compareVersions：prerelease 数字段按数值比较（beta.10 > beta.9）", () => {
	assert.ok(m.compareVersions("2.4.0-beta.10", "2.4.0-beta.9") > 0);
	assert.ok(m.compareVersions("2.4.0-beta.9", "2.4.0-beta.10") < 0);
	assert.ok(m.compareVersions("2.4.0-beta.2", "2.4.0-beta") > 0);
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

console.log(`\n${tests.length - failed}/${tests.length} passed`);
if (failed > 0) process.exit(1);
