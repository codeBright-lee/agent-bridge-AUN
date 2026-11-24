# Codex Full Access 与 Goal 回传真机验收

日期：2026-11-24（北京时间）
源码提交：`fb6281e9838c9a93a20fc873506c4e149c4b94ee`

## 候选包

- `agent-bridge-codex-tunnel@1.0.0-test.20261124.8`
- `agent-bridge-aun@1.0.79-test.20261124.2`
- 两个包均在隔离目录安装、入口加载、文件 SHA-256 与 tarball integrity 核对通过。

## .246 真机结果

验收主机：`molian@192.168.31.246`。使用真实 AUN SDK、真实 Codex app-server、已认证测试身份 `sdk31-246-100932.agentid.cn`，Owner 为 `209530905.agentid.cn`。验收使用隔离数据和独立话题，没有改动用户已有终端。

通过项目：

- 新建 Codex 话题并收到真实回复。
- `thread/start` 与后续线程设置返回 Full Access：`approvalPolicy=never`、`dangerFullAccess`。
- `/goal` 设置后，后台产生的 `GOAL_STREAM_*_PROGRESS` 和 `GOAL_STREAM_*_FINAL` 正文均独立加密回到原 AUN 话题。
- `/goal pause`、`/goal clear` 正常返回，验收任务清理完成。
- 验收结束后删除了临时计划任务；`.246` 在线插件仍为原版本，daemon 健康状态为 `ok`。

未通过项目：

- 原生提问闭环未完成。验收目标要求 Codex 调用 `request_user_input`，本轮真实模型只设置了 Goal，没有产生原生提问，因此没有可供插件转发和回答的请求。脚本按门槛判定失败，不能据此宣称提问回传已通过。

## 发布决定

本轮不发布 npm，也不升级 `.246` 或 `.239`。原因是 AUN 通信/Goal 正文通过，但原生提问闭环缺少真实请求，未满足发布门槛。线上 `.246` 保持原版本和健康状态。
