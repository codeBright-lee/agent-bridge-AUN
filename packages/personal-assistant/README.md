# 个人助理管理 Agent

`agent-bridge-personal-assistant` 是通过 AUN 使用的管理 Agent。安装并启动插件后，先创建一个专用 AID，再把该 AID 绑定到 `personal-assistant`；普通聊天和管理操作都在这个 AUN 会话中完成。

## 配置

配置必须填写 OpenAI 兼容的 `endpoint`（完整的 `/chat/completions` 地址）、`model` 和 `apiKey`。`allowedPeers` 是可使用管理能力的 AUN 对端 AID 白名单，`allowedAgents` 是允许调用的 Agent 插件 ID 白名单；Agent 能力清单仍会报告其他插件，但白名单外的 Agent 标记为不可调用。两项默认都为空，不能使用通配符。`timeoutMs` 控制单次模型请求，默认 120 秒。密钥只保存在本机配置中，不要写入仓库或消息。

个人助理要求核心 `mu-agent-bridge >=1.0.37`，插件使用 Node.js 22.16 或更高版本。

## 创建和绑定专用 AID

先用原有 CLI 或管理后台创建并绑定专用身份；个人助理尚未绑定时无法接收自己的管理命令。创建时必须提供 Owner AID：

```text
mab aun create assistant.agentid.cn --owner owner.agentid.cn
mab aun bind assistant.agentid.cn personal-assistant
```

创建失败不会自动重试，也不会在回复中显示密钥库路径、seed 或 token。绑定成功后，将 AUN 配置中的 `agent_plugin` 指向 `personal-assistant`，并确保发消息的 Peer 在 `allowedPeers` 中。个人助理投入使用后，可用 `/assistant aid create <aid> [--owner <owner-aid>]` 和 `/assistant aid bind <aid> <agent-id> [--replace]` 显式管理后续身份；省略 Owner 时沿用 AUN 的本地默认 Owner。`--replace` 只替换目标 Agent 自己原有关联；已经绑定到其他 Agent 的 AID 一律拒绝转移，请先通过原管理命令解除旧绑定。

## 能力

经授权的请求可以查询 Agent 能力和 AID、调用白名单中的 Agent、查询 AUN 身份、执行只读 `/sessions` 命令、生成今天工作的小结，以及查看个人助理状态。模型只能通过固定工具访问这些能力，不能提交 URL、Peer、session 或 principal 覆盖字段。

直接输入 `/sessions today --summary` 可生成今天的小结；它只读取已归档且通过核心 `grants` 授权的记录，归档默认关闭。未归档记录和原生插件历史不会纳入今日小结；其他 `/sessions list`、`show`、`summary` 等命令仍沿用核心已有的 `grants`/`nativeGrants` 权限和快照规则。只读总结器使用核心独立的 summarizer 配置，不会调用普通 Agent 执行总结。

个人助理仅支持文本输入。模型端点必须是本地管理员配置的 HTTPS 或 HTTP 地址，插件禁止跟随重定向；模型响应和工具结果都有大小及调用次数限制。
