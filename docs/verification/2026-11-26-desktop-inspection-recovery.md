# 恢复 Provider 与 .246 每日桌面巡检

2026-11-26，北京时间。每日 10:00 的委托已恢复，今日 15:00 已补跑六目标。调度投递验证成功；桌面结果含成功和失败，不能将投递成功视为六项验收通过。

## 故障证据

- 原任务：`trig_1795420639531_5d187779`，`daily-desktop-agent-communication-check`。
- 今日 10:00，`run_1795658400000_558796` 在 203 毫秒后失败，原文为 `No Provider configured for baseagent codex`。排程已触发，失败发生在模型执行阶段。
- 今日 15:00:24 补跑：`run_1795676424830_918f46`。六请求发出后，15:01:07 的 devproj 回执打断 abcode 主会话，最终记为 `skipped / stale_generation`，generation 从 78 变为 79。执行终态不能用于判断这些请求未发送。
- 11 月 24 日和 25 日也有 `stale_generation`，因此历史有消息往来不等于历史 Trigger 完整执行成功。

## Provider 与调度恢复

当前 `abcode.agentid.cn` 的 Codex 绑定原本已是 `provider-96659517`，模型 `gpt-6.1-sol`、强度 `xhigh`。真实请求验证 HTTP 200，耗时 4841 毫秒，未重建 Provider 或替换密钥。

执行六目标测试的 `devproj.agentid.cn` 缺少 Claude Provider 绑定，已通过正式配置命令补齐：

```sh
ec config set baseagents.claude.provider provider-96659517 --self devproj.agentid.cn
```

其模型 `deepseek-v4.1-flash` 的真实请求验证 HTTP 200，耗时 1815 毫秒；修复后已实际完成六目标发包。未重启承载当前会话的 EvolCore。

使用 `ec-trigger` 管理流程，将每日任务替换为只生成委托正文的脚本，再由 Trigger 的正式反馈通道投递给 devproj。脚本不调用模型，不读取凭据或其它文件，不自行建立通信连接。

| 配置 | 恢复后 |
| --- | --- |
| Trigger ID | `trig_1795676796696_50101b7d` |
| 名称 | `daily-desktop-agent-communication-check` |
| 状态 | enabled |
| 排程 | `0 10 * * *`，`Asia/Shanghai` |
| 下次执行 | 2026-11-27 10:00，`1795744800000` |
| 执行 | `script`，Node，15 秒超时，`readonly` |
| 参数 | `{"mode":"daily"}` |
| 反馈 | `aun#abcode.agentid.cn#main` → `devproj.agentid.cn`，private，main |
| 定义 revision | `sha256:eaf9442dd40f0fa34399b5fff4ae96f758ebf668f8b28699b442108e421930ad` |
| 脚本 | `desktop-inspection-dispatch.mjs`，已由管理 CLI 上传并持久保存 |
| 脚本 SHA256 | `05c35dccddc513a5ea856e6ca3ecb8128eb6d8e12c607f3f47f9927d9cb1320a` |

脚本的日常模式要求逐目标检查当天已发送记录、只发一次、使用带运行编号的验收码、观察 180 秒，并将不得确认、追问、补发的要求写入原始请求。原任务已删除，审计历史保留；列表复查只剩一条每日桌面巡检。未创建持久 fullaccess Trigger。

验证时先保持新任务关闭，使用 `verify-existing` 参数仅汇总已有结果，未新建六目标检测：

- `run_1795676804730_32c8a7`，15:06:44，`completed`，总耗时 207 毫秒，脚本 75 毫秒。
- 正式反馈 `handoff.enqueue` 成功，`handoffId=h-a15111db`。
- 真实出站 `message_id=m-e45108280033461ca7aff6f716fda755`；15:06:56 收到 devproj 汇总 `m-e33086f3c0f34abaac772e866ff8fa3a`。
- 本地分别验证日常正文、仅汇总正文和上下文缺失时拒绝执行。投递验证后已恢复 `daily` 参数并启用，未再次运行整轮桌面检测。下一次真实日历触发尚未发生。

## 今日六目标原始记录

