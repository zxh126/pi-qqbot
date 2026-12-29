/**
 * 抢占 / 换进程 / 「不抢别人 reload 中临时释放的 bot」测试。
 *
 * 用真 lockfile + 真子进程（不同 pid、不同 cwd）来验，因为这几条行为的全部意义
 * 就在于「多进程之间」；单进程里 mock 掉 pid 什么也证明不了。
 *
 * 运行：node test/lock.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-qqbot-lock-test-"));
const agentDir = path.join(tmpHome, ".pi", "agent");
// 本进程内 import 的 lock.ts 在设置 HOME 之前就固定了 PI_DIR（真实用户目录）
const realAgentDir = path.join(os.homedir(), ".pi", "agent");
fs.mkdirSync(agentDir, { recursive: true });

import { fileURLToPath, pathToFileURL } from "node:url";

const jitiPath = new URL("../node_modules/jiti/lib/jiti.mjs", import.meta.url).href;
const lockTs = fileURLToPath(new URL("../lock.ts", import.meta.url));

const { createJiti } = await import(jitiPath);
const jiti = createJiti(import.meta.url, { interopDefault: true });
const lockModule = await jiti.import(lockTs);

// ---- 子进程 worker：抢锁 → 打印结果 → 按 payload 决定保持/释放 ----------
const workerPath = path.join(tmpHome, "worker.mjs");
fs.writeFileSync(
	workerPath,
	`
const { createJiti } = await import(process.argv[2]);
const jiti = createJiti(import.meta.url, { interopDefault: true });
const lock = await jiti.import(process.argv[3]);
const payload = JSON.parse(process.env.WORKER_PAYLOAD);

const result = await lock.claimAny(payload.accounts, { preferredAppId: payload.preferred ?? null });
const out = {
  pid: process.pid,
  cwd: process.cwd(),
  claim: result.claim
    ? {
        name: result.claim.name,
        appId: result.claim.appId,
        takeover: result.claim.takeover,
        reclaimed: result.claim.reclaimed,
        prevPid: result.claim.previous?.pid ?? null,
        prevCwd: result.claim.previous?.cwd ?? null,
      }
    : null,
  skipped: result.skipped.map((s) => ({ name: s.name, reason: s.reason, ownerPid: s.owner?.pid ?? null })),
};
console.log(JSON.stringify(out));

if (result.claim) {
  if (payload.reserveReason) {
    lock.reserveBeforeRelease(
      { name: result.claim.name, appId: result.claim.appId },
      payload.reserveReason,
      Date.now(),
      payload.reserveMs ?? 20000,
    );
  }
  if (payload.holdMs) await new Promise((r) => setTimeout(r, payload.holdMs));
  await result.claim.release();
}
process.exit(0);
`,
	"utf8",
);

for (const dir of ["repo-A", "repo-B"]) fs.mkdirSync(path.join(tmpHome, dir), { recursive: true });
// macOS 的 os.tmpdir() 在 /var 下，实际路径是 /private/var；子进程 process.cwd() 返回真实路径
const cwdA = fs.realpathSync(path.join(tmpHome, "repo-A"));
const cwdB = fs.realpathSync(path.join(tmpHome, "repo-B"));

/** 起一个真子进程去抢锁，返回它的输出 */
function runWorker(payload, cwd = cwdA) {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [workerPath, jitiPath, lockTs], {
			cwd,
			env: {
				...process.env,
				HOME: tmpHome,
				USERPROFILE: tmpHome,
				WORKER_PAYLOAD: JSON.stringify(payload),
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		let out = "";
		let err = "";
		child.stdout.on("data", (d) => (out += d.toString()));
		child.stderr.on("data", (d) => (err += d.toString()));
		const timer = setTimeout(() => {
			child.kill();
			reject(new Error(`worker timeout\nout=${out}\nerr=${err}`));
		}, 20000);
		child.on("exit", () => {
			clearTimeout(timer);
			try {
				resolve(JSON.parse(out.trim().split("\n").filter(Boolean).at(-1)));
			} catch {
				reject(new Error(`worker 输出无法解析: out=${out} err=${err}`));
			}
		});
	});
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// ---------------------------------------------------------------------------

test("两个进程抢两个 bot：按顺序一一对应，互不重复", async () => {
	const accounts = [
		{ name: "bot1", appId: "900001" },
		{ name: "bot2", appId: "900002" },
	];
	// 先让 A 拿住 bot1（holdMs）再放 B 进来；否则 A 试完就释放，B 自然也能拿到 bot1（那是正常行为）
	const holder = runWorker({ accounts, holdMs: 2000 });
	await wait(900);
	const b = await runWorker({ accounts }, cwdB);
	const a = await holder;
	assert.equal(a.claim.name, "bot1", "先来的拿列表里第一个");
	assert.equal(b.claim.name, "bot2", "后来的应拿下一个空闲 bot，不能重复接入同一个");
	assert.ok(!a.claim.takeover && !b.claim.takeover, "首次接入不算换进程");
	assert.equal(a.claim.prevPid, null);
});

test("同一个工作目录里的两个进程也能各接一个 bot（目录不参与分配）", async () => {
	// 目录只是 pi 的工作区（里面可能有多个项目），与 bot 无绑定：
	// 同一 cwd 起两个 pi，仍然按配置顺序一人一个 bot。
	const accounts = [
		{ name: "bot1", appId: "900071" },
		{ name: "bot2", appId: "900072" },
	];
	const holder = runWorker({ accounts, holdMs: 2000 }, cwdA);
	await wait(900);
	const second = await runWorker({ accounts }, cwdA); // 故意用同一个 cwd
	const first = await holder;

	assert.equal(first.cwd.toLowerCase(), second.cwd.toLowerCase(), "两个进程应在同一目录");
	assert.equal(first.claim.name, "bot1");
	assert.equal(second.claim.name, "bot2", "同一目录下仍应拿到不同的 bot");
});

test("三个进程两个 bot：第三个拿不到（全上线就忽略），且报告 online", async () => {
	const accounts = [
		{ name: "bot1", appId: "900011" },
		{ name: "bot2", appId: "900012" },
	];
	const holders = [runWorker({ accounts, holdMs: 2500 }), runWorker({ accounts, holdMs: 2500 }, cwdB)];
	await wait(1200); // 等两个 holder 抢完
	const third = await runWorker({ accounts });
	assert.equal(third.claim, null, "第三个进程不应接入任何 bot");
	assert.deepEqual(
		third.skipped.map((s) => s.reason),
		["online", "online"],
	);
	await Promise.all(holders);
});

test("进程退出后再起：接管同一 bot，并带上一位持有者的 pid/cwd", async () => {
	const accounts = [{ name: "solo", appId: "900021" }];
	const first = await runWorker({ accounts });
	assert.equal(first.claim.name, "solo");

	const second = await runWorker({ accounts }, cwdB);
	assert.equal(second.claim.name, "solo");
	assert.equal(second.claim.takeover, true, "不同 pid → 换进程接管");
	assert.equal(second.claim.prevPid, first.pid);
	assert.equal(second.claim.prevCwd, cwdA, "应能拿到上一位持有者的工作目录");
	assert.equal(second.cwd.toLowerCase().endsWith("repo-b"), true);
});

test("别人 reload 临时释放（预约窗口内）→ 不许抢占，报告 reserved", async () => {
	const accounts = [{ name: "reloading", appId: "900031" }];
	const reloader = await runWorker({ accounts, reserveReason: "reload", reserveMs: 5000 });
	assert.equal(reloader.claim.name, "reloading");

	const other = await runWorker({ accounts }, cwdB);
	assert.equal(other.claim, null, "预约窗口内不许抢");
	assert.deepEqual(other.skipped.map((s) => s.reason), ["reserved"]);
	assert.equal(other.skipped[0].ownerPid, reloader.pid);
});

test("预约过期后可以接管（换进程提示资料齐全）", async () => {
	const accounts = [{ name: "lapsed", appId: "900041" }];
	await runWorker({ accounts, reserveReason: "reload", reserveMs: 300 });
	await wait(600);
	const next = await runWorker({ accounts }, cwdB);
	assert.equal(next.claim.name, "lapsed");
	assert.equal(next.claim.takeover, true);
	assert.equal(next.claim.prevCwd, cwdA);
});

test("同 pid（/reload 重新接入）：拿回自己的 bot，不算接管、不改提示", async () => {
	process.env.HOME = tmpHome;
	process.env.USERPROFILE = tmpHome;
	const lock = lockModule;
	const accounts = [{ name: "mine", appId: "900051" }];

	const first = await lock.claimAny(accounts, { preferredAppId: "900051" });
	assert.ok(first.claim, "首次应抢到");
	lock.reserveBeforeRelease({ name: "mine", appId: "900051" }, "reload", Date.now(), 5000);
	await first.claim.release();

	const again = await lock.claimAny(accounts, { preferredAppId: "900051" });
	assert.ok(again.claim, "同一进程重载后应拿回自己的 bot");
	assert.equal(again.claim.reclaimed, true, "同 pid → reclaimed");
	assert.equal(again.claim.takeover, false, "同 pid 不算换进程");
	await again.claim.release();
});

test("preferredAppId 优先：列表里靠后的 bot 也能被自己拿回", async () => {
	process.env.HOME = tmpHome;
	process.env.USERPROFILE = tmpHome;
	const lock = lockModule;
	const accounts = [
		{ name: "first", appId: "900061" },
		{ name: "second", appId: "900062" },
	];
	const claim = await lock.claimAny(accounts, { preferredAppId: "900062" });
	assert.ok(claim.claim);
	assert.equal(claim.claim.name, "second", "preferred 应被提到最前");
	await claim.claim.release();
});

test("startClaimRetry：await 抢锁期间被 stop（会话替换/退出）→ 不 onClaim，把锁还回去", async () => {
	let releaseCalled = 0;
	let claimed = null;
	let startTick;
	const ticked = new Promise((resolve) => (startTick = resolve));
	const stop = lockModule.startClaimRetry(
		() => [{ name: "mine", appId: "900051" }],
		(claim) => {
			claimed = claim;
		},
		{
			intervalMs: 5,
			// 模拟真抢锁：await 里等一拍，让 stop() 插进来
			claimOnce: async () => {
				startTick();
				await new Promise((r) => setTimeout(r, 30));
				return {
					claim: {
						name: "mine",
						appId: "900051",
						release: async () => {
							releaseCalled += 1;
						},
						previous: null,
						takeover: false,
						reclaimed: false,
					},
					skipped: [],
				};
			},
		},
	);
	await ticked;
	stop();
	await new Promise((r) => setTimeout(r, 60));
	assert.equal(claimed, null, "stop 之后不许再 onClaim（否则死实例会拿旧 pi 接管 QQ）");
	assert.equal(releaseCalled, 1, "抢到的锁必须还回去，不能白占");
});

test("外部删除锁目录 → onLost 触发一次、不抛异常，release 变 no-op", async () => {
	process.env.HOME = tmpHome;
	process.env.USERPROFILE = tmpHome;
	const appId = "900201";
	const accounts = [{ name: "lost", appId }];
	// 缩短心跳/过期时间，避免测试等 10 秒
	lockModule.__setLockTimingsForTest({ updateMs: 20, staleMs: 100, hardStaleMs: 1000 });
	try {
		const res = await lockModule.claimAny(accounts);
		assert.ok(res.claim, "应抢到锁");
		let lostCount = 0;
		let lostReason = "";
		res.claim.onLost((reason) => {
			lostCount += 1;
			lostReason = reason;
		});
		const lockDir = path.join(realAgentDir, `pi-qqbot-${appId}.lock.lock`);
		fs.rmSync(lockDir, { recursive: true, force: true });
		await wait(120);
		assert.equal(lostCount, 1, "失锁回调应只触发一次");
		assert.ok(lostReason.length > 0, "应带失锁原因");
		assert.equal(res.claim.isHeld(), false, "失锁后 isHeld 必须为 false");
		// 失锁后 release 不应再碰目录、也不应抛异常
		await res.claim.release();
	} finally {
		lockModule.__setLockTimingsForTest({ updateMs: 10000, staleMs: 90000, hardStaleMs: 600000 });
		fs.rmSync(path.join(realAgentDir, `pi-qqbot-${appId}.lock.lock`), { recursive: true, force: true });
	}
});

test("失锁后 release 不删别人的锁（compare-and-delete）", async () => {
	process.env.HOME = tmpHome;
	process.env.USERPROFILE = tmpHome;
	const appId = "900202";
	const accounts = [{ name: "taken", appId }];
	const res = await lockModule.claimAny(accounts);
	assert.ok(res.claim, "应抢到锁");
	const lockDir = path.join(realAgentDir, `pi-qqbot-${appId}.lock.lock`);
	const metaPath = path.join(lockDir, "meta.json");
	try {
		// 模拟锁目录已被另一个实例重建（token 不同）
		const now = Date.now();
		fs.writeFileSync(
			metaPath,
			JSON.stringify({ token: "other-instance-token", pid: process.pid, acquiredAt: now, updatedAt: now }),
			"utf8",
		);
		await res.claim.release();
		assert.ok(fs.existsSync(lockDir), "release 绝不能删掉不属于自己的锁目录");
		const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
		assert.equal(meta.token, "other-instance-token", "别人的锁元数据应保持原样");
	} finally {
		fs.rmSync(lockDir, { recursive: true, force: true });
	}
});

test("原持有者进程仍存活时，即使心跳过期也不抢（只报 online）", async () => {
	const appId = "900203";
	const accounts = [{ name: "alive", appId }];
	const holder = runWorker({ accounts, holdMs: 5000 });
	const metaPath = path.join(agentDir, `pi-qqbot-${appId}.lock.lock`, "meta.json");
	// 等待 worker 真正拿到锁写完 meta（避免机器忙时 900ms 不够导致 flaky）
	let meta = null;
	for (let i = 0; i < 60 && !meta; i += 1) {
		try {
			meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
		} catch {
			await wait(100);
		}
	}
	assert.ok(meta, "等待 worker 写锁 meta 超时");
	// 把锁心跳改成 2 分钟前：已超过 stale(90s) 但持有者 pid 仍存活
	meta.updatedAt = Date.now() - 120000;
	fs.writeFileSync(metaPath, JSON.stringify(meta), "utf8");

	const other = await runWorker({ accounts }, cwdB);
	assert.equal(other.claim, null, "存活实例的锁不能被抢");
	assert.deepEqual(
		other.skipped.map((s) => s.reason),
		["online"],
	);
	await holder;
});

test("死进程留下的锁：两个待命同时抢，只有一个胜出", async () => {
	const appId = "900204";
	const accounts = [{ name: "race", appId }];
	const lockDir = path.join(agentDir, `pi-qqbot-${appId}.lock.lock`);
	fs.mkdirSync(lockDir, { recursive: true });
	const now = Date.now();
	fs.writeFileSync(
		path.join(lockDir, "meta.json"),
		JSON.stringify({ token: "dead-token", pid: 999999, acquiredAt: now - 200000, updatedAt: now - 200000 }),
		"utf8",
	);

	const [a, b] = await Promise.all([
		runWorker({ accounts, holdMs: 1200 }, cwdA),
		runWorker({ accounts, holdMs: 1200 }, cwdB),
	]);
	const claimed = [a, b].filter((r) => r.claim);
	assert.equal(claimed.length, 1, "并发抢过期锁必须只有一个胜出，不能互相删新锁");
	const loser = [a, b].find((r) => !r.claim);
	assert.deepEqual(
		loser.skipped.map((s) => s.reason),
		["online"],
	);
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
