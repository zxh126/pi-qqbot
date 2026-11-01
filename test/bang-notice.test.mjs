/**
 * `!` / `!!` shell 前缀的识别与回执测试（纯逻辑，不联网）。
 *
 * 背景：`!` / `!!` 只在 pi 的 TUI / RPC 前端被当成 shell 命令（`interactive-mode` 的
 * `text.startsWith("!")`、RPC 的 `bash` 控制命令），扩展 API 没有等价能力。所以 QQ 侧
 * 既不能执行，也不该把 `!ls` 当聊天丢给模型 —— 必须回执说清楚。
 *
 * 运行：node test/bang-notice.test.mjs
 */
import assert from "node:assert/strict";

const { createJiti } = await import("jiti");
const jiti = createJiti(import.meta.url, { interopDefault: true });
const { parseBangCommand, bangNotice, routeSlash, DEFAULT_COMMANDS } = await jiti.import("../slash.ts");

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

function routeEnv() {
	const dispatched = [];
	const replies = [];
	return {
		dispatched,
		replies,
		deps: {
			listPiCommands: () => [{ name: "usage", source: "extension" }],
			dispatch: (text, options) => {
				dispatched.push({ text, options });
				return "dispatched";
			},
			reply: async (text) => {
				replies.push(text);
			},
			busy: false,
			cfg: { ...DEFAULT_COMMANDS },
			log: () => {},
		},
	};
}

test("! 与 !! 都能识别，命令内容去空白", () => {
	assert.deepEqual(parseBangCommand("!ls"), { prefix: "!", command: "ls" });
	assert.deepEqual(parseBangCommand("!!ls -la"), { prefix: "!!", command: "ls -la" });
	assert.deepEqual(parseBangCommand("!! df -h"), { prefix: "!!", command: "df -h" });
	assert.deepEqual(parseBangCommand("  ! git status  "), { prefix: "!", command: "git status" });
});

test("全角 ！/！！ 也认（中文输入法）", () => {
	assert.deepEqual(parseBangCommand("！ls"), { prefix: "!", command: "ls" });
	assert.deepEqual(parseBangCommand("！！ls"), { prefix: "!!", command: "ls" });
});

test("不是命令行的一律退回普通文本", () => {
	for (const text of ["!", "!!", "!!!", "!!!ls", "你好", "你好!", "感叹号！", "/status", ""]) {
		assert.equal(parseBangCommand(text), null, `不应识别为 bang: ${JSON.stringify(text)}`);
	}
});

test("回执说清不支持、区分 ! 与 !! 的语义、并给出替代做法", () => {
	const single = bangNotice({ prefix: "!", command: "ls" });
	assert.match(single, /不支持 ! 命令/);
	assert.match(single, /没有执行/);
	assert.match(single, /bash 工具/);
	assert.doesNotMatch(single, /排除出模型上下文/);

	const double = bangNotice({ prefix: "!!", command: "ls" });
	assert.match(double, /不支持 !! 命令/);
	assert.match(double, /排除出模型上下文/);
});

test("routeSlash 对 !ls / !!ls 回执并吞掉，不派发、不落到聊天", async () => {
	for (const text of ["!ls", "!!ls", "！ls", "！！ls"]) {
		const env = routeEnv();
		const result = await routeSlash(env.deps, text);
		assert.equal(result, "handled", `应为 handled: ${text}`);
		assert.equal(env.dispatched.length, 0, `不应派发: ${text}`);
		assert.equal(env.replies.length, 1, `应恰好回执一条: ${text}`);
		assert.match(env.replies[0], /QQ 侧不支持/);
	}
});

test("带感叹号的普通中文、以及斜杠命令不受影响", async () => {
	const chat = routeEnv();
	assert.equal(await routeSlash(chat.deps, "这个功能太棒了!"), "text");
	assert.equal(chat.replies.length, 0);

	const cmd = routeEnv();
	assert.equal(await routeSlash(cmd.deps, "/usage today"), "dispatched");
	assert.equal(cmd.dispatched[0].text, "/qq usage today");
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
