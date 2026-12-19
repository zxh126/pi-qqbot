import fs from "node:fs";
import { LOCK_PATH, OWNER_PATH } from "./constants";
import { log } from "./logger";

const LOCK_RETRY_MS = 5000; // 待命实例抢锁间隔
/** 心跳刷新间隔：宿主每 10 秒刷新一次锁时间戳 */
let lockUpdateMs = 10000;
/** 心跳超过 90 秒未刷新视为过期（至少容忍 9 次心跳丢失/事件循环卡顿） */
let lockStaleMs = 90000;
/** 原持有者 pid 仍然存活时，只有超过 10 分钟无心跳才允许强制接管（正常绝不会走到） */
let lockHardStaleMs = 10 * 60 * 1000;

/** 仅单测用：调整锁时序，避免测试等待几十秒 */
export function __setLockTimingsForTest(options: { updateMs?: number; staleMs?: number; hardStaleMs?: number }): void {
  if (options.updateMs !== undefined) lockUpdateMs = Math.max(5, options.updateMs);
  if (options.staleMs !== undefined) lockStaleMs = Math.max(10, options.staleMs);
  if (options.hardStaleMs !== undefined) lockHardStaleMs = Math.max(lockStaleMs, options.hardStaleMs);
}
/**
 * 「临时释放」的预约窗口：本进程 `/reload`、`/new` 这类会话重建时，锁会先释放再重新抢。
 * 这段时间内别的进程不许来抢，否则同一台机器上的另一个 pi 会把 bot 抢走。
 */
export const DEFAULT_RESERVE_MS = 20000;

type Release = () => Promise<void>;
type LostHandler = (reason: string) => void;

/**
 * 锁目录内的元数据（替代 proper-lockfile 的目录 mtime 心跳）。
 *
 * 放在锁目录 `<lockPath>.lock/meta.json` 里：token 用来做「释放时只删自己的锁」
 * 的 compare-and-delete，pid 用来在抢占过期锁前确认原持有者是否还活着。
 */
interface LockMeta {
  token: string;
  pid: number;
  acquiredAt: number;
  updatedAt: number;
}

interface LockHandle {
  release: Release;
  /** 注册失锁回调（触发一次；不会抛异常） */
  onLost: (handler: LostHandler) => () => void;
  /** 当前是否仍持有锁 */
  isHeld: () => boolean;
}

/** 本进程内所有活跃锁的 token：区分「自己进程泄漏的旧锁」与「自己当前持有的锁」 */
const activeLockTokens = new Set<string>();

const randomToken = (): string =>
  `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

/** 与旧版 proper-lockfile 保持同一物理路径（`<lockPath>.lock`），滚升级期间也能互斥 */
const lockDirOf = (lockPath: string): string => `${lockPath}.lock`;
const metaPathOf = (lockDir: string): string => `${lockDir}/meta.json`;

function readMeta(lockDir: string): LockMeta | null {
  try {
    const raw = JSON.parse(fs.readFileSync(metaPathOf(lockDir), "utf8"));
    if (!raw || typeof raw !== "object") return null;
    const token = typeof raw.token === "string" ? raw.token : "";
    const pid = Number(raw.pid);
    const acquiredAt = Number(raw.acquiredAt);
    const updatedAt = Number(raw.updatedAt);
    if (!token || !Number.isFinite(pid) || !Number.isFinite(updatedAt)) return null;
    return {
      token,
      pid,
      acquiredAt: Number.isFinite(acquiredAt) ? acquiredAt : updatedAt,
      updatedAt,
    };
  } catch {
    return null;
  }
}

/** 原子写 meta（先写临时文件再 rename），失败返回 false */
function writeMeta(lockDir: string, meta: LockMeta): boolean {
  const tmp = `${lockDir}/meta-${meta.token}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(meta), "utf8");
    fs.renameSync(tmp, metaPathOf(lockDir));
    return true;
  } catch {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
    return false;
  }
}

