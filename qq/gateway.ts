import WebSocket from "ws";
import { GATEWAY_PATH } from "../constants";
import { log } from "../logger";

const OP_DISPATCH = 0;
const OP_HEARTBEAT = 1;
const OP_IDENTIFY = 2;
const OP_RESUME = 6;
const OP_HELLO = 10;
const OP_HEARTBEAT_ACK = 11;

export interface QQMessage {
  openid: string;
  content: string;
  msgId: string;
  timestamp: number;
  attachments: { url: string }[];
  quotedText?: string;
}

export interface QQGatewayOptions {
  getGatewayUrl: () => Promise<string>;
  getToken: () => Promise<string>;
  intents: number;
  connected: () => void;
  disconnected: () => void;
  message: (msg: QQMessage) => Promise<void> | void;
  reconnectBaseMs?: number;
  maxSeen?: number;
}

export class QQGateway {
  private ws: WebSocket | null = null;
  private sessionId: string | null = null;
  private lastSeq: number | null = null;
  private resumeAttempted = false;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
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

  stop() {
    this.stopped = true;
    this.cleanup();
  }

  private cleanup() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    if (this.ws) {
      this.ws.removeAllListeners();
      try {
        this.ws.close();
      } catch {
        /* ignore */
      }
    }
    this.ws = null;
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
    log("[gateway] 开始连接...");
    const url = await this.opts.getGatewayUrl();
    log("[gateway] 网关地址:", url);
    const ws = new WebSocket(url);
    this.ws = ws;
    ws.on("open", () => log("[gateway] WebSocket 已连接，等待 HELLO..."));
    ws.on("message", (raw: any) => {
      let pkt: any;
      try {
        pkt = JSON.parse(raw.toString());
      } catch (e) {
        log("[gateway] 丢弃非 JSON 网关帧:", String(e).slice(0, 120));
        return;
      }
      this.handlePacket(pkt);
    });
    ws.on("close", (code: number) => {
      log("[gateway] WebSocket 关闭 code=", code);
      this.opts.disconnected();
      this.scheduleReconnect();
    });
    ws.on("error", (e: any) => {
      log("[gateway] WebSocket 错误:", String(e?.message ?? e));
      ws.terminate();
    });
  }

  private handlePacket(pkt: any) {
    switch (pkt.op) {
      case OP_HELLO: {
        const interval = pkt.d.heartbeat_interval;
        this.startHeartbeat(interval);
        if (this.sessionId !== null && this.lastSeq !== null) {
          this.resumeAttempted = true;
          void this.sendResume().catch(() => this.ws?.terminate());
        } else {
          this.resumeAttempted = false;
          void this.sendIdentify().catch(() => this.ws?.terminate());
        }
        break;
      }
      case OP_HEARTBEAT_ACK:
        break;
      case OP_DISPATCH: {
        this.lastSeq = pkt.s ?? this.lastSeq;
        const d = pkt.d ?? {};
        if (this.isDuplicate(pkt.id ?? String(d.msg_id ?? d.id ?? ""))) return;
        this.handleDispatch(pkt.t ?? "", d);
        break;
      }
    }
  }

  private async sendIdentify() {
    const token = await this.opts.getToken();
    log("[gateway] 发送 identify...");
    this.ws?.send(
      JSON.stringify({
        op: OP_IDENTIFY,
        d: { token: `QQBot ${token}`, intents: this.opts.intents, shard: [0, 1] },
      }),
    );
  }

  private async sendResume() {
    const token = await this.opts.getToken();
    this.ws?.send(
      JSON.stringify({
        op: OP_RESUME,
        d: { token: `QQBot ${token}`, session_id: this.sessionId, seq: this.lastSeq },
      }),
    );
  }

  private startHeartbeat(intervalMs: number) {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(() => {
      this.ws?.send(JSON.stringify({ op: OP_HEARTBEAT, d: this.lastSeq }));
    }, intervalMs);
  }

  private handleDispatch(t: string, d: any) {
    if (t === "READY") {
      this.sessionId = String(d.session_id);
      this.resumeAttempted = false;
      this.reconnectAttempt = 0;
      log("[gateway] ✅ READY，bot 已上线 session=", this.sessionId);
      this.opts.connected();
      return;
    }
    if (t === "RESUMED") {
      this.resumeAttempted = false;
      this.reconnectAttempt = 0;
      log("[gateway] RESUMED 会话恢复");
      this.opts.connected();
      return;
    }
    if (t === "C2C_MESSAGE_CREATE") {
      log("[gateway] C2C 原始数据:", JSON.stringify(d).slice(0, 600));
      const rawAttachments = Array.isArray(d.attachments) ? d.attachments : [];
      this.opts.message({
        openid: String(d.author?.user_openid ?? d.author?.id ?? d.openid ?? ""),
        content: String(d.content ?? ""),
        msgId: String(d.id ?? d.msg_id ?? ""),
        timestamp: Date.parse(String(d.timestamp ?? "")) || Date.now(),
        attachments: rawAttachments
          .filter((a: any) => !!a && typeof a === "object")
          .filter(
            (a: any) =>
              String(a.content_type ?? a.contentType ?? "") === "image" ||
              String(a.url ?? "").match(/\.(png|jpe?g|gif|webp)/i),
          )
          .map((a: any) => ({ url: String(a.url ?? "") }))
          .filter((a: any) => a.url),
        quotedText: undefined,
      });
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
