# 个人助理通用模型来源实施计划

> **执行说明：** 按复选步骤逐项完成；每个行为先写测试并确认失败，再实现最小改动。

**目标：** 让个人助理从 ABWeb 选择已安装的桌面 Agent 作为模型来源，并保留现有 Claude CLI 与 OpenAI 兼容配置。

**架构：** 在现有插件接口上增加可选的模型来源入口，由 PluginManager 按稳定插件 ID 路由；桌面插件将模型请求送入各自现有串行队列和会话处理，不传递 AUN 回调或管理权限。个人助理继续使用现有模型工具循环和白名单校验，ABWeb 从 daemon 动态获取可用来源。

**技术栈：** TypeScript、Node.js 内置测试、现有 ABWeb 原生表单与控制 API。

---

## 改动范围

| 文件 | 责任 |
| --- | --- |
| `src-ts/agent.ts` | 提供可复用的取消等待函数，取消调用方等待但不释放仍运行的桌面队列 |
| `src-ts/plugin.ts` | 声明模型来源请求、响应和可选插件入口；向个人助理提供受控调用回调 |
| `src-ts/plugin-manager.ts` | 动态列出模型来源并按 ID 调用已就绪插件 |
| `src-ts/control-server.ts` | 增加受现有认证保护的只读 `/api/model-providers` |
| 五个桌面插件的 `index.ts` 与 `plugin.json` | 明确声明模型来源并复用各自现有会话、队列和消息处理 |
| `src-ts/dsh-agent.ts` | 传播取消信号并终止本次 DSH 子进程 |
| `src-ts/plugins/personal-assistant/index.ts`、`model-client.ts` | 接入插件来源，保持现有工具循环与结果校验 |
| `plugins/personal-assistant/config.schema.json`、`packages/personal-assistant/config.schema.json` | 接受插件来源 ID，并允许本地 HTTP 服务不配置密钥 |
| `src-ts/plugins/abweb/public/index.html`、`app.ts`、`style.css` | 为个人助理提供配置入口，动态显示桌面来源与状态 |
| `tests-ts/plugin-manager.test.ts`、`control-server.test.ts`、`agent.test.ts`、各插件测试、`personal-assistant.test.ts`、`abweb-plugin.test.ts` | 覆盖路由、权限边界、取消、配置和界面请求 |

不新增 `pa` 目录、第二份个人助理实现或桌面自动化依赖。五个桌面来源、现有 Claude CLI、Codex CLI 和 HTTP 来源都按设计支持；复用现有会话、CDP 和 CLI 入口，不把管理能力传给来源插件。

## 任务一：插件模型来源调用契约

**文件：** `src-ts/plugin.ts`、`src-ts/plugin-manager.ts`、`src-ts/control-server.ts`、`tests-ts/plugin-manager.test.ts`、`tests-ts/control-server.test.ts`

- [x] 测试声明模型来源能力的插件可被列出，未声明能力的普通聊天插件不会出现。
- [x] 测试停止、失败和缺少模型入口的插件会带状态与具体原因返回，且调用时被拒绝。
- [x] 测试调用请求只有文本、来源会话 ID、超时和取消信号，不带 `management`、`onMessage` 或附件。
- [x] 测试 `/api/model-providers` 返回插件 ID、显示名、状态、可用标记和原因，不返回配置或凭据。
- [x] 增加可选 `modelProvider.complete` 接口及 PluginManager 的发现/调用方法；只调用处于 `ready` 状态且明确声明能力的插件。
- [x] 增加只读控制路由，并复用现有配对与登录认证。
- [x] 运行构建及插件管理器、控制服务测试（包含在全量测试中）。

## 任务二：个人助理选择插件来源

**文件：** `src-ts/plugins/personal-assistant/index.ts`、`src-ts/plugins/personal-assistant/model-client.ts`、两个个人助理 `config.schema.json`、`tests-ts/personal-assistant.test.ts`

- [x] 测试 `modelProvider: "plugin"` 按 `modelPlugin` 调用插件模型入口，普通 AUN 回复仍由个人助理生成。
- [x] 测试来源 ID 未安装、未声明能力或未就绪时返回含插件名和状态的明确错误，不回退到 OpenAI 或普通 Agent 调用。
- [x] 测试模型调用不会收到管理对象、AUN `onMessage`、附件或桌面任务回调。
- [x] 测试 OpenAI 兼容本地服务可省略 `apiKey`；远程 HTTP 配置仍需合法地址和模型名。
- [x] 让 PersonalAssistantModelClient 使用现有的六轮/八次工具循环，新增一个插件 completion 回调，不改 `executeTool` 和白名单逻辑。
- [x] 以个人助理逻辑会话和来源插件 ID 生成稳定、不可直接反推 Peer 的模型会话键；把每轮模型提示转成 JSON 文本交给来源插件，复用现有响应大小、工具名、参数与调用次数校验。
- [x] 保留 `claude-cli` 旧配置、`modelInputGuard` 保护和 `openai` 旧配置。
- [x] 更新两份配置 Schema 并运行个人助理测试。

## 任务三：来源插件适配与取消

**文件：** `src-ts/plugins/workbuddy/index.ts`、`qwenwork/index.ts`、`doubao/index.ts`、`dsh/index.ts`、`chatgpt/index.ts`、`src-ts/dsh-agent.ts`、对应 `plugin.json` 和插件测试。

