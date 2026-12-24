# devproj 与桌面 Agent 重复回发校验码

2026-12-24，北京时间。

## 结论与当前状态

用户截图中的三个观察者话题均已与 `.239` 的 EvolCore 会话日志对应。它们是 CDP 真机验收话题：正式身份 `devproj.agentid.cn` 收到纯校验码后，模型调用 `ecmsg send` 原样回发；`.246` 的桌面 Agent 再次回复相同校验码，构成互相触发的消息回环。

用户执行 `ec stop` 后回环停止。本轮只读复核 `ec status --ready --format json` 返回 IPC `ENOENT`，EvolCore 保持停止，没有重新启动。`.246` 于 16:28:43 的通话记录显示，三个话题最后一次桌面执行在 16:19:40 结束，此后没有新执行，Bridge 后台仍在运行。

## 三个话题

| 对端 | 话题 ID | 校验码 |
| --- | --- | --- |
| ZCode | `cdp-real-3a3b87ff-9b07-4d2b-b387-7a03ca71576d` | `CDP_REAL_3fd8c7f4d7554f3a915df964fb7d401e` |
| ZCode | `cdp-real-85958698-b497-40a4-9709-34688ca8dc14` | `CDP_REAL_9a790d071e91446dacb4fb008f8a9faf` |
| DSH | `cdp-real-bf9aafdb-890b-4e64-a71e-782450268207` | `CDP_REAL_0f775e2adec04ca389453dced8c30a46` |

`.239` 的原始证据在 `~/.evolcore/agents/devproj.agentid.cn/sessions/aun#main#<对端>/messages.jsonl`，包含同一话题、同一校验码的连续入站和出站消息。同期 `~/.evolcore/logs/events*.log` 明确记录模型的 `ecmsg send` 工具调用及投递回执。临时查询队列时也能看到三个话题的活动执行和待处理消息。

其中第一个 ZCode 话题还精确对应 `docs/releases/2026-12-23-desktop-cdp-recovery.json` 中的真实验收记录：原验收在 12 月 23 日已收到正确加密回复并结束，12 月 24 日仍被正式 Agent 当作新消息处理。不同 AUN 连接的 `slotId` 没有隔离正式身份的业务收件。

## 调度排查

- `.246` 的现用桌面为 `mu-agent-bridge` 安装，实际运行桌面版本 `1.0.165`，后台 PID `11088`、端口 `26107`。
- `.246` 的 `aba` 每分钟任务负责后台保活；另一条运行中的 `AgentBridge-Process-a39f1402-df68-49e2-a660-2a489333bf87` 负责本机移动端后台。没有停掉这两个正常服务。
- `.246` 现有桌面每日巡检为 10:00，当前批次 `04af0218-8fdf-4810-9c62-eaba2cd6d107` 已结束，`running=false`，本轮没有重跑或补发。
- T3 每日修复任务为 10:15，下次原定 12 月 25 日 10:15；本轮没有更改它。
- `.239` 的 `devproj` 触发器仅有静默记忆检查处于启用状态，旧跨话题复查已关闭。`abcode` 的旧 10:00 发包和 10:04 收集触发器在读取时均为 `enabled=false`；本轮未修改它们。

因此，关闭定时触发器本身不能终止已经形成的这三个对话回环。

## 本工程修正

`tests-ts/desktop-cdp-aun.cjs` 原先写死从 `~/.evolcore` 加载正式 `devproj` 身份。本轮移除该默认行为，要求显式传入独立验收身份及其绝对目录，并在加载 SDK 或联网之前拒绝：

- 缺少独立身份、使用正式 `devproj` 或向自身发包。
- 使用 EvolCore / EvolClaw 的共享身份目录，包括目录链接和子目录。
- 使用在本机上述 EvolCore 数据目录中已有托管配置的身份。

合法命令形式为 `node tests-ts/desktop-cdp-aun.cjs <对端AID> <证据文件> <独立AID> <独立身份绝对目录>`，独立身份须预先准备，不复制正式身份以通过检查。此变更只影响手动验收工具，无插件或桌面安装包变更，无需 npm 发布。

先加入回归测试并确认旧实现失败，再完成修正。验证为 TypeScript 编译、脚本语法检查、身份隔离及桌面每日巡检专项共 27 项通过，以及 `git diff --check`。

## 保留事项

旧三个话题仍有历史活动状态；本轮没有修改 EvolCore 源码或直接改写会话文件。归档和队列中止接口需要运行中的 daemon，未为调用它们重启已被用户停止的服务。重新启动 EvolCore 前仍需处置这三个旧话题及积压消息；本次修正防止新的验收借用正式身份，不代表旧会话已归档。

没有再次发送真机验证消息，没有运行完整 `npm test`、打包、发布或部署；本轮变更仅为验收工具的联网前校验。原始本地取证与专项输出保存在 `~/.agent-bridge/diagnostics/2026-12-24-devproj-stop/`。
