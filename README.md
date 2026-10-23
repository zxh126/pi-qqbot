# pi-qqbot

Bridge the **[Pi](https://pi.dev) coding agent** into QQ private (C2C) chats: send a message from QQ and let the agent work on the machine where pi runs — with remote approval before it executes dangerous tools.

**English** | [简体中文](https://gitee.com/zxh126/pi-qqbot/blob/main/docs/README.zh-CN.md)

> **Single-session design (v1):** every QQ user shares one pi session. Multi-user / multi-session support is planned on top of the pi SDK.

## Features

| Feature | Description |
|---|---|
| **Chat-driven agent** | QQ private messages are fed into the current pi session; the assistant's answer is sent back to QQ (long replies are split automatically). |
| **Remote approval** | Before pi runs `bash` / `powershell` / `write` / `edit` — or any tool annotated `destructiveHint` — the bot asks in QQ first. |
| **Session-scoped "always allow"** | Reply 「以后都同意」 and every approval request in the **current session** is auto-approved, including the one already waiting. |
| **Single-instance lock** | Only one pi process hosts the QQ gateway; the others stand by and take over automatically when the host exits. |
| **Cancel a running task** | Send `/cancel` (or 「取消」/「停止」) and the current run is aborted immediately — the QQ reply, the pending tool calls and the half-written answer are all cleaned up. |
| **Slash-command routing** | QQ messages starting with `/` are routed: pi extension commands, prompt templates and `/skill:name` are dispatched to pi; a set of pi built-ins (`/reload`, `/new`, `/compact`, `/session`, `/name`, `/model`, `/thinking`, `/quit`) is taken over; host-only commands are answered instead of being fed to the model. |
| **Built-in commands** | `/status`, `/reset`, `/cancel`, `/help`. |

## Install

```bash
# from npm
pi install npm:@zxh126/pi-qqbot

# or from a local checkout (dependencies are needed here)
npm install
pi install ./pi-qqbot
```

Then create `~/.pi/agent/pi-qqbot.json`:

```json
{
  "appId": "YOUR_APP_ID",
  "appSecret": "YOUR_APP_SECRET",
  "sandbox": true,
  "allowlist": [],
  "markdownReply": false,
  "streaming": false,
  "approve": {
    "tools": ["bash", "powershell", "write", "edit"],
    "remember": true
  }
}
```

| Field | Default | Description |
|---|---|---|
| `appId` / `appSecret` | required | Credentials of your QQ Open Platform bot |
| `sandbox` | `false` | Set `true` while the bot is not yet published (sandbox environment) |
| `allowlist` | `[]` | openid allowlist; empty means no restriction |
| `markdownReply` | `false` | QQ private chat does not support markdown, keep `false` |
| `streaming` | `false` | Reserved, streaming is not enabled in v1 |
| `approve.tools` | `["bash","powershell","write","edit"]` | Tools that require approval; tools annotated `destructiveHint` are always gated too |
| `approve.remember` | `true` | Remember the decision per tool inside the session (no more prompts for that tool) |
| `commands` | see below | Slash-command routing gates: `passthrough`, `allowReload`, `allowQuit`, `allowSession` |

Credentials can also come from the `QQ_BOT_APPID` / `QQ_BOT_APPSECRET` environment variables.

## Usage

Start pi, then message the bot in QQ; pi handles it and replies.

| Command | Description |
|---|---|
| `/reset` | Clear the reply buffer, approval memory and session-wide auto-approve (**does not** switch sessions — send `/new` for that) |
| `/status` | Show busy/idle state, auto-approve state and pending approval count |
| `/cancel` | **Interrupt the task that is running right now** (aliases: `/stop`, `/abort`, 「取消」, 「停止」, 「中止」, 「终止」, 「算了」) |
| `/help` | Show help |

### Slash commands from QQ

Any message that starts with `/` is routed before it can become a chat prompt:

| # | Kind | Behaviour |
|---|---|---|
| 1 | pi **extension commands**, prompt templates, `/skill:name` | dispatched to pi with `expandPromptTemplates: true`, so things like `/usage`, `/cost` or your own commands work from QQ |
| 2 | pi built-ins this bridge can take over | re-implemented through the extension API (table below) |
| 3 | pi built-ins that only exist in the TUI | answered with "run it on the host", never sent to the model |
| 4 | everything else (`/tmp 里有什么`, `/etc 看看` …) | ordinary chat |

| QQ command | What happens | Gate |
|---|---|---|
| `/reload` | reloads extensions / skills / templates / themes — **the bot restarts too** and reconnects the gateway | `commands.allowReload` (default **false**) |
| `/new` | real new pi session (`ctx.newSession()`) | `commands.allowSession` |
| `/compact [instructions]` | compacts the context | `commands.allowSession` |
| `/session` | session id / cwd / model / thinking level / context usage | `commands.allowSession` |
| `/name [name]` | get or set the session name | `commands.allowSession` |
| `/model [provider/model]` | list available models or switch | `commands.allowSession` |
| `/thinking [level]` | get or set the thinking level | `commands.allowSession` |
| `/tree` | list branch points (numbered), answer with a number to jump there | `commands.allowSession` |
| `/fork` | list earlier user messages (numbered), answer with a number to fork from it | `commands.allowSession` |
| `/clone` | duplicate the current session at its current leaf | `commands.allowSession` |
| `/resume` | list the project's other sessions (numbered), answer with a number to switch | `commands.allowSession` |
| `/quit` | shuts the host pi down | `commands.allowQuit` (default **false**) |

Host-only (answered, never forwarded to the model): `/settings`, `/hotkeys`, `/changelog`,
`/trust`, `/login`, `/logout`, `/scoped-models`, `/llama`, `/import`, `/export`, `/share`, `/bug`,
`/copy`, `/privacy`.

Guards:

- `/reload`, `/new`, `/compact`, `/quit`, `/tree`, `/fork`, `/clone` and `/resume` refuse to run while a task
  is in progress — send `/cancel` first.
- Selection commands (`/tree`, `/fork`, `/resume`) answer with a numbered list of at most 10 entries, scoped to
  the user who asked and valid for 10 minutes. The next bare number from that user executes the choice; anything
  else (or 「取消」) abandons it. A number without a pending list is ordinary chat.
- `/reload` is off by default: it restarts the bot, and if the new code fails to load the bot stays
  down until someone fixes it on the host. Turn it on with `commands.allowReload: true`.
- Why the indirection: pi only dispatches **extension** commands from a message
  (`prompt()` → `_tryExecuteExtensionCommand`), and `reload()` / `newSession()` are command-context
  APIs. So this extension registers `/qq` and forwards `/reload` → `/qq reload`. Built-in names are
  hard-coded here because pi does not export its built-in list; any unknown `/word` falls back to
  plain text.

### Cancelling a run

Long tasks started from QQ (installs, builds, a runaway agent loop) can be interrupted without going
back to the machine:

```
you: /cancel
bot: 已取消当前任务，并终止了 1 个待审批请求。可以发送新消息继续。
```

What it does, in order: terminate every pending approval request, call `ctx.abort()` on the current
run (the same path as pressing Escape in the TUI), drop the partially streamed answer so it is not
sent to QQ, clear the busy flag so the next message is accepted immediately, and reply with a
confirmation. Replies that only *look* like cancelling — 「取消自动同意」, 「恢复审批」 — still go to the
approval handler, so the auto-approve switch keeps working as before.

Anything else is forwarded to pi as a user message.

## Remote approval

```text
[审批 #1] bash: rm -rf node_modules
回复「同意 1」批准，「拒绝 1」拒绝，「停止」终止本轮。
要本会话内全部放行，回复「以后都同意」（可用「取消自动同意」关闭）。
```

Reply vocabulary (approval keywords are Chinese, with English aliases):

| Intent | Reply |
|---|---|
| Approve one request | `同意 1` / `allow 1` — a bare `同意` / `allow` applies to the oldest pending request |
| Reject one request | `拒绝 1` / `deny 1` — a bare `拒绝` / `deny` applies to the oldest pending request |
| Abort the pending requests *and* the running task | `停止` / `/cancel` |
| Allow everything in this session | `以后都同意`, `一直同意`, `全部放行`, `别再问了`, `always allow` |
| Back to per-request approval | `取消自动同意`, `恢复审批`, `以后都不同意` |

Semantics:

- **Session scope only.** The auto-approve switch lives in memory and lasts until `/new`, a new pi session, or one of the "back to per-request approval" replies. Nothing is persisted, nothing survives a restart.
- The switch is an **explicit user instruction**, so it is **not** affected by `approve.remember`.
- `approve.remember: true` additionally remembers the decision **per tool** for the session: after approving `bash` once, later `bash` calls are not asked again (`/new` clears it).
- Requests time out after **10 minutes** and are rejected with a notification. A timeout is **not** remembered as a rejection — the tool is asked again next time.
- Approval text that arrives while no request is pending is forwarded to pi as a normal message.

## Single-instance lock

The QQ gateway keeps only one active connection per bot. The extension uses a `proper-lockfile` lock at `~/.pi/agent/pi-qqbot-<appId>.lock`:

- the process that acquires the lock becomes the host and connects to QQ;
- other processes stand by and retry every 5 seconds;
- when the host exits or crashes (30 second heartbeat timeout), a standby process takes over.

## Prerequisites

1. Create a bot on the [QQ Open Platform](https://q.qq.com/) and copy its **AppID** / **AppSecret**.
2. Before the bot is published, configure a **sandbox C2C account** and set `sandbox` to `true`.
3. In production, add the server's public egress IP to the bot's allowlist.

## Logs

Debug logs are written to `~/.pi/agent/pi-qqbot.log`.

## License

MIT
