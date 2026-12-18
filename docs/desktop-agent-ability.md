# 桌面 Agent 的 Ability 使用与扩展

WorkBuddy、千问办公、豆包、DSH、DSH Chrome、ZCode、ChatGPT 和 Hermes Desktop 使用同一套桌面 Agent Ability 发布流程。协议以 [AUN 能力开放协议 v1](ability-open-protocol-v1.md) 为准；任务管理能力矩阵及限制如下。

2026-11-10 六个插件的任务 Ability 已完成代码接入和包加载验证；`.246` 真机验证中，WorkBuddy、Hermes、ZCode、豆包通过六项任务管理闭环，千问的 `recent` 通过但 `new` 因桌面自动恢复非空草稿而安全拒绝，ChatGPT 因测试主机没有可用客户端未能验证。完整验收证据见[移植验收记录](verification/2026-11-10-desktop-agent-ability-port.md)。

## 当前可调用能力

各插件均有真实 handler 的 `agent/status/readiness`，参数为 `{}`，结果例如 `{"status":"ready"}`。状态可为 `ready`、`degraded` 或 `failed`，不会输出 CDP 端口、程序位置、凭据等本机信息。

该 handler 读取插件健康状态，不发送聊天消息，不启动或重启桌面程序。AUN 只从当前绑定且已就绪的插件取得可发布定义；离线状态不能据此推断为可远程调用。

各桌面插件以及 Claude CLI、Codex CLI 声明了 `agent/task/run`，复用各自真实的大模型任务入口。八个桌面插件另外注册 `agent/task/recent`、`agent/task/read`、`agent/task/switch`、`agent/task/new`；能力注册表示该插件提供 handler，不代表每种传输、客户端或当前会话都支持操作。各插件的明确范围见下表。

| 插件 | recent | read | switch | new | 范围与限制 |
| --- | --- | --- | --- | --- | --- |
| WorkBuddy | 支持 | 支持 | 支持 | 支持 | CDP 只列出当前已渲染的侧栏项；仅读取可验证的已加载消息，不保证完整。CLI 模式四项管理能力明确返回不支持。 |
| 千问办公 | 支持 | 支持 | 支持 | 支持 | 原生 CDP 通过绑定账号 scope 的桌面 tRPC 提供会话目录和只读正文；切换到其他任务需有唯一且已加载的原生侧栏入口，身份以编辑器上下文与原生查询核对。relay 和 CLI 模式四项管理能力明确返回不支持。 |
| 豆包 | 支持 | 支持 | 支持逻辑选择 | 支持 | `read` 需先从 `recent` 获取会话快照，快照有效 120 秒。`switch` 验证历史 ID 后选择后续 `run` 的原生 conversationId，不改变桌面当前显示。`new` 返回仅供本次选择使用的临时 ID，首次 `run` 后才有真实服务端 ID；桌面空白页变化会使临时选择失效。 |
| ZCode | 支持 | 支持 | 支持 | 支持 | 任务管理委托给 WorkBuddy CDP 适配器；插件激活后使用委托实例，未激活时不能执行。 |
| ChatGPT | 支持 | 支持 | 支持 | 支持 | `recent` 仅列出已加载侧栏；`read` 仅支持当前活动会话中已加载且可验证的正文。会话 ID 同时包含 host 和 id；旧式仅 direct 客户端不支持管理能力。 |
| DSH | 支持 | 支持 | 支持 | 支持 | 桌面版复用本机持久化历史；具体读取范围见后文。 |
| DSH Chrome | 支持 | 支持 | 支持 | 支持 | 复用 DSH 网页实现；recent 仅为当前已加载侧栏，read 仅支持当前活动任务，不代表完整历史。 |
| Hermes Desktop | 支持 | 支持 | 支持 | 支持 | 使用原生 Gateway 会话接口和持久会话 ID；`read` 仅支持仍在 Gateway 内存中的会话，不保证持久归档正文可读。 |

