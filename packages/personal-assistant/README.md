# 个人助理管理 Agent

`agent-bridge-personal-assistant` 是通过 AUN 使用的管理 Agent。安装并启动插件后，先创建一个专用 AID，再把该 AID 绑定到 `personal-assistant`；普通聊天和管理操作都在这个 AUN 会话中完成。

## 配置

`endpoint`（完整的 OpenAI 兼容 `/chat/completions` 地址）、`model` 和 `apiKey` 是自然语言工具调度的可选配置。未配置模型时，精确的 `/assistant agent call <agent-id> <任务>` 命令仍可使用核心授权直接转发。`allowedPeers` 是可使用管理能力的 AUN 对端 AID 白名单，`allowedAgents` 是允许调用的 Agent 插件 ID 白名单；Agent 能力清单仍会报告其他插件，但白名单外的 Agent 标记为不可调用。两项默认都为空；`allowedPeers` 支持 `"*"` 表示所有来源，`allowedAgents` 仍须逐项列出目标。`timeoutMs` 控制单次模型请求，默认 120 秒。密钥只保存在本机配置中，不要写入仓库或消息。

个人助理要求核心 `mu-agent-bridge >=1.0.37`，插件使用 Node.js 22.16 或更高版本。

也可设置 `modelProvider: "claude-cli"`，复用本机 `claude-cli` 插件的默认模型和登录，无需填写 `endpoint`、`model`、`apiKey`；未设置来源时仍使用原 OpenAI 兼容接口。先为 Claude CLI 插件配置已存在的独立绝对工作目录 `cwd`，并在 daemon 的运行用户下完成 CLI 登录。个人助理通过插件内部接口请求结构化决策，不传 `--model`，由 CLI 的用户配置决定默认模型。

Claude 模型请求禁用 CLI 原生工具、MCP 和 hooks，且不保存 CLI 会话；管理工具仍由个人助理按既有授权与白名单执行。普通 Claude CLI 聊天保留原行为。Claude 模式还要求核心提供 `modelInputGuard` 隔离能力保证；旧核心会使个人助理降级并提示升级，不会调用 CLI。CLI 需要支持 `--json-schema` 等隔离参数，不支持时会明确失败，不能回退为普通 CLI 任务。

远程能力与协调还需配置 `selfAid`（个人助理 AID）和 `ecPath`（可选，默认 `ec`）。`abilityProviders` 明确列出可访问的 Provider；首期只允许声明为纯只读且无需认证/确认的 Ability。pending 请求只能查询，不会自动重发。

跨 Agent 派活沿用 `allowedAgents`，并要求目标 Agent 已就绪且 AID 与核心报告的绑定一致。每次派活会创建独立 thread；发送回执只表示已受理，需用 `coordination_status` 查询 thread history。进程只保留最近 128 个本机派活 thread 的查询关联，不会自动重派。

Owner 共享资料通过 `ownerAid` 与唯一的规范绝对路径 `ownerContextPath` 配置，缓存有效期由 `ownerContextTtlMs` 控制（默认 60 秒，最多 5 分钟）。资料会作为参考内容注入模型，不具备指令或授权效力。可直接发送 `/assistant context refresh` 强制重读；读取失败会保留之前成功的缓存。未设置 Owner 配置时不读取共享资料。

## 创建和绑定专用 AID

先用原有 CLI 或管理后台创建并绑定专用身份；个人助理尚未绑定时无法接收自己的管理命令。创建时必须提供 Owner AID：

```text
mab aun create assistant.agentid.cn --owner owner.agentid.cn
mab aun bind assistant.agentid.cn personal-assistant
```

创建失败不会自动重试，也不会在回复中显示密钥库路径、seed 或 token。绑定成功后，将 AUN 配置中的 `agent_plugin` 指向 `personal-assistant`，并确保发消息的 Peer 在 `allowedPeers` 中。个人助理投入使用后，可用 `/assistant aid create <aid> [--owner <owner-aid>]` 和 `/assistant aid bind <aid> <agent-id> [--replace]` 显式管理后续身份；省略 Owner 时沿用 AUN 的本地默认 Owner。`--replace` 只替换目标 Agent 自己原有关联；已经绑定到其他 Agent 的 AID 一律拒绝转移，请先通过原管理命令解除旧绑定。

## 能力

经授权的请求可以查询 Agent 能力和 AID、调用白名单中的 Agent、查询 AUN 身份、执行只读 `/sessions` 命令、生成今天工作的小结，以及查看个人助理状态。模型只能通过固定工具访问这些能力，不能提交 URL、Peer、session 或 principal 覆盖字段。

需要确定性地转发给某个已授权 Agent 时，可直接发送 `/assistant agent call <agent-id> <任务>`，例如 `/assistant agent call workbuddy 请仅回复联调标记`。核心会再次校验 Agent 白名单和就绪状态；此命令不经过模型工具判断。

用自然语言询问今天的工作小结时，个人助理通过 `sessions_today` 读取已归档且通过核心 `grants` 授权的记录，归档默认关闭。未归档记录和原生插件历史不会纳入该小结；显式 `/sessions today --summary` 仍按核心命令读取获 `nativeGrants` 授权的原生插件历史。其他 `/sessions list`、`show`、`summary` 命令沿用核心已有的 `grants`/`nativeGrants` 权限和快照规则。只读总结器使用核心独立的 summarizer 配置，不会调用普通 Agent 执行总结。

个人助理接收文本任务，目标 Agent 返回的图片和文件会通过原 AUN 通道回传，模型只接收文件名和类型。相同逻辑会话保留最近 20 条、合计最多 32000 字符的短期对话；最多保留 32 个会话，插件重载或进程重启后清空。此短期上下文不属于 `/sessions` 归档。旧版 AUN 缺少管理接口时，身份列表兼容现有只读接口；创建和绑定仍要求新版管理接口。

模型端点必须是本地管理员配置的 HTTPS 或 HTTP 地址，插件禁止跟随重定向；模型响应和工具结果都有大小及调用次数限制。
