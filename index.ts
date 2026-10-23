import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadConfig, QQBotConfig } from "./config";
import {
  REST_BASE_PROD,
  REST_BASE_SANDBOX,
  INTENT_GROUP_AND_C2C,
  PASSIVE_WINDOW_MS,
  APPROVAL_TIMEOUT_MS,
  LOCK_PATH,
} from "./constants";
import { log } from "./logger";
import { tryAcquireLock, startLockRetry } from "./lock";
import { AuthManager } from "./qq/auth";
import { QQApi } from "./qq/api";
import { createGatewayUrlFetcher, QQGateway, QQMessage } from "./qq/gateway";
import { Approver } from "./approver";
import { parsePickIndex, pickerExpired, routeSlash, runBridge, type PickerState } from "./slash";
import { ReplyBuffer } from "./stream-buffer";
import { splitText } from "./util/chunk";

interface State {
  cfg: QQBotConfig | null;
  api: QQApi | null;
  approver: Approver;
  gateway: QQGateway | null;
  currentOpenid: string | null;
  replyBuffer: ReplyBuffer;
  releaseLock: (() => Promise<void>) | null;
  stopRetry: (() => void) | null;
  passiveRefs: Map<string, { msgId: string; receivedAt: number }>;
  busy: boolean;
  /** 当前 run 的上下文（用来 abort）；run 结束或取消后清空 */
  ctx: ExtensionContext | null;
  /** 最近一条 QQ 消息的发送者：桥接命令用它回执 */
  lastOpenid: string | null;
  /** 待选择列表（/tree、/fork、/resume 发出后的编号等待状态） */
  picker: PickerState | null;
  /** 发出列表的 QQ 用户：只有他能回编号 */
  pickerOwner: string | null;
  /** /qq 桥接命令的回执通道（每次收到 QQ 消息时刷新） */
  bridgeReply: ((text: string) => void) | null;
  /** 本轮已被用户取消：settle 时丢弃半截回复 */
  cancelled: boolean;
}

