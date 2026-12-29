/**
 * 本地 `/env` 指令：从 QQ 注入环境变量到当前 pi 进程的 process.env。
 *
 * 语义：`/env set VAR=VALUE`（或 `/env set VAR VALUE`）、`/env list`、`/env unset VAR`。
 * 值只存在当前进程内存 / process.env，不写盘、不进入模型上下文与日志。
 * 若宿主另有扩展（如 pi-env-inject）提供 `__piEnvInjectSet/Unset` 钩子，
 * 会优先走钩子，让注入的值同步进入该扩展的脱敏表。
 */

const ENV_USAGE = "用法：/env set VAR=VALUE 或 /env set VAR VALUE；/env list；/env unset VAR";

/**
 * 危险变量名：改了会影响宿主 pi 后续派生的所有子进程（= 远程执行代码），
 * 超出「注入一个 API key」的设计意图，QQ 侧一律拒绝。
 */
const BLOCKED_ENV_NAMES = new Set([
  // Shells / command lookup (PATH, SHELL, TMP families are prefix-matched below)
  "HOME",
  "USER",
  "LOGNAME",
  "PWD",
  "OLDPWD",
  "CDPATH",
  "IFS",
  "PS4",
  "ENV",
  "PROMPT_COMMAND",
  "ZDOTDIR",
  "TEMP",
  // Interpreters / runtimes without a common prefix
  "JAVA_TOOL_OPTIONS",
  "_JAVA_OPTIONS",
  "JDK_JAVA_OPTIONS",
  "CLASSPATH",
  // ssh / pager / editor
  "SSH_ASKPASS",
  "SSH_AUTH_SOCK",
  "PAGER",
  "MANPAGER",
  "LESSOPEN",
  "LESSCLOSE",
  "EDITOR",
  "VISUAL",
  "BROWSER",
  // glibc / Windows equivalents
  "GCONV_PATH",
  "LOCPATH",
  "NLSPATH",
  "HOSTALIASES",
  "COMSPEC",
  "SYSTEMROOT",
  "WINDIR",
]);
const BLOCKED_ENV_PREFIXES = [
  // Linux / macOS dynamic linker
  "LD_",
  "DYLD_",
  // Shells / command lookup
  "BASH", // BASH_ENV, BASHOPTS, BASH_FUNC, BASH_FUNC_*
  "SHELL", // SHELL, SHELLOPTS
  "PATH", // PATH, PATHEXT
  "TMP", // TMP, TMPDIR
  // Interpreters / runtimes
  "NODE_", // NODE_OPTIONS, NODE_PATH, NODE_EXTRA_CA_CERTS, ...
  "PYTHON", // PYTHONSTARTUP, PYTHONPATH, PYTHONHOME, ...
  "PERL5", // PERL5OPT, PERL5LIB, PERL5DB
  "RUBY", // RUBYOPT, RUBYLIB
  "LUA_", // LUA_INIT, LUA_PATH, LUA_CPATH
  // git / npm
  "GIT_", // GIT_SSH*, GIT_CONFIG*, GIT_PAGER, GIT_EDITOR, ...
  "NPM_CONFIG_",
];

export function isBlockedEnvName(name: string): boolean {
  const upper = String(name ?? "").toUpperCase();
  return (
    BLOCKED_ENV_NAMES.has(upper) ||
    BLOCKED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix)) ||
    /[^A-Z0-9_]/.test(upper)
  );
}

export const ENV_BLOCKED_REASON = (name: string) =>
  `⛔ $${name} 不允许从 QQ 注入（会影响宿主派生的子进程/环境，属危险变量）。`;

export type EnvCommand =
  | { action: "set"; name: string; value: string }
  | { action: "unset"; name: string }
  | { action: "list" }
  | { action: "usage"; reason?: string };

/** QQ 侧注入过的变量名 → 长度（只用于回执打码显示，不保存明文副本）。 */
const qqInjectedEnv = new Map<string, number>();

export function parseEnvCommand(text: string): EnvCommand | null {
  const m = /^\/env(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!m) return null;
  const args = (m[1] ?? "").trim();
  if (!args || /^list$/i.test(args)) return { action: "list" };
  if (/^set(?:\s|$)/i.test(args)) {
    const rest = args.replace(/^set\s*/i, "").trim();
    if (!rest) return { action: "usage", reason: ENV_USAGE };
    const eq = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([\s\S]*)$/.exec(rest);
    if (eq) {
      const value = eq[2].trim();
      return value ? { action: "set", name: eq[1], value } : { action: "usage", reason: "值不能为空" };
    }
    const sp = /^([A-Za-z_][A-Za-z0-9_]*)\s+([\s\S]+)$/.exec(rest);
    if (sp) {
      const value = sp[2].trim();
      return value ? { action: "set", name: sp[1], value } : { action: "usage", reason: "值不能为空" };
    }
    return { action: "usage", reason: ENV_USAGE };
  }
  const um = /^(?:unset|rm|delete)\s+([A-Za-z_][A-Za-z0-9_]*)\s*$/i.exec(args);
  if (um) return { action: "unset", name: um[1] };
  return { action: "usage", reason: ENV_USAGE };
}

function setLocalEnv(name: string, value: string): void {
  const g = globalThis as typeof globalThis & { __piEnvInjectSet?: (n: string, v: string) => void };
  if (typeof g.__piEnvInjectSet === "function") g.__piEnvInjectSet(name, value);
  else process.env[name] = value;
  qqInjectedEnv.set(name, value.length);
}

function unsetLocalEnv(name: string): boolean {
  const hadEnv = Object.prototype.hasOwnProperty.call(process.env, name);
  const hadTracked = qqInjectedEnv.delete(name);
  const g = globalThis as typeof globalThis & { __piEnvInjectUnset?: (n: string) => void };
  if (typeof g.__piEnvInjectUnset === "function") g.__piEnvInjectUnset(name);
  else delete process.env[name];
  return hadEnv || hadTracked;
}

export function listQQInjectedEnv(): Array<[string, number]> {
  return [...qqInjectedEnv.entries()];
}

export function formatEnvSetReply(name: string, value: string): string {
  return `✅ 已注入 $${name}（长度 ${value.length}，仅写入当前进程 process.env，不会发送给模型；重启 pi 后失效）`;
}

export function formatEnvListReply(): string {
  const entries = listQQInjectedEnv();
  if (entries.length === 0) return "当前没有通过 QQ 注入的环境变量。";
  const lines = ["已通过 QQ 注入的环境变量（仅当前 pi 进程，重启失效）："];
  for (const [name, len] of entries) {
    lines.push(`$${name} = ${"•".repeat(Math.min(len, 16))}${len > 16 ? ` (${len})` : ""}`);
  }
  return lines.join("\n");
}

export function formatEnvUnsetReply(name: string, existed: boolean): string {
  return existed ? `✅ 已移除 $${name}` : `$${name} 未设置`;
}

export { ENV_USAGE, setLocalEnv, unsetLocalEnv };
