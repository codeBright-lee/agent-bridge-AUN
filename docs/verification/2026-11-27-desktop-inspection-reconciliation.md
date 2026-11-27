# 五目标桌面巡检回包核对

2026-11-27，北京时间。运行编号 `run_1795744800001_fc017a`。

今日 10:00 的定时任务正常投递，五个目标各收到一次原始请求。五条结果均已到达 `devproj.agentid.cn`，其中千问、Hermes、豆包返回完整验收码和 `42`；DSH 返回额度错误；WorkBuddy 返回会话身份确认错误。早上“完整通过 0、五项入站未核验”的报告漏掉了已经收到的结果。

## 原始消息对账

发送时间采用宿主 AUN 网关接受请求的日志时间；接收时间采用 devproj 的入站 observer 原消息记录时间，不采用汇总报告的转述时间。

| 目标 | 请求接受时间 / message_id | devproj 接收时间 / 回包 message_id | 实际结果 |
| --- | --- | --- | --- |
| dshfor246.agentid.cn | 10:00:12.871 / `m-1a46b66a950b4d889a5e32cf35f8956d` | 10:00:25.434 / `m-2399c5798d174554baaaffbda88ebe32` | `ACCOUNT_QUOTA`，当前请求额度已用尽，任务已提交、未重发 |
| qw246.agentid.cn | 10:00:27.222 / `m-3021810509ba47de958be5e16510b7dd` | 10:01:50.272 / `m-2bb593230b714265a0de929794e8a190` | `ACC-20261127-qw246-run_1795744800001_fc017a 42`，通过 |
| hms246.agentid.cn | 10:00:27.681 / `m-1edd78ec18834dfa8c1aa94056132dab` | 10:01:35.942 / `m-1bed35afc4ef4d81941d8b52cff1d785` | `ACC-20261127-hms246-run_1795744800001_fc017a 42`，通过 |
| workbuddy246.agentid.cn | 10:00:30.886 / `m-21aea04214af41dd823f5bf92a6307fe` | 10:01:05.240 / `m-36cb1dd7bdc34c67a02e9fc5709af7a0` | `WORKBUDDY_CONVERSATION_CHANGED`，Bridge 未能确认任务身份，未采集正文 |
| doubao246.agentid.cn | 10:00:31.613 / `m-001d9becbfee4f4599a54c7d54dcd989` | 10:01:07.152 / `m-783883559a2d4b6d8165982e731d9330` | `ACC-20261127-doubao246-run_1795744800001_fc017a 42`，通过 |

五条回包的原始 `from` 均与目标 AID 相符，`to=devproj.agentid.cn`，`encrypted=true`，`source=pull`。回包未携带 `thread_id`，实际进入各目标对应的 devproj 主话题。宿主 `daemon.log` 同时记录五条 `message.route: decision=dispatch` 和各自的 `task.started`，证明不只是网关接受或发送方单边宣称成功。

## 汇总为什么漏掉结果

1. devproj 于 10:00:40 发出报告 `m-42270d9c67e64cb6902219bb121f9b7d`，自行以 10:00:31 为观察截止，没有执行原要求的逐目标 180 秒观察窗。DSH 的错误在该报告发出前已经收到，说明即使当时的“无回包 5”也不准确。
2. 五条请求从 devproj 与 abcode 的会话发出，使用 `ecmsg send --thread main:devproj.agentid.cn:<目标AID>`。回包在 devproj 与各目标的五个会话中分别处理，没有合并进原汇总会话。devproj 报告 `ec thread` 返回 `[NOT_ALLOWED] Command thread is not available in a managed Agent task`，其汇总端无法主动查询这些话题。
3. 五个回包均触发模型处理，但对应 `output.decision` 为 `chatmode=proactive`、`rendererSentContent=false`。模型生成的“已记录”或“通过”文本没有构成正式发送。10:00–10:10 宿主 AUN 日志中，devproj 只有五条目标请求和 10:00:40 一条发往 abcode 的正式文本消息，未见逐目标补报，也未向目标追加请求。
4. abcode 等到 10:03:48 仍未收到补报，10:04:23 发出收尾 `m-3a04ad3cf6d944df96215c64fe7eb154`。该收尾使用过早的阶段报告，没有独立核验目标入站，不能作为五个桌面均无响应的结论。

这是汇总提前结束、各话题结果没有正式回流的问题。不能把它归因于五条 AUN 消息未送达 devproj。自动汇总流程本轮尚未修复。

## WorkBuddy 截图与错误回包为何同时成立

Owner 提供的截图显示 WorkBuddy 5.11.3 已完成，正文包含本轮完整验收码及 `42`。但 .246 插件通信日志显示 10:00:31.390 收到请求，10:01:05.175 记录 `WORKBUDDY_CONVERSATION_CHANGED`，随后向 devproj 发出错误回包。桌面生成正文与 Bridge 成功采集正文是两个环节；本轮前者成功，后者失败。仅凭这个错误不能认定有人手动切换了桌面，提示本身也包含“新任务标识未确认”。具体身份确认失败条件仍待修复验证。

## 核验来源与操作范围

- 本机 `/home/lihui/.evolcore/logs/aun.log`：devproj 的出站请求、入站 observer 原消息及发往 abcode 的报告；仅提取本轮目标和时间范围。
- 本机 `/home/lihui/.evolcore/logs/daemon.log`：各回包的路由、任务启动和输出决策。
- .246 管理接口 `/api/plugins/{dsh,qwenwork,hermes,workbuddy,doubao}/logs`：请求、回复或错误原文；`/api/logs` 中 AUN 调用和回传记录交叉核对。
- `ec thread history main:abcode.agentid.cn:devproj.agentid.cn`：委托、阶段报告及收尾三条正式往来。
- Trigger `trig_1795676796696_50101b7d`：10:00:00.010 开始、10:00:01.146 完成，正式反馈投递成功；原委托 `m-f62719363f7f43d68279878a96a6ba3d`。

本轮只读核对既有巡检，没有重新向五目标发消息，没有修改调度或应用源码，没有部署、升级或重启。ZCode 与 DSH Chrome 继续排除。
