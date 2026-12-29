# pi-qqbot 开发约定

## 仓库

- **主仓库**（GitHub）：https://github.com/zxh126/pi-qqbot
- **备用仓库**（Gitee 镜像）：https://gitee.com/zxh126/pi-qqbot
- 改动推送时**两个仓库都要推**（先 GitHub 再 Gitee）。

## 提交 / 推送规矩

- **每次 `git push` 前必须先做一次代码 review**（检查本次待推送的全部提交/改动：`git diff <upstream>...HEAD` 或 `git diff` 未提交改动），确认没有明显 bug、安全问题、凭据泄露与调试残留，再执行 push。review 结论（通过 / 已修复问题）要在操作记录里说明。
- 项目测试：`npm test`（改动后必须跑通，且补充对应回归测试）。

## 安全底线

- 发往 QQ、写入日志、审批提示的文本必须先 `redactSecrets`/`redactDeep` 脱敏。
- 审批（尤其 `files.forceApproval` 的 strict 审批）只能由发起该工具调用的 QQ 用户处理；strict 不吃「以后都同意」/自动同意。
- 附件下载只在 QQ 官方域名带上 bot 凭据重试。
