/**
 * 「以下对话来自远程用户」提醒的文案与配置归一化测试（纯逻辑，不联网）。
 *
 * 运行：node test/remote-notice.test.mjs
 */
import assert from "node:assert/strict";

const { createJiti } = await import("jiti");
const jiti = createJiti(import.meta.url, { interopDefault: true });
const mod = await jiti.import("../remote.ts");

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test("缺字段/老配置 → 补齐默认值（notice、guidelines 开，extra 空）", () => {
	assert.equal(mod.REMOTE_NOTICE_SECTION, "qq-remote-context", "系统提示 section 的 tag 保持稳定");
	assert.deepEqual(mod.resolveRemoteConfig(undefined), { notice: true, guidelines: true, extra: "" });
	assert.deepEqual(mod.resolveRemoteConfig({}), { notice: true, guidelines: true, extra: "" });
	assert.deepEqual(mod.resolveRemoteConfig(null), { notice: true, guidelines: true, extra: "" });
	assert.deepEqual(mod.resolveRemoteConfig({ remote: {} }), { notice: true, guidelines: true, extra: "" });
});

test("单个字段可关，其他保留默认；extra 去首尾空白", () => {
	assert.deepEqual(mod.resolveRemoteConfig({ remote: { notice: false } }), {
		notice: false,
		guidelines: true,
		extra: "",
	});
	assert.deepEqual(mod.resolveRemoteConfig({ remote: { guidelines: false, extra: "  只回中文。  " } }), {
		notice: true,
		guidelines: false,
		extra: "只回中文。",
	});
});

test("提醒文案包含关键约定：远程用户、锁屏、点名禁用截屏类工具、离屏渲染、qq_send_file", () => {
	const text = mod.buildRemoteNotice(mod.resolveRemoteConfig(undefined));
	for (const keyword of [
		"远程 QQ 私聊用户",
		"锁屏",
		"mcp__screenshot",
		"mcp__winui",
		"离屏渲染",
		"qq_send_file",
		"不必回复本条",
		"简明扼要",
	]) {
		assert.ok(text.includes(keyword), `文案缺少「${keyword}」`);
	}
	assert.ok(!text.includes("1900"), "不再写具体分片字节数，改成「简明扼要」");
	assert.ok(text.includes("只有确实需要判断是否锁屏时"), "应保留「需要时可截一次桌面确认」的例外");
});

test("extra 追加在文案末尾；为空时不产生空尾行", () => {
	const base = mod.buildRemoteNotice(mod.resolveRemoteConfig(undefined));
	const withExtra = mod.buildRemoteNotice(mod.resolveRemoteConfig({ remote: { extra: "别的都听用户的。" } }));
	assert.equal(withExtra, `${base}\n\n别的都听用户的。`);
	assert.ok(!base.endsWith("\n"), "默认文案结尾不应有空行");
});

test("系统规则三条、都比首条提醒短（每轮都随系统提示发送）", () => {
	const guidelines = mod.buildRemoteGuidelines();
	assert.equal(guidelines.length, 3);
	assert.ok(guidelines.every((line) => line.length > 0 && line.length < 200));
	assert.match(guidelines[0], /远程 QQ 用户/);
	assert.match(guidelines[1], /锁屏/);
	assert.match(guidelines[1], /离屏渲染/);
	assert.match(guidelines[2], /人工/);
});

test("本机接管更正：section tag 稳定，明确「远程前提作废」与本机可截屏", () => {
	assert.equal(mod.LOCAL_HANDOFF_SECTION, "qq-local-handoff");
	const text = mod.buildLocalHandoffNotice();
	assert.match(text, /本机用户/);
	assert.match(text, /前提作废/);
	assert.match(text, /截屏/);
	assert.match(text, /qq_send_file/);
	assert.ok(!text.includes("远程 QQ 私聊用户"), "更正不应重复远程说明");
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