- [x] 逐个为五个插件增加显式模型来源能力；模拟测试覆盖模型调用、队列与独立 `sessionId`。
- [x] 模型来源只传任务文本、隔离会话 ID、超时和 `AbortSignal`，不传 `onMessage`、附件或管理能力。
- [x] 豆包将 `AgentRequest.signal` 传给现有 CDP `complete`；取消后不保存失败的会话绑定。
- [x] 千问办公将 `AgentRequest.signal` 传给现有 CDP `complete`；取消不触发自动重启或新的桌面启动。
- [x] DSH 将 `AgentRequest.signal` 监听到当前子进程；取消时只结束该次 `DshAgent.send` 启动的进程，并清理本次临时目录。
- [x] WorkBuddy 与 ChatGPT 在现有串行队列外响应取消；底层 CDP 生成未结束前仍持有队列并丢弃迟到结果，不重启桌面。
- [x] Claude CLI 继续使用现有 JSON Schema、禁用工具和取消模式；Codex CLI 使用一次性只读 JSON 调用，不恢复用户任务会话。
- [ ] 对每个插件测试正常文本返回、会话隔离、队列串行、信号传播、繁忙/未就绪错误，以及不调用 `onMessage`。
- [x] 运行五个桌面插件测试、`local-cli.test.js` 和 `dsh-agent.test.js`（包含在全量测试中）。

桌面客户端自身的原生工具权限目前无法统一关闭；当前实现沿用客户端已有权限，Bridge 管理工具仍受个人助理白名单控制。此限制与设计中的严格禁用要求不同，真机隔离验收尚未完成。

## 任务四：ABWeb 配置表单

**文件：** `src-ts/plugins/abweb/public/index.html`、`app.ts`、`style.css`、`tests-ts/abweb-plugin.test.ts`

- [x] 测试 Agent 表格为 `personal-assistant` 显示配置入口；其他未配置型桌面 Agent 不增加无关设置入口。
- [x] 测试打开配置时读取现有脱敏配置和 `/api/model-providers`，桌面来源按 daemon 返回值生成。
- [x] 测试未就绪来源仍显示并禁用选择，标明服务端原因；当前保存的不可用来源不被自动替换。
- [x] 测试保存只提交改动字段，不回写脱敏密钥占位、不清空隐藏的个人助理配置或 AID 关联。
- [x] 增加紧凑的配置对话框：来源选择、本地/远程 OpenAI 兼容设置、Peer 白名单、Agent 白名单和超时；桌面插件项不要求用户填写 API Key。
- [x] 保存时复用 `/api/plugins/personal-assistant/config`，显示成功或服务端原始错误并刷新插件状态。
- [x] 构建 ABWeb 资源并运行界面测试。

## 任务五：全量验证与提交

**文件：** 本计划涉及的核心、插件、ABWeb 与测试文件。

- [x] 运行 `npm test`，确认包构建及全量测试通过。
- [x] 运行 `git diff --check` 并复核修改只涉及计划范围。
- [x] 核对个人助理未新增目录，五个桌面插件均显式声明模型来源；确认错误状态不会回退到普通 `handle()` 或桌面重启。
- [x] 当前环境无法访问的 Windows 桌面真实模型来源测试标记为未验证，不以插件 `ready` 代替真实 AUN 回包。
- [x] 中文提交代码和测试；不发布 npm，不操作远程主机。

## 补充任务：按已批准设计补齐分发、CLI 和错误反馈

**改动范围：** 原 `personal-assistant` 包目录、npm 包发现与安装流程、共享 `local-cli`、个人助理模型调用和 ABWeb；不新增 `pa` 目录。

- [x] 在目录、安装与打包测试中覆盖 `agent-bridge-pa → personal-assistant`，缺省 ID 保留包名后缀规则；更新真实 npm 包名、显式 ID 与兼容说明。
- [x] 复用现有下载、升级、回滚、发布者信任和版本查询流程；不同来源的同一 ID 不静默覆盖。ABWeb 用目录返回的 ID 匹配安装状态。
- [x] 核对并补齐 Codex CLI 的一次性模型请求；复用现有结构化执行、取消和用户默认模型，不恢复或保存普通聊天会话。
- [x] 补测桌面来源与普通任务队列、取消及用户会话保护；真实桌面隔离仍需验收。
- [x] 模型错误区分模型调用、结构化校验及管理工具阶段；复用既有错误码与脱敏规则记录请求 ID、来源、会话摘要和耗时，不记录提示或正文。
- [x] ABWeb 保存配置只提交改动，保留空白密钥及隐藏配置；明确显示服务端错误和重启要求。
- [x] 更新中文使用文档，完成全量测试和差异检查后中文提交，合并 `main` 后再验证。

本轮不发布 npm、不远程部署。Windows 桌面真实 AUN 往返与 npm 搜索发现需留作后续真机/发布验收；不得将本地模拟测试作为该项完成证据。

当前实现提交为 `b0665b9`；按用户要求已将功能分支快进合并到 `main`，工作目录为 `/home/lihui/dev-lih/agent_bridge`。合并后在主工作目录重新执行全量测试，结果记录在[实施验证记录](../../verification/2026-10-28-personal-assistant-model-providers.md)。
