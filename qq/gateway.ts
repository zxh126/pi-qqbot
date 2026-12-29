import WebSocket from "ws";
import { GATEWAY_PATH } from "../constants";
import { log } from "../logger";
import { parseEnvCommand } from "../env";

const OP_DISPATCH = 0;
const OP_HEARTBEAT = 1;
const OP_IDENTIFY = 2;
const OP_RESUME = 6;
const OP_RECONNECT = 7;
const OP_INVALID_SESSION = 9;
const OP_HELLO = 10;
const OP_HEARTBEAT_ACK = 11;

/** 连接后等待 HELLO 的最长时间；超时说明握手卡死，主动重连 */
const HANDSHAKE_TIMEOUT_MS = 15_000;

export interface QQAttachment {
  /** 签名下载地址（带 rkey，有效期很短，收到就要下） */
  url: string;
  /** content_type：image/*、audio/*、video/*、file…；缺省时按扩展名推断 */
  contentType: string;
  filename?: string;
  size?: number;
}

export interface QQMessage {
  openid: string;
  content: string;
  msgId: string;
  timestamp: number;
  attachments: QQAttachment[];
  quotedText?: string;
}

/** 按钮点击回调（INTERACTION_CREATE）*/
 export interface QQInteractionEvent {
  id?: string;
  scene?: string;
  user_openid?: string;
  group_openid?: string;
  group_member_openid?: string;
  data?: { resolved?: { button_data?: string; button_id?: string } };
 }

 export interface QQGatewayOptions {
  getGatewayUrl: () => Promise<string>;
  getToken: () => Promise<string>;
  intents: number;
  connected: () => void;
  disconnected: () => void;
  message: (msg: QQMessage) => Promise<void> | void;
  interaction: (event: QQInteractionEvent) => void | Promise<void>;
  reconnectBaseMs?: number;
  maxSeen?: number;
}

export class QQGateway {
  private ws: WebSocket | null = null;
  private sessionId: string | null = null;
  private lastSeq: number | null = null;
  private resumeAttempted = false;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  private lastAckAt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private stopped = false;
  private seenIds = new Set<string>();
  private seenOrder: string[] = [];

  constructor(private opts: QQGatewayOptions) {}

  private isDuplicate(key: string): boolean {
    if (!key) return false;
    if (this.seenIds.has(key)) return true;
    this.seenIds.add(key);
    this.seenOrder.push(key);
    const cap = this.opts.maxSeen ?? 1000;
    if (this.seenOrder.length > cap) {
      const oldest = this.seenOrder.shift();
      if (oldest !== undefined) this.seenIds.delete(oldest);
    }
    return false;
  }

  start() {
    this.stopped = false;
    this.connect().catch(() => this.scheduleReconnect());
  }

  /** 给获取网关地址的异步调用加超时，避免卡死整个连接流程 */
  private async fetchGatewayUrl(): Promise<string> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        this.opts.getGatewayUrl(),
        new Promise<string>((_, reject) => {
          timer = setTimeout(() => reject(new Error("getGatewayUrl 超时")), 10_000);
          (timer as any).unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  stop() {
    this.stopped = true;
    this.cleanup();
  }

  private cleanup() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
    this.handshakeTimer = null;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      ws.removeAllListeners();
      // 保留一个 noop error 监听器：close/terminate 过程中迟到的 error 不能变成 unhandled error
      ws.on("error", () => {});
      try {
        ws.terminate();
      } catch {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
      }
    }
  }

  private scheduleReconnect() {
    if (this.stopped) return;
    if (this.resumeAttempted) {
      this.resumeAttempted = false;
      this.sessionId = null;
      this.lastSeq = null;
    }
    const base = this.opts.reconnectBaseMs ?? 1000;
    const delay = Math.min(base * 2 ** this.reconnectAttempt, 60_000);
    this.reconnectAttempt++;
    this.reconnectTimer = setTimeout(() => {
      if (this.stopped) return;
      this.connect().catch(() => this.scheduleReconnect());
    }, delay);
  }

