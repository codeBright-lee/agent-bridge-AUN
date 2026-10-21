# 插件原生会话读取实施计划

> **执行要求：** 按用户确认的设计使用 `subagent-driven-development`；共享契约先落盘，再由四个子 agent 并行修改互不重叠的文件。每项先测试、后实现，完成后做设计与质量审查。

**目标：** 实际增加 ChatGPT、WorkBuddy、千问办公的原生会话 provider，并让已授权的管理会话通过统一命令列举、读取和总结其可验证的内容。

**架构：** provider 只使用已配置应用实例中的只读接口，不切换会话、不发送任务、不读任意路径。原生读取单独绑定管理来源、逻辑会话、插件 ID 和 provider scope 授权；核心复用现有快照、限额和独立总结器。能力受限时返回明确的缺失原因。

**技术栈：** TypeScript、现有 CDP 客户端、PluginManager、SessionManagement、node:test；不加依赖。

## 共享契约与行为

- `src-ts/session-history.ts` 定义 `SessionHistoryProvider`、查询、列表、正文及不支持结果；provider 包含 `scope`、`mode`（`current`、`sidebar`、`unsupported`）及 `limitation`。
- `Plugin.sessionHistory?` 可选；旧插件仍能聊天。scope 由插件固定配置的端点/实例产生，不接受聊天参数指定主机或账号。
- `listSessions({cursor?,limit})` 仅返回受限元数据；`readSession({sessionId,cursor?,limit})` 只接受该 provider 列表里的 ID。结果包含读取时间、完整性和缺失原因；正文角色仅 user/assistant，时间未知时不得伪造历史时间。
- 每页列表最多 50 项、读取最多 100 条；核心最多遍历 20 页、1000 项，检查重复游标和重复 ID；超过 60,000 字符拒绝总结，不静默截断。
- 新增 `/sessions native-list <插件ID>`、`/sessions native-show <短期编号>`；已有 `summary --from` 可明确选中原生编号。编号仍绑定管理来源、逻辑会话、配置版本和五分钟快照。
- 配置新增可选 `nativeGrants`：`[{managerSource,managerSessionId,providers:[{pluginId,scope}]}]`，精确授权，无通配符。旧 `grants` 仅授权 bridge 归档，不可替代原生授权。
- 管理员可通过受既有管理认证保护的 `GET /api/session-history/providers` 查看插件状态、scope、mode 和限制。重载插件或 scope 改变后，旧编号不可读取。
- 不调用 `handle()`、`switchSession()`、输入/点击/新建任务，不改变普通任务队列；共享 CDP 忙或等待用户选择时明确拒绝本次读取，不插队。

## 并行任务

### 任务 1：核心协议、授权及命令调度

**责任文件：** `src-ts/plugin.ts`、`src-ts/plugin-manager.ts`、`src-ts/session-management.ts`、`src-ts/control-server.ts`、对应核心测试；协议 `src-ts/session-history.ts` 由主代理先定义。

- [x] 先用假 provider 写失败测试：无授权时不调用 provider；原生授权与现有归档授权隔离，`/new` 后不继承。
- [x] 实现 provider 发现、本机管理描述接口和严格的 `nativeGrants` 配置校验；旧配置读写兼容。
- [x] 增加原生列表/读取及跨原生/归档总结，校验 provider scope、快照、游标、来源、响应结构与限额；错误和不完整状态明确。
- [x] 覆盖撤权、scope/插件实例变化、重复游标、畸形响应、忙碌/离线和失败不回退普通 Agent。
- [x] `npm run build`；运行 session-management、plugin-manager、control-server 定向测试与 `git diff --check`。

### 任务 2：ChatGPT 受限原生 provider

**责任文件：** `src-ts/plugins/chatgpt/*`、ChatGPT 相关测试、`packages/chatgpt/README.md`。

