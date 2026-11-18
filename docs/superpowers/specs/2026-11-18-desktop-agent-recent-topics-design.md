# 桌面 Agent 最近会话投影到 AUN 话题设计

日期：2026-11-18

## 目标

让 EvolAi/ACP-APP 的 P2P 话题目录展示已绑定桌面 Agent（首批 WorkBuddy、豆包）的最近原生会话，并且用户打开一个话题后发送下一条消息时继续该桌面 Agent 的原生会话。

话题目录使用现有 `menu.options`、`menu.query` 和 `menu.action` 协议。ACP-APP 的 `agentSessionId` 只从服务端响应保存到本地；消息继续通过现有 AUN `thread_id` 路由。bridge 不修改 ACP-APP 或 EvolCore。

Windows 桌面 Agent 自己的“最近”列表由桌面 Agent 的原生 UI 管理，bridge 不拥有该 UI 的写入口。本次 bridge 负责将同一批原生会话投影到 EvolAi 的话题目录，并把从 EvolAi 发出的消息续接到原生会话；WorkBuddy/豆包原生 UI 的列表仍由各自客户端显示。

只读更新 ACP-APP 至 `fd38bd7d252ce4dddaf292c144535976bc6edacd` 后确认：首页“最近”来自客户端本地消息索引，bridge 能填充的是现有话题 Menu；后续真实收发消息才会自然更新本地最近记录。不能仅靠目录响应承诺修改首页最近列表。

## 已有实现和缺口

- `src-ts/plugins/aun/thread-service.ts` 已提供话题存储、完整目录、详情、改名、状态和删除。
- `src-ts/plugins/aun/thread-menu.ts` 已接入 `name=topic` 的 APP Menu 协议。
- `src-ts/session-history.ts` 已统一只读原生历史接口。
- WorkBuddy 已实现原生目录、读取和安全激活；豆包已实现原生目录和读取，并通过 `agent/task/switch`、`agent/task/run` 按服务端会话 ID 续聊。
- `AgentTaskAbilities` 的选择状态按 Provider AID 与调用者 AID 保存，不能直接当作 AUN `threadId` 的持久绑定。
- 当前话题详情固定返回 `agentSessionId: null`，话题目录只包含 bridge 自己登记的 thread，普通 AUN 入站消息统一进入共享 `ChannelSessions`。

## 方案

### 1. 原生会话投影

在 AUN 插件内增加一个桌面会话投影适配层，复用 `PluginContext.listPluginAbilities` 和 `PluginContext.callPluginAbility`：

1. 以当前 AUN 身份的绑定 Agent 插件为目标，确认目标仍声明 `agent/task/recent`、`agent/task/switch` 和 `agent/task/run`。
2. 在 `menu.options(topic)` 刷新时调用 `agent/task/recent`，请求上限为现有桌面能力允许的最大值；只接受结构合法、`id` 非空且不重复的会话项。
3. 对每条原生会话在 AUN `ThreadRecord` 中保存稳定映射：`threadId`（APP 使用的 opaque 话题 ID）、目标 `agentPlugin`、真实原生 `agentSessionId`、标题和最近更新时间。原生 ID 不作为 `threadId`，也不作为 AUN 逻辑 `sessionId`。
4. 已有映射按原生 ID 更新标题和活跃时间；新会话分配 `thread-*` 话题 ID。目录按最近活跃时间降序返回，保留现有 `archived`、`topicStatus`、标签过滤语义。
5. 目录项增加 `agentSessionId`，详情查询同样返回该字段；没有可证明的原生 ID 时继续返回 `null`。

目录读取是只读操作，不创建桌面任务、不激活页面、不读取正文。WorkBuddy 当前可见目录和豆包历史目录返回的完整性/限制说明只写入日志，不伪造完整历史。

### 2. 话题消息续聊

收到带 `thread_id` 的普通 AUN 私聊消息后，先按现有话题准入、Owner/Peer 校验和运行代次校验定位记录：

- 普通 bridge 话题继续使用现有 `ingress.publish` 路径，行为不变。
- 原生投影话题要求记录中的 `agentPlugin` 等于当前绑定插件，且 `agentSessionId` 非空。AUN 先调用 `agent/task/switch` 校验并选择精确原生 ID，再调用 `agent/task/run` 执行本轮文本。
- 每次调用都重新传入该话题绑定的原生 ID，不能依赖其它话题或其它 Peer 的内存选择；调用结果必须回显同一个原生 ID，否则丢弃结果并报告身份不一致。
- 话题运行仍使用现有 `AunThreadRuntime`，删除、重载、绑定变化和取消时，迟到结果不得发送到新代次。
- 原生选择与续聊按 `(agentPlugin, providerAid, callerAid)` 串行；既有审批 Ability 调用共享同一队列。取消会停止后续调用和交付，但底层宿主调用可能仍运行，锁须等待真实 Promise 结束才能释放。
- 文本回复沿用现有 `sendText`、消息记录和任务状态通知；能力返回的 AUN FS 附件引用沿用现有安全引用校验和加密附件消息格式。

