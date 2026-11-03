# 原生历史会话切换实施计划

> **执行方式：** 在当前会话内逐项实施；每个任务先补回归测试，再改实现。

**目标：** 支持通用命令 `/session switch <number>`，从最近一次原生会话列表切换到可恢复的历史任务，并回显最近 5 条可见完成消息。

**架构：** 原生历史 provider 可选声明激活能力；`SessionManagement` 按调用来源和最近列表快照解析序号；插件完成真实恢复后，`ChannelSessions` 创建新的逻辑会话并原子切为活动项。WorkBuddy 通过 CDP 枚举已渲染任务、核验选中状态并保存新的逻辑会话绑定。

**技术栈：** TypeScript、Node.js `node:test`、Chrome DevTools Protocol。

---

## 文件范围

- `src-ts/session-history.ts`：定义可选的原生会话激活能力及结果类型。
- `src-ts/session-management.ts`：保存带序号的原生列表快照，校验 `/session switch <number>` 并调用 provider。
- `src-ts/channel-sessions.ts`：在目标任务激活成功后为该通道创建新的逻辑会话并更新活动指针。
- `src-ts/plugin-manager.ts`：在可信 AUN/飞书通道路由单行切换命令，并协调 provider 激活与通道绑定更新。
- `src-ts/plugins/workbuddy/cdp-client.ts`：读取已渲染任务列表及标题；复用安全检查激活任务并确认当前任务 ID。
- `src-ts/plugins/workbuddy/session-history.ts`、`index.ts`：列出可恢复任务、激活指定任务、读取激活任务可见历史，并持久化新的逻辑绑定。
- `tests-ts/native-session-management.test.ts`、`tests-ts/channel-sessions.test.ts`、`tests-ts/workbuddy-history.test.ts`、`tests-ts/workbuddy-plugin.test.ts`、`tests-ts/plugin-manager.test.ts`：覆盖编号、路由、能力边界、恢复验证与真实消息续聊。

## 任务 1：添加可选恢复协议并实现 WorkBuddy 历史任务枚举

**文件：** `src-ts/session-history.ts`、`src-ts/plugins/workbuddy/cdp-client.ts`、`src-ts/plugins/workbuddy/session-history.ts`、`src-ts/plugins/workbuddy/index.ts`、`tests-ts/workbuddy-history.test.ts`、`tests-ts/workbuddy-plugin.test.ts`

- [x] **步骤 1：先写 provider 合约测试**

在 `tests-ts/workbuddy-history.test.ts` 增加一个测试：fake CDP 返回两个不同 ID、标题和更新时间的可见会话；断言 `listSessions({ limit: 50 })` 按更新时间列出两个会话、ID 不重复，并保持 `complete: false` 和 DOM 可见范围说明。再增加繁忙、空 ID、重复 ID 的拒绝断言。

- [x] **步骤 2：运行测试确认失败**

运行：`npm run build`

预期：TypeScript 尚未提供会话列表接口，测试或类型检查失败。

- [x] **步骤 3：增加最小协议与 CDP 列表读取**

给 `WorkbuddyClient` 增加可选 `listConversations()`。CDP 实现仅读取 `[data-conversation-id]` 条目，提取 ID、可见标题和可解析更新时间；过滤空 ID 并按 ID 去重。`WorkbuddySessionHistoryProvider.listSessions` 对不支持的客户端返回明确 unsupported，保留不完整目录说明。

- [x] **步骤 4：运行 WorkBuddy 历史专项测试**

运行：`npm run build`

预期：测试输出由失败转为通过，既有当前会话历史测试保持通过。

## 任务 2：实现通用编号切换和通道活动绑定更新

**文件：** `src-ts/session-history.ts`、`src-ts/session-management.ts`、`src-ts/channel-sessions.ts`、`src-ts/plugin-manager.ts`、`tests-ts/native-session-management.test.ts`、`tests-ts/channel-sessions.test.ts`、`tests-ts/plugin-manager.test.ts`

- [x] **步骤 1：补失败测试覆盖能力和编号**

给假 `SessionHistoryProvider` 增加可选激活实现。测试先调用 `/sessions native-list demo`，再切换 `/session switch 1`；断言 provider 收到正确的 native ID 和新的桥接 session ID。另测未列举、过期、越界、不同来源、插件无激活能力、繁忙时均不切换。

- [x] **步骤 2：补失败测试覆盖后续路由**