- [x] 先测试侧栏列表和当前会话读取，其他会话明确不支持；证明没有切换、点击、输入或 `direct()`。
- [x] 复用现有侧栏与活动会话身份，列表注明仅已加载侧栏；读取只采集身份一致的活动会话 DOM。
- [x] 只返回已完成、可识别的 user/assistant 正文；不含推理、工具输出、编辑器草稿或附件字节；虚拟化/未知历史标记不完整。
- [x] provider 与 handle/control 共享串行边界，忙时立即拒绝；断线、身份变化、分页及文本超限有测试。
- [x] 编译并跑 ChatGPT 定向测试和 `git diff --check`，报告实际支持范围。

### 任务 3：WorkBuddy 当前任务 provider

**责任文件：** `src-ts/plugins/workbuddy/*`、WorkBuddy 相关测试、`packages/workbuddy/README.md`。

- [x] 先测试仅当前任务可读取，错误任务 ID、忙碌、等待选择、CLI 模式不读取历史。
- [x] 复用已选 `data-conversation-id` 核验身份，只读采集可识别的完成消息；缺失用户消息或虚拟化明确标记。
- [x] 不枚举无法核验的全部任务，不通过点击历史项获取正文；不调用 `complete/direct/createTask`。
- [x] 共用既有队列，限制分页和正文大小；测试读取前后身份变化以及草稿不进入返回值。
- [x] 编译并跑 WorkBuddy 定向测试和 `git diff --check`，报告实际支持范围。

### 任务 4：千问办公能力探测与安全 provider

**责任文件：** `src-ts/plugins/qwenwork/*`、千问相关测试、`packages/qwenwork/README.md`。

- [x] 先查现有 CDP/tRPC 实现与接口证据，测试当前默认客户端在缺少可核验枚举/读取接口时返回明确不支持。
- [x] 将 provider 能力接入插件；只有现有客户端提供经过验证的只读历史方法时才调用，固定在该插件实例及其队列内。
- [x] 禁止使用配置默认 chatId/subChatId 代替当前页面身份，不猜测 RPC、不点击历史、不调用 send/direct/complete。
- [x] 覆盖 relay 模式、繁忙/恢复中、旧客户端、错误 ID 和可选已验证客户端方法的受限结果。
- [x] 编译并跑千问定向测试和 `git diff --check`，记录已验证与不可用接口的证据。

## 集成、审查与打包

- [x] 每个任务完成后由独立子 agent 做设计符合性审查，再做代码质量审查；发现问题由原实现者修复。
- [x] 核心及三个插件的运行时、bundled/package 清单保持一致；`session-history` 公共运行时若被引用则纳入插件打包，旧包不受影响。
- [x] 更新 `docs/cross-session-reading.md`：实际支持矩阵、授权、命令和不完整边界；不宣称支持全文或全量历史。
- [x] 本地替身验证跨插件原生/归档总结，保证无输入、切换、普通 Agent 路径；`npm test`、打包检查及 `git diff --check` 通过。
- [x] 不发布、不部署、不修改 evolcore 或 aun-core-sdk；无真机证据时明确保留实测限制。

## 分工与范围说明

共享 worktree 为 `.claude/worktrees/aun-no-ec`（`feat/aun-no-ec`），保留上一阶段的未提交改动；子 agent 不提交、不覆盖其他任务文件。用户已明确批准上述受限 provider 设计及并行实现，无需再次请求确认。

## 实施结果与限制

- 核心及 ChatGPT、WorkBuddy、千问办公由四个实现代理并行完成，并由独立代理审查。修复了正文回退采集、等待选择期间续页读取、归档删除后在途消息回写及跨过滤条件分页问题。
- ChatGPT 仅侧栏和当前活动会话；WorkBuddy 仅当前任务；千问办公明确不支持原生历史。未增加未经验证的客户端历史扩展或猜测 RPC。
- 归档续页使用清单输出的 `--snapshot` 编号，独立快照可并存；混合原生与归档两类编号的只读总结已用本地 HTTP 替身验证。
- 单会话删除保守地使当时所有在途请求跳过归档，正常回复及后续请求不受影响；本期仍仅支持单 daemon 使用同一状态目录。
- 未做真机桌面闭环验证，不发布、不部署、不提交。
- 最终验证：`npm test`（包含构建、打包和运行时加载检查）468/468 通过；`git diff --check` 通过。
