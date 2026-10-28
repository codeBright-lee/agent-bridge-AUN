# 个人助理与 WorkBuddy、DSH 真机通信验证

## 2026-10-27 合并 main 后复测

工作分支为 `feat/personal-assistant-extensions`，worktree 为 `.worktrees/personal-assistant-extensions`。已合并本地 `main`（`4c5367d`），合并提交为 `b580e92`。未推送或发布 npm。

### 部署环境

主机为 `molian@192.168.31.246`（Windows），控制 API 为 `127.0.0.1:26107`。

| 组件 | 实际验证版本与状态 |
| --- | --- |
| 分支测试核心 | `1.0.66`，含可信管理上下文及目标会话隔离修复 |
| personal-assistant | `1.0.0`，ready，未配置模型 |
| AUN | `1.0.34`，ready |
| WorkBuddy | `1.1.31`，ready，CDP 模式 |
| 调用方 | `devproj.agentid.cn` |
| 个人助理 AID | `pa246.agentid.cn` |
| WorkBuddy AID | `wkbdy246fst.agentid.cn` |

测试目录为 `C:\Users\molian\agent-bridge-pa-test-20261027\package`。原 `mab` 计划任务已改为启动此目录的 `dist\src-ts\cli.js start`；临时任务 `mab-pa-test-20261027` 已删除。最终核对控制端口为 26107，只有一个 bridge daemon。

原全局核心在测试前已自动更新到 `1.0.67`，不含 `createRequestManagement`。测试期间也观察到旧 daemon 自动升级托管插件，因此测试目录复用了远端当时的插件代码，最终 WorkBuddy 为 `1.1.31`。原全局安装保留在 `%APPDATA%\npm\node_modules\mu-agent-bridge`；独立目录使用该安装的 `node_modules` 依赖，没有用分支整包覆盖远端较新的桌面插件。

配置仍使用 `%APPDATA%\agent-bridge\state`。个人助理仅允许 `devproj.agentid.cn`，目标白名单仅为 `workbuddy`。AUN 绑定保持 `pa246.agentid.cn → personal-assistant`、`wkbdy246fst.agentid.cn → workbuddy`。个人助理增加了单插件显式信任；更新策略设为 `manual`，测试期不自动替换插件。备份位于测试目录上级的 `backup`：含原 `mab-task.xml`、桥接配置、会话映射与插件版本；正在使用的桌面 Cookie/登录目录没有作为可恢复快照备份。

### 真实往返

个人助理独立话题为 `thread-1793086056247-8928-fc02`。以下均通过 `ec thread history` 和远端 `/api/messages` 核对了实际入站回复，未把发送状态 `delivered` 当作成功。

| 验证 | 请求消息 ID | 回复消息 ID | 实际回复 |
| --- | --- | --- | --- |
| WorkBuddy 直连 | `m-9cb7821b414e4787ae0c3ddbfbcffea1` | `m-e7d1526e346e40028c754efbeec93591` | `WORKBUDDY_DIRECT_OK`，约 15 秒 |
| 个人助理调用 WorkBuddy | `m-b06f088ebf4547f39ccb36bd8738ca5f` | `m-709b7c6e062d46f69a598f566bc45feb` | `WORKBUDDY_LINK_OK`，约 22 秒 |
| daemon 重启后同话题续聊 | `m-c6b8160df7b44dd1a580882eddaa95ef` | `m-f4cb3335c4874f96bd42e079dbf6f8b5` | `WORKBUDDY_RESTART_OK`，约 4 秒 |

联调命令为 `/assistant agent call workbuddy 请仅回复 WORKBUDDY_LINK_OK`。实际链路为 `devproj → pa246 → personal-assistant → workbuddy 插件/CDP → personal-assistant → pa246 → devproj`，内部调用复用核心插件接口。直连验证话题为 `thread-1793086518344-6685-f8a1`。

### 合并后修复与验证