/** pid 是否存活（Windows/Unix 均可：kill(pid, 0) 只探测不发送信号） */
function isPidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    // EPERM = 进程存在但无权发信号，也算存活
    return error?.code === "EPERM";
  }
}

/**
 * 把过期/僵尸锁目录原子改名到旁边再删。
 *
 * 关键：先 rename 再删。这样两个实例同时清理同一个过期锁时只有一个 rename 成功，
 * 绝不会出现「A 刚 mkdir 新锁、B 的 rmdir 把 A 的新锁删掉」的经典竞态。
 */
function stealLockDir(lockDir: string, expectedToken: string | null): boolean {
  // rename 前再确认一次：防止刚好被别人换成新锁
  const cur = readMeta(lockDir);
  if (expectedToken !== null) {
    if (!cur || cur.token !== expectedToken) return false;
  } else if (cur) {
    // 期望「无 meta 的旧格式锁」，但现在有 meta 了：说明已被新版本重建，别动
    return false;
  }
  const aside = `${lockDir}.stale-${randomToken()}`;
  try {
    fs.renameSync(lockDir, aside);
  } catch {
    return false;
  }
  try {
    fs.rmSync(aside, { recursive: true, force: true });
  } catch {
    /* ignore：改名后的僵尸目录，删不掉也不影响新锁 */
  }
  return true;
}

