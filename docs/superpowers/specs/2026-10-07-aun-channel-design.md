# 可动态扩展通道插件与 AUN Channel 设计

## 状态

实现已并入主线并以 `agent-bridge-aun` 独立发布；本文保留实现边界和协议决策记录。

## 目标

在现有 TypeScript 动态插件平台中建立可动态增加的 Channel 插件机制，并先实现 AUN Channel，使本机 AI Agent 可以：

1. 显式创建并注册 AID，保存到插件自己的 SDK keystore。
2. 使用已注册的 AID 连接 AUN Gateway。
3. 接收 AUN 文本消息，转为现有 `AgentRequest`，把 Agent 回复发回原发送者。
4. 通过同一插件生命周期、配置、管理 API 和健康检查与未来的飞书等通道并存。

每个 Channel 插件既可以提供“连接已有平台身份”的能力，也可以提供该平台身份/机器人的创建能力。AUN 的创建对象是 AID；飞书未来的创建对象是 Agent Bot。创建动作必须由管理 API 或管理命令显式触发，不在 daemon 启动时自动创建。

首版只承诺一对一文本消息。群聊、图片、文件、语音、权限审批和通道 UI 不在范围内。

## 参考与约束

- 当前工程已有 `Plugin` 生命周期：`activate`、`deactivate`、`health`、`handle`。
- `PluginManager` 负责发现、启停、配置文件和插件 HTTP 路由。
- `AgentRequest`/`AgentResponse` 是当前 Agent 调用契约；AUN 插件不复制 DSH、Qwen 等 Agent 实现。
- `cc-connect/platform/aun` 提供旧实现参考：AIDStore 加载、`message.received` 订阅、自身消息过滤、`message_id` 去重、`allow_from` 和 `message.send` 回复。
- `aun-sdk-core/ts` 提供 TypeScript SDK，目标依赖为 `@agentunion/fastaun`；具体 SDK 方法名和公开类型以锁定版本的 `.d.ts` 为准。
- 当前工作区已有未提交修改，设计阶段不触碰这些文件。

## 方案选择

采用**进程内 TypeScript 插件直连 SDK**：AUN 插件直接依赖 `@agentunion/fastaun`，在自身生命周期内持有 AIDStore 和 AUNClient。

这样可以复用已有动态插件发现、配置、健康检查和路由能力，避免新增 JSON-RPC 子进程协议。AUN 协议细节留在插件内，未来飞书插件不会依赖 AUN SDK。

不采用把 AUN 或飞书 SDK 放入平台核心的方案，原因是核心只需要提供通道消息进入 Agent 的最小入口；不采用外部 worker，原因是首版没有进程隔离的明确需求，额外重启和打包协议会扩大范围。

## 架构

```text
Channel Plugin Manager
    |
    +--> AUN Channel (AID create/connect)
    +--> Feishu Channel (future: Agent Bot create/connect)

AUN Gateway
    |
    v
AUN plugin (AUNClient + AIDStore)
    |  normalized inbound message
    v
Channel ingress / session queue
    |
    v
Agent route (existing AgentRequest)
    |
    v
AUN plugin reply (message.send)
```

### 动态 Channel 插件契约

Channel 是普通动态插件，沿用现有 manifest、发现、安装、启停、重载、配置和健康检查机制。manifest 增加或约定以下能力字符串：

- `channel`：插件是消息通道。
- `channel.identity.create`：可创建该平台身份。
- `channel.bot.create`：可创建该平台机器人。
- `channel.receive` / `channel.send`：支持收发消息。

AUN manifest 声明 `channel`、`channel.identity.create`、`channel.receive`、`channel.send`；飞书未来声明 `channel`、`channel.bot.create`、`channel.receive`、`channel.send`。平台只根据能力展示管理入口，不把 AUN 字段硬编码到核心。

插件内部可实现平台相关的创建接口，管理层只要求统一结果形状：

```ts
interface ChannelProvisioning {
  createIdentity(input: Record<string, unknown>): Promise<{
    id: string;
    displayName?: string;
    status: "created" | "existing";
  }>;
}
```

