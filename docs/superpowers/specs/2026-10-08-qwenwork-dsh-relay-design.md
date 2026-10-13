# 千问办公到 DSH 的 AUN 消息中继设计

## 状态与代码基准

本文先分析与设计，不包含功能实现。`agent_bridge` 已在 `main` 分支；原有未提交改动保持不动。参考仓库为 `/home/lihui/github-src/cc-connect`，其本地 `main` 和带 AUN 的 `cc-conn-add-aun-sync-main-20260721` 分支都已合并上游 `origin/main`（`dfad1941`，2026-09-29）。后者合并提交为 `f1e51f88`，原有未提交改动已恢复，备份仍保存在名为 `agent-bridge-reference-before-main-sync-20261008` 的 stash 中。

最新 `cc-connect/main` **没有** `platform/aun`；AUN 通道代码位于本地已同步的 `cc-conn-add-aun-sync-main-20260721` 分支。因此下面分别引用最新主线的 relay 和该分支的 AUN 实现，不能把两者当成同一份已发布代码。

## `cc-connect` 中继的实际做法

`cmd/cc-connect/relay.go` 通过 `CC_PROJECT`、`CC_SESSION_KEY` 确定来源，调用本机 `POST /relay/send`。`core/api.go` 校验请求后交给 `RelayManager.Send`。`core/relay.go` 检查群聊绑定和目标 Engine，调用目标 `Engine.HandleRelay`，取得完整文本后通过 HTTP 响应交还调用方。目标引擎在 `core/engine.go` 使用独立的 `relay:<来源项目>:<平台>:<会话>` 会话，避免和普通聊天串线；默认等待 120 秒，超时可返回已生成的部分文本。群聊里的请求/回复可见性消息是额外回显，和 HTTP 返回值是两条路径。

这套机制是**进程内跨 Bot 调用**，不是把 AUN 原始消息包转发给另一个 AID。开发分支的 `platform/aun/aun.go` 则单独负责 `message.received`、按 Peer AID 构造回复上下文以及 `message.send`。两者的职责分离值得沿用，但本需求无需复制群聊绑定、CLI、可见性回显或完整 Engine。

## 本工程已有链路

当前已能通过 `ControlServer.configureAidForPlugin` 将某个 AID 的 EvolCore 执行基座指向本机 OpenAI 兼容接口。配置为千问办公时入口是 `/v1/chat/completions`，配置为 DSH 时是 `/dsh/v1/chat/completions`。AUN 入站、来源 Peer 识别和回复发送均由 EvolCore 完成；本工程的 QwenWork 和 DSH 插件只负责返回模型文本。

`OpenAIAdapter` 当前只提取 `messages` 中最后一条 `user` 内容。QwenWork 插件把它交给 CDP 客户端，DSH 插件把它交给 `DshAgent.send`。`PluginManager.handle(id, request)` 已提供调用已启动插件的入口，但 `PluginContext` 尚未向插件暴露此能力。`DshAgent` 支持 `sessionId`，现有 OpenAI 请求链却没有传入 Peer 或稳定会话键，因此该链路目前不能可靠地按 Peer 续接 DSH 会话。

现有路径可表示为：

```text
AUN Peer → EvolCore 所选 AID → mab /v1 → QwenWork CDP → mab 回复 → EvolCore → 原 AUN Peer
AUN Peer → EvolCore 所选 AID → mab /dsh/v1 → DSH → mab 回复 → EvolCore → 原 AUN Peer
```

## 目标语义与推荐方案

“千问办公不处理”定义为：AID 仍指向千问办公 `/v1` 入口，但 QwenWork 插件在中继模式下**不调用 CDP，也不改写文本**，只调用已启动的 DSH 插件并原样返回 DSH 的最终文本。完整路径是：

```text
AUN Peer → EvolCore/AID → mab /v1 → QwenWork 中继入口
           → PluginManager.handle("dsh") → DshAgent → DSH 回复
           → QwenWork 中继入口 → /v1 响应 → EvolCore/AID → 原 AUN Peer
```

采用本机已有的 EvolCore AUN 通道与 `PluginManager.handle`。中继在应用层传递文本，不自行发 `message.send`，从而由 EvolCore 保留原始请求的 Peer 与回复关联。单纯把 AID 改绑到 DSH 也能得到相同用户回复，但不经过千问办公入口；它适合不要求保留“千问办公”中继节点的场景。

### 最小改动边界

1. 给 QwenWork 插件配置增加明确的中继开关或目标 `dsh`；未启用时继续使用 CDP。中继模式的健康状态依赖 DSH 插件是否可用，不依赖千问 CDP。
2. 通过 `PluginContext` 提供受限的 `callPlugin(id, AgentRequest)`，由 `PluginManager.handle` 实现。仅允许明确配置的目标，拒绝自调用，防止路由循环；目标停止或失败时返回可诊断错误。
3. QwenWork 的 OpenAI 入口与 `handle` 走同一个目标调用函数。中继请求只传递原始用户文本；DSH 最终文本原样放入 OpenAI 响应，不附加“中继中”等内容。
4. 保留现有由 EvolCore 负责的 AUN 发送路径。不要在 QwenWork 或 DSH 插件内再发送 AUN 消息，否则同一请求可能产生两次回复。

### 会话和超时

首版只能承诺单轮文本闭环。OpenAI 请求未稳定携带 Peer AID，且适配器丢弃历史消息；不能用全局 DSH `sessionId` 混用不同 Peer。实现时默认每次请求为独立 DSH 会话。多轮若是验收条件，须先抓取 EvolCore 到 `/v1` 的真实请求，确认可用的会话标识或由 EvolCore 显式传入，再按 AID + Peer 建立会话映射；不能从请求文本猜测 Peer。

沿用 DSH 当前超时设置。超时或 DSH 出错时 OpenAI 入口返回错误，EvolCore 决定如何告知原 Peer；本工程不伪造模型回复。`cc-connect` 的部分文本超时返回和后台 drain 依赖它的事件流会话模型，不适合直接套到当前一次性 `DshAgent.send`。

## 边界与风险

- 这是“文本透明中继”，不是 AUN 加密报文、附件或 thread 元数据的字节级透传。EvolCore 解包并重新发送回复；端到端加密语义由 EvolCore/AUN 负责。
- 现有 `/v1` 是 QwenWork 插件的共享入口。启用中继会影响所有指向该入口的 AID；若需要同机混用直连千问与中继 DSH，应先增加按 AID 区分的路由或独立模型入口。
- 控制服务的本机请求默认无需令牌；中继目标调用必须限于已加载插件，不能接受 HTTP 请求任意指定插件 ID。
- 当前控制服务和插件健康状态未为中继模式建模，管理页面显示须与实际路由一致。
- 动态 AUN Channel 的独立设计稿仍是待评审状态；本方案不依赖其落地。若未来脱离 EvolCore，才需要在 AUN Channel 入站事件中保留 Peer AID、消息 ID 和回复上下文，由通道负责回发。

## 最小验证

实现后至少用假 DSH 插件验证：一条 `/v1/chat/completions` 文本只调用一次 DSH、完全不调用 QwenWork CDP，DSH 文本原样返回；目标不可用时返回错误；普通模式仍调用千问。随后在真实 Windows 环境，以已连接 AID 和另一 AUN Peer 发一条消息，确认只有一条回复且发送者是原 Peer。运行相关测试、构建及 `git diff --check`。
