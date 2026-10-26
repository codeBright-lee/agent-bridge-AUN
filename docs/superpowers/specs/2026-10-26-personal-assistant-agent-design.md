# 个人助理管理 Agent 设计

## 状态

设计方向已确认，文档待评审。本文定义首期实现边界，不代表功能已经实现。

## 目标

新增 `personal-assistant` Agent 插件，作为本机管理入口，通过一个专用 AUN AID 接收用户请求。它能够报告其他 Agent 的能力与可用状态、调用指定 Agent 或现有 relay，并复用已有 AID 创建和 session 管理/总结能力。

首期只支持 AUN 通道。AUN 插件仍负责连接、消息收发、Peer 身份、附件、去重、会话串行化和回复；个人助理不复制通道协议，也不自行发送消息。

## 现状与复用点

- `PluginContext.callPlugin(id, request)` 已允许插件调用其他 Agent，且阻止插件自调用。
- `PluginManager.availableAgents()` 可返回 Agent 状态和可用性信息；`PluginManager.handle()` 可调用已就绪的 Agent。
- `/api/agents/<id>/v1` 已提供 OpenAI 兼容 relay，并根据调用方、Agent、AID、Peer 和会话身份隔离后端会话。
- AUN 插件已有身份创建、身份列表、身份与 Agent 绑定 API，也通过 `ChannelIngress` 将消息送入目标 Agent。
- `SessionManagement` 已提供 `/sessions` 命令、受权限授权的跨会话读取和只读总结器。总结器限定会话数、输入字符数和超时，并返回来源引用及完整性状态。
- CLI 命令协议已有插件命令清单和执行入口，可用于管理型查询或显式操作。

目前 `PluginContext` 没有统一暴露 Agent 能力查询、session 命令和 AUN 身份创建接口。个人助理不应通过直接请求未经授权的本机 HTTP 接口绕开核心；实现时需要由核心注入最小、受限的管理能力。

## 方案

个人助理作为普通 `agent` 类型动态插件，使用现有插件发现、依赖、生命周期、配置、健康检查和升级机制。AUN 通道配置把专用 AID 绑定到 `personal-assistant`，例如通过现有身份绑定 API 或 AUN 管理页完成。不得把个人助理作为核心内置服务，也不新增第二套消息入口。

个人助理通过其 Agent 实现调用底层模型，并使用明确声明的结构化工具完成管理操作。工具只表达本工程支持的能力；模型不能提供任意 URL、插件模块名或文件路径来扩展权限。

工具输入输出遵循下列最小契约：

```ts
interface PersonalAssistantTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run(input: Record<string, unknown>): Promise<unknown>;
}
```

工具协议由插件内部消费，不扩展成对外通用插件协议。需要结构化输出的操作返回明确的 `ok`、结果或错误信息；模型负责把结果整理为面向用户的回复。

## 首期能力

### Agent 能力与调用

- `agents.list` 返回 Agent ID、显示名、状态、可用性和不可用原因。数据来自核心的 `availableAgents()`，不从模型推断。
- `agents.call` 接收经过校验的 Agent ID 和任务文本，通过 `callPlugin` / `PluginManager.handle()` 调用 Agent。只允许类型为 `agent` 且已就绪的目标；拒绝调用自身、通道、管理插件和未就绪插件。结果保留目标 ID，并区分调用失败与 Agent 正常返回的文本。
- `agents.relay` 用于兼容 OpenAI 客户端协议的已有 relay 场景。它复用 `/api/agents/<id>/v1` 的请求语义和会话隔离，不另造 HTTP 转发器。若插件内部直接调用目标 Agent 即可完成任务，应优先使用 `agents.call`；relay 工具仅用于确有兼容协议需求的场景。

### AUN 身份管理

- `aun.identity.list` 返回当前 AUN 插件已连接身份及其绑定信息，不返回密钥或认证材料。
- `aun.identity.create` 仅在用户明确请求时调用 AUN 插件已有的身份创建能力。要求显式提供 AID；Owner 使用请求参数或 AUN 插件已配置的默认值，无两者时遵循现有错误行为。沿用 AUN 插件的格式校验、注册流程和状态结果，不在个人助理中读取或写入 AID 密钥库。
- 身份绑定到 Agent 是独立的配置变更。首期只允许把身份绑定到已安装且类型为 `agent` 的插件，并复用现有绑定校验；不得暗中把新 AID 自动绑定给个人助理或其他 Agent。

### Session 管理与今日小结

- `sessions.command` 复用既有会话管理命令能力，接受受支持的 `/sessions` 命令，不重新实现会话归档、权限授予或删除流程。
- `sessions.today` 使用既有授权范围内的会话列表和只读总结器，默认只读取当天已完成的会话轮次。调用方或管理上下文必须明确授权来源范围；不得因“个人助理”身份扩大到未经授权的 AUN Peer 或其他主体数据。
- 总结结果包含文本、来源会话引用和完整性标志。遇到忙碌会话、历史提供方缺失、分页不完整或输入超限时，明确标记缺失原因；不得把不完整材料表述为完整总结。
- 首期不新增定时任务或自动推送。用户通过专用 AUN AID 请求总结时才运行。

## 管理上下文与权限

核心向 `PluginContext` 增加一个只给管理插件使用的可选能力对象，内部仅含以下必要操作：