六条首发时间为 15:00:55–15:01:01，实际发送者均为 `devproj.agentid.cn`。发送使用主话题：`main:devproj.agentid.cn:<目标AID>`。接收原始消息的 from/to、message_id、到达时间与加密字段由宿主 AUN 日志中 observer 转发的原消息核对；回包未携带独立 `thread_id`，按主话题路由处理。首发 `encrypt=false`，下表回包均 `encrypted=true`。

| 目标 / 插件版本 | 首发 message_id | 原始回包 message_id / 接收时间 | 结果 |
| --- | --- | --- | --- |
| dshfor246 / dsh 1.0.45 | `m-2da983afb4cf436db9bd824530cb39dd` | `m-1df3bf38f30a4959972e7258c1e51d1c` / 15:01:56 | `消息处理失败：DSH CDP Input.insertText 超时` |
| qw246 / qwenwork 1.0.43 | `m-87e2f883326542479a491d1806a91237` | `m-eb86e62636cc4843b7831a4d2ae70efc` / 15:02:52 | 只收到 `ACC-QW246-20261126`，缺少计算结果；后续两条分别截短为 `ACC-QW246-2026112` 和 `ACC-QW2` |
| hms246 / hermes 1.0.6 | `m-71af659fd76641d4ba30ef5f93e5eba6` | `m-ad5c8970eef64d5e970231307502a68f` / 15:02:55 | `ACC-HMS246-20261126 42`，验收码与结果匹配 |
| workbuddy246 / workbuddy 1.1.49 | `m-0fcb48095d4e48cd9e78f9c63553b2df` | `m-a508ca80dbfa410baf707b8a6e4eebe7` / 15:01:40；`m-3c9ecd47280b44a39def94e97b524b77` / 15:02:19 | 首次 `WORKBUDDY_CONVERSATION_CHANGED`；devproj 追问后收到 `ACC-WB246-20261126 42`，不计为一次请求通过 |
| dsh-chrome-caef7ccf9864 / dsh-chrome 1.0.10 | `m-f45069d9eec14b14a7019a5d9355ee14` | `m-3c47289bd00a4174820084563af83cf7` / 15:01:02 | `消息处理失败：fetch failed；原因：connect ECONNREFUSED 127.0.0.1:9232（ECONNREFUSED）` |
| doubao246 / doubao 1.0.54 | `m-c022fd71d7b7409fadfdf48144bd81fa` | `m-ee49ad5a3f6d408ba7ba9bd30adc0d76` / 15:02:31 | `ACC-DOUBAO246-20261126 42`，验收码与结果匹配 |

本轮有执行偏差：devproj 各目标独立会话在收到回包后，向千问和 WorkBuddy 继续追问或确认，违反原任务只发一次的边界。宿主日志统计本小时向千问共 5 条、WorkBuddy 共 3 条，其余四目标各 1 条；不能采用其汇总中“全部未重发”的表述。15:06:44 已通过正式反馈再次明确禁止向六目标发送任何消息，此后复查未见新增发送；后续每日正文也已补强约束。

devproj 本轮 `ec thread create` 被拒：`[NOT_ALLOWED] Command thread is not available in a managed Agent task`。其主汇总会话看不到各目标入站，故仅据汇总会漏掉千问、WorkBuddy 和 DSH Chrome 的真实结果；本记录以宿主原始消息证据补齐，不将转述时间当作到达时间。

## .246 只读核验与剩余问题

显式使用 AGENTS.md 记录的 restore 密钥，SSH `hostname` 返回 `DESKTOP-HANKUMD`。`mab status` 确认后台运行于 26107，六目标绑定正确，对应插件均 ready，AUN 插件版本为 1.0.79。插件 ready 不代表桌面请求成功。

读取运行进程的文件版本：WorkBuddy 产品版本 5.11.3.0，文件版本 5.11.3；Doubao.exe 产品与文件版本均 147.0.7727.149，仅作为可执行文件版本，不据此推定豆包产品发布版本。其余目标桌面版本未能核验。

未修改或部署 Bridge/EvolCore/ACP-APP 源码，未升级或重启桌面。桌面端的 DSH 超时、千问截断、WorkBuddy 会话切换和 DSH Chrome 端口拒绝连接仍需另行排查。本轮完成的是 Provider 可用性恢复验证、执行端 Provider 补齐、每日投递恢复及今日补跑。
