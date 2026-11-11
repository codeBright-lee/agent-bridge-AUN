# 桌面 Agent Ability 移植实施计划

> **执行要求：**使用 `subagent-driven-development` 按任务实施；主 Agent 负责共享层、集成验证和提交，插件按不重叠目录并行。

**目标：** 将 DSH 已验证的 `agent/task/recent`、`read`、`switch`、`new` 和可续聊 `run` 契约移植到具备真实会话接口的桌面插件，并为不具备安全底层接口的插件返回明确能力边界。

**架构：** 抽取与宿主无关的任务能力装配器，统一参数校验、Provider/Peer 隔离、选择状态、取消和结果契约；各插件只提供列表、读取、激活、新建和执行适配器。WorkBuddy、ChatGPT、千问接入原生会话；ZCode 复用 WorkBuddy 委托；豆包通过原生历史 ID 选择后续任务，不冒充桌面视觉切换；Hermes 通过 Gateway 的持久 ID 和 live runtime 映射接入。

**技术栈：** TypeScript、现有 `PluginAbility`/`SessionHistoryProvider`、插件 CDP 客户端、Node 内置 `crypto`。

---

### 任务 1: 抽取通用任务能力装配器

**文件：**
- 新增： `src-ts/plugins/agent-task-abilities.ts`
- 测试： `tests-ts/agent-task-abilities.test.ts`
- 修改： `scripts/build-packages.mjs`

- [x] 以 DSH 现有契约为基线抽取通用工厂，适配器提供 `execute`、`scope`、`recent`、`read`、`select` 和 `run`；工厂提供 `reset`，保留文字/分页/游标上限、取消检查、`[providerAid, callerAid]` 隔离和 `sessionId` 结果。
- [x] 为工厂增加参数、调用、重载清理和目标消失保护测试。
- [x] 将共享模块复制到所有引用它的独立包并运行专项测试。

### 任务 2: WorkBuddy 能力移植

**文件：**
- 修改： `src-ts/plugins/workbuddy/index.ts`
- 修改： `src-ts/plugins/workbuddy/cdp-client.ts`、`session-history.ts`
- 测试： `tests-ts/workbuddy-task-abilities.test.ts`、`workbuddy-history.test.ts`

- [x] 使用现有 CDP `listConversations`、`readHistorySnapshot`、`activateConversation`、`createTask` 和 `complete` 接入工厂。
- [x] 验证 recent/read/switch/new 注册、Peer 隔离、切换后 run 续聊和重载清理。

### 任务 3: ChatGPT 能力移植

**文件：**
- 修改： `src-ts/plugins/chatgpt/index.ts`
- 修改： `src-ts/plugins/chatgpt/cdp-client.ts`
- 测试： `tests-ts/chatgpt-task-abilities.test.ts`

- [x] 复用 ChatGPT 原生列表、正文、激活、新建接口，保留 `[host,id]` 会话身份。
- [x] 验证四项管理能力、跨 host 不串会话以及切换后 run 续聊。

### 任务 4: 千问办公能力移植

**文件：**
- 修改： `src-ts/plugins/qwenwork/index.ts`
- 修改： `src-ts/plugins/qwenwork/cdp-client.ts`
- 测试： `tests-ts/qwenwork-task-abilities.test.ts`

- [x] 接入原生 CDP 的 list/read/activate/create；relay/CLI 模式的桌面管理能力返回明确 unsupported。
- [x] 验证能力注册、Peer 隔离和 run 续聊。

### 任务 5: 豆包、ZCode 和 Hermes 能力适配

**文件：**
- 修改： `src-ts/plugins/doubao/index.ts`
- 修改： `src-ts/plugins/zcode/index.ts`
- 修改： `src-ts/plugins/doubao/cdp-client.ts`
- 测试： `tests-ts/doubao-task-abilities.test.ts`
- 修改： `src-ts/plugins/zcode/cdp-client.ts`
- 测试： `tests-ts/zcode-task-abilities.test.ts`、`zcode-cdp.test.ts`
- 修改： `src-ts/plugins/hermes/index.ts`
- 修改： `src-ts/plugins/hermes/client.ts`
- 修改： `src-ts/plugins/hermes/gateway-client.py`
- 测试： `tests-ts/hermes-task-abilities.test.ts`

- [x] 豆包接入原生历史查询和已存在任务选择；switch 仅选择后续 run 的原生 conversationId，不点击或声称切换桌面；发送前重新验证存在，返回 ID 必须一致。
- [x] Hermes 复用 Gateway 原生 list/history/create/resume，持久 ID 对外，read 只读取现存 live runtime，不为只读恢复会话。
- [x] ZCode 透传 WorkBuddy 委托的任务能力，确保激活后再读取 delegate，避免静态初始化空引用。

### 任务 6: 能力矩阵、打包和文档

**文件：**
- 修改： `tests-ts/agent-ability.test.ts`
- 修改： `tests-ts/bundled-package.test.ts`
- 修改： `docs/desktop-agent-ability.md`
- 修改： `README.md`

- [x] 将测试中的 DSH 前缀判断改为显式插件支持矩阵，覆盖能力顺序和基础 run 兼容字段。
- [x] 验证独立包包含共享模块，避免源码通过但打包后缺文件。
- [x] 记录各插件支持的能力及明确限制，不把 CLI 的 unsupported 或豆包的逻辑选择说成桌面视觉切换。

### 任务 7: 集成验证与提交

- [x] 运行相关专项测试、完整 `npm test`、`npm run build:packages` 和 `git diff --check`。最终完整测试 1704 项，1697 通过、7 项 Windows 条件跳过、0 失败；打包预检通过。
- [x] 提交中文说明：`移植桌面 Agent 任务管理 Ability`（`845865b`）；真机 Slate 原生输入修复另见 `90afc9d`。
- [x] 提交后在 `.246` 隔离加载候选：WorkBuddy、Hermes、ZCode 完成 recent → new → run → read → switch/run 及另一 Peer 独立任务闭环；保留结果，不替换线上插件或发布 npm。
- [x] 完成豆包真机兼容调整，最终候选六项通过；兼容千问深层身份链并通过 recent 验证。
- [ ] 完成千问 new/run/read/switch 的真机闭环。最终候选新建任务时客户端恢复非空草稿，状态校验安全拒绝且未发送消息。
- [ ] ChatGPT 插件包已构建并加载验证；`.246` 没有可用 ChatGPT 客户端，未做真机闭环。
- [x] 将最终本地测试、提交和 `.246` 各源码版本的验收范围追加到[验收记录](../../verification/2026-11-10-desktop-agent-ability-port.md)。

