import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactSecrets } from "./redact";

const LOG_PATH = path.join(os.homedir(), ".pi", "agent", "pi-qqbot.log");

const pad = (value: number, width = 2): string =>
  String(Math.trunc(Math.abs(value))).padStart(width, "0");

/**
 * 本地时间戳 + 时区偏移，例如 `2026-10-24T07:39:09.762+08:00`。
 *
 * 以前用 `toISOString()`（UTC），看日志要和文件 mtime、进程启动时间（都是本地）
 * 来回换算，容易对不上；北京时间直接读即可，同时又保留偏移，跨时区不会歧义。
 */
export function timestamp(date = new Date()): string {
  const offsetMinutes = -date.getTimezoneOffset(); // 东八区 = +480
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const offset = `${sign}${pad(offsetMinutes / 60)}:${pad(offsetMinutes % 60)}`;
  const local =
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `.${pad(date.getMilliseconds(), 3)}`;
  return `${local}${offset}`;
}

export function log(...args: unknown[]) {
  const body = args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ");
  // 日志会留在磁盘上：落盘前统一脱敏（Authorization、token=、URL userinfo、私钥块等）
  const line = `[${timestamp()}] ${redactSecrets(body)}\n`;
  try {
    fs.appendFileSync(LOG_PATH, line, "utf8");
  } catch {
    /* ignore */
  }
}
