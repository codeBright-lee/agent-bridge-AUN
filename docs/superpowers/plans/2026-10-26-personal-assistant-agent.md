# 个人助理管理 Agent 实现记录

## 目标与边界

新增 `personal-assistant` 管理 Agent 插件，通过专用 AUN AID 接收请求，报告 Agent 能力和 AID、调用白名单中的 Agent、显式管理 AID，并复用现有会话命令和今日小结。AUN 继续承担通道、身份和回复职责；个人助理不另建中继 HTTP 入口，OpenAI relay 继续使用核心已有 API。

实现位于独立 worktree `.worktrees/personal-assistant-design`，核心版本为 `1.0.37`，插件版本为 `1.0.0`。实现依赖 Node.js 22.16+ 和现有依赖，没有新增 npm 依赖。

## 实现内容

- 核心只在可信 AUN ingress 请求中签发请求级管理能力，能力绑定当前插件实例、Peer 白名单和请求生命周期。普通 Agent 委托及 OpenAI relay 不能取得该能力；异步调用前后会重新检查授权状态。
- Agent 清单包含能力、状态和 AID；`allowedAgents` 只允许白名单目标被调用。Agent 调用是隔离的单轮请求，不传递管理上下文，且结果剔除附件数据。
- AUN 管理复用既有身份创建和 ControlServer 绑定路径。创建与绑定只由精确单行命令触发；跨 Agent AID 转移一律拒绝，`--replace` 只替换目标 Agent 自己的旧关联。可能已创建但后续失败时，提示查询状态且不要重复创建。
- `/sessions today --summary` 及个人助理工具复用 SessionManagement 的只读总结器和 grants 授权。今日小结只纳入已归档且有权读取的记录；归档默认关闭，原生插件历史因时间无法核验而不纳入。
- 新增受限的 OpenAI 兼容模型工具循环、响应和调用上限、超时取消、禁止重定向以及脱敏错误；个人助理只支持文本输入。
- 新增 `agent-bridge-personal-assistant` 独立包及构建/发布清单。同步三个既有插件包的 plugin manifest 版本，使包版本校验一致。

## 关键文件

| 文件 | 用途 |
| --- | --- |
| `src-ts/plugin.ts`、`src-ts/agent.ts`、`src-ts/plugin-manager.ts` | 请求级管理契约及可信能力签发/检查 |
| `src-ts/channel-sessions.ts`、`src-ts/session-management.ts` | 逻辑会话 ID 和今日归档总结 |
| `src-ts/plugins/aun/index.ts` | AUN 身份管理委托与安全绑定 |
| `src-ts/plugins/personal-assistant/` | Agent 插件、固定工具及模型客户端 |
| `plugins/personal-assistant/`、`packages/personal-assistant/` | 插件源配置、独立分发包和中文说明 |
| `tests-ts/platform-integration.test.ts` | 从 ControlServer 绑定/解绑到可信 AUN ingress、模型工具调用及 relay 隔离的闭环测试 |

## 验证

实际命令及结果记录见 [`docs/verification/2026-10-26-personal-assistant.md`](../../verification/2026-10-26-personal-assistant.md)。验证均使用本地假模型/AUN 服务；未连接真实 AUN Gateway，未发布 npm 包，也未修改生产配置。

## 已知限制

- 今日小结只读取已归档记录，未归档会话和原生插件历史不在范围内。
- 必须先用现有 AUN CLI/管理页创建并绑定个人助理专用 AID；未完成初始绑定前，插件无法接收自己的管理命令。
- `allowedPeers` 和 `allowedAgents` 默认为空，管理员需在本机配置中显式设置；跨会话读取继续受 `grants` / `nativeGrants` 管理。