  private async connect() {
    if (this.stopped) return;
    log("[gateway] 开始连接...");
    const url = await this.fetchGatewayUrl();
    // await 期间可能 stop()/会话替换：绝不能再建新连接
    if (this.stopped) return;
    log("[gateway] 网关地址:", url);
    const ws = new WebSocket(url);
    this.ws = ws;
    if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
    this.handshakeTimer = setTimeout(() => {
      this.handshakeTimer = null;
      if (this.ws === ws) {
        log("[gateway] 等待 HELLO 超时，主动断开重连");
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
      }
    }, HANDSHAKE_TIMEOUT_MS);
    (this.handshakeTimer as any).unref?.();
    ws.on("open", () => log("[gateway] WebSocket 已连接，等待 HELLO..."));
    ws.on("message", (raw: any) => {
      if (this.ws !== ws) return; // 旧连接迟到消息
      let pkt: any;
      try {
        pkt = JSON.parse(raw.toString());
      } catch (e) {
        log("[gateway] 丢弃非 JSON 网关帧:", String(e).slice(0, 120));
        return;
      }
      this.handlePacket(pkt, ws);
    });
    ws.on("close", (code: number) => {
      if (this.ws !== ws) return; // 旧连接的迟到事件，别干扰新连接
      this.ws = null;
      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
      if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
      log("[gateway] WebSocket 关闭 code=", code);
      try {
        this.opts.disconnected();
      } catch (e) {
        log("[gateway] disconnected 回调异常:", String(e));
      }
      this.scheduleReconnect();
    });
    ws.on("error", (e: any) => {
      log("[gateway] WebSocket 错误:", String(e?.message ?? e));
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
    });
  }

  private handlePacket(pkt: any, ws: WebSocket) {
    switch (pkt.op) {
      case OP_HELLO: {
        if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
        this.handshakeTimer = null;
        const rawInterval = Number(pkt.d?.heartbeat_interval);
        const interval = Number.isFinite(rawInterval) && rawInterval >= 1000 ? rawInterval : 30_000;
        this.startHeartbeat(interval);
        if (this.sessionId !== null && this.lastSeq !== null) {
          this.resumeAttempted = true;
          void this.sendResume(ws).catch(() => {
            if (this.ws === ws) ws.terminate();
          });
        } else {
          this.resumeAttempted = false;
          void this.sendIdentify(ws).catch(() => {
            if (this.ws === ws) ws.terminate();
          });
        }
        break;
      }
      case OP_HEARTBEAT_ACK:
        this.lastAckAt = Date.now();
        break;
      case OP_RECONNECT: {
        // 平台要求重连（保留 session 走 resume）
        log("[gateway] 收到 OP_RECONNECT，主动重连");
        try {
          this.ws?.terminate();
        } catch {
          /* ignore */
        }
        break;
      }
      case OP_INVALID_SESSION: {
        // session 失效：清掉恢复凭据，下次连接重新 identify
        log("[gateway] 收到 OP_INVALID_SESSION，清除 session 重新 identify");
        this.sessionId = null;
        this.lastSeq = null;
        this.resumeAttempted = false;
        try {
          this.ws?.terminate();
        } catch {
          /* ignore */
        }
        break;
      }
      case OP_DISPATCH: {
        this.lastSeq = pkt.s ?? this.lastSeq;
        const d = pkt.d ?? {};
        const t = pkt.t ?? "";
        // interaction 有 5 秒 ACK 要求：平台重投时也必须再回应，不能按消息去重
        if (t !== "INTERACTION_CREATE" && this.isDuplicate(pkt.id ?? String(d.msg_id ?? d.id ?? ""))) return;
        this.handleDispatch(t, d);
        break;
      }
    }
  }

  private async sendIdentify(ws: WebSocket) {
    const token = await this.opts.getToken();
    if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
    log("[gateway] 发送 identify...");
    ws.send(
      JSON.stringify({
        op: OP_IDENTIFY,
        d: { token: `QQBot ${token}`, intents: this.opts.intents, shard: [0, 1] },
      }),
    );
  }

  private async sendResume(ws: WebSocket) {
    const token = await this.opts.getToken();
    if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(
      JSON.stringify({
        op: OP_RESUME,
        d: { token: `QQBot ${token}`, session_id: this.sessionId, seq: this.lastSeq },
      }),
    );
  }