本批次对原生投影话题的附件入站明确返回“不支持在该原生话题中携带附件，请改用文本或桌面端”，避免把附件静默丢给 `agent/task/run`（该共享能力契约当前只有 `task` 参数）。普通 bridge 话题的附件处理保持不变。

### 3. 安全边界和失败语义

- 只在已通过 AUN 当前菜单/聊天准入、当前身份绑定和当前 Peer 关系校验后读取或续聊。
- `callPluginAbility` 的目标插件、Provider AID、调用者 AID 和能力路径全部由 AUN 当前上下文生成，不接受 APP 传入的插件 ID 或原生会话 ID。
- 缺少完整原生任务能力的插件跳过原生投影，保留普通话题目录。实际原生目录读取失败时明确报错，不能伪造完整空列表。会话消失或返回身份不一致时续聊失败，不创建替代任务。
- 原生 ID 只存放在 AUN 话题存储中，详情与目录可以返回给已认证的当前 Peer；日志只记录哈希或数量，不记录会话正文、令牌或私钥。
- 当前 Agent 绑定变化时，旧投影映射失效；重新绑定后必须重新读取并建立新映射，不能把旧原生 ID 交给新插件。
- 同一原生会话只能在当前 `(self AID, Peer, agentPlugin)` 关系下复用；两个话题若指向同一原生 ID，目录合并为一个映射，避免点击后产生不确定的选择。
- 能力发现后、每次调用前后再次执行异步 Owner 校验；宿主 `beforeStart` 同步检查本地绑定、实例和取消状态。外部 Owner 共识变化与同步启动回调无法组成原子事务，不宣称可物理取消已进入桌面插件的计算。

### 4. 数据模型

在 AUN `ThreadRecord` 增加可选原生映射字段：

```text
agentPlugin: string
agentSessionId: string
agentSessionUpdatedAt: number
nativeProjection: true
nativeAssociation: string
nativeTitle: string（可选，用于保留 AUN 本地改名）
```

旧版本记录缺少这些字段时按普通 bridge 话题处理。`nativeAssociation` 来自关联时间，旧配置没有 `binding_times` 时使用空字符串。持久化仍使用现有原子写入和版本校验；部分、分页或空目录均不能证明原生会话已删除，因此刷新保留已知映射，执行时由 `switch` 再次确认存在。主动删除保留墓碑，后续刷新不复活。改绑按关联版本隔离旧映射。

### 5. 测试和验收

新增 AUN 回归用例，使用可控的 `listPluginAbilities`/`callPluginAbility` 桩：

1. `menu.options(topic)` 把 WorkBuddy/豆包最近会话转换为稳定话题 ID、标题、最近时间、`agentSessionId`，第二次刷新不重复创建。
2. `menu.query(topic)` 返回真实原生 ID；普通 bridge 话题仍返回 `agentSessionId: null`。
3. 同一 Peer 的两个原生话题分别调用 `switch` 和 `run`，断言每次使用各自原生 ID；两个 Peer 之间不能串线。
4. `switch` 或 `run` 返回不同 ID、目标会话消失、能力缺失、绑定改变、话题已删除时，消息不发送、不创建替代任务，并返回中文错误。
5. 原生投影话题带附件时明确拒绝；普通话题附件回归通过。
6. 现有话题改名、状态、删除、目录过滤、完整 `npm test` 和构建不回归。

真机验收在本地验证和提交后进行：在 `.246` 隔离实例连接现有 WorkBuddy/豆包 CDP，创建两条纯文本测试会话，通过真实 AUN SDK 读取目录、查询详情并执行甲乙甲加密续聊，核对原生会话 ID、回复所属话题与记忆口令。目录先核验真实返回，再仅保留本轮测试 ID，防止保存私人标题。APP/Windows UI 点击属于单独实测项，不把 SDK 闭环计为 UI 验收；遇到必要条件失败即停止，不用模拟结果代替。

## 不纳入本批次

- 不修改 ACP-APP、EvolCore、共享核心 `ChannelSessions` 或 WorkBuddy/豆包插件。
- 不把桌面 Agent 的完整历史正文复制进 AUN 话题消息；APP 仍通过自身消息投影展示预览。
- 不实现原生会话删除、重命名、分叉、跨 Peer 共享或桌面 UI 最近列表写入。
- 不为附件扩展共享 `agent/task/run` 契约；附件续聊需要后续独立设计和回归。