export default function (pi: ExtensionAPI) {
  const state: State = {
    cfg: null,
    api: null,
    approver: new Approver(APPROVAL_TIMEOUT_MS),
    gateway: null,
    currentOpenid: null,
    replyBuffer: new ReplyBuffer(),
    releaseLock: null,
    stopRetry: null,
    passiveRefs: new Map(),
    busy: false,
    ctx: null,
    lastOpenid: null,
    picker: null,
    pickerOwner: null,
    bridgeReply: null,
    cancelled: false,
  };

  // ---- 事件：run 开始，记住 ctx（取消指令要调用 ctx.abort()）----
  pi.on("agent_start", (_event, ctx) => {
    state.ctx = ctx;
    state.cancelled = false;
  });

  // ---- 事件：累积 assistant 文本 ----
  pi.on("message_update", (event) => {
    const ev = event.assistantMessageEvent as any;
    if (ev?.type === "text_delta") {
      state.replyBuffer.append(ev.delta ?? ev.text ?? "");
    }
  });

  // ---- 事件：run 结束，发回复 ----
  pi.on("agent_settled", async () => {
    const cancelled = state.cancelled;
    const text = state.replyBuffer.take();
    const openid = state.currentOpenid;
    state.currentOpenid = null;
    state.busy = false;
    state.ctx = null;
    state.cancelled = false;
    if (cancelled) {
      log("[reply] 本轮已被取消，丢弃半截回复（长度", text.length, "）");
      return;
    }
    if (!text || !openid || !state.api) return;
    log("[reply] agent_settled，回复 openid=", openid, "text=", text.slice(0, 80));
    for (const chunk of splitText(text)) {
      await state.api.sendC2C(openid, chunk).catch((e) => log("[reply] 发送失败:", String(e)));
    }
  });

  // ---- 事件：tool_call 审批 ----
  pi.on("tool_call", async (event) => {
    const openid = state.currentOpenid;
    if (!openid || !state.api || !state.cfg) return; // 无 QQ 上下文，放行
    const ev = event as any;
    const toolName: string = ev.toolName ?? "tool";
    const cfg = state.cfg;

    // 判断是否需要审批：配置的 tools 列表 + destructiveHint 兑底
    const allTools = (pi.getAllTools() ?? []) as any[];
    const toolMeta = allTools.find((t) => t.name === toolName);
    const destructive = toolMeta?.annotations?.destructiveHint === true;
    const needsApproval = cfg.approve.tools.includes(toolName) || destructive;
    if (!needsApproval) return; // 放行

    // 会话级自动同意（用户回复过「以后都同意」）：本会话内直接放行，不落盘、不跨会话
    if (state.approver.autoAllowed) {
      log("[approve] 自动同意放行:", toolName);
      return;
    }

    // 会话内已记住的决策
    const remembered = cfg.approve.remember ? state.approver.isRemembered(toolName) : undefined;
    if (remembered === "allow") return; // 已记住放行
    if (remembered === "block") return { block: true, reason: `QQ 用户已拒绝 ${toolName}` };
    if (remembered === "terminate") return { block: true, terminate: true, reason: "已停止" };

    const summary = summarizeTool(ev);
    log("[approve] 工具需要审批:", summary);
    const { seq, done } = state.approver.register(summary, () => {
      // 超时通知
      state.api?.sendC2C(openid, `审批 #${seq} 已超时，已自动拒绝。`).catch(() => {});
    });
    await state.api.sendC2C(openid, state.approver.render(seq)).catch(() => {});
    const decision = await done;

    if (decision === "allow") {
      if (cfg.approve.remember) state.approver.remember(toolName, "allow");
      log("[approve] 用户批准 #", seq);
      return;
    }
    if (decision === "terminate") {
      log("[approve] 用户停止");
      return { block: true, terminate: true, reason: "QQ 用户停止" };
    }
    if (decision === "timeout") {
      // 超时不写 remember：一次没回复不该永久封死该工具
      log("[approve] 审批超时 #", seq);
      return { block: true, reason: `QQ 审批超时（#${seq}）：${summary}` };
    }
    // block（用户显式拒绝）
    if (cfg.approve.remember) state.approver.remember(toolName, "block");
    log("[approve] 用户拒绝 #", seq);
    return { block: true, reason: `QQ 用户拒绝了 ${summary}` };
  });

  // ---- 事件：session_start 抢锁 + 启动网关 ----
  pi.on("session_start", async () => {
    const cfg = loadConfig();
    if (!cfg) {
      log("[setup] 缺少 QQ_BOT_APPID/QQ_BOT_APPSECRET 或配置，插件未启用");
      return;
    }
    state.cfg = cfg;
    // 新会话：清空 remember 记忆与自动同意开关（自动同意只在当前会话有效）
    state.approver.reset();
    log("[setup] 配置已加载 sandbox=", cfg.sandbox);

    const restBase = cfg.sandbox ? REST_BASE_SANDBOX : REST_BASE_PROD;
    const auth = new AuthManager(cfg.appId, cfg.appSecret);
    const api = new QQApi({ restBase, getToken: () => auth.getToken() });
    state.api = api;

    const startGateway = () => {
      const gateway = new QQGateway({
        getGatewayUrl: createGatewayUrlFetcher(restBase, () => auth.getToken()),
        getToken: () => auth.getToken(),
        intents: INTENT_GROUP_AND_C2C,
        connected: () => {},
        disconnected: () => {},
        message: (msg) => handleMessage(pi, state, api, cfg, msg),
      });
      state.gateway = gateway;
      log("[lock] 启动 QQ 网关");
      gateway.start();
    };

    // 单实例锁：只有抢到锁的实例连接 QQ
    const lockPath = LOCK_PATH(cfg.appId);
    const release = await tryAcquireLock(lockPath);
    if (release) {
      state.releaseLock = release;
      log("[lock] 抢锁成功，本实例为 QQ bot 宿主");
      startGateway();
    } else {
      log("[lock] 锁被占用，本实例进入待命");
      state.stopRetry = startLockRetry(lockPath, (r) => {
        state.releaseLock = r;
        log("[lock] 抢锁成功，接管 QQ bot");
        startGateway();
      });
    }
  });

  // ---- 事件：session_shutdown 清理 ----
  pi.on("session_shutdown", async () => {
    log("[shutdown] 清理资源");
    if (state.stopRetry) state.stopRetry();
    state.gateway?.stop();
    if (state.releaseLock) {
      try {
        await state.releaseLock();
      } catch {
        /* ignore */
      }
    }
    state.releaseLock = null;
    state.gateway = null;
    state.api = null;
  });

  // ---- /qq：QQ 侧命令的桥接入口 ----
  // pi 只对「扩展命令」执行派发，内置命令（/reload、/new…）只能在 TUI/RPC 层跑；
  // 而 reload()/newSession() 又必须拿到 ExtensionCommandContext。于是注册一个扩展
  // 命令，QQ 侧收到 /reload 时改派 /qq reload，就能在合法的命令上下文里执行。
  pi.registerCommand("qq", {
    description: "pi-qqbot 内部桥接：/qq <reload|new|compact|quit|session|name|model|thinking> [args]",
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      const space = trimmed.indexOf(" ");
      const sub = (space === -1 ? trimmed : trimmed.slice(0, space)).toLowerCase();
      const rest = (space === -1 ? "" : trimmed.slice(space + 1)).trim();
      const reply = (text: string) => state.bridgeReply?.(text);
      try {
        await runBridge(sub, rest, ctx, pi, reply, state);
      } catch (e) {
        log("[/qq] 桥接失败:", String(e));
        reply(`/${sub} 执行失败：${String(e).slice(0, 200)}`);
      }
    },
  });
}