  private startHeartbeat(intervalMs: number) {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.lastAckAt = Date.now();
    this.heartbeatTimer = setInterval(() => {
      const ws = this.ws;
      if (!ws) return;
      // 连续 2.5 个周期没收到 HEARTBEAT_ACK：半开连接/平台无响应，主动断开重连
      if (Date.now() - this.lastAckAt > intervalMs * 2.5) {
        log("[gateway] 心跳 ACK 超时（", intervalMs, "ms 间隔），断开重连");
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
        return;
      }
      try {
        ws.send(JSON.stringify({ op: OP_HEARTBEAT, d: this.lastSeq }));
      } catch {
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
      }
    }, intervalMs);
    (this.heartbeatTimer as any).unref?.();
  }

  private handleDispatch(t: string, d: any) {
    if (t === "READY") {
      this.sessionId = String(d.session_id);
      this.resumeAttempted = false;
      this.reconnectAttempt = 0;
      log("[gateway] ✅ READY，bot 已上线 session=", this.sessionId);
      this.safeCall("connected", () => this.opts.connected());
      return;
    }
    if (t === "RESUMED") {
      this.resumeAttempted = false;
      this.reconnectAttempt = 0;
      log("[gateway] RESUMED 会话恢复");
      this.safeCall("connected", () => this.opts.connected());
      return;
    }
    if (t === "INTERACTION_CREATE") {
      this.safeCall("interaction", () => this.opts.interaction(d as QQInteractionEvent));
      return;
    }
    if (t === "C2C_MESSAGE_CREATE") {
      const rawAttachments = Array.isArray(d.attachments) ? d.attachments : [];
      const attachments = rawAttachments
        .filter((a: any) => !!a && typeof a === "object")
        // 语音消息常常只给 voice_wav_url；其余附件用 url
        .map((a: any) => ({
          url: String(a.url ?? a.voice_wav_url ?? "").trim(),
          contentType: String(a.content_type ?? a.contentType ?? "").trim(),
          filename: a.filename ? String(a.filename) : undefined,
          size: Number.isFinite(Number(a.size)) ? Number(a.size) : undefined,
        }))
        .filter((a: any) => a.url);
      // 下载地址带 rkey（临时凭据），日志只留类别与来源主机；/env 值绝不进日志
      const rawContent = String(d.content ?? "");
      const envCmd = parseEnvCommand(rawContent);
      const contentForLog = envCmd
        ? `[/env action=${envCmd.action}${envCmd.action === "set" || envCmd.action === "unset" ? ` name=${envCmd.name}` : ""}]`
        : rawContent.slice(0, 80);
      log(
        "[gateway] C2C 消息 openid=",
        String(d.author?.user_openid ?? d.author?.id ?? d.openid ?? ""),
        "content=",
        contentForLog,
        "attachments=",
        attachments.length,
        attachments.length > 0
          ? attachments
              .map((a: any) => {
                try {
                  return new URL(a.url).host;
                } catch {
                  return "?";
                }
              })
              .join(",")
          : "",
      );
      this.safeCall("message", () =>
        this.opts.message({
          openid: String(d.author?.user_openid ?? d.author?.id ?? d.openid ?? ""),
          content: String(d.content ?? ""),
          msgId: String(d.id ?? d.msg_id ?? ""),
          timestamp: Date.parse(String(d.timestamp ?? "")) || Date.now(),
          attachments,
          quotedText: undefined,
        }),
      );
    }
  }

  /** 回调异常不能冒到 ws 事件里（会变成未捕获异常）；同步抛错和异步 reject 都兑住 */
  private safeCall(label: string, fn: () => unknown): void {
    try {
      void Promise.resolve(fn()).catch((error) => log(`[gateway] ${label} 回调失败:`, String(error)));
    } catch (error) {
      log(`[gateway] ${label} 回调异常:`, String(error));
    }
  }
}

export function createGatewayUrlFetcher(
  restBase: string,
  getToken: () => Promise<string>,
  fetchFn: typeof fetch = fetch,
): () => Promise<string> {
  return async () => {
    const token = await getToken();
    const res = await fetchFn(`${restBase}${GATEWAY_PATH}`, {
      headers: { Authorization: `QQBot ${token}` },
    });
    if (!res.ok) throw new Error(`get gateway failed: HTTP ${res.status}`);
    return (await res.json()).url;
  };
}