Claude CLI 和 Codex CLI 只注册 `agent/task/run`，不声明 `recent`、`read`、`switch` 或 `new`，也不提供桌面 readiness。

任务能力参数示例：

```json
{"task":"查询上海明天天气，说明日期与信息来源；无法联网请如实说明。"}
```

任务必须为 1 至 20,000 字符的非空文字，结果为 `{"text":"目标 Agent 的实际回复"}`，文字最多 60,000 字符。未通过 `switch` 或 `new` 选择会话时，每次调用使用独立新会话；不接受调用方提供已有会话 ID、工作目录、模型配置或核心管理权限。当前传输不能提供隔离会话时明确拒绝；不会退回桌面旧会话。支持会话选择的插件会按 Provider 与已认证 Peer 隔离选择，并在结果中返回会话 ID。ChatGPT 的任务正文不会被当作本机会话列表或切换快捷命令。

任务可能调用目标 Agent 已有的工具、读写文件、访问网络或执行代码，契约按这些风险声明 `effects`，继续要求 Owner 验证、选择发布和逐次确认。`completed` 表示后端已返回结果；天气是否联网、信息是否准确仍以实际回复为准，接口不会凭空增加目标模型没有的功能。Claude CLI、Codex CLI 仅声明任务能力，不声明桌面 readiness。

## 任务管理能力的通用行为

`/abcall <桌面ID> [--ability <任务能力路径>] <非空正文>` 是管理员的任务文本入口，`--ability` 只核验目标声明后透传正文，不执行同名 Ability handler。它仅接受 `agent/task/run`、`agent/chat/run`、`agent/image/generate`、`agent/video/generate`、`agent/document/generate`。不能写成 `/abcall workbuddy --ability agent/task/new`，也不能靠追加正文将它变成新建会话操作；新建需调用已发布并获授权的独立 `agent/task/new` Ability，参数为 `{}`。管理员目录的 `agents[].abilities` 保留插件全部声明，汇总 `abilities[].path` 只列可用于 `/abcall --ability` 的执行类路径。

以下四项能力只读取或操作真实任务入口，不发送聊天消息：

WorkBuddy 提交正文后，插件先核验输入框已清空及本轮新用户消息的稳定 ID，再回传属于该轮的助手正文、交互或附件；新版回复的用户 ID 关联在虚拟列表卸载用户节点后仍然有效。点击成功、助手消息此前未出现在 DOM 中，都不能单独证明本轮提交成功。发送回执丢失后只恢复连接读取原任务，不重发；始终无法确认本轮用户消息时明确报错，不以历史回复替代。

| 路径 | 参数 | 作用 |
| --- | --- | --- |
| `agent/task/recent` | `{"limit":20}`，可省略；范围 1–50 | 返回 `sessions` 中可验证的 ID、标题、时间说明和 `active`，不切换或发消息 |
| `agent/task/read` | `{"sessionId":"真实 ID","limit":20}`；limit 范围 1–100，可附上一页 `nextCursor` 作为 `cursor` | 返回 `session`、`turns` 和可选 `nextCursor`；只交付用户/助理文字 |
| `agent/task/switch` | `{"sessionId":"真实 ID"}` | 仅切换已有任务，返回 `sessionId` 和标题 |
| `agent/task/new` | `{}` | 新建并选择任务，返回 `sessionId` 和标题，不发送消息 |

调用 `switch` 或 `new` 后，同一 Provider 与已认证 Peer 的 `agent/task/run` 会继续所选任务；会话身份可验证时结果含真实 `sessionId`，需等首次 `run` 才能取得服务端 ID 的插件会先返回明确标记的临时 ID。选择只保存在当前插件实例，重载后清除；不同 Provider 或 Peer 的选择互相隔离。WorkBuddy、ChatGPT 和 DSH Chrome 的网页 `recent` 仅代表当前已加载的侧栏，网页 `read` 只返回可验证的已加载正文；DSH 桌面版可复用本机持久化历史。豆包 `switch` 只选择后续原生定向执行的会话，不切换桌面显示；临时空白任务在桌面状态变化后会失效，插件不会向不确定的任务暗中发送首条消息。空白任务已被其他 Peer 选择时，插件拒绝复用，避免串话。

