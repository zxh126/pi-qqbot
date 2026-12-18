import { MAX_REPLIES_PER_MSG_ID } from "../constants";
import type { InlineKeyboard } from "./keyboard";

function timeoutSignal(ms: number): AbortSignal | undefined {
  const anyAbort = AbortSignal as any;
  return typeof anyAbort?.timeout === "function" ? anyAbort.timeout(ms) : undefined;
}

export interface QQApiOptions {
  restBase: string;
  getToken: () => Promise<string>;
  fetchFn?: typeof fetch;
  /** REST 返回 401 时调用（让 AuthManager 失效缓存，下一次重试重新换取 token） */
  onUnauthorized?: (token?: string) => void;
  /** 单次请求超时（毫秒，默认 30s） */
  timeoutMs?: number;
}

export interface SendOptions {
  msgId?: string;
  format?: "text" | "markdown";
  /** 内联键盘：仅随 markdown 消息发送（官方要求），text 格式或回退时自动丢弃 */
  keyboard?: InlineKeyboard;
}

export interface MediaSendOptions {
  msgId?: string;
}

export class QQApi {
  private queue: Promise<void> = Promise.resolve();
  private seqCounters = new Map<string, number>();

  constructor(private opts: QQApiOptions) {}

  sendC2C(openid: string, content: string, options: SendOptions = {}): Promise<void> {
    const task = this.queue.then(() => this.doSend(openid, content, options));
    this.queue = task.catch(() => {});
    return task;
  }

  /** 发富媒体（msg_type=7）：fileInfo 来自 `/v2/users/{openid}/files` 的上传结果 */
  sendC2CMedia(openid: string, fileInfo: string, options: MediaSendOptions = {}): Promise<void> {
    const task = this.queue.then(() => this.doMedia(openid, fileInfo, options));
    this.queue = task.catch(() => {});
    return task;
  }

  private nextSeq(msgId?: string, commit = true): number | undefined {
    if (!msgId) return undefined;
    const used = this.seqCounters.get(msgId) ?? 0;
    if (used >= MAX_REPLIES_PER_MSG_ID) return undefined;
    const seq = used + 1;
    if (commit) {
      // LRU 淘汰最老的 msg_id，不能 clear() 丢掉活跃消息的计数（会导致 msg_seq 重复被平台拒收）
      this.seqCounters.delete(msgId);
      this.seqCounters.set(msgId, seq);
      if (this.seqCounters.size > 500) {
        const oldest = this.seqCounters.keys().next().value;
        if (oldest !== undefined) this.seqCounters.delete(oldest);
      }
    }
    return seq;
  }

  /** 回滚被动回复序号：删掉/退回到发送前的值，绝不写入 0（msg_seq 从 1 开始） */
  private rollbackSeq(msgId: string | undefined, seq: number | undefined): void {
    if (!msgId || seq === undefined) return;
    if (this.seqCounters.get(msgId) !== seq) return;
    if (seq <= 1) this.seqCounters.delete(msgId);
    else this.seqCounters.set(msgId, seq - 1);
  }

  private async discard(res: Response): Promise<void> {
    try {
      await res.body?.cancel?.();
    } catch {
      /* ignore */
    }
  }

  private async request(url: string, init: { method: string; body: string }, timeoutMs?: number): Promise<{ res: Response; token: string }> {
    const fetchFn = this.opts.fetchFn ?? fetch;
    const token = await this.opts.getToken();
    const res = await fetchFn(url, {
      method: init.method,
      headers: { "Content-Type": "application/json", Authorization: `QQBot ${token}` },
      body: init.body,
      signal: timeoutSignal(timeoutMs ?? this.opts.timeoutMs ?? 30_000),
    });
    return { res, token };
  }

