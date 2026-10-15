# pi-qqbot

把 [Pi](https://pi.dev) coding agent 接入 QQ 单聊的桥接插件：在 QQ 里和 AI 对话，驱动 pi 干活。

> 单会话版：所有 QQ 用户共用同一个 pi 会话（v1 设计，多用户多会话后续用 SDK 方案实现）。

## 功能

- **对话驱动 pi**：QQ 单聊消息送入当前 pi 会话，AI 回复发回 QQ。
- **QQ 远程审批**：pi 执行 `bash` / `powershell` 等命令类工具时，先在 QQ 里发「同意 N / 拒绝 N」请求，用户回复后放行/拦截。
- **单实例锁**：多个 pi 实例只会有「宿主」连接 QQ，其余待命，宿主退出后自动接管。
- **内置指令**：`/new` 重置、`/status` 状态、`/help` 帮助。

## 安装

1. 把本目录放到 `~/.pi/agent/extensions/pi-qqbot/`（或作为 Pi Package：`pi install ./pi-qqbot`）。
2. 安装依赖：`npm install`。
3. 创建配置 `~/.pi/agent/pi-qqbot.json`：

```json
{
  "appId": "你的AppID",
  "appSecret": "你的AppSecret",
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

| 字段 | 默认 | 说明 |
|------|------|------|
| `appId` / `appSecret` | 必填 | QQ 开放平台机器人凭据 |
| `sandbox` | `false` | 未提审上线的 bot 用 `true`（沙箱环境） |
| `allowlist` | `[]` | openid 白名单，空 = 不限制 |
| `markdownReply` | `false` | QQ 单聊不支持 markdown，保持 `false` |
| `streaming` | `false` | 预留，v1 未启用流式 |
| `approve.tools` | `["bash","powershell","write","edit"]` | 需要 QQ 审批的工具名；另有 `destructiveHint` 注解的工具也会拦截 |
| `approve.remember` | `true` | 会话内记住选择：同意/拒绝后同类工具不再询问 |

也可用环境变量 `QQ_BOT_APPID` / `QQ_BOT_APPSECRET` 代替文件凭据。

## 使用

启动 pi 后，在 QQ 里给机器人发消息，pi 会处理并回复。内置指令：

- `/new` — 重置会话（清空当前回复缓冲）
- `/status` — 查看是否空闲
- `/help` — 帮助

## 单实例锁

QQ 网关对同一 bot 只保留一个活跃连接。插件用 `proper-lockfile` 文件锁（`~/.pi/agent/pi-qqbot-<appId>.lock`）：

- 抢到锁的实例 = 宿主，连接 QQ；
- 其余实例待命，每 5 秒重试；
- 宿主退出或崩溃（30 秒心跳超时）后，待命实例自动接管。

## 远程审批

pi 执行 `bash` / `powershell` / `write` / `edit` 等工具时（或带 `destructiveHint` 注解的工具），会先在 QQ 里发审批请求：

```
[审批 #1] bash: rm -rf node_modules
回复「同意 1」批准，「拒绝 1」拒绝，「停止」终止本轮。
```

- 回复「同意 N」/「拒绝 N」：放行/拦截对应工具调用；
- 回复「停止」：终止所有待审批请求；
- `approve.remember: true` 时，本次会话内同类工具记住选择，不再重复询问（`/new` 重置记忆）；
- 超时（10 分钟）自动拒绝并通知。

## 前置条件

1. 在 [QQ 开放平台](https://q.qq.com/) 创建机器人，拿到 **AppID** 与 **AppSecret**。
2. 未上线阶段配置**沙箱单聊账号**，并把 `sandbox` 设为 `true`。
3. 正式环境填写服务器公网出口 IP 白名单。

## 日志

调试日志写入 `~/.pi/agent/pi-qqbot.log`。

## License

MIT
