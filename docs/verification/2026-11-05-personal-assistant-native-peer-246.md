# .246 个人助理与 WorkBuddy 原生 AUN 通信验收

日期：2026-11-05（北京时间）。工作分支：`feat/personal-assistant-extensions`。构建源码：`6bd8082667a0d33feca05184de773aa3cef61e10`。

## 结论

已在 `molian@192.168.31.246` 验证个人助理使用自己的 AID，通过真实 AUN 向 WorkBuddy AID 派发文本任务、收到回复并查询本地回复记录；`devproj` 直接访问 WorkBuddy 的通信也通过。没有用 `agents_call` 本地转发代替 AUN 消息。

| 检查项 | 结果与证据 |
| --- | --- |
| 原环境 `devproj → pa246 → WorkBuddy` 原生派活 | 失败；模型实际调用 `coordination_dispatch`，收到“管理操作未能完成，请检查权限和目标状态”，没有任务线程 |
| 原环境 `devproj → WorkBuddy` | 通过；同一独立话题连续两轮真实加密回复一致 |
| 修复环境后 `devproj → pa246 → WorkBuddy AID` | 通过；工具返回 `task-4bf871ec-e389-4e47-91d6-a2d1770af477`，WorkBuddy 实际收到的 Peer 为 `pa246.agentid.cn` |
| `WorkBuddy → pa246` 回复及助理查询 | 通过；AUN 本地账本保存 `MAB_PA_COORDINATION_1793848616166`，助理实际调用 `coordination_status` 后向 `devproj` 返回同一文本 |
| 修复环境后 `devproj → WorkBuddy` | 通过；两轮均收到 `MAB_WORKBUDDY_DIRECT_AFTER_1793848705237`，校验实际发送者、话题与加密标志 |
| 重启当前测试核心后查询原任务 | 通过；账本内容不变，助理实际查询并再次返回上述 PA 标记，没有重新派活 |
| 原环境回滚 | 通过；原核心健康检查正常，原启动任务恢复，个人助理配置和更新策略摘要与备份一致 |

配套 [JSON 证据](2026-11-05-personal-assistant-native-peer-246.json) 包含请求、实际回复、相关工具调用和返回值、目标侧 AUN 日志、账本、部署摘要及最终进程状态。旧环境脚本中的 `ok: true` 仅表示匹配到了预期错误，不能解释为旧 PA 派活成功。

## 根因及处理范围

远端个人助理仍运行旧 `coordination.js`，使用 `ec thread create`、`ec msg send`；核心也没有注入 `aunPeerMessaging`。AUN 插件已经支持原生消息端口，但旧核心和旧助理没有接上。个人助理配置另缺少 `selfAid`，协调工具因此在发送前被拒绝。

本分支已经实现了完整原生调用链，本次没有新增业务逻辑或修改 EvolCore、SDK。实际处理为：用本分支现有代码构建隔离测试核心和个人助理，补充远端 `selfAid`，保持原模型、Peer/Agent 配置及 AUN 绑定。

原生链路为：

```text
devproj.agentid.cn
  → pa246.agentid.cn / personal-assistant
  → coordination_dispatch
  → 核心注入的 aunPeerMessaging
  → AUN message.send（加密）
  → 209530905.agentid.cn / WorkBuddy
  → 加密回复进入 PA 本地请求账本
  → coordination_status
  → pa246 回复 devproj
```

文本请求的 `status` 保持 `pending`，即使 `history` 已有回复也不会据此推断任务完成。这里通过的是消息往返和回复读取；不是通用任务完成状态或 Ability 执行状态。

## 最终测试环境

| 项目 | 实际状态 |
| --- | --- |
| 核心 | `mu-agent-bridge@1.0.81`，本分支源码的验收候选，未发布 npm |
| 个人助理 | `agent-bridge-pa@1.0.9`，同源验收候选，`ready` |
| AUN | 原安装 `1.0.45-sdk0531.4`，`ready`，未替换 |
| WorkBuddy | 原安装 `1.1.41`，CDP，`ready`，未替换 |
| Claude CLI | 原安装 `1.0.3`，`ready`，助理继续使用其默认模型 |
| 助理绑定 | `pa246.agentid.cn → personal-assistant` |
| WorkBuddy 绑定 | `209530905.agentid.cn → workbuddy` |
| Peer | `devproj.agentid.cn`，已有真实身份，独立 SDK slot，SDK `0.5.31` |
| 控制服务 | `127.0.0.1:26107`，唯一核心 PID `12060` |
| 启动任务 | 原 `mab` 任务，运行本轮 `start-candidate.ps1`，已重启验证 |
| 更新策略 | 恢复测试前的 `auto-install` |

最终助理配置：

```json
{
  "allowedPeers": [],
  "allowedAgents": [],
  "aid": "pa246.agentid.cn",
  "modelProvider": "claude-cli",
  "selfAid": "pa246.agentid.cn"
}
```

当前代码中，两个空名单分别表示接受所有 AUN Peer、允许调用已安装且就绪的普通 Agent。本次没有改变它们，也没有修改 WorkBuddy Owner `lihui7.agentid.cn`。实际测试来源为 `devproj`，没有逐一遍历其他 Peer。