给 `tests-ts/channel-sessions.test.ts` 增加测试：切换历史会话后，新活动条目有新的逻辑 ID 和目标后端 ID；下一条普通消息使用目标 ID，原逻辑会话仍保留在目录中。

- [x] **步骤 3：实现激活类型、快照编号解析及通道切换**

新增可选 `activateSession({ sessionId, bindingId })`；只有激活能力存在的 provider 才能切换。`SessionManagement` 将纯数字解析为调用来源最近一次 native-list 快照的 1-based 序号，并验证 provider 实例、scope、权限和有效期。`ChannelSessions` 以原子文件写入创建新逻辑会话并更新活动指针。

- [x] **步骤 4：接入通道命令路由**

在 `PluginManager` 只为可信 AUN/飞书单行消息拦截 `/session switch <正整数>`；调用 provider 激活并核验后再更新 `ChannelSessions`。失败不发送成功回执，其他未知 `/session` 命令继续明确返回不支持。

- [x] **步骤 5：运行命令和通道专项测试**

运行：`npm run build`

预期：会话管理、通道会话及插件管理器测试通过；旧的 `/sessions` 只读管理行为不变。

## 任务 3：接入 WorkBuddy 安全激活和切换回执

**文件：** `src-ts/plugins/workbuddy/session-history.ts`、`src-ts/plugins/workbuddy/index.ts`、`src-ts/plugins/workbuddy/cdp-client.ts`、`tests-ts/workbuddy-history.test.ts`、`tests-ts/workbuddy-plugin.test.ts`

- [x] **步骤 1：先写安全激活测试**

验证 WorkBuddy provider 只允许激活最近列表内的 ID；草稿、待确认操作、生成中、插件忙、切换后 CDP 仍选中旧 ID 时拒绝，且不清空编辑器。成功时以新 binding ID 持久化目标桌面 ID。

- [x] **步骤 2：先写切换回执测试**

模拟目标会话包含 7 条已加载完成消息；切换后断言回复包含“切换成功”、最后 5 条内容和“不完整/可见内容”说明，不包含更早的两条消息。

- [x] **步骤 3：实现 WorkBuddy provider 激活与绑定**

激活能力走 WorkBuddy 现有队列，调用 `activateConversation(targetId, true)`，复核 `conversationId()` 与目标 ID 一致后，将新的桥接 binding ID 加入已知会话和绑定记录并持久化。provider 的目标历史读取只在激活后进行，最多返回 5 条已加载完成消息。

- [x] **步骤 4：运行 WorkBuddy 专项测试**

运行：`npm run build`

预期：WorkBuddy 历史与插件测试全部通过；原 `/new` 草稿保护、等待回复和恢复测试不回归。

## 任务 4：完整验证和 `.246` 真机闭环

**文件：** 仅在验证发现问题时修改以上代码或测试文件。

- [x] **步骤 1：运行完整测试和补丁检查**

运行：`npm test`、`git diff --check`

预期：完整测试通过，补丁检查没有空白错误。

- [ ] **步骤 2：在 `.246` 确认真实列表范围**

以只读方式检查 WorkBuddy 当前页面可见任务的数量、ID 和标题；不点击、不发送消息、不改写草稿。

- [ ] **步骤 3：部署测试构建后验证真实切换**

只有在编辑器无草稿、无待确认操作、无生成任务时，先执行原生列表，再用测试编号切换到已知安全历史任务。核对成功提示、最近 5 条可见内容、通道活动映射和下一条测试消息继续目标任务；不得重复发送超时任务。

- [ ] **步骤 4：保留验收证据**

记录 `.246` 实际运行版本、切换前后任务 ID、回执内容校验和后续续聊结果；不记录认证令牌、私钥或真实敏感正文。

## 本地验证与真机阻塞（2026-11-02）

- `npm test`：975 项，971 通过、4 项跳过、0 失败；包含 `npm run build:packages`。
- `git diff --check`：通过。
- `.246` SSH 只读查询曾返回远端进程列表；后续 SSH 查询与 CDP 端口转发均被拒绝，错误为 `Permission denied (publickey,password,keyboard-interactive)`。未读取当前 WorkBuddy 编辑框、草稿、生成或待确认状态，因此未尝试切换、部署或重载。
- 真机列表、切换、回显、通道绑定续聊闭环尚未验证；没有发布或部署。