- 管理调用原先只传任务正文，WorkBuddy 已绑定桌面逻辑会话时会拒绝无 `sessionId` 请求。仅对 `workbuddy` 且声明支持 `new` 会话操作的目标，核心现在由助理逻辑会话 ID 与目标插件 ID 生成稳定的隔离会话 ID；不向目标转交管理对象。其他插件沿用原调用参数，避免把未知逻辑会话 ID 误认为可安全建会话。
- 回归测试先复现缺少目标 `sessionId`，再验证不同管理来源隔离、同一管理会话重复调用稳定及授权撤销检查。收窄范围时先验证通用插件错误收到自动 ID 的测试失败，再修复并验证通过；另补 WorkBuddy 隔离与续聊测试。
- 收窄后的构建 `dist/src-ts/plugin-manager.js` 已部署到隔离测试目录，并校验 SHA-256 为 `f43f1b484ff426dd1c09c8664adb1d37e863d8c4b1aeb8de31a9d5fed4074db0`。重启后 AUN、personal-assistant 与 WorkBuddy 均为 `ready`。复验消息 ID `m-a1084f2081674a58834a7e68b93464db` 收到真实回复 `WORKBUDDY_SCOPED_OK`，确认仅限 WorkBuddy 的管理调用仍正常。
- 保留 `main` 的 `/sessions today --summary` 原生历史语义与 `nativeGrants` 授权。个人助理归档小结通过 `sessions_today` 工具使用原有 `grants` 权限，并同步更正文档。合并前旧测试误将两个入口视为同一个接口，已修正。
- AUN 已知身份列表、空 AID 解绑拒绝和飞书 `1.0.7` 的旧测试断言已按 `main` 更新。
- 最终 `npm test`：612 项，608 通过，4 跳过，0 失败。`git diff --check` 通过。

初期请求曾返回通用的调用失败；其中一次发生于 daemon 仍在启动其他插件时。最终验收以上表的真实回包为准，不将此前失败请求计作通过。

### 恢复与范围

恢复原全局核心时，先停止 `mab` 计划任务，从 `backup\mab-task.xml` 读取原 `Exec.Execute`、`Exec.Arguments`，用 `New-ScheduledTaskAction`、`Set-ScheduledTask -TaskName mab -Action ...` 恢复原启动动作，再启动 `mab`。原全局核心不含个人助理管理注入，恢复后不能继续宣称本链路可用。若恢复自动升级策略，可通过控制 API 将 `/api/update-policy` PATCH 为 `{"mode":"auto-install"}`；原先存在的策略文件另存于 `backup\update-policy.json`。

此次实测覆盖显式调用、WorkBuddy 直连及 daemon 重启续聊。自然语言工具调度未实测（未配置模型），远程 Ability、跨 Agent 协调和 Owner 共享资料未做真机验证。ChatGPT、千问、豆包缺少客户端或 CDP，Codex/Claude CLI 缺少工作目录，仍是测试前已有的失败状态；没有将这些插件计作通过。

## 2026-10-27 18 时对话与 DSH 补测

本轮开始时隔离测试 daemon 已停止，控制端口没有监听。重新启动 `mab` 计划任务并等待插件就绪后测试；未将服务停止时的发送成功当作调用成功。

### 当前结论

`pa246.agentid.cn` 可以接收来自 `devproj.agentid.cn` 的对话，并通过显式命令调用 WorkBuddy 和 DSH。自然语言调度尚不可用：个人助理没有配置 `endpoint`、`model`、`apiKey`，健康接口明确返回 `modelConfigured: false`。

| 验证 | 请求消息 ID | 回复消息 ID | 结果 |
| --- | --- | --- | --- |
| 自然语言调用 WorkBuddy | `m-8f80d6039f5b49a2a18f1959ca98638d` | `m-c12812a428e843d886e965b7387a3bc7` | 返回“个人助理模型尚未配置，暂时无法处理请求。” |
| 自然语言调用 DSH | `m-ed06689ad25c4590bd4ad95a693f2de5` | `m-e60a70d573404764ab1d32ce7474f66c` | 同上，未调用目标 |
| DSH 安装目录修复后首次调用 | `m-33bda03c3047480691a4884e4567bb14` | `m-189a0e16e8b945c49e61c27cea05e8d6` | `PA_EXPLICIT_DSH_OK_1810` |
| 修复通知循环后调用 DSH | `m-299d795cefc64c31a8cbd2522e20ad13` | `m-3d3f268a012b46c8844f78b850b51448` | `PA_DSH_FINAL_OK`，约 6 秒 |
| 修复通知循环后调用 WorkBuddy | `m-fc770c7c5ad145f9b9f3b8f3e49278c0` | `m-cc1d9fb1507246648963524ce71e52a6` | `PA_WORKBUDDY_FINAL_OK`，约 4 秒 |