  private async postWithRetry(openid: string, body: any): Promise<void> {
    const url = `${this.opts.restBase}/v2/users/${openid}/messages`;
    const init = { method: "POST", body: JSON.stringify(body) };
    let authRetried = false;
    for (let attempt = 0; attempt <= 3; attempt++) {
      const { res, token } = await this.request(url, init);
      if (res.status === 401 && !authRetried) {
        // token 过期/被吊销：失效后换新 token 重试一次（先丢弃响应体）
        authRetried = true;
        await this.discard(res);
        this.opts.onUnauthorized?.(token);
        attempt -= 1;
        continue;
      }
      if (res.status === 429 && attempt < 3) {
        const raw = Number(res.headers.get("Retry-After") ?? "");
        const retryAfter = Number.isFinite(raw) ? Math.min(Math.max(raw, 0.5), 30) : 1;
        await this.discard(res);
        await new Promise((r) => setTimeout(r, retryAfter * 1000));
        continue;
      }
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`sendC2C failed: HTTP ${res.status} ${text}`);
      }
      await this.discard(res);
      return;
    }
  }

  private async doMedia(openid: string, fileInfo: string, options: MediaSendOptions): Promise<void> {
    let msgId = options.msgId;
    const seq = msgId ? this.nextSeq(msgId) : undefined;
    if (msgId && seq === undefined) msgId = undefined; // 被动额度用尽 → 主动消息
    const body: any = { msg_type: 7, media: { file_info: fileInfo } };
    if (msgId && seq !== undefined) {
      body.msg_id = msgId;
      body.msg_seq = seq;
    }
    try {
      await this.postWithRetry(openid, body);
    } catch (e) {
      // 发送失败不消耗被动回复额度：回滚序号
      this.rollbackSeq(msgId, seq);
      throw e;
    }
  }

  /** 回应按钮互动（INTERACTION_CREATE）：平台要求 5 秒内 ACK，否则客户端一直 loading */
  async acknowledgeInteraction(interactionId: string, code: number): Promise<void> {
    const url = `${this.opts.restBase}/interactions/${interactionId}`;
    const init = { method: "PUT", body: JSON.stringify({ code }) };
    // ACK 有 5 秒硬窗口：总预算 3 秒（含首次 401 后换 token 重试），不超过平台上限
    const deadline = Date.now() + 3_000;
    const remaining = () => Math.max(200, deadline - Date.now());
    let { res, token } = await this.request(url, init, remaining());
    if (res.status === 401 && Date.now() < deadline - 300) {
      await this.discard(res);
      this.opts.onUnauthorized?.(token);
      ({ res } = await this.request(url, init, remaining()));
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`acknowledgeInteraction failed: HTTP ${res.status} ${text}`);
    }
    await this.discard(res);
  }

  private async doSend(openid: string, content: string, options: SendOptions): Promise<void> {
    const format = options.format ?? "text";
    let msgId = options.msgId;
    const seq = msgId ? this.nextSeq(msgId) : undefined;
    if (msgId && seq === undefined) msgId = undefined; // 被动额度用尽 → 主动消息
    const makeBody = (fmt: "text" | "markdown") => {
      const body: any = fmt === "markdown" ? { msg_type: 2, markdown: { content } } : { msg_type: 0, content };
      if (msgId && seq !== undefined) {
        body.msg_id = msgId;
        body.msg_seq = seq;
      }
      // 键盘只随 markdown 发送；回退 text 时自然不带（fmt === "text" 不挂）
      if (fmt === "markdown" && options.keyboard) body.keyboard = options.keyboard;
      return body;
    };
    const rollbackSeq = () => this.rollbackSeq(msgId, seq);
    try {
      await this.postWithRetry(openid, makeBody(format));
    } catch (e) {
      let fallbackError = e;
      if (format === "markdown") {
        try {
          await this.postWithRetry(openid, makeBody("text"));
          return;
        } catch (e2) {
          fallbackError = e2;
        }
      }
      rollbackSeq();
      throw fallbackError;
    }
  }
}