这四项能力和 `agent/task/run` 一样需要 Owner 选择发布，并且每次调用仍需逐次确认。推荐调用顺序为 `recent` → `switch` 或 `new` → `read`/`run`；读取结果中的 `scope`、`complete` 和 `missingReasons` 必须按实际范围解释，不能把网页侧栏当作完整历史。没有可靠任务条目时明确报错；网页不会为补齐列表而自动展开工作区。每页正文最多 60,000 字符，超限时拒绝而不截断，正文变化后旧游标失效。

Owner 可在对应 Provider 的加密私聊中执行 `/ability list`，核对能力后发布完整选择。DSH 示例：

```text
/ability publish agent/status/readiness agent/task/run agent/task/recent agent/task/read agent/task/switch agent/task/new
```

发布命令替换完整选择；如已发布自定义能力，也应保留其路径。DSH 新建要求新的 ID；若只能复用当前空白任务会明确拒绝，可先切换到有内容的任务后重试。未选择的首次 `run` 仍可使用无人绑定的默认空白页。依赖选择的能力需要透传认证调用者的新宿主与 AUN，旧组合会提示升级。

任务 Ability 现在启用实际附件读取，并通过当前认证 Provider 的 AUN FS 上传，结果可含 `attachments` 数组，每项带 `owner_aid`、`object_key`、`filename`、`content_type`、`size_bytes`、`sha256`。上传入口缺失、上传失败或元数据不完整时明确失败，不再用 `attachments_omitted` 省略后宣称成功。CLI 或网页传输仍只交付自身实际支持的内容。

新增具体入口均复用 `agent/task/run` 的处理、会话隔离及参数/结果契约，参数仍为 `{"task":"自然语言要求"}`：

| 路径 | 声明的桌面插件 |
| --- | --- |
| `agent/chat/run` | WorkBuddy、千问办公、豆包、DSH、DSH Chrome、ZCode、ChatGPT、Hermes |
| `agent/image/generate` | 豆包、WorkBuddy、千问办公、ZCode、ChatGPT |
| `agent/video/generate` | 豆包 |
| `agent/document/generate` | 豆包、WorkBuddy、千问办公、ZCode、ChatGPT、DSH 桌面 |

具体入口说明任务用途，不能增加桌面模型或当前账号未具备的生成能力；是否生成成功仍以真实回复与附件为准。DSH Chrome、Hermes 没有附件生成入口。每条路径需 Owner 独立选择发布与授权，旧 task/run 授权不自动扩展到新路径。PA 通过 `ability_list` 自动汇总本机绑定 AID，并通过 `abilityProviderAids` 登记跨机 Provider，详见[聚合调用说明](aun-ability-call-flow.md)。

## 为各插件增加能力

在本工程**源码根目录**执行下列命令，按需选择其中一个插件；这些命令用于开发源码，不能在普通目录或全局 npm 安装目录直接增加业务功能：

```bash
# 使用当前源码构建的 CLI，避免误用尚未包含此功能的全局版本。
npm run build
node dist/src-ts/cli.js ability add doubao agent/example/read --name 示例读取
node dist/src-ts/cli.js ability add qwenwork agent/example/read --name 示例读取
node dist/src-ts/cli.js ability add dsh agent/example/read --name 示例读取
node dist/src-ts/cli.js ability add dsh-chrome agent/example/read --name 示例读取
node dist/src-ts/cli.js ability add zcode agent/example/read --name 示例读取
node dist/src-ts/cli.js ability add chatgpt agent/example/read --name 示例读取
```

全局 CLI 更新到包含本次改动的版本后，也可在源码根目录使用 `aba ability add <plugin> <path> --name <名称>`。WorkBuddy 原命令继续有效。

命令读取所选插件的 `ability/generated` 清单，不在 CLI 中固定插件名单。新增插件采用同样目录和清单约定，并在插件实例中装配能力工厂后，即可复用此命令。