上述消息仍使用话题 `thread-1793086056247-8928-fc02`，以 `ec thread history` 的入站记录核对真实回包。示例命令：

```text
/assistant agent call workbuddy 请仅回复 PA_WORKBUDDY_FINAL_OK
/assistant agent call dsh 请仅回复 PA_DSH_FINAL_OK
```

### 本轮配置和修复

- 个人助理调用白名单增加 `dsh`，保留 `workbuddy`；访问来源仍仅允许 `devproj.agentid.cn`。原配置备份为测试目录上级的 `backup\personal-assistant-before-dsh-test.json`。
- DSH 插件原先显示 `ready`，实际执行却报 `spawn D:\Programs\DeepSeek Harness\DeepSeek Harness.exe ENOENT`。桌面客户端实际安装在 `%LOCALAPPDATA%\Programs\DeepSeek Harness`。通过现有 `DSH_INSTALL_DIR` 环境变量指定此目录后，直接接口和个人助理转调均取得真实回复；未向 DSH 注入虚构的逻辑会话 ID。
- `mab` 计划任务现通过测试目录上级的 `start-with-dsh.ps1` 启动同一隔离测试核心；脚本只为该进程设置 `DSH_INSTALL_DIR`。修改前的测试任务备份为 `backup\mab-before-dsh-test.xml`；恢复此启动动作将移除安装目录修复，恢复最初全局核心仍应参考 `backup\mab-task.xml`。
- 测试发现 EvolCore 额度耗尽后会发送 `type: error` 通知。AUN 原先将通知正文作为新任务，触发个人助理“模型未配置”和对端额度通知反复互答，产生了大量测试话题记录。期间停止 AUN 消费以阻断循环；没有删除这些历史记录，也没有更改 EvolCore 的额度限制。
- 修复 AUN 归一化入口，使 `error`、`notice` 系统通知不再转交 Agent；正常文本和附件处理保持原语义。测试先失败后通过，并验证包含“额度已用完”的正常文本仍能作为任务处理。修复后的 `messages.js` 已部署到隔离测试目录的 AUN 插件，SHA-256 为 `67a9ff4f8d5c8ac8104c82ca3532ac12cc3d6c69bd6099a1e8f4cb9bb7ea1a40`，原文件备份为 `backup\aun-messages-before-notification-loop-fix.js`。
- 恢复 AUN 后，最终两次调用各收到一个正常结果；对端紧随其后发送的额度通知不再触发个人助理回复。随后间隔 10 秒检查该话题消息总数，均为 1927，没有继续互答。最终 AUN `1.0.34`、personal-assistant `1.0.0`、DSH `1.0.10`、WorkBuddy `1.1.31` 均为 `ready`。
- 本轮最终 `npm test`：613 项，609 通过、4 跳过、0 失败；`git diff --check` 通过。新增改动尚未提交或发布。

当前仍需配置支持工具调用的模型，才能验证自然语言自动选择及调用目标；不能用显式命令的成功代替自然语言调度成功。DSH 本轮验证独立任务调用，没有验证经个人助理保持 DSH 多轮会话。

## 2026-10-26 历史结果

此前核心 `1.0.54` 不含管理上下文注入，个人助理虽 ready，真实请求 `m-614c57e789ef4c878ba9895f11ad2e43` 仅收到“请通过已授权的 AUN 身份访问管理能力”。此前 WorkBuddy 独立探测也未取得回包，不能据此认定链路通过；本次已由上述新核心实测结果替代。


