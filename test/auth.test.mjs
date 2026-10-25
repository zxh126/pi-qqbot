/**
 * AuthManager 测试：无效凭据必须显式报错（QQ 平台对错凭据返回 HTTP 200 + code 100016，
 * 以前只在后面拿空 token 去连网关，表现成「抢到锁但永远连不上」）。
 *
 * 运行：node test/auth.test.mjs
 */
import assert from "node:assert/strict";

const { createJiti } = await import("jiti");
const jiti = createJiti(import.meta.url, { interopDefault: true });
const { AuthManager } = await jiti.import("../qq/auth.ts");

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const fakeFetch = (body, { status = 200, onCall } = {}) => async (url, init) => {
	onCall?.(url, init);
	return {
		ok: status >= 200 && status < 300,
		status,
		json: async () => body,
	};
};

test("有效凭据：返回 token，且缓存（第二次不再请求）", async () => {
	let calls = 0;
	const auth = new AuthManager(
		"app",
		"secret",
		fakeFetch({ access_token: "tok-1", expires_in: 7200 }, { onCall: () => (calls += 1) }),
	);
	assert.equal(await auth.getToken(), "tok-1");
	assert.equal(await auth.getToken(), "tok-1");
	assert.equal(calls, 1, "应命中缓存");
});

test("无效凭据（HTTP 200 + code 100016）：必须抛错，且错误里带 code", async () => {
	const auth = new AuthManager(
		"app",
		"wrong",
		fakeFetch({ code: 100016, message: "invalid appid or secret" }),
	);
	await assert.rejects(
		() => auth.getToken(),
		(err) => {
			assert.match(err.message, /code=100016/);
			assert.match(err.message, /invalid appid or secret/);
			return true;
		},
	);
});

test("HTTP 非 2xx 与空 access_token 也要抛", async () => {
	await assert.rejects(() => new AuthManager("a", "b", fakeFetch({}, { status: 500 })).getToken(), /HTTP 500/);
	await assert.rejects(() => new AuthManager("a", "b", fakeFetch({ access_token: "" })).getToken(), /未返回 access_token|code=/);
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