## 隔离部署、完整性与回滚

测试目录为 `C:\Users\molian\mab-pa-peer-20261105`。原核心及托管插件安装保持原文件；候选核心位于其 `runtime\node_modules\mu-agent-bridge`。仅从 `plugins-selected` 选用新个人助理，三个原非托管插件保留原副本，其余 Agent 和 AUN 继续加载原托管安装。

候选包保留 `verification-candidate`、构建源码提交等元数据；除候选版本及元数据外，使用当前分支构建内容。包清单、插件清单和运行时 PA 版本同步，npm 隔离安装生成相应锁文件。候选版本高于本轮核对的 npm 正式版本、主线版本及 `.246` 原版本；后续正式发布须重新按仓库门槛比较，并高于测试主机届时已安装的最高版本，不得复用本候选版本发布不同产物。

包 SHA-256：

```text
2021c8376c173b4708835c77250d1bf2b850fa3e8195174c9440acead389c320
```

上传前后包摘要一致，远端安装后的 392 个包文件与本地候选逐一匹配；所选 PA 副本与包内 PA 一致。最终所有其他插件版本及原就绪状态保持不变，ChatGPT、Codex CLI 保持原来的 `failed`。WorkBuddy、DSH、千问办公、豆包、ZCode 五个桌面主进程 PID 均未改变。

原计划任务、PA 配置、更新策略和插件/桌面快照保存在远端 `before`。需要恢复测试前环境时，在 `.246` 执行：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File C:\Users\molian\mab-pa-peer-20261105\restore-environment.ps1
```

该路径已实际验证，恢复后原核心 PID 曾为 `11612`，13 个插件恢复发现，健康检查为 `ok`。回滚会恢复旧 PA 和原配置，因此同时撤回本次原生派活环境；不会删除本次对话或账本。最后已重新切回候选并完成重启与通信查询，保留给人工测试。

准备过程中，Windows 目录联接未被插件扫描器作为目录发现，首个候选没有选中新 PA；该轮没有作为通信通过依据。已回滚，再改用实际目录并断言 PA 为 `1.0.9`、插件总数为 13。旧核心没有 `/api/shutdown`，切换时先停止 AUN、助理和模型入口，再核对核心路径，仅结束该核心进程；新候选支持正常关闭，最终重启走正常关闭。没有结束桌面主进程。

## 本地与真机验证

- 完整 `npm test`，含 `npm run build:packages`：1367 项，1362 通过、5 跳过、0 失败。
- 原生消息专项：`personal-assistant-coordination`、`personal-assistant-native-messaging`、`personal-assistant-peer-port`、`aun-peer-messaging`，17/17 通过。
- 核心和 PA 的包发布预检通过；候选 `npm pack --dry-run`、本机及 `.246` 隔离安装、全部插件编译入口/清单/版本/schema 核对通过。
- 真实通信脚本检查实际发送者、独立话题及加密标志；宿主侧另核对派活和查询工具返回值、WorkBuddy 收到消息时的 Peer、原生回复账本，禁止 `agents_call` 混入这些测试会话。
- 正常重启后再次通过 AUN 查询原回复；最终唯一 daemon 和原桌面进程状态核对通过。
- 提交前执行 `git diff --check`、证据 JSON 一致性断言。

5 个跳过项为 Linux 无法执行的既有 Windows 专项：桌面进程树保护、端口归属查询降级、自定义 DSH 安装目录、安装向导隔离旧后台、卸载停止顺序。本次另在指定 Windows 真机核对了服务重启及桌面主进程保持，不能替代这 5 项自动化测试。

SDK 测试连接曾出现 `ownership task database recovery is unavailable`、关闭时 `stale transport worker response` 警告；本轮没有修改 SDK。首个临时派活脚本将同步 `close()` 当作 Promise 处理，退出清理时报错；修正脚本后使用新标记重跑，派活、回复查询、直连和重启后查询均退出码 0。正式证据采用后一次干净复测及宿主记录。

## 人工测试

以 `devproj.agentid.cn` 或你的 Peer 向 `pa246.agentid.cn` 发送：

```text
请调用 coordination_dispatch，通过 AUN 给 workbuddy 的 209530905.agentid.cn 发送“请只回复 MANUAL_PA_WB_OK”，返回实际 threadId，不要使用 agents_call。
```

收到 `threadId` 后，稍等 WorkBuddy 回复，再发送（替换真实线程 ID）：

```text
请调用 coordination_status，aid 为 209530905.agentid.cn，threadId 为刚才的 task-…，报告本地 history 中最近回复的原文，不要重新派活。
```

应读到 `MANUAL_PA_WB_OK`。也可以从 `devproj` 直接向 `209530905.agentid.cn` 发送 `请只回复 MANUAL_DEVPROJ_WB_OK`，核对真实回复。

本轮只验证文本通信，没有测试图片生成、文件传输或受 Owner/逐次确认保护的 Ability。未新增 `abilityProviders` 配置，也没有关闭任何 Ability 认证或确认要求；不能用本次通信结果宣称此前的所有 Ability 发现/执行问题均已解决。没有发布 npm、推送代码或合并回 `main`。