/** 取消/停止这类「打断当前任务」的表达 */
const RE_CANCEL =
  /^(\/cancel|\/stop|\/abort|取消|停止|中止|终止|算了|cancel|stop|abort)$/i;

function isCancelIntent(text: string): boolean {
  return RE_CANCEL.test(text.trim());
}

/**
 * 用户发来取消指令：终止待审批、abort 当前 run、丢弃半截回复，然后回执。
 * （「取消自动同意」/「关闭自动同意」不属于取消指令，仍走审批分支。）
 */
async function handleCancel(
  state: State,
  api: QQApi,
  openid: string,
): Promise<void> {
  const terminated = state.approver.terminateAll();
  const running = state.busy || Boolean(state.ctx?.signal);

  if (!running) {
    await replyTo(
      api,
      state,
      openid,
      terminated > 0
        ? `已终止 ${terminated} 个待审批请求，当前没有正在运行的任务。`
        : "当前没有正在运行的任务。",
    );
    return;
  }

  state.cancelled = true;
  state.busy = false;
  state.replyBuffer.reset();
  state.currentOpenid = null; // 被中止的 run 不再往 QQ 发半截回复
  const ctx = state.ctx;
  state.ctx = null;
  try {
    ctx?.abort();
    log("[cancel] 已请求中止当前 run，终止待审批", terminated, "个");
  } catch (e) {
    log("[cancel] abort 失败:", String(e));
  }
  await replyTo(
    api,
    state,
    openid,
    terminated > 0
      ? `已取消当前任务，并终止了 ${terminated} 个待审批请求。可以发送新消息继续。`
      : "已取消当前任务。可以发送新消息继续。",
  );
}

