import lockfile from "proper-lockfile";

const LOCK_RETRY_MS = 5000; // 待命实例抢锁间隔
const LOCK_STALE_MS = 30000; // 锁文件超过 30 秒无心跳视为僵尸锁
const LOCK_UPDATE_MS = 10000; // 宿主每 10 秒心跳刷新锁

type Release = () => Promise<void>;

/** 抢文件锁：成功返回 release 函数；被占/异常返回 null */
export async function tryAcquireLock(lockPath: string): Promise<Release | null> {
  try {
    const release = await lockfile.lock(lockPath, {
      retries: 0,
      stale: LOCK_STALE_MS,
      update: LOCK_UPDATE_MS,
      realpath: false,
    });
    return release;
  } catch {
    return null;
  }
}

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
