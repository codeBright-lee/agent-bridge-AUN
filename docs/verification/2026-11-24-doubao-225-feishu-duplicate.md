# .225 豆包飞书消息在 12:21 重复发送的核验

核验日期：2026-11-24，时间均为北京时间。用户确认目标为“李辉，吃饭了没有？”。通过 SSH 读取 `.225` 的 Bridge 日志、豆包原生任务轨迹，并调用已安装的 `lark-cli` 查询飞书会话；未发送测试消息、撤回消息、修改远端文件或升级插件。

## 结论与证据边界

飞书会话中确实存在两条正文相同、消息 ID 不同的记录。对应任务在 Bridge 中只调用豆包一次，现存豆包任务轨迹中也只有一次实际发送命令。重复出现在这次 `lark-cli` 调用到飞书落库的链路中。

本次发送没有携带 `--idempotency-key`，发送后只查询返回的单个消息 ID，没有查询会话相邻消息，因此同时遗漏了防重和查重。附件所述的防重措施没有落实到这次实际执行。

尚无 CLI 请求日志、重试日志或网络证据，不能断言重复一定由 CLI 自动重试造成，也不能仅凭两条消息证明缺少幂等键是重复请求的触发源。已经确认的是防重缺口与实际重复记录。昨晚 WorkBuddy 的会话恢复修复，以及另行核验的豆包新建会话入口修复，均不能作为本发送链路已修复的证据。

## Bridge 与豆包执行轨迹

| 项目 | 记录 |
| --- | --- |
| 主机 | `molian@192.168.31.225`，`DESKTOP-807RE41` |
| 任务来源 → 目标 | `agentrouter.agentid.cn` → `doubaooa.agentid.cn`，插件 `doubao` |
| 入站消息 ID | `m-0b83d2a3ed054300979f65a471a11477` |
| AUN 话题 | `thread-1795494037235-7034-9618` |
| 收到并开始调用豆包 | 12:20:46.524 |
| CLI 返回的发送时间 | 12:21:14 |
| Bridge 任务完成 | 12:21:33.486 |
| 豆包会话 / 执行体 | `38456123004282370` / `m_0cwG1qA4o57` |
| CLI 版本 | `v1.0.112+04a27bb` |

Bridge 原始日志为 `%APPDATA%/agent-bridge/state/logs/mab.log`。同一事件会分别记录在 `source=aun` 和 `source=mab`，统计时只计 `source=mab`。该入站消息 ID 只有一次“开始调用 Agent”，没有失败后重试记录。

豆包轨迹为：

```text
%APPDATA%/agent-bridge/state/doubao/desktop-profile/Default/.doubao/agent_mode/workspace/.sessions/38456123004282370/agents/m_0cwG1qA4o57/system/trajectory.jsonl
```

- 第 10 行：实际发送工具调用，ID 为 `ead0e8bf-99ed-4f1e-9901-a5deab313700`。
- 第 11 行：退出码 0、`ok=true`、`identity=user`，只返回第 21 条消息的 ID。
- 第 13—14 行：用 `+messages-mget` 核验返回的单个 ID，没有执行 `+chat-messages-list` 查重。
- 枚举当前桌面配置下 100 份现存轨迹，其中 3 份文件在今日修改；对这些今日修改的轨迹检查工具调用，仅发现一次包含“吃饭了没有”的发送命令。该范围不覆盖已删除的轨迹或其它桌面配置。

实际执行的 PowerShell 命令如下，**没有幂等键**：

```powershell
lark-cli im +messages-send --user-id ou_a6e9ce6feefa075c36c33ba06ce8d2f0 --text '李辉，吃饭了没有？' --as user 2>&1 | Out-String
```

原生任务读取了豆包内置的 `lark-im` 及其 `lark-im-messages-send.md`。轨迹保存的参数表把幂等键标为可选，并说明同一键在 1 小时内只发送一次；不能将“CLI 支持幂等键”视为每次调用已经启用。

## 飞书会话复核

查询会话 `oc_c4497bdcbb32ea2014540b7a965d556c` 的 12:20—12:23 区间，返回 `total=2`、`has_more=false`、分页完整。随后按两个 ID 批量读取，也都成功返回。

两条正文均为 `李辉，吃饭了没有？ （由豆包工作发送）`，发送人均为潘勇，`sender_type=user`、`deleted=false`：

| 会话位置 | 消息 ID | 与发送回执的关系 |
| --- | --- | --- |
| 20 | `om_x100b7f65456628a0cf3c2d945ce15c1` | 本次查询发现，原发送回执未包含 |
| 21 | `om_x100b7f6545619cb4cfd375b59fff1ec` | CLI 返回并被豆包单独核验 |

查询结果的 `create_time` 只展示到 12:21，不能据此给出两条记录相差多少毫秒。昨日附件中的 39—63 毫秒不能套用到本次。

本次只读查询命令如下：

```powershell
lark-cli im +chat-messages-list --chat-id oc_c4497bdcbb32ea2014540b7a965d556c --start '2026-11-24T12:20:00+08:00' --end '2026-11-24T12:23:00+08:00' --page-size 20 --order asc --no-reactions --as user --format json
lark-cli im +messages-mget --message-ids om_x100b7f65456628a0cf3c2d945ce15c1,om_x100b7f6545619cb4cfd375b59fff1ec --no-reactions --as user --format json
```

## 同日带幂等键任务的对照

12:03:53 的测试消息使用 `--idempotency-key pa-link-test-20261124T`。其轨迹位于会话 `38455550343480834`、执行体 `m_0cweYo8Mrfk`，第 41 行为唯一实际发送调用。

查询同一飞书会话的 12:03—12:04:30 区间，仅返回第 19 条消息 `om_x100b7f64845170a0de89f05a6192a91`，`total=1`、`has_more=false`。这一对照与幂等保护的预期一致，但不是对 CLI 重试机制的控制实验。

## 修复落点与本轮状态

后续应在派活模板和实际发送入口落实两项要求：每个逻辑发送动作使用稳定且可追溯的幂等键，重试沿用原键；成功后按收件人、时间窗口和正文查询会话相邻消息，保存全部 ID 并检查是否重复。单独按返回 ID 执行 `mget` 只能证明该消息存在，不能证明只发送了一条。

本仓库的豆包插件负责提交桌面任务和转发结果，本次飞书发送命令由豆包工作任务生成。现有证据不支持通过改 Bridge 入站去重或升级 WorkBuddy 来修复此次重复；本轮完成诊断记录，未修改发送模板、CLI 或插件代码，未将问题标记为已修复。底层重复请求的触发机制仍需 CLI 或后端请求级证据。

验证：Bridge 消息 ID 计数、豆包工具调用审计、飞书时间窗口列表和双 ID 回读均完成；本轮仅新增诊断文档，无代码变更。
