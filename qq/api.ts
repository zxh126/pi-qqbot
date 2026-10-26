import { MAX_REPLIES_PER_MSG_ID } from "../constants";

export interface QQApiOptions {
  restBase: string;
  getToken: () => Promise<string>;
  fetchFn?: typeof fetch;
}

export interface SendOptions {
  msgId?: string;
  format?: "text" | "markdown";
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

  private nextSeq(msgId?: string): number | undefined {
    if (!msgId) return undefined;
    const used = this.seqCounters.get(msgId) ?? 0;
    if (used >= MAX_REPLIES_PER_MSG_ID) return undefined;
    const seq = used + 1;
    this.seqCounters.set(msgId, seq);
    if (this.seqCounters.size > 500) this.seqCounters.clear();
    return seq;
  }

  private async postWithRetry(openid: string, body: any): Promise<void> {
    const fetchFn = this.opts.fetchFn ?? fetch;
    for (let attempt = 0; attempt <= 3; attempt++) {
      const token = await this.opts.getToken();
      const res = await fetchFn(`${this.opts.restBase}/v2/users/${openid}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `QQBot ${token}` },
        body: JSON.stringify(body),
      });
      if (res.status === 429 && attempt < 3) {
        const retryAfter = Number(res.headers.get("Retry-After") ?? "1");
        await new Promise((r) => setTimeout(r, Math.min(retryAfter, 30) * 1000));
        continue;
      }
      if (!res.ok) throw new Error(`sendC2C failed: HTTP ${res.status} ${await res.text()}`);
      return;
    }
  }

  private async doMedia(openid: string, fileInfo: string, options: MediaSendOptions): Promise<void> {
    let msgId = options.msgId;
    let seq: number | undefined;
    if (msgId) {
      seq = this.nextSeq(msgId);
      if (seq === undefined) msgId = undefined; // 被动额度用尽 → 主动消息
    }
    const body: any = { msg_type: 7, media: { file_info: fileInfo } };
    if (msgId && seq !== undefined) {
      body.msg_id = msgId;
      body.msg_seq = seq;
    }
    await this.postWithRetry(openid, body);
  }

  private async doSend(openid: string, content: string, options: SendOptions): Promise<void> {
    const format = options.format ?? "text";
    let msgId = options.msgId;
    let seq: number | undefined;
    if (msgId) {
      seq = this.nextSeq(msgId);
      if (seq === undefined) msgId = undefined; // 被动额度用尽 → 主动消息
    }
    const makeBody = (fmt: "text" | "markdown") => {
      const body: any = fmt === "markdown" ? { msg_type: 2, markdown: { content } } : { msg_type: 0, content };
      if (msgId && seq !== undefined) {
        body.msg_id = msgId;
        body.msg_seq = seq;
      }
      return body;
    };
    try {
      await this.postWithRetry(openid, makeBody(format));
    } catch (e) {
      if (format === "markdown") {
        await this.postWithRetry(openid, makeBody("text"));
        return;
      }
      throw e;
    }
  }
}