`createIdentity` 是通道插件的可选能力；AUN 实现它来创建/注册 AID，飞书实现同语义的 `createBot`（输入 app credentials、名称等平台参数，输出 bot id 和非敏感状态）。两者不共用平台认证字段，也不把访问令牌写入响应。

### 插件上下文扩展

现有 `PluginContext` 增加一个可选的通道消息入口，由运行时注入：

```ts
interface ChannelMessage {
  channel: string;
  peerId: string;
  messageId?: string;
  text: string;
  threadId?: string;
  reply: (text: string) => Promise<void>;
}

interface ChannelIngress {
  publish(message: ChannelMessage): Promise<void>;
}

interface ChannelContext {
  readonly ingress: ChannelIngress;
  readonly provisioning?: ChannelProvisioning;
}
```

插件只依赖 `publish`，不直接调用 DSH/Qwen，也不直接持有 Agent 实例。运行时为每个会话键串行处理消息；首版会话键为 `channel:peerId`。创建能力通过插件自身 HTTP 路由暴露，或由后续控制 API 统一转发，不能绕过插件直接操作平台 SDK。

`ChannelIngress` 是平台内部最小接口，未来飞书可复用。它不试图抽象各通道的登录、事件格式、媒体或菜单能力。

### AUN 插件内部

建议文件边界：

- `src-ts/plugins/aun/index.ts`：插件生命周期、配置读取、SDK 装配。
- `src-ts/plugins/aun/client.ts`：AUNClient/AIDStore 封装、连接和关闭顺序。
- `src-ts/plugins/aun/messages.ts`：入站 payload 提取、去重、allow list、出站文本发送。
- `plugins/aun/plugin.json`：插件 manifest。
- `plugins/aun/config.schema.json`：插件配置 schema。

不额外引入通用 `ChannelBase`、工厂层或事件总线；只有第二个通道出现重复且稳定的生命周期语义时再提取。

## AUN 配置、AID 创建和管理

插件配置保存在现有 `stateDir/<pluginId>/config.json`，敏感身份材料由 SDK keystore 管理。配置字段：

- `aid`：当前运行身份；已创建并配置后才能连接，首次安装时可以为空。
- `aun_path`：AUN keystore 根目录，默认位于插件数据目录下的 `aun`。
- `gateway_url`：可选 Gateway/发现地址覆盖。
- `verify_ssl`、`root_ca_path`：TLS 选项。
- `encryption_seed`：可选 SDK keystore 加密上下文，不在日志中输出。
- `allow_from`：可选发送者白名单；空值表示不额外限制。
- `delivery_mode`：`fanout` 或 `queue`，默认与 SDK 推荐值一致。

新增插件路由用于显式创建/注册 AID，例如 `POST /api/plugins/aun/aid`：

- 输入：AID 名称，以及 SDK 注册所需的非秘密连接参数；允许调用方同时指定新的 `aun_path`。
- 行为：调用 TypeScript SDK 的 AIDStore/Register 流程，生成或恢复本地 keypair，向 Gateway 申请证书并保存完整身份材料。
- 输出：AID、证书状态、注册结果和健康摘要；绝不返回私钥、seed、access token 或完整证书材料。
- 已存在 AID：按 SDK 的幂等/错误语义返回 `existing` 或明确冲突，不覆盖已有 keypair。
- 成功后：将该 AID 写入插件配置，插件可以立即加载并连接；连接失败时保留已创建身份并返回可诊断状态。

启动时只加载配置中的已有 AID，不自动创建或抢注册新身份。没有 AID、AID 不存在或证书不可用时，插件保持 `degraded`，但 AID 创建管理路由仍可用，daemon 和其它插件继续运行。

## 消息流程

### 入站

1. `activate` 创建 SDK client，订阅 `message.received`。
2. 仅接受对象 payload；读取 `from`、`message_id`、`payload`。
3. 忽略来源为空、自身 AID、重复 `message_id`、不在 `allow_from` 的消息。
4. 仅从文本 payload 提取 `text`；空文本和不支持的媒体消息被忽略并记录 debug 日志。
5. 构造 `ChannelMessage`，`channel = "aun"`，`peerId = from`，保留 `thread_id`，`reply` 闭包调用同一 AUN client。
6. 交给 `ChannelIngress.publish`，由运行时使用 `aun:<from>` 会话键串行调用 Agent。