// ---- QQ 消息处理 ----
export async function handleMessage(
  pi: ExtensionAPI,
  state: State,
  api: QQApi,
  cfg: QQBotConfig,
  msg: QQMessage,
) {
  try {
    log("[msg] 收到消息 openid=", msg.openid, "content=", msg.content.slice(0, 100));
    if (cfg.allowlist.length > 0 && !cfg.allowlist.includes(msg.openid)) {
      log("[msg] 被 allowlist 拦截");
      return;
    }
    state.passiveRefs.set(msg.openid, { msgId: msg.msgId, receivedAt: Date.now() });

    // 待选择的编号回复（/tree、/fork、/resume 之后）
    if (state.picker) {
      if (pickerExpired(state.picker)) {
        state.picker = null;
      } else if (state.picker.openid === msg.openid) {
        const index = parsePickIndex(msg.content);
        if (index !== null) {
          if (state.busy) {
            await replyTo(api, state, msg.openid, "当前有任务在跑，先发 /cancel 取消，再回编号。");
            return;
          }
          if (index > state.picker.items.length) {
            await replyTo(api, state, msg.openid, `编号 ${index} 超出范围（1-${state.picker.items.length}）。`);
            return;
          }
          state.pickerOwner = msg.openid;
          state.bridgeReply = (text: string) => {
            void replyTo(api, state, msg.openid, text);
          };
          log("[cmd] 选择编号", index, "kind=", state.picker.kind);
          pi.sendUserMessage(`/qq pick ${index}`, { expandPromptTemplates: true });
          return;
        }
        if (/^(取消|算了|cancel)$/i.test(msg.content.trim())) {
          state.picker = null;
          await replyTo(api, state, msg.openid, "已放弃选择。");
          return;
        }
      }
    }

    // 取消指令优先于审批解析：「取消」不该被当成审批动作
    if (isCancelIntent(msg.content)) {
      await handleCancel(state, api, msg.openid);
      return;
    }

    // 斜杠命令路由：pi 扩展命令 → 可接管的内置命令 → 仅主机可用的内置命令 → 普通文字
    state.lastOpenid = msg.openid;
    state.pickerOwner = msg.openid;
    state.bridgeReply = (text: string) => {
      void replyTo(api, state, msg.openid, text);
    };
    const routed = await routeSlash(
      {
        listPiCommands: () => (pi.getCommands?.() ?? []) as { name: string }[],
        dispatch: (text: string) => pi.sendUserMessage(text, { expandPromptTemplates: true }),
        reply: (text: string) => replyTo(api, state, msg.openid, text),
        busy: state.busy,
        cfg: cfg.commands,
        log,
      },
      msg.content,
    );
    if (routed !== "text") return;

    // 远程审批回复优先
    const parsed = state.approver.parseReply(msg.content.trim());
    if (parsed) {
      if (parsed.decision === "terminate") {
        const n = state.approver.terminateAll();
        state.approver.setAutoAllow(false);
        await replyTo(api, state, msg.openid, `已终止 ${n} 个待审批请求，自动同意已关闭`);
        return;
      }
      if (parsed.decision === "always") {
        // 「以后都同意」= 本会话内全部放行：立刻开启开关并放行当前所有待审批
        state.approver.setAutoAllow(true);
        const n = state.approver.allowAll();
        log("[approve] 开启会话级自动同意，放行", n, "个待审批");
        await replyTo(
          api,
          state,
          msg.openid,
          [
            `已开启自动同意：本会话内需审批的工具全部放行${n > 0 ? `，已放行 ${n} 个待审批请求` : ""}。`,
            "回复「取消自动同意」或 /new 恢复逐条审批。",
          ].join("\n"),
        );
        return;
      }
      if (parsed.decision === "revoke") {
        const was = state.approver.autoAllowed;
        state.approver.setAutoAllow(false);
        log("[approve] 关闭自动同意 was=", was);
        await replyTo(
          api,
          state,
          msg.openid,
          was ? "已关闭自动同意，恢复逐条审批。" : "当前没有开启自动同意，仍需逐条审批。",
        );
        return;
      }
      // allow / block：没写编号时作用于最早的一条待审批
      const seq = parsed.seq ?? state.approver.oldestSeq();
      if (seq !== undefined) {
        const ok = state.approver.confirm(seq, parsed.decision);
        const text = !ok
          ? `#${seq} 不存在或已超时`
          : parsed.decision === "allow"
            ? `已批准 #${seq}`
            : `已拒绝 #${seq}`;
        await replyTo(api, state, msg.openid, text);
        return;
      }
      // 没有待审批：这句「同意/拒绝」当普通消息交给 pi，继续往下走
      log("[msg] 审批类文本但无待审批，按普通消息处理");
    }

    // 内置指令
    const cmd = parseCommand(msg.content);
    if (cmd === "help") {
      await replyTo(
        api,
        state,
        msg.openid,
        [
          "pi-qqbot 指令:",
          "/status — 查看状态（忙闲 / 自动同意 / 待审批）",
          "/reset — 清空回复缓冲、审批记忆与自动同意（不换会话；换会话发 /new）",
          "/cancel（或「取消」「停止」）— 中断正在运行的任务",
          "/help — 帮助",
          "pi 的命令优先：/reload /new /compact /session /name /model /thinking，以及扩展命令、模板与 /skill:xxx。",
          "其余文本交给 pi 当作对话处理。",
        ].join("\n"),
      );
      return;
    }
    if (cmd === "status") {
      await replyTo(
        api,
        state,
        msg.openid,
        [
          `状态: ${state.busy ? "处理中（发送 /cancel 可中断）" : "空闲"}`,
          `自动同意: ${state.approver.autoAllowed ? "已开启（本会话有效）" : "未开启"}`,
          `待审批: ${state.approver.pendingCount}`,
        ].join("\n"),
      );
      return;
    }
    if (cmd === "reset") {
      state.replyBuffer.reset();
      state.approver.reset();
      await replyTo(api, state, msg.openid, "已重置（回复缓冲/审批记忆/自动同意）。要开新会话请发 /new。");
      return;
    }

    // 忙检查：单会话串行处理
    if (state.busy) {
      await replyTo(api, state, msg.openid, "上一条消息还在处理中，请稍候…");
      return;
    }

    // ack
    await replyTo(api, state, msg.openid, "收到，正在处理");

    state.currentOpenid = msg.openid;
    state.busy = true;
    state.cancelled = false;
    state.replyBuffer.reset();

    // 交给 pi 处理
    pi.sendUserMessage(msg.content, { deliverAs: "followUp" });
    log("[msg] 已送入 pi:", msg.content.slice(0, 60));
  } catch (e) {
    log("[msg] 处理失败:", String(e));
    await replyTo(api, state, msg.openid, `处理失败: ${String(e).slice(0, 200)}`).catch(() => {});
  }
}

