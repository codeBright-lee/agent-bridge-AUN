# pa246 调用远端 DSH 失败的诊断

日期：2026-11-06。工作目录：`.worktrees/personal-assistant-extensions`；分支：`feat/personal-assistant-extensions`。本记录仅诊断，不表示远端派活已修复或验收通过。

## 分支同步

已将 `main` 的 `6ff6eb4` 合入当前分支，合并提交为 `24db7ae`，没有冲突。诊断期间再次执行 `git fetch origin main`，确认远端主线仍为 `6ff6eb4`；`git merge-base --is-ancestor origin/main HEAD` 通过。没有合回 `main`。

## 结论

`coordination_dispatch` 当前只允许向本机已就绪 Agent 的绑定 AID 发送任务，不支持任意远端 Peer AID。`.246` 的本机 DSH 绑定是 `dshfor246.agentid.cn → dsh`，没有 `dsh-linux.agentid.cn`。

因此，用户从 `lihui7.agentid.cn` 直聊远端 DSH 成功，与 pa246 的派活失败可以同时发生。直聊走 AUN 私聊入口，派活先经过 PA 对本机 Agent 和 AID 的匹配检查。截图中“把远端身份创建或绑定到本机”的建议不能解决跨机器派活需求，可能改变身份路由。

## 真机证据

通过现有 SSH 密钥登录 `molian@192.168.31.246`，`hostname` 返回 `DESKTOP-HANKUMD`。控制服务 `127.0.0.1:26107` 健康状态为 `ok`，核心进程 PID 为 `12060`。

| 检查项 | 实际结果 |
| --- | --- |
| PA | `1.0.11`，`ready` |
| 模型来源 | `claude-cli`，对应插件 `1.0.3`，`ready` |
| AUN | `1.0.47-test.20261106`，`ready` |
| `.246` 本机 DSH | `1.0.27`，`ready`，绑定 `dshfor246.agentid.cn` |
| PA 自身身份 | `aid`、`selfAid` 均为 `pa246.agentid.cn` |
| PA 访问与 Agent 名单 | `allowedPeers: []`、`allowedAgents: []`；当前语义为不限制来源、允许本机普通 Agent |
| `dsh-linux.agentid.cn` | 不在 `.246` 当前 AUN 绑定列表中 |

读取 `.246` 当前安装的 PA 编译文件，确认其 `coordination_dispatch` 与分支源码的本机绑定检查相同。不是仅凭版本号推断行为。

只筛选 `personal-assistant/model-sessions.json` 中与目标有关的工具记录，找到两次实际失败调用：

```json
{
  "agentId": "dsh",
  "aid": "dsh-linux.agentid.cn",
  "task": "请只读汇报，不要修改任何内容：1) 最近有哪些任务（列出任务名称、状态和时间）；2) 当前默认的任务空间（workspace）是什么，请给出路径或名称。"
}
```

两次返回均为 `{"error":"管理操作未能完成，请检查权限和目标状态"}`。本地 `aun/peer-requests.json` 中，`selfAid=pa246.agentid.cn` 且 `peerAid=dsh-linux.agentid.cn` 的请求数量为 **0**，与工具在发送前拒绝的路径一致。

## 代码路径

1. `src-ts/plugin-manager.ts` 的 `createRequestManagement().listAgents()` 只从本机 AUN 健康状态中的 `bindings` 生成各插件的 `aids`。
2. `src-ts/plugins/personal-assistant/tools.ts` 的 `coordination_dispatch` 同时要求 `id === agentId`、`callable === true`、`aids.includes(aid)`。本次目标在这里无法匹配，抛出“目标 Agent/AID 当前不可派活”，尚未进入 AUN 发送。
3. `src-ts/plugins/personal-assistant/model-client.ts` 的 `safeToolError()` 将这条具体错误替换为统一提示，导致模型和用户无法从回复直接看到实际限制。

所以，重新登录 Claude CLI、延长模型超时或将 Agent 名单改为通配符，都不会解除本次本机绑定匹配限制。`abilityProviders` 是另一条 Ability 发现和调用入口的白名单，也不会改变 `coordination_dispatch` 的行为。

## 后续修复边界

需要让远端派活按明确授权的目标 AID 发送，复用现有原生 AUN 消息端口和本地请求账本；远端身份不应要求持有本机私钥或绑定到本机插件。同时应向模型返回可识别的拒绝原因，避免再建议错误的本机身份绑定操作。

本次没有扩展该授权契约，没有修改业务代码、身份、白名单、模型或远端文件，没有重启服务，也没有发起新的任务消息。没有重新验收 `.239` 的接收权限或声称 `pa246 → dsh-linux` 已打通。

## 验证

- `npm run build` 通过。
- 原生消息、协调派活、扩展工具与消息端口五份专项测试共 22 项，通过 22 项，失败 0 项。
- 完整 `npm test` 通过，包含 `npm run build:packages`：1432 项，1426 项通过，6 项跳过，0 项失败。
- 6 个跳过项均为当前 Linux 环境无法执行的既有 Windows 专项：WorkBuddy 和千问办公进程树保护、端口归属查询降级、自定义 DSH 安装路径、安装向导隔离旧后台、卸载停止顺序。本次只读 SSH 检查不代替这些测试。
- `git diff --check` 通过。