每个插件的结构如下：

```text
src-ts/plugins/<plugin>/ability/
├── index.ts                       # readiness 与已启用的扩展能力
└── generated/
    ├── manifest.json              # mab.<plugin>-abilities.v1，本地生成记录
    ├── index.ts                   # 由命令维护的静态注册表
    └── ability-<16位哈希>/index.ts # 能力契约、enabled 和 handler
```

其中 `agent/example/read` 是逻辑能力路径；哈希目录只用于本地源码存放。不同插件可使用相同 path，单个插件内不允许重复。清单和写锁按插件隔离；注册表与清单不一致时拒绝覆盖，写入失败继续使用已有回滚处理。

生成模板初始为 `enabled = false`，不会进入插件能力列表或 AUN 的可发布列表。开发者应依次完成：

1. 在生成模块中实现 handler，校正参数、结果 schema 和 `effects`；需要中断时使用调用上下文的 `signal`。
2. 为实际执行、失败和输入边界增加测试，验证后再将 `enabled` 设为 `true`。只改变开关仍会得到“尚未实现”的明确错误。
3. 执行 `npm test`、`npm run build:packages`，按工程发布门槛验证并更新对应插件包。
4. 插件升级或安全重载后，由 AUN Owner 明确选择并发布。源码生成和启用都不会自动公开能力。

DSH Chrome 复用 DSH 的 readiness 和共享任务实现，维护自己的生成清单，不暴露 DSH 桌面版新增的扩展项。共享任务 handler 在插件实例上追加，生成注册表只维护扩展项。WorkBuddy 的清单 schema 和原有注册行为保持兼容。

## 通过 AUN 发布并让 Peer 发现

1. 在 ABWeb → Channel 设置 → AUN 中，将 Provider AID 关联到目标桌面插件，确认插件与 AID 就绪；在 AUN 配置中为 Provider 设置 `ability_owners`。
2. Owner 通过该 AID 的加密私聊发送 `/ability list` 查看能力，再发送 `/ability publish <路径...>` 发布完整选择，例如 `/ability publish agent/status/readiness agent/task/run`。发送任一有效管理命令会验证已配置 Owner 的 AUN 身份；未配置 Owner 时不能从消息中自动认领。
3. 独立 Peer 从 `<provider-aid>:/.well-known/ability/index.json` 发现能力，按 `detail_ref` 读取 L3 并校验契约，再进行在线发现和加密 Ability 调用。
4. 新调用会在 AUN 私聊中向 Owner 发送完整请求、参数、影响、执行目标、操作键和确认指纹。Owner 可按通知中的 `/ability approve <操作键> <确认指纹>` 或 `/ability reject <操作键> <确认指纹>` 处理单项。
5. Owner 可发送 `/ability pending` 获取当前 Provider 的固定待确认清单，再回复“确认”或“拒绝”逐项处理该清单。之后新到的请求不会加入已经展示的清单；插件重载后需重新读取清单。调用最晚启动时间仍受原协议 TTL 限制。

FS 路径由既有 AUN 发布端生成：

```text
<provider-aid>:/.well-known/ability/index.json
<provider-aid>:/ability/definitions/<definition_id>/<ability_path>.json
```

`/.well-known` 提供发现入口，`definition_id` 标识精确契约，本地 `generated` 目录不参与远端寻址。模板生成不等于 FS 已发布，公开索引可读也不等于调用已获授权。普通聊天白名单留空接受全部，不会替代能力发布授权和逐次确认。

PA 可用 `ability_discover(providerAid)` 发现所选能力，再用 `ability_call(providerAid, path="agent/task/run", params={"task":"…"})` 提交请求。无需将远端 AID 绑成本机 Agent。`pending` 表示等待 Provider 的 Owner 批准，不能当作执行结果；真实验收须收到同一次调用的最终回包。实施步骤见[任务能力计划](superpowers/plans/2026-11-06-agent-task-ability.md)。