## 2026-10-27 Claude CLI 默认模型实测

个人助理已配置 `modelProvider: "claude-cli"`，沿用 Claude CLI 用户级默认模型 `sonnet` 与本机登录。Claude Code CLI 为 `2.1.310`；工作目录为 `C:\Users\molian\agent-bridge-pa-test-20261027\assistant-model`。个人助理配置保留 `allowedPeers: ["devproj.agentid.cn"]`、`allowedAgents: ["workbuddy", "dsh"]` 和原 AID。没有读取或复制密钥，没有覆盖默认模型，也不继承项目/local 设置。

本轮部署更新测试目录内的核心 `plugin-manager.js`、Claude CLI 共享实现和个人助理模块、Schema；没有覆盖远端桌面插件。部署包 SHA-256 为 `bc9c25744b4c237795cbc345ceb28d632d2a0329f3bd08b5f6c8dbcea752a4d4`，上传及逐文件部署均校验一致。旧文件备份在 `backup\before-claude-model-files`，配置备份在 `backup\before-claude-model`。本轮新增核心 `modelInputGuard` 能力协商与目标插件 `modelInput` 检查；旧核心不能将个人助理模型请求静默交给普通 CLI。Claude 专用请求禁用原生工具、MCP、hooks 和会话持久化，并转发取消信号。

真实 AUN 话题为 `thread-1793097334748-9116-330a`，以下均核对 `ec thread history` 的入站结果：

| 验证 | 请求消息 ID | 回复消息 ID | 实际结果 |
| --- | --- | --- | --- |
| 普通自然语言对话 | `m-b85104adb33e45cbb484b882949f7236` | `m-047eb3b56a234abc855bd2370c17bf1b` | 我已经可以对话了。`PA_CLAUDE_CHAT_20261027` |
| 自然语言调用 WorkBuddy | `m-a08e9faf8ce04e879dc79fb7288bd493` | `m-e0079dd9cfc844e9af5fd2f99cef4680` | 返回 `PA_CLAUDE_WB_20261027`，约 83 秒 |
| 自然语言调用 DSH | `m-6d0ba026323b4fcf823bc52cd78f6bff` | `m-9c9e2b7cbbf6407fbb94c08d02874efb` | 返回 `PA_CLAUDE_DSH_20261027`，约 27 秒 |
| 重启后普通对话 | `m-ee0e8ffa9b834472a0e212c46d9513f3` | `m-5841c87dd14942fb96d4f61234101263` | 返回 `PA_CLAUDE_RESTART_20261027` |

WorkBuddy 另用现有只读历史接口核对当前桌面任务 `16d22a3f-c0ef-4ddb-b9dc-e354dc0a586e`，助手消息 `01a17cf0-2d7b-79e4-832c-b035a272b1ec` 正文含同一标记。DSH 用现有持久化历史读取器核对 `session-6edd36c6-9b7b-4363-9e91-8afd13ec8a4b`，同时存在要求返回标记的用户消息与 `2026-10-27T10:38:36.975Z` 的助手回复。由目标历史与 AUN 入站共同确认真实调用，未仅依赖模型声称已调用。

联调期间发现旧全局核心再次启动、占用 26107，测试核心改占临时端口；全局核心与测试核心不宜同时运行。停止旧全局核心并重启 `mab` 测试任务，恢复原控制端口。本轮还观察到一次测试任务被终止（任务结果 `267014`），日志没有退出原因，尚未确认触发来源；用户随后确认还有其他终端正在操作同一主机，因此停止进一步调整服务。收到该回复前，最后一次清理已停止额外全局进程。

最终只读检查时，26107 由 PID `13232` 的隔离测试核心监听，个人助理、Claude CLI、AUN、WorkBuddy、DSH 均为 `ready`，个人助理 `modelConfigured: true`。但 `mab` 计划任务已被并发操作改回全局核心入口，状态为 `Ready`；当前活跃测试进程与计划任务的下次启动入口不一致，不能保证下次重启仍加载本轮个人助理。此时没有再覆盖另一终端的任务修改。