async function replyTo(
  api: QQApi,
  state: State,
  openid: string,
  text: string,
  format: "text" | "markdown" = "text",
) {
  const ref = state.passiveRefs.get(openid);
  for (const chunk of splitText(text)) {
    const usePassive = !!ref && Date.now() - ref.receivedAt < PASSIVE_WINDOW_MS;
    try {
      await api.sendC2C(openid, chunk, usePassive ? { msgId: ref.msgId, format } : { format });
      log("[reply] 已发送 (passive=", usePassive, "):", chunk.slice(0, 50));
    } catch (e) {
      log("[reply] 发送失败:", String(e));
    }
  }
}

function parseCommand(text: string): "reset" | "status" | "help" | null {
  // 注意：/new 现在属于 pi 的内置命令（由 slash 路由接管，真的开新会话），
  // 本地的「清缓冲/清审批记忆」改名为 /reset。
  const m = /^\/(reset|status|help)\s*$/i.exec(text.trim());
  return m ? (m[1].toLowerCase() as "reset" | "status" | "help") : null;
}

/** 从 tool_call 事件提取可读摘要，让用户在 QQ 里看清要执行什么 */
function summarizeTool(event: any): string {
  const input = event.input ?? {};
  switch (event.toolName) {
    case "bash":
    case "powershell":
      return `${event.toolName}: ${String(input.command ?? "").slice(0, 200)}`;
    case "write":
    case "edit":
    case "read":
      return `${event.toolName}: ${String(input.path ?? input.file ?? input.filePath ?? "").slice(0, 200)}`;
    case "grep":
      return `${event.toolName}: ${String(input.pattern ?? "").slice(0, 200)}`;
    default:
      return `${event.toolName}: ${JSON.stringify(input).slice(0, 200)}`;
  }
}
