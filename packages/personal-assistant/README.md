# 个人助理管理 Agent

`agent-bridge-pa` 是通过 AUN 使用的管理 Agent，运行时插件 ID 仍为 `personal-assistant`。安装并启动插件后，先创建一个专用 AID，再把该 AID 绑定到 `personal-assistant`；普通聊天和管理操作都在这个 AUN 会话中完成。

## 配置

`endpoint`（完整的 OpenAI 兼容 `/chat/completions` 地址）、`model` 和 `apiKey` 是自然语言工具调度的可选配置。未配置模型时，精确的 `/assistant agent call <agent-id> <任务>` 命令仍可使用核心授权直接转发。`allowedPeers`、`allowedAgents` 默认均为 `[]`（界面留空），接受所有 AUN Peer，允许调用五个桌面 Agent、CLI 及后续安装的普通 Agent。绑定个人助理 AID 后无需进入 ABWeb 设置白名单即可测试，目标 Agent 仍须已就绪；自身和其他管理型 Agent 不可作为派活目标。两项名单留空接受所有，填写具体身份/插件 ID 后才限制；旧 `*` 配置保留兼容。`timeoutMs` 控制单次模型请求，默认 120 秒。密钥只保存在本机配置中，不要写入仓库或消息。白名单留空的规则要求核心 `>=1.0.78`，独立插件会拒绝不满足版本的旧核心。

需要限制时，在 ABWeb 的个人助理配置中将 `allowedPeers` 改为指定的 AID、将 `allowedAgents` 改为允许的插件 ID。清空名单即恢复全部允许，保存和重载后保持此规则。升级保留已有具体名单；缺失字段或空数组均表示全部允许，无需填写 `*`。模型来源及 AID 绑定继续沿用原配置。

个人助理要求支持插件默认配置的核心 `mu-agent-bridge >=1.0.74`，插件使用 Node.js 22.16 或更高版本。仅有旧核心版本时会拒绝加载不兼容的包。

在 ABWeb 的“已安装插件 → 个人助理 → 配置模型”选择来源。插件列表来自 daemon 的能力接口，包含已声明模型来源的五个桌面 Agent（WorkBuddy、千问办公、豆包、DSH、ChatGPT）及 Codex CLI、Claude CLI；未就绪的插件保留显示并给出原因，不会自动替换已选来源。选择“OpenAI 兼容接口”时填写地址和模型名；本地免密服务可以留空密钥。保存表单只修改有变化的字段，空白密钥保留原值，隐藏的 Owner、能力及 AID 配置不会被覆盖。

插件来源配置示例：

```json
{
  "modelProvider": "plugin",
  "modelPlugin": "qwenwork",
  "timeoutMs": 120000
}
```

上述示例省略白名单，使用默认的所有 AUN Peer 和所有已就绪的普通 Agent。

`modelPlugin` 决定个人助理使用哪个插件生成决策，`allowedAgents` 决定允许向哪些 Agent 派发任务，二者独立。桌面来源沿用桌面已登录账号和当前模型，无需填写 API Key；CLI 沿用 daemon 用户的默认模型。WorkBuddy 桌面来源需要 `transport: "cdp"`；CLI 需要先配置独立的绝对工作目录并登录。来源插件及核心都需更新到支持通用模型入口的版本。

同一 AUN 会话的模型上下文保存在个人助理数据目录的 `model-sessions.json` 中，没有按闲置时长失效的计时器。重载后会继续读取；在普通私聊发送 `/new` 会生成新的会话，不带入旧内容（话题内 `/new` 沿用核心的拒绝规则）。最多保留最近 128 个会话，每会话 40 条消息及 120000 个序列化字符，超限按完整轮次删除旧历史。历史包含用户正文和工具结果，请按聊天记录保护本地文件；不写入模型配置密钥或附件二进制。写盘失败会记录警告并保留内存历史，但此时重载可能丢失尚未落盘的内容。

模型会话使用原通道、接收 AID、Peer 与 thread 的逻辑会话及来源 ID 隔离；桌面映射保存在原插件数据目录中，重载后可恢复。模型请求与普通任务共用原插件队列，不发送聊天心跳，不为调用模型启动或重启桌面；用户有草稿、正在生成或等待确认时会拒绝切换。取消先结束个人助理等待；桌面仍在生成时继续占用队列，确认生成结束后才释放，不把迟到正文送入后续会话。

模型返回的 JSON 继续经过个人助理原六轮、八次工具调用上限及参数、工具名、白名单校验，不把 Bridge 管理对象、通道回调或附件交给模型来源。失败回复区分来源、阶段和错误码，固定宿主原因可见，任意异常正文不直接回显。

桌面模型来源沿用客户端已有的文件和工具权限，Bridge 无法统一关闭这些原生能力。个人助理的管理白名单只约束 Bridge 管理工具，不代表桌面客户端运行在无工具环境中。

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

创建失败不会自动重试，也不会在回复中显示密钥库路径、seed 或 token。绑定成功后，将 AUN 配置中的 `agent_plugin` 指向 `personal-assistant`，若配置了非空 `allowedPeers`，需确保发消息的 Peer 在名单中。个人助理投入使用后，可用 `/assistant aid create <aid> [--owner <owner-aid>]` 和 `/assistant aid bind <aid> <agent-id> [--replace]` 显式管理后续身份；省略 Owner 时沿用 AUN 的本地默认 Owner。`--replace` 只替换目标 Agent 自己原有关联；已经绑定到其他 Agent 的 AID 一律拒绝转移，请先通过原管理命令解除旧绑定。

## 能力

经授权的请求可以查询 Agent 能力和 AID、调用白名单中的 Agent、查询 AUN 身份、执行只读 `/sessions` 命令、生成今天工作的小结，以及查看个人助理状态。模型只能通过固定工具访问这些能力，不能提交 URL、Peer、session 或 principal 覆盖字段。

需要确定性地转发给某个已授权 Agent 时，可直接发送 `/assistant agent call <agent-id> <任务>`，例如 `/assistant agent call workbuddy 请仅回复联调标记`。核心会再次校验 Agent 白名单和就绪状态；此命令不经过模型工具判断。

用自然语言询问今天的工作小结时，个人助理通过 `sessions_today` 读取已归档记录，归档采集默认关闭。未归档记录和原生插件历史不会纳入该小结；显式 `/sessions today --summary` 按核心命令读取插件提供的原生历史。会话查询的 `allowFrom` 默认 `[]`（留空接受所有），各项查询和小结均允许读取本机其他 Peer 的记录，旧配置缺少此字段也按全部允许处理。需要限制时设置非空的具体 Peer 名单，名单外的来源使用精确的 `grants`/`nativeGrants`。清单编号仍绑定当前来源和逻辑会话；`/new` 后重新列举即可，默认无需再次授权。只读总结器使用核心独立的 summarizer 配置，不会调用普通 Agent 执行总结。

个人助理仅支持文本输入。模型端点必须是本地管理员配置的 HTTPS 或 HTTP 地址，插件禁止跟随重定向；模型响应和工具结果都有大小及调用次数限制。

子 Agent 返回的真实附件随个人助理最终回复回传，模型仅看到附件元数据；是否发送成功由通道确认。即使后续模型调用失败，已经取得的附件也会随错误说明返回。
