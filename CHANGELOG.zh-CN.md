# Changelog

本文件记录 pi-qqbot 的版本变更。格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [SemVer](https://semver.org/lang/zh-CN/)。

> 英文版 changelog：[CHANGELOG.en.md](CHANGELOG.en.md)

## [2.10.1] - 2026-12-29

### Changed

- 仓库主地址迁到 GitHub（https://github.com/zxh126/pi-qqbot），原 Gitee 仓库（https://gitee.com/zxh126/pi-qqbot）保留为备用镜像；README、`docs/README.zh-CN.md`、`AGENTS.md` 与 `package.json` 的 `repository` / `homepage` / `bugs` 同步更新；文档间互跳（README ↔ docs/README.zh-CN.md）改用相对路径，不再绑定具体仓库。

### Fixed

- **脱敏漏网**：JSON 引号形式的 `"Authorization": "Bearer …"` / `"apiKey": "Bearer …"` 之前只把 `Bearer` 打成 `***`，token 原样留在日志与 QQ 回复里；现在整段打码且重复执行幂等。`redactDeep` 深层嵌套（>6 层）继续脱敏，同一对象共享引用不再被误判成 `[Circular]`。
- **审批 fail-open**：`/cancel` 清空 `currentOpenid` 后到 run 真正收尾之间，新冒出的 tool call 会被当成「本机 run」跳过审批；新增 `runOpenid`，QQ run 全程走审批，且审批通道不可用时 fail closed 直接拒绝。
- **配置被覆盖抹掉**：`auth.json` / `models.json` 解析失败时不再当成 `{}` 合并写回（会清掉其它 provider 的密钥），改为拒绝写入并返回错误；原子写临时文件加随机后缀并在失败时清理。
- **明文 http endpoint**：`looksLikeEndpoint` 只允许 `https://` 或本机 http（`localhost` / `127.*` / `::1`），避免 key 走明文 HTTP 发出去。
- **`/env set` 危险变量名**：`NODE_OPTIONS` / `PATH` / `LD_*` / `DYLD_*` / `BASH_ENV` 等会影响宿主派生子进程的变量一律拒绝注入。
- 分段回复只在最后一段附带审批键盘（不再每段重复挂同一份按钮）。
- gateway 的 `connected` / `message` / `interaction` 回调统一捕获异常，不再冒成未捕获错误。
- allowlist 校验提到消息日志之前（被拦截的陌生人消息不再落盘）；`summarizeTool` 对循环引用不抛错；`decodeButtonData` 校验 seq 与序号；`compareVersions` 预发布号数字段按数值比较；附件清理 `maxFiles: 0` 视为不限制；`queue.list()` 返回副本；`/usage rate` 参数去换行。

### Tests

- 新增回归测试：JSON Bearer 打码与幂等、`redactDeep` 深嵌套 / 共享引用、`/env` 危险变量拒绝、损坏配置拒绝写入、明文 http endpoint 判定、取消宽限期 fail closed、附件 `maxFiles=0`、预发布版本比较。

## [2.10.0] - 2026-12-29

### Added

- **QQ 侧 `/env` 本地环境变量注入**：`/env set VAR=VALUE` / `/env set VAR VALUE`、`/env list`、`/env unset VAR`。在消息入口、日志与斜杠路由之前拦截，不调用 `pi.sendUserMessage`、不入队、不经过模型；值只写入当前进程 `process.env`（内存，重启失效）并由后续 bash 工具继承。回执仅显示变量名与长度，`/env list` 仅显示掩码。
- 支持 `globalThis.__piEnvInjectSet/__piEnvInjectUnset` 钩子（由可选的 `pi-env-inject` 扩展提供），把注入值同步加入该扩展的工具输出脱敏表。
- 新增 `env.ts` 集中解析与本地环境管理；`/help`、英文 `README.md` 与中文 `docs/README.zh-CN.md` 补充用法与安全说明。

### Fixed

- **日志泄露 `/env` 明文值**：`qq/gateway.ts` 收到 C2C 消息时的 `content=` 日志改为对 `/env` 只记录 action 与变量名，绝不落盘明文值；`index.ts` 的消息日志同样只记录 action/name。

### Tests

- 新增 `test/env.test.mjs`：覆盖解析、set/list/unset、不进模型/队列/日志、allowlist、用法错误与 `__piEnvInjectSet/Unset` 钩子集成。全套 `npm test` 通过（含 macOS `/var` 符号链接下 lock 测试修复）。

## [2.9.4] - 2026-12-23

### Documentation

- 中文配置表的 `commands` 行补充 `allowUpdate`，与 `config.ts` 及英文 `README.md` 保持一致（合并 PR #1）。
- 修正 `docs/README.zh-CN.md` 两处错别字（「拒绍」→「拒绝」）。

### Tests

- 仅文档改动，无运行时变更；全套 `npm test` 25 个文件全绿。

## [2.9.3] - 2026-12-19

### Fixed

- **双实例（pi + pi-bolt）运行一段时间后因锁冲突崩溃**：将 `proper-lockfile` 租约替换为带 token 的租约锁（`pi-qqbot-<appId>.lock.lock/meta.json`）：
  - 失锁改为触发 `onLost` 回调（停止 QQ 网关、清理状态、回到待命），不再从心跳定时器抛出未捕获异常杀掉宿主；
  - 心跳超时从 30 秒提高到 90 秒；持有者 pid 仍然存活时绝不抢占（pid 已死立即接管，存活但超过 10 分钟无心跳才作为兜底自愈）；
  - 抢占过期锁先把旧锁目录原子改名到旁边再删除，两个待命实例同时抢也不会误删对方刚建的新锁；待命重扫加随机抖动；
  - release 按锁 token 做 compare-and-delete，失锁后自动变 no-op，旧实例绝不可能删掉新持有者的锁。

### Tests

- `test/lock.test.mjs` 新增 4 个回归用例：外部删除锁目录只触发一次 `onLost` 且不抛异常、失锁后 release 不删别人的锁、持有者进程仍存活时心跳过期也不抢、死进程锁被两个待命并发抢占只有一个胜出。全套 `npm test` 25 个文件全绿（lock 用例 13/13）。

## [2.9.2] - 2026-12-19

### Added

- **QQ 侧可中断终端用户正在运行的任务**：本机 TUI/终端发起的 run 没有 QQ 发起人，allowlist 内的 QQ 用户发 `/cancel`（或「取消」「停止」「停」等）即可调用 `ctx.abort()` 从远端中断；QQ 发起的任务仍只允许原发起人取消。本机任务取消后同样保持忙碌到 `agent_settled`，期间 QQ 新消息排队，`/status`、`/queue`、`/progress` 也会把本机 run 识别为处理中。

### Tests

- `test/queue.test.mjs` 新增 3 个回归用例：本机 TUI 任务可被 QQ `/cancel` 中断、取消宽限期内新消息排队、QQ 任务只允许发起人取消。全套 `npm test` 25 个文件全绿。

## [2.9.1] - 2026-12-19

### Changed

- **TUI 状态栏图标改为企鹅 emoji**：状态栏常驻图标由 `QQ` 文字改为 🐧（如 `🐧 <name>`）；已连接正常色、未连接/连接中/断开时 bot 名称置灰。

### Tests

- 新增 `test/status-bar.test.mjs`：验证状态栏输出使用 🐧 图标并带当前 bot 名称、未连接时走 dim 样式、会话关闭时清除状态栏。全套 `npm test` 25 个文件全绿。

## [2.9.0] - 2026-12-18

### Added

- **TUI 状态栏显示 QQ 接入状态**：状态栏常驻显示 `QQ` 图标（已连接正常色，未连接/连接中/断开为灰色），旁边显示当前接入的 QQ bot 名称（`QQ <name>`）；接入、断开、会话切换与会话关闭时自动更新。

### Fixed

- **选择列表（`/tree`、`/fork`、`/resume`、`/model`）点了没反应**：修复 `list` 未把新 picker 写回状态、内联按钮点击提前清空 picker 导致所有选择按钮必然报「选择列表已失效」的问题；`/qq pick` 补齐 `commands.allowSession` / 空闲门禁，严格校验编号与归属（fail closed），过期列表与翻页元数据正确刷新。
- **审批隔离与严格审批绕过**：自动同意（「以后都同意」）与会话内工具决策改为按 QQ openid 隔离；审批按钮/文本操作校验发起人归属；`files.forceApproval` 的 strict 审批不再被 `allowAll`/自动同意/迟到的按钮放行；过期卡片不能跨用户开启自动同意或终止他人请求。
- **`/cancel` 与 `/queue` 越权**：运行中任务只能由发起人取消（`currentOpenid` 缺失时 fail closed）；`/queue clear` 与 `/queue drop` 只能清理自己的任务。
- **并发与状态竞态**：QQ 消息处理串行化，取消/审批/队列/picker 等控制消息走独立高优先级队列，不再排在慢附件下载或长网络超时之后；取消 watchdog 改用 `ctx.isIdle()` 确认旧 run 真正结束才释放 busy，避免迟到的 `agent_settled` 清掉新任务状态。
- **配置校验 fail-closed**：配置文件 JSON 损坏、顶层/节类型错误、`allowlist` 含非法元素时显式报错并拒绝启动，不再静默按默认值（空 allowlist、强制审批关闭）运行；布尔/数值配置严格解析并加上合理上限与 `NaN` 防护。
- **附件下载安全**：强制 HTTPS；重定向改为手动逐跳校验；只在 QQ 官方域名（HTTPS）401/403 重试时携带 bot 凭据，凭证不会被恶意 URL 或 302 重定向窃取。
- **网关与凭据健壮性**：等待网关地址期间 `stop()` 后不再建连；旧 WebSocket 迟到事件/发送不再干扰新连接；清理时保留 noop error 监听防止 unhandled error；Auth token 单飞按 generation 隔离，`invalidate` 后旧请求不回填缓存，`expires_in` 缺失使用安全默认值。
- **REST 发送健壮性**：`msg_seq` 计数改为 LRU 淘汰（不再清空活跃消息计数），失败回滚不再写入 0；`Retry-After` 限制合法范围并正确处理非法值；重试前取消响应体；按钮 ACK 使用 3 秒总预算。
- **脱敏与日志**：高熵串扫描改为线性避免正则卡顿；深度脱敏支持循环引用并收紧敏感键匹配避免误伤 `keyboard`/`author`；发往 QQ 的文本统一在拼接接入提示后脱敏；日志序列化异常不再抛出。
- **锁与清理**：抢锁重试去掉死分支并捕获 `onClaim` 异常；附件临时目录按小时周期清理（长驻进程也会执行 retention/maxFiles）。

### Tests

- 补充回归测试：审批 strict/归属隔离、配置非法值拒绝启动、附件受信域名与重定向、`/qq` 门禁、picker 归属、`/queue` 归属等；全套 `npm test` 24 个文件全绿。

## [2.8.2] - 2026-12-18

### Added

- **`/model` 模糊匹配**：`/model glm53`（忽略 `-`/`.`/`/` 等分隔符）、`/model deepseek flash`（多个关键字按 AND 匹配）
  自动在可用模型里查找；唯一命中直接切换，命中多个时列出候选待编号选择，未命中提示 `/model`。
- **`/model` 分页选择**：不带参数的 `/model` 现在列出**全部**可用模型，编号严格一行一个（`1. provider/id`），
  每页最多 10 个；超过一页时回复「下一页」/「上一页」翻页（也认 `next` / `prev`），再回复当前页编号即切换。
  模糊匹配命中多个时同样分页，并提示匹配总数。

### Tests

- 新增 `test/model-fuzzy.test.mjs`（8 例）：编号分行展示、精确匹配、去分隔符模糊匹配、多候选选择、
  超过 10 个模型分页与翻页后按页编号切换、模糊匹配超限分页、找不到模型。全套 `npm test` 24 个文件全绿。

## [2.8.1] - 2026-11-29

### Fixed

- **会话替换后旧实例仍接管 QQ，QQ 里的消息报 `This extension ctx is stale`**：`/qq new`、`/reload`
  （或 TUI 侧的同类操作）连续发生时，会在同一个 pi 进程里留下两个扩展实例，其中一个已经被 pi
  invalidate（它的 `pi.sendUserMessage()` 每次必抛 `This extension ctx is stale after session replacement
  or reload`），却还抢到了文件锁、开着 QQ 网关。表现：QQ 里先收到「收到，正在处理」，3 秒重试 3 次后收到
  「这条消息执行失败：This extension ctx is stale …」，只能重启 pi 恢复。
  三层一起修：
  - `session_shutdown` 一进来就把实例标成 `closed`（在 clearInterval / gateway.stop() **之前**），
    所有异步入口先看标记：待命重扫、抢锁回调、队列出队、派发重试定时器、取消看门狗、进度推送定时器、
    网关的 `message` / `interaction` 回调。死实例不再抢锁、不再开网关、不再往旧 `pi` 里送消息。
  - `startClaimRetry` 的 `setInterval` 回调是 async：`stop()` 只置标记，回调 `await claimAny()` 回来后
    还会照样 `onClaim`。现在 await 之后重查停止标记，抢到的锁立刻 `release()` 还回去。
  - stale 判定为**终局**：不再重试 3 次、不再重复回「开始执行队列」，改为一次提示
    「这条消息没送进 pi：扩展实例刚被会话替换判为失效。请重发一次。」

### Tests

- 新增 `test/dispatch-stale.test.mjs`（6 例）：stale 判定、stale 不重试只回一次、`session_shutdown` 置位 +
  丢队列 + 停网关、closed 实例不再收发、在飞的重试定时器被拦住、`session_start` 复位。
- `test/lock.test.mjs`（9 例，+1）：注入式 `claimOnce` 验证「await 抢锁期间被 stop → 不 onClaim 且放锁」。
- 全套 `npm test` 23 个文件全绿。

## [2.8.0] - 2026-11-07

### Changed

- **凭据环境变量改用自带前缀 `PI_QQBOT_`**：`QQ_BOT_APPID` / `QQ_BOT_APPSECRET` →
  `PI_QQBOT_APPID` / `PI_QQBOT_APPSECRET`（其余自带变量 `PI_QQBOT_ACCOUNT`、`PI_QQBOT_PROGRESS_MS`
  本来就是这个前缀）。同名变量不再被两个 QQ 桥接工具共用，避免「一个环境里设一次、两个工具都吃到」。
  `QQ_BOT_*` 作**弃用别名**保留（仅在对应 `PI_QQBOT_*` 未设时生效），后续大版本移除。

### Compatibility

- 无需改动即可升级：只设了 `QQ_BOT_APPID/SECRET` 的脚本仍能工作。两个都设时以 `PI_QQBOT_*` 为准，
  所以想确认「新名真的生效」就直接把旧名删掉。

### Tests

- `test/config.test.mjs`：`clearEnv()` 覆盖新旧四个变量；新增用例「旧名可用 + `PI_QQBOT_*` 优先」；
  原有「v1 仅靠环境变量」用例改读新名。12/12 通过。

## [2.7.0] - 2026-11-07

### Changed

- **外发文件审批改为可配置**：新增 `files.forceApproval`（默认 `false`，可按 bot 逐账号覆盖）。`true` 保持旧的
  硬性门禁——agent 发起的 `qq_send_file` 每次单独确认，不吃会话级「以后都同意」与记住的决策，文案仍是
  「需单独确认」；`false`（新默认）按普通审批规则走：只有 `qq_send_file` 出现在 `approve.tools`（或带
  `destructiveHint` 注解）时才审批，此时自动同意 / 会话内记忆与其他工具一样生效。QQ 里直接发的
  `/sendfile` 仍然从不审批。
- `/help` 与 `qq_send_file` 工具描述不再声称审批是无条件的。

### Compatibility

- **升级即行为变化**：默认配置下 agent 发文件不再在 QQ 里询问。想保留审批但减少打扰：把 `"qq_send_file"`
  加进 `approve.tools`；想完全保留旧的每次必问：配置 `files.forceApproval: true`。

### Tests

- `test/queue.test.mjs`：强制审批用例改为显式 `files.forceApproval: true`；新增默认行为用例
  （配置里连 `files` 键都没有 → 静默放行；加进 `approve.tools` → 问一次、决策写入记忆，之后不再问）。
- `test/config.test.mjs`：新增 `files.forceApproval` 默认值 / 全局 / 账号逐键覆盖用例。

## [2.6.2] - 2026-11-01

### Fixed

- **`/qq …` 绕过命令门禁**：`/qq` 本身就是扩展命令，所以直接发 `/qq reload`、`/qq quit`、`/qq new`
  会落进 `routeSlash` 的 passthrough 分支，既不查 `commands.allowReload` / `allowQuit` / `allowUpdate` /
  `allowSession`，也不查忙碌状态（`needsIdle`）——默认配置（`allowQuit: false`）下 QQ 侧发 `/qq quit`
  就能把主机 pi 关掉。现在 `/qq` 在 passthrough **之前**分流：`bridgeGate()` 把子命令翻回内置命令名
  （多词 `list tree` / `list fork` / `list resume` 先整体匹配），复用同一套 `allowed()` / `needsIdle` 判定。
- **派发回执吞掉参数**：`/qq reload` 过去回「已派发 /qq 给 pi。」——`parseSlash` 只取首段当命令名，
  看起来像 `reload` 没被受理。现在回执与日志都显示完整命令（超 80 字截断加 `…`）。

### Changed

- 自毁类桥接子命令（`reload` / `new` / `quit` / `clone`）改为**先回执再派发**，避免回执和
  `ctx.reload()` / `newSession()` 抢时序。
- `/qq sendfile …`、`/qq usage …`、`/qq pick …` 以及未知子命令不再额外发一条通用回执（子命令自己会回），
  减少一次无意义的消息。
- 顺手清掉 `slash.ts` 里一处历史补丁残留的空行 `+`（`+reply(formatPicker(picker))`，语义上无害但脏）。

### Compatibility

- 发 `/reload`、`/new`、`/quit`、`/compact` 等原命令的行为与门禁不变；只是 `/qq <sub>` 现在受同样约束。
- 无需改配置：原本 `allowReload: true` 的部署照旧可用；`allowQuit: false`（默认）下 `/qq quit` 变成回执拒绝。

### Tests

- 新增 `test/qq-bridge-gate.test.mjs`（21 条断言）：子命令映射、三种门禁拒绝、忙碌拒绝、
  先回执后派发顺序、多词 sub、回执截断、`/reload` 未回归。
- 全套 274 条断言 / 22 个测试文件通过；`tsc --noEmit --strict` 对改动文件 `slash.ts` 无报错。

## [2.6.1] - 2026-11-01

### Changed

- **changelog 分语种**：中文版更名 `CHANGELOG.zh-CN.md`，新增英文版 `CHANGELOG.en.md`（含全部历史版本）；
  README.md（英文）引用 `CHANGELOG.en.md`，docs/README.zh-CN.md 引用 `CHANGELOG.zh-CN.md`。

## [2.6.0] - 2026-11-01

### Added

- **审批与单选列表支持内联按钮**：审批卡片附带「✅ 允许一次 / ❌ 拒绝 / 🚀 以后都同意」按钮
  （强制审批工具只有前两个）；/tree、/fork、/resume 与模型选择列表附带选项按钮（2 列、最多 5 行，
  label 超 10 字符截断，正文仍保留完整列表）。按钮只在 markdown 回复（`markdownReply=true`）时附带。
- **`INTERACTION_CREATE` 事件链路**：网关新增 `1<<26` 意图订阅与互动事件分发；`QQApi.acknowledgeInteraction`
  在 5 秒窗口内 `PUT /interactions/{id}` 回应（命中 ACK 0，过期/越权/越界 ACK 3 重复操作）。
- **`qq/keyboard.ts`**：键盘构建与 `button_data` 编解码（顶层 `t` 字段路由 approval / pick）。

### Changed

- `QQApi.sendC2C` 的 `SendOptions.keyboard` 只随 markdown 消息发送；markdown 失败回退纯文本时自动丢弃键盘。
- `replyTo` / `bridgeReply` 增加可选 `keyboard` 透传；选择按钮点击复用「回复编号」的 `/qq pick` 派发路径，
  审批按钮点击复用 `Approver.confirm` / `allowAll`，文本回复（同意/拒绝 N、编号）全部保留为兜底。

### Compatibility

- `markdownReply=false` 时行为与之前完全一致（键盘不附带、纯文本回复）。
- 自定义按钮需 QQ 开放平台「内邀开通」；未开通时按钮不渲染，编号/文本回复不受影响。

## [2.5.0] - 2026-11-01

### Added

- **`markdownReply` 配置生效**：置 `true` 后回复统一走 QQ markdown 消息（`msg_type=2`），GFM 表格、
  代码块等由 QQ 客户端渲染。此前该配置只被解析、从未被消费。发送失败（如无 markdown 权限）由
  `qq/api.ts` 自动回退纯文本，行为安全。
- **`util/chunk.ts` 切分器防拆表格**：`splitText` 把 GFM 表格整块保留（表格行先入缓冲、遇到非表格行
  再整块提交），代码块边界不作切分点；长回复不再出现被拦腰截断的破表。

### Changed

- 回复格式由 `state.cfg.markdownReply` 决定：`replyTo` 的 `format` 默认值改为 `auto`，最终答案、
  错误通知、审批提示与各回执统一生效；仍可显式传 `"text"` 强制纯文本。

### Compatibility

- `markdownReply` 默认仍为 `false`，未开启时行为与之前完全一致。

## [2.4.1] - 2026-11-01

### Added

- **`!` / `!!` 在 QQ 侧明确回执，不再静默丢给模型**：这两个前缀（含全角 `！` / `！！`）只在 pi 主机
  TUI / RPC 前端被当成 shell 命令（`interactive-mode` 的 `text.startsWith("!")`、RPC 的 `bash` 控制命令），
  扩展 API 没有等价能力（`pi.sendUserMessage()` 不分派它们，`pi.exec()` 不过审批、不写会话历史）。现在
  `routeSlash()` 的第一步就拦下来，回一条说明：为什么不能执行，以及该怎么做（用中文说需求，走 `bash`
  工具并在执行前审批）。既不执行，也不当聊天送给模型。
- **`/help` 增补一行**：说明 `!` / `!!` 不支持。

### Changed

- **判定刻意收紧**：只有「前缀 + 非空命令」才算 bang 命令（单独 `!`、`!!`、`!!!`、`/xxx`、句末感叹号
  `你好!` 都照旧走普通对话），避免把情绪化感叹号吞掉。

### Fixed

- **`/qq reload` 不再报 `This extension ctx is stale after session replacement or reload`**（`/new`、
  `/clone`、`/resume`、`/fork`、`/tree` 的编号选择同理）：`runBridge()` 之后处理器还要 `syncModelFromCtx()`
  读一次 `ctx.model`，而 `reload()` / `newSession()` / `fork()` / `switchSession()` / `navigateTree()`
  一返回，pi 就把旧 `ExtensionCommandContext` 的**每个 guard getter 都变成抛错**（`runner.js` 的
  `createCommandContext` 刻意保留 lazy descriptors）。现在：新增 `REPLACES_RUNTIME`
  （`reload` / `update` / `new` / `quit` / `clone`），换过运行时就直接跳过 ctx 收尾；`syncModelFromCtx()`
  自身也容错（`pick` 选 tree/fork/resume 这类运行时才知道的分支靠它兜底）；桥接抛错后也不再继续碰 ctx。
  回归用例 `test/bridge-stale-ctx.test.mjs` 用「替换后任何 getter 都抛 stale」的假 ctx 复现原报错栈
  （`syncModelFromCtx` ← `handler`）：修前 3 例失败、修后 5 例全绿。

### Compatibility

- 纯新增分支：斜杠命令路由、审批、队列、进度、凭据接手都不受影响。
- 行为变化仅一处：`!xxx` / `!!xxx` 以前是「当作普通正文送给模型」，现在是「回执不执行」。如果之前靠发
  `!xxx` 让模型自己去调 `bash`，请改成正常描述需求。
- 带附件的消息仍绕过所有指令路由（含 bang 判定），与原来一致。
- `/reload`、`/update`、`/new`、`/clone` 的**功能**还是原来的（会话确实被替换/重载），只是不再多报一条错误。
- 测试：新增 `test/bang-notice.test.mjs`（6 例）、`test/bridge-stale-ctx.test.mjs`（5 例），
  `npm test` 19 个用例文件全绿。
- 升级无痛：配置格式、命令名、审批与队列语义均未变；`!` / `!!` 之前就是「不执行」，只是从「静默丢给模型」
  改成「明确回执」。

## [2.4.0] - 2026-11-01

### Added

- **模型欠费 / key 失效时不再沉默**：provider 报错时 pi 只在 assistant 消息上留下 `stopReason: "error"`
  + `errorMessage`，**不产生任何正文**，所以 QQ 侧以前只能看到「没反应」。现在 `message_end` 会把错误
  归类（`billing` / `auth` / `permission` / `rate` / `other`）并在 `agent_settled` 回执：点名**当前模型**
  （`provider/model`）、附服务端原文、给三条恢复路。401/402/`1311 套餐未开放` 都走「可恢复」分支；
  有正文的报错、用户取消的 run、以及 500 类错误行为不变。
- **远程换 key**：欠费后直接发一串 key（`sk-…` / `ark-…` / `AIza…` / 十六进制 / base64 / 本地服务占位串
  `ollama`，带引号或反引号也认）→ 写进 `~/.pi/agent/auth.json` 的对应 provider，再用 `GET <baseUrl>/models`
  真探测一次，回执给打码片段与探测结果。**不假设 `sk-` 前缀**：判据只有「非空 + 可打印 ASCII + 无空白」；
  裸串（整条消息就是 key）额外要求长度 ≥12 且带数字/大写/分隔符，避免把 `configuration.ts` 这类正文吞掉。
- **QQ 里接入新 endpoint**：发 `https://host/v1 <key>` 或 `endpoint <url> <key> models a,b` → 探测 `/models`
  （不带版本号时回退 `/v1`；401/403 立刻判 key 无效）→ 过滤 `embedding`/`rerank`/语音/生图等非对话 id →
  写 `models.json` + `pi.registerProvider()`（当前进程立即可用）→ 发**带上下文大小的编号列表**，
  回编号即 `pi.setModel()` 切过去（复用现有 picker，10 分钟有效）。provider id 自动取 `qq-<host>`，撞名加序号。
- **模型参数向内置目录看齐**：`/models` 通常只给 id，所以 `borrowModelMeta()` 按模型 id 从
  `modelRegistry.getAll()`（内置 catalog + 已配置 provider）借 `contextWindow` / `maxTokens` / `reasoning` /
  `input` / `thinkingLevelMap` / `cost` / `compat` / `inputLimits`；排序为「同 host > 同厂商域名族 >
  `openai-completions`」。借不到才用保守默认（128k / 16k），回执会明说有几个是补全的、几个是默认值。
- **从 QQ 更新自己**：`/update`（或「更新自己」「升级一下插件」「自更新」）→ `npm view` 查最新版 →
  **`pi update npm:@zxh126/pi-qqbot`** → **版本校验闸门**（磁盘 `package.json` 必须等于 registry 版本，否则只回执不重载）
  → `/qq reload`（`ctx.reload()`）。自然语言口令刻意收窄，单说「更新」不认。

### Changed

- **配置 `commands.allowUpdate`**（默认 `false`，与 `allowReload` / `allowQuit` 同风格）：`/update` 与
  「更新自己」的门禁；顶层默认值 + 每个 bot 逐键覆盖。
- **`PickerKind` 新增 `model`**：编号选择支持「新接入服务的模型」，选完直接 `pi.setModel()`；模型已不在目录时
  不静默，提示重新 `/model`。
- **错误提示与日志**：`errorMessage` 统一过 `redactSecrets()` + 压空白 + 截 600 字；错误分类与当前模型写进
  `pi-qqbot.log`（`[reply] 本轮模型接口报错: <类别> <provider/model> <原文>`），事后可排查。

### Compatibility

- 纯增量：不配 `commands.allowUpdate` 时没有任何行为变化；不处于欠费/鉴权失败状态时，裸 key 不会被当成凭据
  （显式 `key …` 除外）。
- 需 pi 提供 `message_end` 的 `stopReason` / `errorMessage`、`pi.registerProvider()`、`pi.setModel()`（现版 pi 1.4.x 均具备）。
- 写盘只碰 pi 自己的 `auth.json` / `models.json`，用 pi 同款 `proper-lockfile` + 原子 rename；`models.json`
  只增改自己的 provider，不动别人。
- 安装目录共享：`/update` 只更新磁盘，其它仍在跑旧代码的 pi 进程需各自 reload / 重启。

### Tests

- 共 **14 套 / 191 条**全绿（`npm test`）。
- 新增 `test/billing.test.mjs`（26）：错误分类、中文文案、`parseCredentialMessage` 各类写法、
  `looksLikeSecret`（含非 `sk-` 前缀 6 种形态、显式/裸串两档松紧）、`stripWrapping`、`normalizeBaseUrl` /
  `extractModelIds`、`probeEndpoint`（成功 / `/v1` 回退 / 401 立即返回 / 网络异常）、`providerIdForEndpoint`、
  `borrowModelMeta`、`filterChatModelIds`、`modelLabel`、`updateProviderKey` / `upsertEndpointProvider` 落盘。
- 新增 `test/credential-intake.test.mjs`（11）：走真实 `handleMessage`——欠费发裸 key、没欠费不吞、显式前缀、
  endpoint 注册 + 编号列表、元数据借用、探测 401、带 `models` 重发、编号选择 `setModel`、非 `sk` 前缀 key、带引号 key。
- 新增 `test/selfupdate.test.mjs`（13）：版本比较（含 prerelease）、npm 输出解析、五种流程结局
  （最新 / 已更新 / 检查失败 / 更新失败 / 版本不一致）、`isUpdateSelfIntent`、`/update` 门禁。
- 新增 `test/error-notice.test.mjs`（8）：402 / 401 / 500 / 有正文 / 取消 / 跑通后作废 / 凭据闸门 / 脱敏。

## [2.3.0] - 2026-10-31

### Added

- **远程上下文提醒**：`before_agent_start` 里先判断「这一轮是不是本扩展刚派发的 QQ 消息」，是才把一段说明写进
  系统提示的 `qq-remote-context` section（排在用户消息之前，QQ 侧与 TUI 都看不到）：说明对话来自远程 QQ 用户、
  对方看不到本机屏幕与弹窗；默认**禁用桌面截屏 / 屏幕 OCR / UI 自动化 / 键鼠模拟 / 带界面的浏览器**
  （点名 `mcp__screenshot`、`mcp__winui`），需要图就离屏渲染生成 PNG 再用 `qq_send_file` 发回，
  只有确认是否锁屏时才允许截一次桌面。**仅仅载入扩展、或本机 TUI 直接对话时都不注入**，必须等第一条 QQ 消息真的开跑。
- **系统提示规则**：每次**来自 QQ 的** run 追加三条短规则（远程用户 / 锁屏→离屏渲染 /
  需要人工就直说），避免长会话被压缩摘要后丢失；同一轮重复触发不叠加，本机 TUI 自己的 run 不加。
- **压缩后重注入**：`session_compact` 之后清掉「已提醒」标记，下一条消息重新注入。
- **配置 `remote`**：`notice`（默认 `true`，每会话一次）、`guidelines`（默认 `true`）、`extra`（追加到提醒末尾，
  默认空）；顶层默认值 + 每个 bot 逐键覆盖。
- **本机接管更正**：同一个会话里「上一轮来自 QQ、下一轮本机 TUI 直接打字」时，本机那一轮注入一次
  `qq-local-handoff` section（「远程 QQ 用户」前提作废：可正常截屏、不需要 `qq_send_file`），连续本机对话不重复；
  用 `input` 事件的 `source=interactive` 识别（本扩展的 `sendUserMessage` 是 `extension`，不会误判）；
  QQ run 跑到一半时插话不算接管（没有新的 run）。`/status` 新增「来源: QQ（远程）/ 本机（TUI）」。

### Fixed

- **等审批期间不再推自动进度**：有工具审批在等用户回复时，自动进度推送暂缓（否则每 15s 一条进度会把审批提示
  顶出屏幕），审批处理完（或超时）后下一拍自动恢复；主动问 `/progress` 不受影响；`/status` 会显示
  「等审批期间暂缓」。本会话内手动暂停（`/progress off`）与配额静默的语义不变。

### Tests

- 新增 `test/remote-notice.test.mjs`（默认值 / 文案要素 / `extra` 追加 / 系统规则长度）。
- `test/config.test.mjs` 新增 `remote` 全局默认 + 账号逐键覆盖用例。
- `test/accounts.test.mjs` 新增 3 个用例：**本机直接对话不注入**、第一条 QQ 消息的 run 才注入且每会话一次、
  压缩后重注入；`remote.notice=false` 只关说明、`remote.extra` 追加；`remote.guidelines=false` 只关规则，
  且同一轮重复触发不叠加。
- `test/progress.test.mjs` 新增用例：等审批期间不推送、`/status` 显示暂缓、手动问进度仍回一次、审批处理完自动恢复。
- `test/accounts.test.mjs` 再加 2 个用例：本机接管只更正一次（`/status` 显示来源）；交接待定会被新的 QQ 轮覆盖，
  `source=extension` 的 input 不算接管。
- `test/remote-notice.test.mjs` 加 `qq-local-handoff` 的 tag 与文案断言。

## [2.2.1] - 2026-02-11

### Fixed

- **把「文案」当成了「指令」**：用户把审批提示整段引回来（或以「你这句话里说『取消自动同意』」这种句子讨论），
  旧代码用**未锚定**的正则，句子里出现「取消自动同意」「以后都同意」就会被当成真的审批动作（日志里能看到
  回了一句「当前没有开启自动同意」）。现在 `parseReply` 先去掉空白与标点做**整句匹配**，并卡长度上限（≤ 12 字），
  引用提示、长句、感叹句一律不解析，当普通聊天交给 pi。
- **审批提示太啰嗦**：从 3 行（含「停止」「以后都同意」「取消自动同意」三句）压到 2 行：
  `[审批 #N] <摘要>` + `回「同意 N」或「拒绝 N」；想全部放行回「以后都同意」。`；
  发文件这类每次都要确认的工具改用 strict 文案（不提「以后都同意」）。

### Tests

- 新增 `test/approver.test.mjs`（6 个用例：批/拒的各种写法、停止/以后都同意/取消自动同意、
  引用提示不解析、句中关键词不解析、「停止汇报」不算指令、超长句不解析、提示文案≤两行）。
- `test/queue.test.mjs` 同步 strict 文案断言（19 个用例）。

## [2.2.0] - 2026-02-11

### Added

- **把本机文件发到 QQ**：新增工具 `qq_send_file(path, name?)` 与命令 `/sendfile <路径>`。按官方富媒体接口走
  分片上传（`upload_prepare` → 分片 `PUT` → `upload_part_finish` → 合并拿 `file_info`），再用
  `msg_type=7` + `media.file_info` 以**被动回复**发出（`srv_send_msg:false`，不烧主动额度）。
  本地文件没有公网 URL，而二进制直传只有 5MB 上限，所以统一走分片，不依赖中转。
- **`file_type` 判定**：png/jpg/jpeg → 图片(1)、mp4 → 视频(2)、silk → 语音(3)、其余 → 文件(4)；
  否则 QQ 报 `850019`。图片/视频/语音直接展示，其他格式对方收到可下载的文件卡片。
- **外发文件强制审批（每次都要问）**：`qq_send_file` 被加入 `FORCE_APPROVAL_TOOLS`，无论 `approve.tools` 怎么配都
  必须先回 QQ 审批；并且**跳过会话级「以后都同意」与记住的决策**，每个文件单独确认，也不会写入 remember。
  审批文案会显示文件路径与显示名，并注明「需单独确认」。
- **配置 `files`**：`enabled`（默认 true）、`maxBytes`（默认 30MB；QQ 硬限 200MB），可按 bot 逐键覆盖。
- **错误码翻译**：`850031` 超大、`850019` 格式不支持、`40093002` 今日容量上限、`850027` 超时、
  `850018` 禁言/限频、`40093001` 转存失败，都转成中文回执。

### Changed

- `qq/api.ts`：新增 `sendC2CMedia(openid, fileInfo, { msgId })`，复用已有的发送队列与 `msg_seq` 计数。
- `slash.ts`：新增可接管命令 `sendfile`（不受 `commands.allowSession` 限制，由 `files.enabled` + 审批把关）。
- `index.ts`：`State` 记录 `restBase`；`/help` 增加 `/sendfile` 说明。
- `package.json`：新增 peer 依赖 `typebox`（工具参数 schema，pi 运行时已内置别名）。

### Tests

- 新增 `test/upload.test.mjs`（9 个用例：file_type 映射、md5/sha1/md5_10m、分片全链路与字节回拼、
  图片类型、分片失败重试、本地校验（不存在/目录/空文件/超限）、合并缺 `file_info`、错误码翻译、
  `sendC2CMedia` 的 `msg_type=7` 请求体）。
- `npm test` 新增该文件；全套 130 → 140 个用例全绿（queue 18 → 19，新增「发送文件每次都审批」）。

## [2.1.0] - 2026-02-11

### Added

- **接收 QQ 附件（图片 / 语音 / 视频 / 文档 / 压缩包 / 普通文件）**：收到的附件马上下载到临时文件，
  再把路径以标记行交给 pi——图片是 `图片路径 <path>`，其余按类型是 `语音路径` / `视频路径` /
  `文档路径` / `压缩包路径` / `文件路径`。原有文字保持在第一行，与路径同属一轮对话；pi 的 `read` 工具
  可以直接打开图片，`bash` 可以处理文件。（v2.1.0 之前只保留图片且完全没落盘，纯图片消息会给 pi 送空串。）
- **QQ 回执**：落盘后先回一条「已收到 N 个附件（图片 ×1、文档 ×1），已存为临时文件并交给 pi：」+ 各条路径；
  下载失败会列出原因，文字部分照常执行。
- **临时文件自动清理**：落盘目录按日期分子目录（`<系统临时目录>/pi-qqbot/<bot>/<YYYY-MM-DD>/`），
  每次会话启动时按 `attachments.retentionHours`（默认 24 小时）与 `attachments.maxFiles`（默认 200）
  清理；目录里不是本插件建的 `<日期>` 子目录一律不动。
- **配置 `attachments`**：`enabled` / `dir` / `maxBytes` / `maxPerMessage` / `retentionHours` / `maxFiles`，
  支持像 `queue` / `progress` 一样在 `qqbots[]` 里逐 bot 覆盖。`enabled: false` 时回一句忽略提示、只处理文字。
- **新的 `attachment.ts`**：六类判定、文件名规整（只保留 `[0-9a-zA-Z._-]`）、并发下载（默认 3）、
  单个 25 MB 上限、下载超时 30 秒、401/403 带凭据重试一次、失败不影响其它附件。

### Changed

- `qq/gateway.ts`：`QQMessage.attachments` 改为 `{ url, contentType, filename?, size? }[]`，
  **不再丢弃非图片附件**；语音消息的消息体只有 `voice_wav_url` 时也取它当下载地址。
- 网关日志不再打整包 JSON（里面带 `rkey` 临时凭据），改为 openid / content 摘要 / 附件数量 / 来源主机。
- `handleMessage()`：带附件的消息**绕过**斜杠命令、审批解析、编号选择与内置指令，一律当普通内容（忙碌时照旧入队）。

### Tests

- 新增 `test/attachment.test.mjs`（12 个用例：六类判定、扩展名、落盘内容、超限、401 重试、部分失败、
  单条上限、回执文案、目录清理）。
- `test/queue.test.mjs` 12 → 18 个用例（纯图片派发、文字+文档拼行、忙碌入队、`enabled=false` 忽略提示、
  绕过 `/status`、下载失败照发正文）。

## [2.0.1] - 2026-10-25

### Fixed

- **口令语序：「暂停汇报进度」之前不被识别**，会漏成普通对话丢给模型。现在「暂停**进度汇报**」与
  「暂停**汇报进度**」两种语序都认；「别汇报了**吧**」这类双尾字也不再漏。

### Changed

- **口语静音词扩充**：「别汇报了」「别说了」「别讲了」「别推了」「别发了」「别报了」「闭嘴」「安静」
  「打住」「甭」等，与 `/progress off` 等价（恢复用「恢复汇报」「接着说」）。
- **「停」改为中断任务**（按用户反馈）：`停`/`停下`/`停一下`/`停停`/`停掉`/`别跑了` 归入 `RE_CANCEL`，
  与 `/cancel` 完全等价；只有带名词的「停止汇报」或纯闭嘴词才是静音。
- **主动问进度归为指令**：「汇报一下当前进度」「看一下进度」「说说进度」「进度如何」「进度怎么样」
  不再当聊天转给 pi，忙时回一次摘要且不入队，空闲时直接回「当前没有正在运行的任务」。
- `/help` 区分两种语义：只关推送用 `/progress off`/「别汇报了」/「闭嘴」；「停」是中断任务。
- 两份 README 新增「口语说法」对照表（意图 → 可说的话）。

### Tests

- `test/progress.test.mjs` 16 → 22 个用例（新增 / 改写：语序两边、口语静音词、
  「停/停下/停一下/停止/取消」均为中断、「停止汇报」仍为静音、主动问进度三姿态、口令不误伤）。

## [2.0.0] - 2026-10-25

### Added

- **多 QQ bot（一份配置、一台机器、多个 pi 进程）**：配置里用 `qqbots: [...]` 写多组
  `appId` / `appSecret`，支持 `name`、以及逐账号覆盖 `sandbox` / `allowlist` / `queue` /
  `progress` / `approve` / `commands`（未写的继承全局默认值，逐键合并）。
- **自动抢占**：每个 pi 进程启动时（`session_start`）按配置顺序找第一个**未上线**的 bot 接入；
  抢不到的进程不接入 QQ、但每 5 秒重扫，别人退出后接管。一进程一把锁，绝不并发多接。
- **「不抢别人 reload 中临时释放的 bot」**：会话重建（`/reload`、`/new`、`/fork`、`/resume`）时，
  释放锁**之前**写 20 秒预约窗口，其他进程跳过该 bot；抢锁后还会二次读预约记录，
  撞上就让出（关掉竞态窗口）。新 runtime 用同一 pid 认回自己的 bot，静默不打扰。
- **身份可见**：接入日志带 bot 名称 / appId / cwd / pid；QQ 首条回执前加「（已接入 qqbot「work」）」；
  `/status` 首行显示 `bot: work (…0143) · cwd: …`。
- **换进程接管提示**：`~/.pi/agent/pi-qqbot-<appId>.owner.json` 记录上一位持有者的 pid 与工作目录，
  换进程时日志写新旧 pid/cwd，QQ 首条回执带「（qqbot「work」已由新实例接管 · 当前工作目录 …）」。
- `PI_QQBOT_ACCOUNT=<name|appId>` 钉选账号（调试/固定目录用），名字不存在则不接入并写日志。
- **抢占后先验凭据**：抢到锁立即换一次 `access_token`，失败就**放锁**并跳过该 bot（继续试下一个），
  避免「凭据写错的 bot 占着锁位但永远连不上」；全部不可用时不空转重扫。
- **修复** `AuthManager`：QQ 平台对无效凭据返回 HTTP 200 + `code 100016`，以前只拿空 token 去连网关，
  现在直接抛错（带 code/message），并在抢占阶段被发现。
- 新增文档 [docs/accounts.md](docs/accounts.md)；新增测试 `test/config.test.mjs`（9）、
  `test/lock.test.mjs`（8，真子进程 + 真 lockfile，含「同一工作目录也能各接一个」）、
  `test/accounts.test.mjs`（9，端到端抢占/提示/凭据无效降级）、`test/auth.test.mjs`（3）。

### Changed

- 日志按账号分文件：`~/.pi/agent/pi-qqbot-<name>.log`（同机多进程不再交错）；
  单 bot 旧格式仍写 `pi-qqbot.log`。
- `/status` 增加 bot 身份与工作目录行；`/help` 增加多 bot 说明。
- 配置加载改为 `loadAccounts()`（返回按顺序排好的账号列表），`loadConfig()` 保留为兼容包装。

### Compatibility

- **旧的单 bot 配置零改动可用**（等价于名为 `default` 的账号，行为与 1.5.0 一致）；
  `QQ_BOT_APPID` / `QQ_BOT_APPSECRET` 仍只用于单 bot 场景。
- 同时写顶层 `appId` 与 `qqbots` → 报错不接入（歧义不猜）；单个账号凭据缺失/`appId` 重复/`name`
  重复 → 跳过该条并写日志，其余照常。
- **bot 与工作目录无绑定**：分配只看配置顺序与在线状态，与 cwd 无关——同一目录开多个 pi
  也照样一人接一个 bot。cwd 仅用于日志、接管提示与 `/status` 展示。
- 升级后建议重启（或 `/reload`）一次：新版本启动时才会按账号分文件写日志。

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
