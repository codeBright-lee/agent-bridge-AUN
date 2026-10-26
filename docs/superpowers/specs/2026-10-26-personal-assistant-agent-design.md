# 个人助理管理 Agent 设计

## 状态

设计方向已确认，首期实现已完成。本文记录实现边界与验收要求。

## 目标

新增 `personal-assistant` Agent 插件，作为本机管理入口，通过一个专用 AUN AID 接收用户请求。它能够报告其他 Agent 的能力与可用状态、调用允许的 Agent、显式创建/绑定 AID，并复用已有 session 管理/总结能力。OpenAI relay 继续由核心原有 HTTP 入口提供，不作为个人助理工具重复暴露。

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

工具协议由插件内部消费，不扩展成对外通用插件协议。当前工具使用模型服务要求的 function schema；副作用 AID 操作只由单行原始用户命令触发，不开放为模型工具。

## 首期能力

### Agent 能力与调用

- `agents.list` 返回 Agent ID、显示名、状态、可用性、能力和已绑定 AID。数据来自核心管理器，不从模型推断；白名单外的 Agent 仍可列出，但 `callable` 为 false。
- `agents.call` 接收经过校验的 Agent ID 和任务文本，通过 manager 委托调用 Agent。只允许 `allowedAgents` 中类型为 `agent` 且已就绪的目标；拒绝调用自身、通道和管理型 Agent。结果不转发附件。

### AUN 身份管理

- `aun.identity.list` 返回当前 AUN 插件已连接身份及其绑定信息，不返回密钥或认证材料。
- AID 创建只允许 `/assistant aid create <aid> [--owner <owner-aid>]` 这种精确单行原始命令触发；创建不自动绑定。Owner 沿用 AUN 已配置默认值，AUN 无默认值时创建失败。
- AID 绑定只允许 `/assistant aid bind <aid> <agent-id> [--replace]` 精确命令触发，复用现有 AUN 管理绑定路径。默认拒绝替换目标 Agent 的既有绑定；跨 Agent 的 AID 转移一律拒绝，需先使用原管理命令解绑旧 Agent。

### Session 管理与今日小结

- `sessions.command` 复用既有会话管理命令能力，接受受支持的 `/sessions` 命令，不重新实现会话归档、权限授予或删除流程。
- `sessions.today` 只读取已归档且通过既有 `grants` 授权的会话轮次。归档默认关闭；未归档记录和原生插件历史不纳入今日小结。日期按 daemon 本地日历日计算。
- 总结结果包含文本、来源会话引用和完整性标志。遇到忙碌会话、历史提供方缺失、分页不完整或输入超限时，明确标记缺失原因；不得把不完整材料表述为完整总结。
- 首期不新增定时任务或自动推送。用户通过专用 AUN AID 请求总结时才运行。

## 管理上下文与权限

核心在每次可信 AUN ingress 的 `AgentRequest` 上签发请求级管理对象，能力由私有 WeakMap 绑定到当前插件实例、Peer 白名单和请求生命周期。对象只在当前请求期间有效，调用前后都会重新检查实例及白名单；普通 OpenAI relay、其他 Agent 委托和自造对象不能获得管理权限。类型契约为：

```ts
interface RequestManagement {
  listAgents(): Promise<AgentAbility[]>;
  callAgent(id: string, task: string): Promise<AgentResponse>;
  listAunIdentities(): Promise<unknown>;
  createAunIdentity(input: { aid: string; ownerAid?: string }): Promise<unknown>;
  bindAunIdentity(input: { aid: string; agentId: string; replace: boolean }): Promise<unknown>;
  runSessionCommand(command: string): Promise<string>;
  summarizeToday(): Promise<SessionSummaryResult>;
}
```

该对象只注入给声明 `management` 能力的插件。来源和逻辑 session 由核心从 AUN ingress 确定，不能由模型工具参数指定。跨会话读取仍在既有 grants 上执行来源检查。日志不得包含密钥、完整会话正文或敏感 API 凭据。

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
      ├─ 显式 AID 命令 / 只读会话管理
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
- Agent 或总结器超时/失败时，作为工具错误交给 Agent 汇总；不伪造成功文本，也不重复发送可能已成功的副作用操作。relay 仍走既有核心 HTTP 入口。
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
3. OpenAI relay 保留已有调用路径及身份隔离，不引入可任意指定 URL 的代理入口；HTTP 请求头不能获得管理能力。
4. AID 创建只在精确用户命令时发生；非法 AID、缺少显式及默认 Owner 或目标不可用时清晰失败，不泄漏密钥。绑定不会静默转移其他 Agent 的 AID。
5. `sessions.today` 只读取已归档且通过 grants 授权的当天会话，引用来源并正确报告不完整材料；无授权或无数据时不调用总结器或不声称完成总结。
6. 工具错误不会变成伪造的成功结果；同一请求不会重复发 AUN 回复。
7. 普通 Agent 插件没有管理上下文；未声明 `management` 能力的插件无法调用这些管理操作。
8. 相关单元测试、插件包构建和 `git diff --check` 通过。

## 已确定的实现边界

- 日期边界使用 daemon 本地时区；今日小结不读取未归档内容或原生插件历史，因为原生历史当前无法验证消息时间。
- relay 不作为插件工具暴露；兼容客户端继续使用已有 `/api/agents/<id>/v1` 路径。