```ts
interface ManagementContext {
  listAgents(): Promise<AgentAvailability[]>;
  callAgent(id: string, request: AgentRequest): Promise<AgentResponse>;
  listAunIdentities(): Promise<AunIdentity[]>;
  createAunIdentity(input: { aid: string; ownerAid?: string }): Promise<AunIdentityResult>;
  runSessionCommand(input: { command: string; principal: string }): Promise<string>;
  summarizeToday(input: { principal: string; date: string }): Promise<SessionSummaryResult>;
}
```

该上下文由 `PluginManager` 注入并集中校验目标插件类型、状态和身份范围。能力只对 manifest 明确声明 `management` 能力的插件提供；普通 Agent 的 `management` 字段为空。`callAgent` 不接受任意插件类型或管理插件目标。

`principal` 从可信 AUN 通道身份上下文产生，不能由模型工具参数指定。AUN 消息需将接收 AID、Peer AID 和 thread 维度传入管理能力；读取跨会话资料时必须在既有 grants 上执行来源检查。管理操作写入核心日志，但日志不得包含密钥、完整会话正文或敏感 API 凭据。

能力查询和 Agent 调用优先复用现有 `PluginContext.callPlugin` 与 manager 方法；不为管理插件另开绕过插件生命周期的调用路径。AUN 操作应由核心对现有 AUN 插件能力做受限委托，避免个人助理直接依赖 AUN SDK。

## 数据流

```text
AUN Peer
  → 专用 AUN AID
  → AUN 插件（身份、权限、去重、会话排队）
  → ChannelIngress
  → personal-assistant Agent
  → 底层模型与结构化管理工具
      ├─ Agent 状态查询 / Agent 调用
      ├─ 现有 OpenAI relay
      ├─ AUN 身份列表 / 创建
      └─ SessionManagement / 只读总结器
  → Agent 最终回复
  → AUN 原 Peer
```

回复仍由 `ChannelIngress` 提供的原始 `reply` 回调发回来源 Peer。管理工具不得自行调用 AUN `message.send`，确保同一请求只由通道回复一次。

## 错误处理

- 目标 Agent 不存在、类型不符或未就绪时，返回明确的目标和状态；不自动切换到其他 Agent。
- 工具参数越界或引用无权访问时，在调用底层能力前拒绝。
- AID 创建返回待确认、已存在、注册失败和连接降级等现有状态时，忠实展示状态，不把待确认说成已完成。
- relay、Agent 或总结器超时/失败时，作为工具错误交给 Agent 汇总；不伪造成功文本，也不重复发送可能已成功的副作用操作。
- 工具调用与最终回复使用现有通道会话串行化；同一 AUN 来源不会并发修改绑定或 AID 状态。

## 配置与分发

- 新增 `src-ts/plugins/personal-assistant/`，包含插件实现、manifest 和内部工具定义。
- 新增 `packages/personal-assistant/` 的 npm 包元数据与中文 README，并加入现有插件构建/发布清单。
- manifest 类型为 `agent`，声明 `management` 能力、Agent 的必需模型配置及调用范围；不得默认开放所有插件目标或跨会话读取。
- 安装和启动仍由现有插件管理机制负责。AUN AID 的创建与绑定由管理员显式执行，不在插件启动时自动注册身份。

## 不在首期范围

- 飞书等其他通道、群聊编排和自动定时总结。
- 自动安装、卸载、升级或修改其他插件配置。
- 任意 shell、文件系统、网络 URL 或原始控制 API 工具。
- 自动创建 AID、自动改绑身份或自动发送通知。
- 通用的第三方管理插件协议和可由模型任意注册的工具。
- 对未授权会话的全局搜索、读取或总结。

## 验收

1. 将一个专用 AUN AID 绑定到 `personal-assistant` 后，消息经现有 AUN ingress 进入插件，回复回到相同 Peer/thread。
2. `agents.list` 报告与 manager 状态一致；`agents.call` 只调用已就绪 Agent，拒绝自身、通道插件和不存在目标。
3. OpenAI relay 保留已有调用路径及身份隔离，不引入可任意指定 URL 的代理入口。
4. AID 创建只在显式工具调用时发生；非法 AID、缺少显式及默认 Owner 或目标不可用时清晰失败，不泄漏密钥。
5. `sessions.today` 只读取 principal 有权访问的当天会话，引用来源并正确报告不完整材料；无授权或无数据时不调用总结器或不声称完成总结。
6. 工具错误不会变成伪造的成功结果；同一请求不会重复发 AUN 回复。
7. 普通 Agent 插件没有管理上下文；未声明 `management` 能力的插件无法调用这些管理操作。
8. 相关单元测试、插件包构建和 `git diff --check` 通过。

## 评审时需要核定的实现细节

- `sessions.today` 的日期边界采用 daemon 本地时区，还是统一 UTC。首期建议使用配置的本地时区，未配置时使用运行环境时区，并在结果中列出日期范围。
- 现有 `SessionManagement` 命令上下文绑定当前来源；核心管理上下文需要把授权范围映射到现有 grants，而不是以 `principal` 代替授权校验。
- relay 首期是否作为可调用工具暴露，取决于具体使用方。若没有 OpenAI 协议互操作需求，`agents.call` 已足够，可先不暴露重复能力。
