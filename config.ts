import fs from "node:fs";
import { CONFIG_PATH } from "./constants";

export interface ApproveConfig {
  /** 需要 QQ 审批的工具名（如 bash/powershell/write/edit） */
  tools: string[];
  /** 会话内记住选择：同意/拒绝后同类工具不再询问（「以后都同意」不受此开关限制） */
  remember: boolean;
}

export interface QQBotConfig {
  appId: string;
  appSecret: string;
  sandbox: boolean;
  allowlist: string[];
  markdownReply: boolean;
  streaming: boolean;
  toolProgress: boolean;
  approve: ApproveConfig;
}

export function loadConfig(): QQBotConfig | null {
  let file: any = {};
  try {
    file = JSON.parse(fs.readFileSync(CONFIG_PATH(), "utf8"));
  } catch {
    /* 文件不存在或非法不致命，凭据可完全来自环境变量 */
  }
  const appId = process.env.QQ_BOT_APPID ?? file.appId;
  const appSecret = process.env.QQ_BOT_APPSECRET ?? file.appSecret;
  if (!appId || !appSecret) return null;
  return {
    appId,
    appSecret,
    sandbox: file.sandbox ?? false,
    allowlist: file.allowlist ?? [],
    markdownReply: file.markdownReply ?? false,
    streaming: file.streaming ?? false,
    toolProgress: file.toolProgress ?? false,
    approve: {
      tools: file.approve?.tools ?? ["bash", "powershell", "write", "edit"],
      remember: file.approve?.remember ?? true,
    },
  };
}
