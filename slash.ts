/**
 * Slash-command routing for pi-qqbot.
 *
 * QQ messages that start with `/` are handled in this order:
 *
 *   1. **pi extension commands / prompt templates / skill commands** — anything the
 *      running pi instance reports in `pi.getCommands()` (source: extension | prompt |
 *      skill). These are dispatched verbatim with
 *      `pi.sendUserMessage(text, { expandPromptTemplates: true })`, the only path pi
 *      uses to execute extension commands from a message.
 *   2. **pi built-in commands we can take over** (`TAKEOVER`) — pi never dispatches
 *      built-ins from a message (only the TUI/RPC layer does), so these are
 *      re-implemented through the extension API. The command-only APIs
 *      (`reload`, `newSession`) need a fresh `ExtensionCommandContext`, so they run
 *      inside the `/qq` bridge command registered by this extension.
 *   3. **built-ins we cannot reach** (`HOST_ONLY`) — reply "run it on the host".
 *   4. **anything else** — treated as ordinary chat text (the caller forwards it).
 *
 * Everything is opted in conservatively through `commands` in the config file.
 */

export interface SlashCommandText {
	/** command name without the leading slash, lower-cased (`skill:name` keeps its colon) */
	name: string;
	/** raw text after the command name */
	args: string;
	/** the original message */
	raw: string;
}

const SLASH = /^\/([A-Za-z0-9:_-]+)(?:\s+([\s\S]*))?$/;

export function parseSlash(text: string): SlashCommandText | null {
	const match = SLASH.exec(text.trim());
	if (!match) return null;
	return { name: match[1]!.toLowerCase(), args: (match[2] ?? "").trim(), raw: text.trim() };
}

export type BridgeSub = "reload" | "new" | "compact" | "quit" | "session" | "name" | "model" | "thinking";

interface Takeover {
	sub: BridgeSub;
	/** the command tears down the current runtime/session: reply before dispatching */
selfDestroying?: boolean;
	/** unsafe to run while a task is in progress */
	needsIdle?: boolean;
	needsArgs?: boolean;
	hint: string;
}

/**
 * pi built-ins that can be re-implemented with extension APIs.
 * `dist/core/slash-commands.d.ts` marks the full built-in list, but pi does not
 * export it, so this table is maintained here on purpose.
 */
export const TAKEOVER: Readonly<Record<string, Takeover>> = {
	reload: { sub: "reload", selfDestroying: true, needsIdle: true, hint: "重新加载扩展/技能/模板/主题" },
	new: { sub: "new", selfDestroying: true, needsIdle: true, hint: "开启新的 pi 会话" },
	compact: { sub: "compact", needsIdle: true, hint: "压缩上下文（可带自定义指令）" },
	quit: { sub: "quit", selfDestroying: true, needsIdle: true, hint: "退出主机上的 pi" },
	session: { sub: "session", hint: "查看当前会话信息与上下文用量" },
	name: { sub: "name", hint: "设置或查看会话名称" },
	model: { sub: "model", hint: "查看/切换模型（provider/model）" },
	thinking: { sub: "thinking", hint: "查看/切换思考等级" },
};

/** pi built-ins that the extension API cannot reach at all. */
export const HOST_ONLY: ReadonlySet<string> = new Set([
	"settings",
	"hotkeys",
	"changelog",
	"trust",
	"login",
	"logout",
	"scoped-models",
	"llama",
	"tree",
	"fork",
	"clone",
	"resume",
	"import",
	"export",
	"share",
	"bug",
	"copy",
	"privacy",
	"handoff",
]);

export interface CommandConfig {
	/** forward pi extension commands / prompt templates / skill commands */
	passthrough: boolean;
	/** allow /reload (restarts this bot too) */
	allowReload: boolean;
	/** allow /quit (stops the host pi process) */
	allowQuit: boolean;
	/** allow session-level commands: /new, /compact, /session, /name, /model, /thinking */
	allowSession: boolean;
}

export const DEFAULT_COMMANDS: CommandConfig = {
	passthrough: true,
	allowReload: false,
	allowQuit: false,
	allowSession: true,
};

export interface RouteDeps {
	/** commands pi currently knows about (extension/prompt/skill) */
	listPiCommands(): readonly { name: string; source?: string }[];
	/** deliver a pi command through pi's own dispatcher */
	dispatch(text: string): void;
	/** answer the QQ user */
	reply(text: string): Promise<void>;
	busy: boolean;
	cfg: CommandConfig;
	log(message: string, ...rest: unknown[]): void;
}

export type RouteResult = "dispatched" | "handled" | "text";

const allowed = (cfg: CommandConfig, name: string): boolean => {
	if (name === "reload") return cfg.allowReload;
	if (name === "quit") return cfg.allowQuit;
	return cfg.allowSession;
};

