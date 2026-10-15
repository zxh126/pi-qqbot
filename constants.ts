import os from "node:os";
import path from "node:path";

export const TOKEN_URL = "https://api.bot.qq.com/app/getAppAccessToken";
export const REST_BASE_PROD = "https://api.bot.qq.com";
export const REST_BASE_SANDBOX = "https://sandbox.api.sgroup.qq.com";
export const INTENT_GROUP_AND_C2C = 1 << 25;
export const PASSIVE_WINDOW_MS = 60 * 60 * 1000; // 单聊被动窗口 60 分钟
export const MAX_REPLIES_PER_MSG_ID = 4;
export const APPROVAL_TIMEOUT_MS = 10 * 60 * 1000;
export const STREAM_FLUSH_INTERVAL_MS = 1200;
export const GATEWAY_PATH = "/gateway";

const PI_DIR = path.join(os.homedir(), ".pi", "agent");
export const CONFIG_PATH = () => path.join(PI_DIR, "pi-qqbot.json");
export const LOCK_PATH = (appId: string) => path.join(PI_DIR, `pi-qqbot-${appId}.lock`);