去重表为进程内有界 TTL 集合；重启后不承诺跨进程去重。达到上限时淘汰最旧记录，避免无界内存增长。

### 出站

1. Agent 返回空文本时不发送。
2. 使用 `message.send`，payload 为 `{ type: "text", text, thread_id? }`。
3. 首选加密发送。
4. 只有 SDK 明确标识为本地 E2EE 能力/密钥不可用的错误时才允许一次明文重试；普通网络、权限、参数错误直接返回失败。
5. 发送失败由运行时记录到该会话，不伪造成功回复。

## 生命周期和健康状态

- `activate`：读取配置，创建/加载 AIDStore，加载 AID，创建 client，注册事件，连接 Gateway。
- `health`：`ready` 表示已连接；`degraded` 表示缺配置、未注册或暂时未连接；`failed` 仅表示无法恢复的插件初始化错误。
- `deactivate`：停止接收新消息，先调用 `client.close()`，再调用 `store.close()`，注销 HTTP 路由和事件引用。
- 重载：沿用 PluginManager 的 stop/restart；不在插件内另建后台重连线程，使用 SDK 的连接/重连选项。

插件连接失败不能阻塞 daemon 启动，也不能影响其它插件。健康详情只包含 AID、连接状态和非敏感错误摘要。

## 错误和安全边界

- 配置和 HTTP 输入在边界处校验，AID、delivery mode、路径和布尔值拒绝非法类型。
- 私钥、seed、token、完整认证响应禁止进入日志、健康响应和错误字符串。
- 默认仅监听现有本机控制服务；AID 管理路由沿用控制服务认证机制。
- `allow_from` 在进入 Agent 前执行，不能只在回复时检查。
- 入站事件 handler 捕获异常，单条坏消息不能终止 SDK 事件消费。
- 不支持的媒体不转换为空字符串；首版直接忽略并记录可诊断原因。

## 测试和验收

默认 `npm test` 增加最小单元覆盖：

1. 动态 Channel manifest 能力发现，以及 AUN `channel.identity.create` 能力展示。
2. AID 创建/注册路由的参数校验、首次创建、幂等已有身份、成功摘要和敏感字段不泄露。
3. 入站字符串/对象文本提取、自身消息过滤、allow list、空文本和 message-id 去重。
4. 出站加密成功、非 E2EE 错误不回退、允许的 E2EE 错误一次明文回退。
5. activate/deactivate 顺序、缺少 AID 时 degraded、HTTP 路由注销。
6. ingress 使用 `channel:peerId` 会话键并串行处理同一会话。

真实 Gateway/AID 注册测试作为显式集成测试，不放进默认测试套件；需要网络、可用 Gateway 和临时 keystore。验收闭环为：注册临时 AID、启动插件、从另一 AUN 客户端发送文本、Agent 返回文本、发送者收到回复，再执行 reload/stop 验证连接关闭。

## 飞书 Channel 设计边界

飞书作为后续独立插件实现自己的 manifest、配置和 SDK 适配，接入同一个 `ChannelIngress`。它必须提供“创建 Agent 机器人”的管理能力（例如创建应用/机器人、配置回调或 webhook、保存 bot 标识），并声明 `channel.bot.create`。每个通道自行负责平台认证、事件订阅、消息格式和回复 API；平台只管理插件生命周期和通用 ingress。只有当两个以上通道确实共享同一段逻辑时，才提取独立 helper；本阶段不实现飞书代码。

## 明确不做

- 不把 AUN SDK API 复制到桥接工程。
- 不在启动时自动创建 AID 或机器人；创建能力必须通过显式管理动作提供。
- 不支持群聊、媒体、命令菜单、权限审批和多租户。
- 不在本次设计中改变现有 Qwen、DSH、豆包插件行为。
- 不把未验证的 SDK 字段、Gateway 地址、超时和错误码写死在平台核心；实现时以安装版本类型定义和真实探测为准。