/** Route one slash message. Returns "text" when it should be treated as chat. */
export async function routeSlash(deps: RouteDeps, text: string): Promise<RouteResult> {
	const parsed = parseSlash(text);
	if (!parsed) return "text";
	const { name } = parsed;

	// 1. pi extension commands, prompt templates and skill commands
	if (deps.cfg.passthrough) {
		const known = deps.listPiCommands().some((c) => c.name.toLowerCase() === name);
		if (known) {
			deps.log("[cmd] 派发 pi 扩展命令:", parsed.raw.slice(0, 80));
			deps.dispatch(parsed.raw);
			await deps.reply(`已派发 /${name} 给 pi。`);
			return "dispatched";
		}
	}

	// 2. built-ins we can take over
	const takeover = TAKEOVER[name];
	if (takeover) {
		if (!allowed(deps.cfg, name)) {
			await deps.reply(
				`/${name} 在 QQ 侧被禁用（配置 commands.allow${name === "reload" ? "Reload" : name === "quit" ? "Quit" : "Session"}）。`,
			);
			return "handled";
		}
		if (takeover.needsIdle && deps.busy) {
			await deps.reply(`当前有任务在跑，先发 /cancel 取消，再执行 /${name}。`);
			return "handled";
		}
		const bridge = takeover.needsArgs && !parsed.args ? `/qq ${takeover.sub}` : `/qq ${takeover.sub}${parsed.args ? ` ${parsed.args}` : ""}`;
		deps.log("[cmd] 接管内置命令:", parsed.raw.slice(0, 80), "->", bridge.slice(0, 80));
		if (takeover.selfDestroying) {
			// the command tears the runtime down; answer before it lands
			await deps.reply(`已请求 /${name}（${takeover.hint}）…`);
			deps.dispatch(bridge);
			return "dispatched";
		}
		deps.dispatch(bridge);
		return "dispatched";
	}

	// 3. built-ins only the host TUI can run
	if (HOST_ONLY.has(name)) {
		await deps.reply(`/${name} 只能在主机上的 pi 里执行（扩展 API 没有对应能力）。`);
		return "handled";
	}

	// 4. not a command we know: ordinary text
	return "text";
}

const MAX_LIST = 12;

function formatTokens(value: number | null | undefined): string {
	if (typeof value !== "number" || !Number.isFinite(value)) return "?";
	if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
	if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
	return String(value);
}

/**
 * Body of the `/qq` bridge command: pi hands it a fresh `ExtensionCommandContext`,
 * which is the only place `reload()` / `newSession()` are legal.
 */
export async function runBridge(
	sub: string,
	arg: string,
	ctx: any,
	pi: any,
	reply: (text: string) => void,
): Promise<void> {
	const level = String(sub ?? "").toLowerCase();
	switch (level) {
		case "reload": {
			await ctx.reload();
			return;
		}
		case "new": {
			await ctx.newSession();
			return;
		}
		case "quit": {
			reply("正在退出主机上的 pi…");
			ctx.shutdown();
			return;
		}
		case "compact": {
			reply(arg ? `开始压缩上下文（指令：${arg.slice(0, 80)}）…` : "开始压缩上下文…");
			ctx.compact({
				customInstructions: arg || undefined,
				onComplete: () => reply("上下文压缩完成。"),
				onError: (error: Error) => reply(`上下文压缩失败：${String(error?.message ?? error).slice(0, 200)}`),
			});
			return;
		}
		case "session": {
			const sm = ctx.sessionManager;
			const usage = ctx.getContextUsage?.();
			const model = ctx.model;
			const entries = (() => {
				try {
					return sm.getEntries().length;
				} catch {
					return "?";
				}
			})();
			const lines = [
				`会话：${sm.getSessionName?.() || "(未命名)"}`,
				`id：${sm.getSessionId?.() ?? "?"}`,
				`cwd：${sm.getCwd?.() ?? ctx.cwd ?? "?"}`,
				`模型：${model ? `${model.provider}/${model.id}` : "(未设置)"}  思考：${ctx.thinkingLevel ?? "?"}`,
				`条目：${entries}   上下文：${usage && usage.tokens !== undefined ? `${formatTokens(usage.tokens)}${usage.percent !== undefined ? ` (${Math.round(usage.percent)}%)` : ""}` : "未知"}`,
			];
			reply(lines.join("\n"));
			return;
		}
		case "name": {
			if (!arg) {
				reply(`当前会话名：${ctx.sessionManager.getSessionName?.() || "(未命名)"}`);
				return;
			}
			pi.setSessionName(arg);
			reply(`会话名已设为：${arg}`);
			return;
		}
		case "model": {
			const registry = ctx.modelRegistry;
			const available = registry?.getAvailable?.() ?? [];
			const current = ctx.model;
			if (!arg) {
				const names = available.slice(0, MAX_LIST).map((m: any) => `${m.provider}/${m.id}`);
				reply(
					[
						`当前模型：${current ? `${current.provider}/${current.id}` : "(未设置)"}`,
						available.length > 0 ? `可选（${available.length}）：${names.join(", ")}${available.length > MAX_LIST ? " …" : ""}` : "没有可用模型",
					].join("\n"),
				);
				return;
			}
			const wanted = arg.toLowerCase();
			const found = available.find((m: any) => `${m.provider}/${m.id}`.toLowerCase() === wanted)
				?? available.find((m: any) => String(m.id).toLowerCase() === wanted);
			if (!found) {
				reply(`找不到模型 ${arg}。发 /model 查看可用列表。`);
				return;
			}
			const ok = await pi.setModel(found);
			reply(ok ? `模型已切换为 ${found.provider}/${found.id}` : `切换到 ${found.provider}/${found.id} 失败（缺少凭据？）`);
			return;
		}
		case "thinking": {
			if (!arg) {
				reply(`当前思考等级：${pi.getThinkingLevel()}`);
				return;
			}
			const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
			const wanted = arg.toLowerCase();
			if (!levels.includes(wanted)) {
				reply(`思考等级只能是：${levels.join(" / ")}`);
				return;
			}
			pi.setThinkingLevel(wanted);
			reply(`思考等级已设为 ${wanted}`);
			return;
		}
		default: {
			reply(`未知的桥接命令：/qq ${arg ? `${level} ${arg}` : level}`);
		}
	}
}
