import { TOKEN_URL } from "../constants";

function timeoutSignal(ms: number): AbortSignal | undefined {
  const anyAbort = AbortSignal as any;
  return typeof anyAbort?.timeout === "function" ? anyAbort.timeout(ms) : undefined;
}

export class AuthManager {
  private token: string | null = null;
  private expireAt = 0;
  private inflight: Promise<string> | null = null;
  private timeoutMs: number;
  /** invalidate 时递增：旧代际的 in-flight 请求结果不得回填缓存 */
  private generation = 0;

  constructor(
    private appId: string,
    private appSecret: string,
    private fetchFn: typeof fetch = fetch,
    options: { timeoutMs?: number } = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  async getToken(): Promise<string> {
    const now = Date.now();
    if (this.token && now < this.expireAt - 60_000) return this.token;
    // 单飞：并发调用共用同一个换取请求，避免同时打多个 token 接口
    if (this.inflight) return this.inflight;
    const gen = this.generation;
    const pending = this.fetchToken(gen).finally(() => {
      if (this.inflight === pending) this.inflight = null;
    });
    this.inflight = pending;
    return pending;
  }

  /** 使缓存的 token 失效（REST 返回 401 时调用）；传 expected 时只失效对应那一个 */
  invalidate(expected?: string): void {
    if (expected && this.token !== expected) return;
    this.token = null;
    this.expireAt = 0;
    this.generation += 1;
    this.inflight = null; // 让下次 getToken 重新换取，不复用旧代际的请求
  }

  private async fetchToken(gen: number): Promise<string> {
    const res = await this.fetchFn(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ appId: this.appId, clientSecret: this.appSecret }),
      signal: timeoutSignal(this.timeoutMs),
    });
    if (!res.ok) {
      try {
        await res.body?.cancel?.();
      } catch {
        /* ignore */
      }
      throw new Error(`getAppAccessToken failed: HTTP ${res.status}`);
    }
    const data = (await res.json()) as any;
    const token = String(data.access_token ?? "");
    // QQ 平台对无效凭据返回 HTTP 200 + code 100016，以前只在后面拿空 token 去连网关，
    // 表现为「锁抢到了但永远连不上」；这里直接抛，抢占阶段就能发现。
    if (!token) {
      const code = data?.code ?? "-";
      const message = data?.message ?? data?.msg ?? "未返回 access_token";
      throw new Error(`getAppAccessToken 被拒: code=${code} ${message}`);
    }
    // expires_in 缺失/非法时用 2 小时安全默认值，避免缓存 0 秒导致每个请求都重新换取
    const rawExpires = Number(data.expires_in);
    const expiresSec = Number.isFinite(rawExpires) && rawExpires > 0 ? rawExpires : 7200;
    if (gen === this.generation) {
      this.token = token;
      this.expireAt = Date.now() + expiresSec * 1000;
    }
    return token;
  }
}
