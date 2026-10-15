import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const LOG_PATH = path.join(os.homedir(), ".pi", "agent", "pi-qqbot.log");

function ts() {
  return new Date().toISOString();
}

export function log(...args: unknown[]) {
  const line = `[${ts()}] ${args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")}\n`;
  try {
    fs.appendFileSync(LOG_PATH, line, "utf8");
  } catch {
    /* ignore */
  }
}
