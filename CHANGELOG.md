# Changelog

本文件记录 pi-qqbot 的版本变更。格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [SemVer](https://semver.org/lang/zh-CN/)。

## [1.5.0] - 2026-10-25

### Added

- **暂停 / 恢复自动进度汇报（会话内有效）**：`/progress off`（别名 `/p pause`、`暂停`、`stop`、
  「暂停汇报」「关闭自动汇报」）停掉定时推送，`/progress on`（别名 `resume`、`start`、`恢复`、
  「恢复汇报」「继续汇报」）重新打开。
  - 手动暂停跨 run 保留（`agent_start` 不再顺手复位），只在 `session_start`（`/new`、`/reload`、重启）复位为默认开启。
  - 手动暂停期间，`/progress`、「进度」、「当前进度」、「现在进度」、「进展」**只回一次当前摘要**，
    不会偷偷把 15 s 定时器打开，回复末尾附「（自动汇报已暂停，发 /progress on 恢复）」提示。
  - 与原有的「配额静默」严格区分：配额静默是发送失败后的自动暂停，问一次进度即恢复；
    手动暂停只有 `on`/「恢复汇报」能解除。
  - `/progress <看不懂的参数>` 回用法提示，不再静默忽略。
- `/status` 新增 `自动汇报:` 一行，区分四种模式：`开启（每 Ns）` / `已暂停（本会话…）` /
  `推送失败已静默` / `未启用（配置 progress.enabled=false）`。
- 裸文本口令「当前进度」「现在进度」「目前进展」（可带子命令，如「进度 暂停」）也走进度查询。
- 测试：`test/progress.test.mjs` 新增 7 个用例（暂停/恢复即时生效、跨 run 保留、暂停后手动查看不解除、
  中文口令且不误伤任务句、空闲时问「当前进度」、`/status` 文案、未知子命令）。

### Changed

- `/progress`（无参数）在**手动暂停**状态下不再解除暂停（此前任何一次问询都会清掉暂停标志）。
- 「推送失败已静默」与「用户手动暂停」拆成两个独立状态（`progressPaused` / `progressMuted`），
  互不覆盖。
- README（英文）与 `docs/README.zh-CN.md` 的指令表、进度小节、`progress.enabled` 说明同步更新。

## [1.4.0] - 2026-10-24

### Added

- 任务运行期间按 `progress.intervalMs`（默认 15 s）推送进度摘要：轮次、工具调用次数与前三名、
  失败次数、最近完成的工具（含耗时）、正在跑的工具、token 用量。全部由本地事件拼装，
  不调用模型、不消耗 token。
- 全链路敏感信息脱敏（`redact.ts`）：进度摘要、审批提示、队列预览、日志落盘统一过一遍，
  覆盖 `Authorization` / QQ bot token / `sk-…` / `ghp_…` / `npm_…` / `AKIA…` / JWT / PEM /
  `token=` / `password=` / `--api-key` / URL `user:pass@` / 高熵串。
- `/progress`（别名 `/p`、「进度」）与忙碌时的「到哪了」「怎么样了」问询。
- 最终答案因配额发不出去时缓存，下条消息以「（上一条回复发送失败，补发如下）」补发。
- 配置 `progress.enabled` / `progress.intervalMs`（环境变量 `PI_QQBOT_PROGRESS_MS` 可覆盖）。

## [1.3.3] - 2026-10-24

### Fixed

- `/usage` 报告读回改为轮询等待：`appendEntry` 晚于命令 `await` 返回，导致偶发读不到刚写入的报告。

## [1.3.2] - 2026-10-24

### Fixed

- `/usage` 读回兜底：`getEntries` 尚未刷新时直接读会话文件尾部；`generatedAt` 兼容毫秒时间戳。

## [1.3.1] - 2026-10-24

### Fixed

- `/usage rate` 真正执行并读回配置文件确认，不再「口头成功」。

## [1.3.0] - 2026-10-24

### Added

- `/usage`、`/cost`（只往 `ctx.ui.*` 输出的扩展命令）桥接回 QQ，不再沉默。
- `/mcp`、`/llama` 这类需要主机 TUI 选择框/登录的命令改为明确回执说明。

## [1.2.1] - 2026-10-24

### Changed

- 日志时间戳改为本地时间并带 UTC 偏移（如 `[2026-10-24T07:39:09.762+08:00]`），与文件 mtime、
  进程启动时间直接对齐，不再需要心算时区。

## [1.2.0] - 2026-10-24

### Added

- 忙碌时收到的消息进入队列，当前任务 settle 后自动续跑；`/cancel` 永远不入队、立即生效。
- `/queue`（别名 `/q`）查看队列，`/queue clear`、`/queue drop <编号>` 管理队列。
- 配置 `queue.max`（0 = 关闭排队）、`queue.ack`。

## [1.1.0] - 2026-10-24

### Added

- `/tree`、`/fork`、`/resume` 的编号选择器接管：回一个最多 10 项的列表，只对发出者有效、10 分钟过期；
- `/clone` 支持。

## [1.0.0] - 2026-10-24

### Added

- 接管 pi 的斜杠命令（白名单 `commands.passthrough` / `allowReload` / `allowQuit` / `allowSession`）：
  `/reload`、`/new`、`/compact`、`/session`、`/name`、`/model`、`/thinking`、`/quit`，
  以及扩展命令、prompt 模板、`/skill:name` 的透传。
- 有任务在跑时，`/reload`、`/new`、`/compact`、`/quit`、`/tree`、`/fork`、`/clone`、`/resume` 拒绝执行。

## [0.3.0] - 2026-10-24

### Added

- `/cancel`（别名 `/stop`、`/abort`、「取消」「停止」「中止」「终止」「算了」）中断正在运行的任务：
  先终止待审批、清空队列，再 `ctx.abort()`，丢弃半截回复；8 秒看门狗兜底释放忙碌标记。

## [0.2.1] - 2026-10-24

### Changed

- 中文 README 移入 `docs/README.zh-CN.md`，修复 npm 页面默认 readme 被中文版顶掉。

## [0.2.0] - 2026-10-24

### Added

- 会话级「以后都同意」自动放行（`approve.remember`），含已在等待的那一条；
  「取消自动同意」「恢复审批」等**长得像取消**的说法仍走审批分支。
- 中英文双语 README。

## [0.1.0] - 2026-10-16

### Added

- 初始版本：把 Pi coding agent 接入 QQ 单聊（C2C），单会话 + `proper-lockfile` 单实例锁（宿主接管）、
  危险工具（`bash` / `powershell` / `write` / `edit` 及 `destructiveHint` 工具）执行前远程审批、
  长回复自动分段。