/** 尝试获取锁；成功返回带 onLost/isHeld 的 handle，被占/异常返回 null */
function acquireLock(lockPath: string): LockHandle | null {
  const lockDir = lockDirOf(lockPath);
  const token = randomToken();

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      fs.mkdirSync(lockDir);
    } catch (error: any) {
      if (error?.code !== "EEXIST") return null;

      const now = Date.now();
      const meta = readMeta(lockDir);
      let steal = false;

      if (meta) {
        const age = now - meta.updatedAt;
        if (meta.pid === process.pid) {
          if (activeLockTokens.has(meta.token)) return null; // 本进程当前持有的锁
          // 同进程残留：token 不在活跃表里（旧会话泄漏），直接清理
          steal = true;
        } else if (!isPidAlive(meta.pid)) {
          steal = true; // 持有者进程已死，立刻可接管（不受 stale 窗口限制）
        } else if (age <= lockStaleMs) {
          return null; // 新心跳：在线
        } else if (age > lockHardStaleMs) {
          steal = true; // 存活但超过 10 分钟无心跳（极端卡死/pid 复用），兜底自愈
        } else {
          return null; // 进程还活着：即使心跳超时也不抢，避免把卡顿中的实例判死
        }
      } else {
        // 没有 meta：旧版 proper-lockfile 留下的空目录，或新版刚 mkdir 还没写完 meta
        let stat: fs.Stats;
        try {
          stat = fs.statSync(lockDir);
        } catch (statError: any) {
          if (statError?.code === "ENOENT") continue; // 刚被释放/清理，立刻重试
          return null;
        }
        if (now - stat.mtimeMs <= lockStaleMs) return null; // 仍在新鲜期，视作在线
        steal = true; // 旧格式且目录 mtime 已过期
      }

      if (!steal) return null;
      if (!stealLockDir(lockDir, meta ? meta.token : null)) {
        // 别人抢先清理/重建了：回到循环重新判定（大概率看到对方的新锁后返回 null）
        continue;
      }
      continue;
    }

    // 成功 mkdir：写入 meta 并启动心跳
    const now = Date.now();
    const meta: LockMeta = { token, pid: process.pid, acquiredAt: now, updatedAt: now };
    if (!writeMeta(lockDir, meta) || readMeta(lockDir)?.token !== token) {
      try {
        fs.rmSync(lockDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
      return null;
    }

    const handlers = new Set<LostHandler>();
    let held = true;
    let lastLostReason: string | null = null;
    let timer: ReturnType<typeof setInterval> | null = null;

    const clearHeartbeat = () => {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    };

    const notifyLost = (reason: string) => {
      if (!held) return;
      held = false;
      lastLostReason = reason;
      clearHeartbeat();
      activeLockTokens.delete(token);
      for (const handler of [...handlers]) {
        try {
          handler(reason);
        } catch (error: any) {
          log("[lock] onLost 回调异常:", String(error?.message ?? error));
        }
      }
      handlers.clear();
    };

    const heartbeat = () => {
      if (!held) return;
      const cur = readMeta(lockDir);
      if (!cur || cur.token !== token) {
        notifyLost("锁文件已被删除或被其它实例接管");
        return;
      }
      const next: LockMeta = { ...cur, updatedAt: Date.now() };
      if (!writeMeta(lockDir, next)) {
        // 写失败先确认是暂时性 IO 问题还是锁真的没了；真没了就判定失锁
        const again = readMeta(lockDir);
        if (!again || again.token !== token) notifyLost("心跳写入失败：锁目录消失");
      }
    };

    timer = setInterval(heartbeat, lockUpdateMs);
    (timer as any).unref?.();
    activeLockTokens.add(token);

    let releasing = false;
    const release: Release = async () => {
      if (releasing) return;
      releasing = true;
      clearHeartbeat();
      if (!held) {
        // 锁已经在心跳阶段判定丢失（或已释放）：绝不再碰锁目录
        return;
      }
      held = false;
      activeLockTokens.delete(token);
      handlers.clear();
      const cur = readMeta(lockDir);
      if (!cur || cur.token !== token) return; // compare：不是我的锁，不删

      const aside = `${lockDir}.released-${token}`;
      try {
        fs.renameSync(lockDir, aside);
      } catch {
        return;
      }
      // 改名后再校验一次：极端竞态下若拿到的是别人新建的锁，尽量放回去，不删
      const moved = readMeta(aside);
      if (!moved || moved.token !== token) {
        try {
          fs.renameSync(aside, lockDir);
        } catch {
          /* ignore */
        }
        return;
      }
      try {
        fs.rmSync(aside, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    };

    const onLost = (handler: LostHandler): (() => void) => {
      if (!held) {
        if (lastLostReason) {
          try {
            handler(lastLostReason);
          } catch {
            /* ignore */
          }
        }
        return () => {};
      }
      handlers.add(handler);
      return () => handlers.delete(handler);
    };

    return { release, onLost, isHeld: () => held };
  }
  return null;
}

/** 一个 bot 当前/最后一位持有者的记录（放在锁旁边，进程退出后不删） */
export interface LockOwner {
  account: string;
  appId: string;
  pid: number;
  /** 持有者启动时的工作目录（换进程提示要用） */
  cwd: string;
  claimedAt: string;
  /** 仅「临时释放」时写：谁在重载 */
  releasedAt?: string;
  /** 临时释放的原因（reload/new/fork/resume） */
  releaseReason?: string;
  /** 预约到期时间（epoch ms）：到点前其他进程不得抢占 */
  reservedUntil?: number;
}

export interface ClaimCandidate {
  name: string;
  appId: string;
}

export interface Claim {
  name: string;
  appId: string;
  release: Release;
  /** 注册失锁回调（供接入后停止网关/待命）；在 verify 期间失锁时注册会立刻触发 */
  onLost?: (handler: LostHandler) => (() => void) | void;
  /** 当前是否仍持有锁（缺省视为 true，兼容注入的测试 claim） */
  isHeld?: () => boolean;
  /** 抢到之前的持有者记录（没有则 null） */
  previous: LockOwner | null;
  /** 是否「换进程接管」（previous.pid 存在且不是自己） */
  takeover: boolean;
  /** 是否是「自己临时释放后又拿回来」（/reload 场景，静默） */
  reclaimed: boolean;
}

export interface ClaimSkip {
  name: string;
  reason: "online" | "reserved" | "raced";
  /** reserved 时用于日志：谁在重载 */
  owner?: LockOwner;
}

export interface ClaimResult {
  claim?: Claim;
  skipped: ClaimSkip[];
}

/** 抢文件锁：成功返回 release 函数；被占/异常返回 null（保持旧导出兼容） */
export async function tryAcquireLock(lockPath: string): Promise<Release | null> {
  const handle = acquireLock(lockPath);
  return handle ? handle.release : null;
}

/** 抢锁+心跳刷新的组合：保持旧导出名，供单 bot 场景与测试使用 */
export function startLockRetry(lockPath: string, onAcquired: (release: Release) => void): () => void {
  const timer = setInterval(async () => {
    const release = await tryAcquireLock(lockPath);
    if (release) {
      clearInterval(timer);
      onAcquired(release);
    }
  }, LOCK_RETRY_MS);
  return () => clearInterval(timer);
}

export function readOwner(appId: string): LockOwner | null {
  try {
    const raw = JSON.parse(fs.readFileSync(OWNER_PATH(appId), "utf8"));
    if (!raw || typeof raw !== "object") return null;
    return {
      account: String(raw.account ?? ""),
      appId: String(raw.appId ?? appId),
      pid: Number(raw.pid ?? 0),
      cwd: String(raw.cwd ?? ""),
      claimedAt: String(raw.claimedAt ?? ""),
      releasedAt: raw.releasedAt ? String(raw.releasedAt) : undefined,
      releaseReason: raw.releaseReason ? String(raw.releaseReason) : undefined,
      reservedUntil: Number.isFinite(raw.reservedUntil) ? Number(raw.reservedUntil) : undefined,
    };
  } catch {
    return null;
  }
}

function writeOwner(appId: string, owner: LockOwner): void {
  const target = OWNER_PATH(appId);
  const tmp = `${target}.${randomToken()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(owner, null, 2), "utf8");
    fs.renameSync(tmp, target);
  } catch {
    /* owner 记录只是观测量，写不进去不能影响接入 */
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
  }
}

/** 接入成功后落盘身份（同时清掉上一次的临时释放预约） */
export function recordClaim(input: { name: string; appId: string }, now = Date.now()): LockOwner {
  const owner: LockOwner = {
    account: input.name,
    appId: input.appId,
    pid: process.pid,
    cwd: process.cwd(),
    claimedAt: new Date(now).toISOString(),
  };
  writeOwner(input.appId, owner);
  return owner;
}

/**
 * 「我要暂时放开，别来抢」：给其他进程留下预约窗口。
 * 只在会话重建（reload/new/fork/resume）时调用；真正退出（quit/崩溃）什么都不写，
 * 让别人立刻能接管。
 */
export function reserveBeforeRelease(
  input: { name: string; appId: string },
  reason: string,
  now = Date.now(),
  reserveMs = DEFAULT_RESERVE_MS,
): LockOwner | null {
  const prev = readOwner(input.appId);
  const owner: LockOwner = {
    account: input.name,
    appId: input.appId,
    pid: process.pid,
    cwd: process.cwd(),
    claimedAt: prev?.claimedAt ?? new Date(now).toISOString(),
    releasedAt: new Date(now).toISOString(),
    releaseReason: reason,
    reservedUntil: now + reserveMs,
  };
  writeOwner(input.appId, owner);
  return owner;
}

/** 该 bot 此刻是否被别人预约着（临时释放窗口内） */
function reservedByOther(owner: LockOwner | null, now: number): boolean {
  if (!owner?.reservedUntil) return false;
  if (owner.pid === process.pid) return false; // 自己 reload：拿回来即可，不算抢占
  return owner.reservedUntil > now;
}

/**
 * 按顺序抢占：跳过「别人正在重载」和「已在线」的 bot，抢到第一个可用就返回。
 *
 * 抢到之后会再读一次 owner 记录——如果刚好在抢锁瞬间别人贴了预约，
 * 立刻把锁放掉（关掉竞态窗口），换下一个候选。
 */
export async function claimAny(
  candidates: ClaimCandidate[],
  options: { preferredAppId?: string | null; now?: number } = {},
): Promise<ClaimResult> {
  const skipped: ClaimSkip[] = [];
  const ordered = [...candidates];
  if (options.preferredAppId) {
    const index = ordered.findIndex((c) => c.appId === options.preferredAppId);
    if (index > 0) ordered.unshift(...ordered.splice(index, 1));
  }

  for (const candidate of ordered) {
    const now = options.now ?? Date.now();
    const before = readOwner(candidate.appId);
    if (reservedByOther(before, now)) {
      skipped.push({ name: candidate.name, reason: "reserved", owner: before ?? undefined });
      continue;
    }
    const handle = acquireLock(LOCK_PATH(candidate.appId));
    if (!handle) {
      skipped.push({ name: candidate.name, reason: "online" });
      continue;
    }
    const raced = readOwner(candidate.appId);
    if (reservedByOther(raced, options.now ?? Date.now())) {
      // 抢锁和别人的「临时释放」撞在一起了：让出去，别抢别人 reload 中的 bot
      await handle.release().catch(() => {});
      skipped.push({ name: candidate.name, reason: "raced", owner: raced ?? undefined });
      continue;
    }
    recordClaim({ name: candidate.name, appId: candidate.appId }, now);
    const previous = before;
    const takeover = !!previous && previous.pid !== process.pid && previous.pid !== 0;
    const reclaimed = !!previous && previous.pid === process.pid;
    return {
      claim: {
        name: candidate.name,
        appId: candidate.appId,
        release: handle.release,
        onLost: handle.onLost,
        isHeld: handle.isHeld,
        previous,
        takeover,
        reclaimed,
      },
      skipped,
    };
  }
  return { skipped };
}

/**
 * 待命：每 5 秒（加随机抖动，避免双实例同 tick 对撞）重扫一遍候选。
 *
 * 注意「全上线了就忽略」= 本进程不接入、但持续重扫——否则别人退出后没人接管，
 * 「同账号换进程要提示」这条需求永远触发不到。
 */
export function startClaimRetry(
  getCandidates: () => ClaimCandidate[],
  onClaim: (claim: Claim) => void,
  options: {
    preferredAppId?: string | null;
    intervalMs?: number;
    maxAttempts?: number;
    /** 仅单测用：注入抢锁实现 */
    claimOnce?: typeof claimAny;
  } = {},
): () => void {
  let attempts = 0;
  let stopped = false;
  let inFlight = false;
  let claimed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const claimOnce = options.claimOnce ?? claimAny;
  const baseMs = options.intervalMs ?? LOCK_RETRY_MS;
  const nextDelay = () =>
    options.intervalMs !== undefined ? baseMs : baseMs + Math.floor(Math.random() * 1500);

  const schedule = () => {
    if (stopped || claimed) return;
    timer = setTimeout(tick, nextDelay());
  };

  const tick = async () => {
    timer = null;
    if (stopped || inFlight || claimed) {
      if (!stopped && !claimed) schedule();
      return;
    }
    inFlight = true;
    attempts += 1;
    let result: ClaimResult;
    try {
      result = await claimOnce(getCandidates(), { preferredAppId: options.preferredAppId });
    } catch {
      inFlight = false;
      if (options.maxAttempts !== undefined && attempts >= options.maxAttempts) return;
      schedule();
      return;
    }
    inFlight = false;
    // await 期间可能已经 stop()（session_shutdown / 会话替换 / 进程退出）：此时绝不能
    // 再 onClaim 开网关，否则死实例会顶替新实例接管 QQ，之后拿旧 pi 派发消息直接抛
    // "This extension ctx is stale after session replacement or reload"。抢到的锁得还回去。
    if (stopped || claimed) {
      await result.claim?.release().catch(() => {});
      return;
    }
    if (result.claim) {
      claimed = true;
      try {
        await Promise.resolve(onClaim(result.claim)).catch((error) => {
          log("[lock] onClaim 回调异常:", String((error as any)?.message ?? error));
        });
      } catch (error) {
        log("[lock] onClaim 回调异常:", String((error as any)?.message ?? error));
      }
      return;
    }
    if (options.maxAttempts !== undefined && attempts >= options.maxAttempts) return;
    schedule();
  };

  schedule();
  return () => {
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
}