本地最终 `npm test`：618 项，614 通过、4 跳过、0 失败。`git diff --check` 通过。未提交、推送或发布 npm；本轮不覆盖远程 Ability、跨 Agent 派活、Owner 共享资料或 DSH 多轮会话验证。

## 2026-10-28 恢复手工测试环境

按用户要求恢复 `.246` 的隔离测试环境，未重新部署代码。恢复前全局核心占用 26107，用户已解除 `pa246.agentid.cn → claude-cli`；个人助理配置及测试目录仍存在。先备份当前计划任务、AUN/Claude/个人助理配置与更新策略到远端 `backup\restore-pa-20261028-123435`，再停止全局核心，将 `mab` 计划任务恢复为运行 `start-with-dsh.ps1`，更新策略由 `auto-install` 调整为 `manual`。

恢复 `pa246.agentid.cn → personal-assistant`，保留 `modelProvider: claude-cli`、`allowedPeers: ["devproj.agentid.cn"]` 和 `allowedAgents: ["workbuddy", "dsh"]`。没有恢复其他 Agent 的旧 AID，WorkBuddy 保留当前 `209530905.agentid.cn`，DSH 保留 `dshfor246.agentid.cn`。

核对个人助理、Claude CLI、AUN、WorkBuddy、DSH 均为 `ready`，个人助理 `modelConfigured: true`；`mab` 任务为运行状态，只有一个测试核心进程 PID `4752`。通过原测试话题发送普通聊天，请求 `m-1a675dfca5524bf8b1699061be0126b1` 收到实际入站回复 `m-436e24abc7a04804ba55077685d65f89`，正文为 `PA_RESTORE_OK_20261028`，约 27 秒。

本轮没有重复调用 WorkBuddy、DSH，留给用户手工测试；没有修改源码或发布 npm。其他发送方不在当前个人助理访问白名单中。

## 2026-10-28 接受所有 AUN Peer

按用户“白名单接受所有”的要求，新增明确的 `allowedPeers: ["*"]` 语义并部署到 `.246`。空数组仍拒绝所有来源；普通 AID 仍按精确值匹配。通配符仅用于来源授权，核心签发管理上下文和每次工具调用均检查当前配置；AUN 可信通道检查、请求生命周期与会话隔离保持原规则，`allowedAgents` 不支持通配符，仍为 `workbuddy`、`dsh`。开放来源意味着任意 AUN Peer 均可使用个人助理管理能力，包括既有的显式身份管理命令；会话读取仍需其对应的会话授权。

变更同步到个人助理激活校验、两份配置 Schema 和 README。回归测试先确认 `*` 未实现时任意新 Peer 只能得到 `untrusted`，实现后覆盖任意 Peer 调用、目标 Agent 白名单拒绝、伪造通道拒绝、移除通配后撤权，以及 HTTP relay 不继承管理身份。`npm test` 为 618 项，614 通过、4 跳过、0 失败。

本次仅部署核心 `plugin-manager.js`、个人助理入口和 Schema；部署包 SHA-256 为 `64144d22d1388ce52fe2708865722d47dfa7dde7b030a081cf0da0bf7ba9a8ee`，上传与逐文件部署均校验一致。远端原文件、配置和计划任务备份为 `backup\before-wildcard-20261028-145715`。更新前 Claude 无活动请求，更新后恢复同一测试计划任务；只有一个测试核心进程 PID `12828`，个人助理、Claude CLI、AUN、WorkBuddy、DSH 均为 `ready`。

真实 AUN 请求 `m-2e2b221a273449c6b50bbc242a68b286` 从 `devproj.agentid.cn` 发到 `pa246.agentid.cn`，收到入站回复 `m-5aa0a3fe1b45454ab6fd52a8fc21d755`，正文为 `PA_ALL_PEERS_OK_20261028`，约 9 秒；此时配置只含通配符，没有列出该发送方。未在真机逐个测试其他 Peer，也未重新调用 WorkBuddy、DSH。没有发布 npm。
