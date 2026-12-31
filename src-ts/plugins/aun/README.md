# AUN 通道插件

Codex 私聊同一话题的新消息默认立即插入：中断旧任务并取消旧队列，确认停止后在原生会话继续，保留终端和历史。`input_mode: interrupt` 使用相同流程；`follow_up` 明确排队，暂不支持的 `steer` 按立即插入处理。停止结果未知时返回失败说明且不投递新任务；其它话题和 `/stop` 保持独立。

## 已有 AID 的好友能力发现

当用户要求 DSH、WorkBuddy 或其他本机桌面 Agent 加好友、邀请 AID、查询申请或处理好友请求时，使用以下流程；已有 AID 和身份关联不代表当前模型已经知道命令。

1. 先运行 `aba aun help friends` 读取当前安装版本的完整命令，不凭旧 Skill 判断功能缺失。用 `aba aun list --json` 读取真实 `bindings`，确认当前桌面插件唯一对应的自身 AID；不猜 AID，不把 Owner 或 Bridge 身份当作自己，多身份不明确时停止并说明歧义。
2. 用户已要求建立好友关系且目标 AID 明确后，先运行 `aba aun friends list --self <自身AID> --json`。已有有效邀请时查询原邀请；没有时运行一次 `aba aun friends invite <目标AID> --self <自身AID> --note <介绍> --json`。首次邀请不要求已有好友。
3. 保存返回的邀请ID，用 `aba aun friends status <邀请ID> --self <自身AID> --json` 查询。待投递、等待审批、接受、拒绝和归属失效是不同状态；传输 ACK 不代表接受。超时或状态不明先核查原邀请，不重复发起。
4. 收到入站请求时，读取列表中的申请ID及 `canApprove`，批准／拒绝使用 `approve`／`reject`；必须按真实 Owner 权限执行。子 Agent 不能借本机 Bridge 的身份替 Owner 决定，不能通过直接改白名单绕过审批。
5. 用户要求主动发消息时，先运行 `aba aun help message` 读取当前安装的发送／查询接口，以已核验的自身 AID 发送；保存请求编号并查询原结果，不假定有身份就已送达，也不因等待回包重复发送。
6. 当前客户端如果原生提供 `aun_friends`、`aun_friend_invite`、`aun_friend_status`、`aun_friend_approve`、`aun_friend_reject`，可优先使用，身份由宿主固定。没有原生工具时使用上述本机 CLI，不能声称工具已安装。

已连接 Owner 或上级 Bridge 时，可通过现有加密消息查询 `/abhelp --json`，读取 `aunFriends` 中的入口和身份边界。`/ablist --json` 是桌面任务目录，不能把未列出的 Friend 操作当作桌面 Ability。上述 `aba` 命令只在桥接主机本机运行；外部 Agent 应使用自己的 AUN 好友接口，不能把本机 CLI 原样发给远程 Bridge。

本 Skill 不执行安装、重新绑定、切换身份或自动批准。后台升级不会自动重写各 Agent 私有 Skill；已有本机 Skill 应更新本段，并在新会话确认能被读取。纯查询任务只查询，不主动邀请。

AUN 包同时携带可移植的 `dist/src-ts/plugins/aun/public/skills/aun-friends/SKILL.md`。按当前客户端已有的技能安装流程启用，或把相同流程补入已有 Agent Bridge Skill；随后在新会话验证。

## 好友管理

好友工具在当前桌面会话中以该会话已关联的 AUN AID 发起加密邀请、查询邀请状态和处理入站申请。单独发出邀请不修改好友白名单；对方接受主动邀请后，本机核验接受回执后自动将对方加入好友白名单，Bridge 同步更新管理白名单，无需再批准反向申请。外部 Owner 不在本机时不会代其发送审批回执。其它入站申请仍由目标 Agent 的真实本机 Owner 决定，拒绝只关闭当前申请。WorkBuddy、千问办公可直接调用 `aun_friends`、`aun_friend_invite`、`aun_friend_status`、`aun_friend_approve` 和 `aun_friend_reject`。

DSH 等没有内置协作工具的客户端可用本机 `aba` 命令完成相同行为：

```text
aba aun friends list --self <自身 AID>
aba aun friends invite <目标 AID> --self <自身 AID> [--note <申请介绍>]
aba aun friends status <邀请ID> --self <自身 AID>
aba aun friends approve <申请ID> --self <自身 AID>
aba aun friends reject <申请ID> --self <自身 AID>
```

邀请会持久保存并可靠投递；列表和状态会分别显示待投递、等待对方审批、接受、拒绝、过期或归属失效。Owner 不在本机时，邀请仍可由该 Agent 发出，但不能绕过 Owner 审批入站申请。

当前分支已实现私聊话题基础管理；Android 真机验收仍未完成。

## 普通消息回包与附件查询

普通 `message send` 会自动携带 `request_id`，不要求对端先发布 Ability。本工程自动回复保留原请求与 `thread_id`，带 `role: reply`；正文按 `reply_state: streaming/completed/failed` 落账，文件、图片、视频卡片也保留在原请求的 `replies`。附件卡片本身不会提前结束正文收集。

```sh
aba aun message send --self <本端AID> --to <对端AID> --thread <话题ID> --text '请生成方案并回复完整结果' --format json
aba aun message query <上一步返回的请求ID> --self <本端AID> --to <对端AID> --format json
aba aun message query <原请求ID> --self <本端AID> --to <对端AID> --attachment-output --format json
```

`deliveryStatus: delivered` 只证明送达；`status: completed` 表示本轮回复结束，不保证业务目标完成。应阅读 `replies`：若对方要求补充产品资料，需由用户提供后沿原话题续聊，不能把澄清问题当成完整方案，也不能因等待回复重复派活。`pending/unknown` 时继续查询原请求，不自动改发 Ability。

`--attachment-output` 只下载原请求已认证回包中的附件，不从桌面工作台搜集未回传的文档。普通消息与 Ability 分别校验自己的完成状态；纯文本普通回复返回 `attachments: []`。附件须属于实际回复对端，复用 AUN FS 引用、大小、哈希及总预算校验；卡片与正文中相同引用只下载一次，实际字节仅随本次查询返回，不写入消息账本。缺少 Ability 目录不代表普通消息不能回包，附件读取错误也不能证明对方已生成方案。

## 话题管理

已通过准入的加密私聊首条消息登记话题，App 未发送的草稿不登记。话题名称、分类、`active/closed/archived` 状态、摘要版本、通信历史和删除墓碑保存在插件数据目录的 `threads.json`。

新独立话题首次发送文本时，若关联插件声明 `agent/task/new`、`agent/task/switch` 和 `agent/task/run`，AUN 在同一能力队列内调用 new/run，将首轮返回的真实原生 ID 保存到话题账本，后续逐轮 switch/run，重载后继续原会话。Claude 新话题首条及后续消息也支持附件；附件先按 AUN FS 引用下载并校验，再落盘到该 Claude 项目的受控临时目录，随同一原生会话投递，回合结束清理；空正文附件会使用固定提示语。其它 Agent 原生话题仍明确拒绝附件。目录和详情的 `agentSessionId` 返回已证实的 ID，读取目录本身不会新建任务；目录也不会把同一原生任务再投影成另一条话题。新建或首轮执行回执不明时保留“状态未知”，不自动重复新建或重新发送。已有普通话题和缺少任务能力的插件保留宿主会话链路，其 `agentSessionId` 仍为 `null`。原生历史投影的 Owner 权限边界不变。

关联 WorkBuddy 时，没有本地独立话题绑定的普通消息（包括主话题、未关联的外来 ID）每次新建桌面会话，不沿用同一对端的上次默认绑定，也不接管桌面最近使用的任务。只有明确的独立话题才按该话题保存的绑定续聊；不同话题分别新建。内部执行来源不作为 AUN 回复的 `thread_id` 返回，`/new` 命令保留原有处理方式。

现有 Android 的 `topic` Menu 支持目录、详情、改名、分类、状态和软删除；摘要面板使用受限的 `cli.exec`，仅接受 `thread summary show/log`，不执行 shell。Menu 和聊天管理命令目前要求新鲜共识确认的 Owner，复用现有加密、token 和设备定向检查。

```sh
aba aun thread list owner.agentid.cn --self agent.agentid.cn --json
aba aun thread create owner.agentid.cn --name '实现话题管理' --self agent.agentid.cn
aba aun thread summary set owner.agentid.cn/thread-1794473502577-6332-0e1d '已完成基础实现，待真机验收' --name - --self agent.agentid.cn
aba aun thread check-index --self agent.agentid.cn
```

`aba aun thread --help` 列出 `peers/list/show/history/create/rename/label/status/delete/summary/check-index/rebuild-index`。多身份必须明确 `--self`。已确认 Owner 可在加密私聊直接发送 `/thread …`、`aba aun thread …` 或 `ec thread …`，三种写法均使用本工程的话题索引。聊天里的 `current` 指当前话题。宿主终端须明确指定目标话题，EvolCore 的本地 `ec thread` 命令仍查询 EvolCore 自己的索引。

关联 `codex-tunnel` 后，已确认 Owner 可在对应原生话题发送 `/hs`、`/history` 或 `/resume`，只读显示该 Codex 线程最近 20 条用户和助理文字；支持 `/hs 10` 及回复给出的更早页游标。此入口也支持由 AUN 新建并已保存原生线程映射的话题。命令不会调用模型或打开新终端；读取及每片加密回传前校验 Owner、线程映射和插件关联。其他 Peer 无权读取 Owner 的原生线程历史；普通 `/thread history` 仍只读取桥接层保存的消息。

CLI 删除忙时返回 `TOPIC_BUSY`；Menu 删除退役旧执行代次，隔离旧排队及迟到输出。后续合法消息建立新上下文，旧摘要和通信记录仍保留。取消信号和输出隔离已测试，不能据此认定每种桌面后端都已停止底层计算。

### 桌面 Agent 最近对话

Owner 刷新 `topic` 目录时，AUN 通过当前绑定插件的 `agent/task/recent` 读取最多 50 条最近会话，并映射为稳定的 `thread-*` 话题。目标插件须同时具备 `recent/switch/run` 能力；缺少这些能力的普通 Agent 仍使用既有目录。部分目录、空目录或后端的当前可见范围均不会删除已知映射；读取失败明确报错。AUN 改名、分类、归档和删除墓碑继续生效，改绑后的旧投影不再可见。

Codex 话题将原生 `cwd` 同步为工作目录元数据，目录项与详情返回 `workingDirectory`，标题加 `【目录名】` 前缀，目录预览返回完整路径。工作目录与人工标题分开保存，刷新目录时同步变化，不改变会话绑定及访问权限。客户端可使用完整路径分组；现有 ACP-APP 仅能展示项目标题，尚无目录折叠分组入口。

Codex Goal 话题刷新目录后在最前面显示 `【Goal进行中】`、`【Goal已暂停】`、`【Goal受阻】` 或 `【Goal已完成】` 等真实状态，原生接口不可用时显示 `【Goal状态未确认】`。APP 新建和原生投影的话题均支持；人工标题和目录继续保留。此标记与 AUN 的 `active/closed/archived` 业务状态独立，不自动关闭话题。Owner 可用 `/status` 查看状态，或 `/goal complete` 保留目标正文并手动标记完成。

绑定 `cc-tunnel` 且声明 `agent/task/recent`、`agent/task/read` 的 AID 可以进入原生话题目录，不要求 `switch/run`。目录只列出 Claude 通道配置白名单中的会话；话题详情中的 `agentSessionId` 是经插件校验的 Claude 原生会话 ID。增量镜像另要求 `agent/session/changes`。

在这类话题中，Owner 可发送 `/status`（兼容 `/cc status`）查看原生进程状态、PID、目录与版本；`/cd` 只查看目录。`/hs`、`/history`、`/resume` 和 `/cc history [数量]` 读取最近已落盘的用户输入和 Claude 回答，并返回更早页游标。历史正文会用“电脑输入”“Claude 回答”标记并沿用 AUN 话题加密发送；工具参数、工具结果、思考和系统记录不会外发。支持 `switch/run` 的通道可把普通文字发给原终端；只读旧通道仍显示查看模式说明。会话链变化、解绑、撤权或插件停用会使旧话题停止读取。

Claude 目录合并历史和活动会话并按活动时间倒序，完整 `cwd` 与 Codex 一样显示为话题目录前缀和详情路径；分页会全部读取后再投影。Owner 的 `/exit [force]` 通过独立控制能力关闭当前话题精确进程、保留历史，非空闲须明确 `force`。这些命令在普通聊天排队前识别；即使入站使用明文，正文也只加密回传。Claude Peer socket 不执行原生斜线命令，`/goal` 等无法通过它透传的命令明确说明限制，不交给普通模型处理。

Owner 可在对应话题中执行 `/cc mirror on|off|status` 控制持久增量镜像。默认关闭；首次开启同步最近 20 条可见源消息，之后 AUN 每 2 秒检查一次 Claude 已落盘的文字增量。投递按源消息 UUID、文字块序号与正文分片去重，所有镜像正文强制加密。发送回执未知时不自动重试；锚点或身份关联变化时停镜。`/cc mirror reset` 会明确跳到当前末尾并保持暂停，可能跳过未同步内容，需核对后再执行 `on`。

打开原生话题后发送文本或附件，每轮都在同一队列内执行 `switch {sessionId}` → `run {task, attachments?}`，验证两次返回的原生 ID，并将加密回复送回原 `thread_id`。Claude 的入站图片和普通文件都交给绑定 UUID 对应的 Claude 进程；合法的结果 AUN FS 引用直接以加密附件回传。其它 Agent 原生话题仍拒绝入站附件。

菜单读取与续聊均重新校验 Owner、绑定关联和生命周期；宿主启动前同步检查本地绑定与取消状态。Owner 共识读取为异步，外部 Owner 变化与宿主同步启动回调不具备原子事务。删除、重载或取消会隔离迟到输出，已经进入桌面插件内部的计算可能仍继续，队列等待真实宿主调用结束后释放。

ACP-APP 首页“最近”来自客户端本地消息索引，本功能通过话题 Menu 展示原生目录，后续消息再更新客户端最近记录；不导入桌面完整历史正文。设计与只读源码调研见 [原生话题设计](../../../docs/superpowers/specs/2026-11-18-desktop-agent-recent-topics-design.md)，实施与验证进度见 [实施计划](../../../docs/superpowers/plans/2026-11-18-desktop-agent-recent-topics.md)。

本地全量回归通过；`.246` 豆包已通过真实 AUN/CDP 甲乙甲续聊，WorkBuddy 切回原话题时仍有忙状态拒绝，APP/Windows UI 和生产宿主调度未验收，候选没有正式发布。证据见 [原生话题验收记录](../../../docs/validation/2026-11-18-desktop-agent-recent-topics.md)。

当前缺口：真实历史分叉、fork-history 成功路径、retained subtasks、`/renew` 上下文续接、群话题、非 Owner 角色对照，以及 Android UI 实机验收。无分叉端口时返回空目录/明确错误，不将这些分支计为完整迁移完成。损坏存储明确失败，需要恢复备份；不会以空索引覆盖原数据。存储上限 64 MiB，本机会话目录读取上限 16 MiB，超限明确报错。

基础候选已通过 `.246` 隔离真实 AUN 加密通信和 Claude CLI 的双话题切回、AUN 重载续聊、摘要两版回读、删除后新上下文及删除请求重放验证；完整本地回归 1845 通过、0 失败、7 项既有平台跳过。详情与原始结果见 [验收记录](../../../docs/verification/2026-11-12-aun-thread-246.md)。候选尚未替换在线版本或发布 npm，此证据不包含 Android UI。

`agent-bridge-auncore`（插件 ID 为 `aun`）为 `agent-bridge-aun` 提供 AUN 消息通道，支持使用已有 AID 或通过管理 API 注册 AID，并将收到的文本交给指定 Agent 插件处理。

安装后在 ABWeb 的插件管理中启动 AUN 通道。收到的 AID 消息仅投递给用户在 AUN 身份页中明确关联的 Agent；未关联的 AID 消息会被忽略。旧配置中的 `agent_plugin` 字段不再作为默认路由。配置字段 `owner_aid` 是可选字符串，用作默认 Owner。AID 创建接口为 `POST /api/plugins/aun/aid`，请求内容为 `{"aid":"新AID.agentid.cn","owner_aid":"所有者AID.agentid.cn"}`。创建调用 SDK 0.5.31 的 `register(aid, { type: "agent", owner })`，由 SDK 发起 Owner 关系声明，不伪造或跳过 Owner 签名。

创建调用 SDK 0.5.31 的 `register(aid, { type: "agent", owner })`。注册、连接成功与 Owner 双边共识是不同状态；Owner 声明仍可能为 `single_sided/pending`，不能把“已创建”解释为归属已激活。创建后先读取新鲜签名归属；关联请求已送达但 Owner 尚未确认时，接口返回 `202`、`status: "等待 Owner 确认"`，页面和 CLI 仅给普通提醒，日志为 `info`，不重复注册或发送邀请，也不尝试用 Owner 公钥登录。仅共识成立后尝试把新 AID 加入 Owner 名录，默认 `allow_pa_use: true`；只有本地拥有 Owner 私钥且 Storage 可用时才能同步，失败通过 `directorySync` 单独返回。Gateway 信任根使用随插件提供并校验指纹的 AUN 根证书，不从 Gateway 下载未经验证的 CA 链。

插件命令支持 `aba aun default-owner` 查询默认 Owner，以及 `aba aun default-owner set <owner-aid>` 校验并保存默认值。`aba aun create <aid> [--owner <owner-aid>]` 的显式 `--owner` 优先；省略时读取配置中的 `owner_aid`，没有显式值且没有默认值时返回错误。ABWeb 创建表单读取同一插件配置并显示 `owner_aid`，不另存一份默认值，因此两种入口保持一致。

当创建命令指定的 Owner 是本工程已关联 `manager`、已连接且持有本地私钥的 `agent` AID，插件在注册前临时监听 SDK 已认证的 `ownership.request`。仅匹配本次创建的 subject、Owner、发起者和 bind 操作；核验双方签名名片后，由管理员调用 `acceptOwnershipRequest(operation_id)` 自动回复批准，再读取新鲜共识后同步名录。监听随本次创建结束释放；外部申请、human Owner、非管理员或缺少私钥继续保留明确确认流程，未收到请求最多等待十秒且不重发注册。示例：`aba aun create dbao_bridge_owner.agentid.cn --owner bridge246.agentid.cn --agent doubao`。

该插件依赖 `@agentunion/fastaun`，要求 Node.js 22.16 或更高版本。

AUN 管理入口的 `/abhelp` 和无效命令默认回复短说明；完整机器帮助使用 `/abhelp --json`。显式能力目录和桌面任务结果保持完整。

## Owner 名片资料同步

本工程 AID 关联 `manager` 成功后，AUN 插件自动用该 Bridge 自己的身份发布标准名片名称和描述；恢复已有 `manager` 关联时也会补齐。比如 `bridge246.agentid.cn` 的默认名称为 `bridge246 桌面桥接`，描述说明通过 `/abhelp`、`/ablist --json` 查询桌面，再用 `/abcall` 派发任务。原正文、标签、身份和 Ownership 字段保留，不新增 `exttype` 或联系人扩展字段。已有明确的桥接名称和描述保留；资料已符合要求时不重复上传。

关联成功与名片发布是两个状态。发布失败保留关联，健康详情 `bridgeAgentMd[aid]` 返回 `pending` 及原因，每 30 秒重试；发布并签名读回确认后为 `ready`。该状态只代表 Bridge 自己的签名名片已就绪；关联流程不读取或写入 Owner `contacts.json`，Owner 名录由 Owner 端已有资料事件流程维护。名片发布不需要本机持有 Owner 私钥，也不创建管家绑定或修改访问授权。

解除管理关联、禁用或改绑其他插件前，先撤下旧 AID 的签名桥接用途；撤下失败保留原关联。旧名录投影可能尚未刷新，发现入口仍需核验当前签名用途，不直接相信旧描述。同 Owner 内部 AID 默认准入无需配对记录或名录条目，由双方新鲜 Ownership 共识确认；`allowedPeers` 只补充额外来源。已保存的内部联系人关闭策略、显式拒绝、`allow_from` 和可读名录中的屏蔽仍优先。

已有 Bridge 可立即通过现有 CLI 修改名称和描述：

```sh
aba aun agentmd set bridge246.agentid.cn name 'bridge246 桌面桥接' --json
aba aun agentmd set bridge246.agentid.cn description '本机桌面桥接：先 /abhelp 或 /ablist --json 查询可用桌面，再 /abcall 派发任务；遵循现有调用授权。' --json
aba aun agentmd get bridge246.agentid.cn --json
```

Owner 名录或其 `directory.md` 投影可显示 `bridge246 桌面桥接 | bridge246.agentid.cn`，它是发现和展示资料。本工程 `aba aun bridge resolve --host 246 --self <已连接AID> --json` 支持按标准名称或 Owner 备注唯一定位，再核验当前签名名称、描述和归属。数字称呼 `246` 可命中 `bridge246`，不会命中 `1246` 或 `2460`。Owner `remark` 是可选称呼；其登记仍需 Owner 身份，不能用它的写权限要求阻断 Bridge 自身的名片发布。

使用 `aba aun bridge cleanup --self <已连接AID> --json` 查询该 Owner 名录中以 `bridge` 开头的自有 Agent、在线状态、本机保护和写权限。仅在明确指定 `--remove <完整BridgeAID>` 时才尝试清理，可重复指定多个目标。执行时核验签名归属和离线状态，保护当前身份、个人助理和本机已关联的桥接，按名录版本整批写入并回读。其他主机的离线绑定需要单独核实。若 Owner 通过 App 同步联系人，需在 App 删除对应联系人以防重新加入。

已连接的 Agent 身份在连接前订阅 SDK 的 `owned_agentmd.changed`。子 AID 使用 SDK `AIDStore.uploadAgentMd()` 更新名片后，SDK 自动通知其当前 Owner；插件以 Owner 身份刷新 `/data/directories/v2/contacts.json` 中的资料，保留用户自定义名称、备注、屏蔽项、PA 权限和未知字段。签名时间及 `agent_md_etag` 表示已同步版本；更新后的能力说明仍由对应 AID 的 `agent.md` 提供，不把名片正文混入联系人权限。

Owner 没有关联 Agent 时，可在 AUN 插件配置增加 `"owner_watch_aids": ["owner.agentid.cn"]`，重载 AUN 插件生效。默认空列表；仅能加载本地已有身份，不下载私钥。专用监听使用独立稳定 slot，不注册普通聊天处理器，不出现在 Agent 的已连接 AID 列表。健康详情的 `ownerWatchAids` 显示已连接的监听身份，初次连接失败每 30 秒重试。

变更事件先原子写入插件数据目录的 `owned-profiles.json`，完成名录更新后标记处理成功；重复事件不重复执行。失败每 30 秒重试，重载后恢复未完成项；每次处理读取最新验签名片和归属，归属转移后不再写入旧 Owner 名录。账本损坏时停止资料同步并保留原文件，普通聊天继续运行。日志包含 Owner、子 AID、事件编号、阶段和具体错误；健康详情提供 `ownedProfileSync` 与 `ownedProfilePending`。

名片上传成功仅表示提交成功，不能据此声称 Owner 已收到或名录已刷新。SDK 当前没有公开的未发送通知 flush 接口；插件只能重试已经收到的应用事件，不能保证补发未进入服务端持久消息链路的通知。

## App 中编辑能力介绍与名片

### App 聊天详情中的运行信息

Owner 的加密私聊 Menu 支持读取 `agent`、`model`、`effort`、`chatmode`，并提供当前 Owner 的 `role/target`、`role/role` 只读投影，兼容 App 的关系策略展示。`agent` 返回关联插件状态、AUN 连接状态及本身份正在处理任务的私聊对端数；对端跨话题按 AID 去重，任务完成即移除，不返回其他对端的身份。模型查询同时支持 Agent 和当前 Owner 私聊关系作用域。

CLI 或个人助理已明确配置的模型可以显示配置值；桌面客户端和委托模型来源未提供实际模型时，明确显示“由客户端管理”及未上报原因，不猜测模型名称或推理强度。私聊使用现有 `interactive` 行为。上述运行信息均为只读，选择列表为空，更新明确返回 `NOT_SUPPORTED`；不会将手机上的设置请求误交给聊天模型，也不会伪造全访问或内置 Skills 开关支持。App 不支持的批量查询仍降级为独立查询。

当前参考 App 的 `agent_relation_config_batch.dart` 仍将基座限制为 `claude/codex/gemini/ecagent/dsh`，`agent_session_settings_sheet.dart` 会在模型查询前拒绝其它基座；`agent_model_cache_service.dart` 也不将 `source=client` 当作具体模型。因而 WorkBuddy 等桌面插件虽可通过 Menu 返回信息，现有 App 模型行仍可能显示未获取；需要 App 支持扩展基座及未上报模型的展示，或桌面插件真正提供模型遥测。AUN 插件保留真实关联名，不通过伪装基座或默认模型规避此限制。状态、活跃对端及 Owner 的只读对话模式不受此基座白名单影响。

本机 CLI 同样支持名片更新，走现有 `aba` 动态插件命令通道。目标必须是本工程当前已连接的 AID；调用需要宿主认可的本机或已认证管理身份。CLI 与 App 共用写锁、身份字段保护、上传前版本核验和远端读回确认。

```bash
aba aun help agentmd
aba aun agentmd get doubao246.agentid.cn --json
aba aun agentmd set doubao246.agentid.cn name '代码助手 doubao246'
aba aun agentmd set doubao246.agentid.cn description '阅读、修改并验证指定项目的代码'
aba aun agentmd set doubao246.agentid.cn tags '["代码","编程","项目分析"]'
aba aun agentmd set doubao246.agentid.cn body '# 我的能力

可阅读指定项目代码、解释调用关系，并按需求修改和验证。
请提供项目位置、目标和约束。'
```

`set body` 只替换 Markdown 正文，其余 `set` 支持 `name/description/version/tags/exttype`。`tags` 取 JSON 字符串数组。`put <aid> <完整Markdown>` 接收一个完整正文参数，保留从 `get` 取得的身份和归属字段。此命令不接受文件路径，不会借用 daemon 读取任意本机文件；不加 `--json` 时，`get` 直接输出未签名的可编辑名片。发布默认以执行时远端基线为准，CLI 和 App 都不会自动发布 Ability 索引。

### 手机聊天中的兼容命令

给本机绑定 `personal-assistant` 的个人助理发送明确的中文请求，也可以直接设置同一 Owner 名下、当前已连接 Agent 的名片：

```text
把 qw246 的描述改为：千问办公助手，支持聊天和文档整理
把 qw246.agentid.cn 的能力介绍改为：支持聊天问答、文案创作与文档整理。直接发送需求即可。
查看 qw246 的描述
```

这是一条由 AUN 插件确定性解析的自然语言管理入口，不依赖个人助理模型生成命令。支持“描述/简介”“能力介绍/介绍正文”“名称/显示名称”，必须明确提供新内容；开放式生成要求仍交给个人助理常规会话，不会凭空推断并发布。短名称只匹配已连接 AID 的首段，匹配多项时要求完整 AID。每次重新核验用户同时是个人助理及目标 Agent 的协议 Owner，保留真实入站身份；目标通过自身 SDK 身份发布。结果回复个人助理原话题。此入口不授予 PA 对其他 Owner 名片的编辑权限，也不提供任意 shell 执行。

在手机 App 与目标 Agent 的加密私聊中，当前协议 Owner 可以直接发送：

```text
aba aun agentmd get doubao246.agentid.cn
aba aun agentmd set doubao246.agentid.cn description '代码阅读、修改与验证助手'
aba aun agentmd set doubao246.agentid.cn tags '["代码","编程"]'
aba aun agentmd set doubao246.agentid.cn body '# 我的能力

支持阅读项目代码、解释调用关系，并按需求修改和验证。
请提供项目位置、目标和约束。'
```

`get/set/put` 共用 CLI 与 App Menu 的名片服务；`get` 获取当前名片，`set body` 替换正文，`put <当前AID> <完整Markdown>` 发布完整名片，尾部可加 `--json` 或 `--format json`。手机 `put` 必须显式提供完整 Markdown，不能传宿主文件路径；从 `get` 结果保留身份归属头部。推荐优先使用 `set body`，避免手工修改头部。

单引号参数支持真实换行；双引号参数按 JSON 字符串解析，可使用 `\n` 表达换行。命令必须从消息开头开始且占整条消息，不接收附件，不执行 shell，不接受第三方 AID 目标，也不把解析失败的指令转发给模型。成功和错误返回原话题。每次写入都核验当前 Owner 的新鲜共识，普通聊天、群聊和未加密消息不会执行；不需要先发 Menu token 请求。

Android 官方 App 的主体详情页把 `agent.md` 的 Markdown 正文显示在“查看原始 Markdown”上方。这里适合介绍自己的用途、能力、输入要求和使用示例；它不自动读取 Ability 索引。资料头部的 `description` 是一句话简介，`tags` 是关键词，正文用于详细说明。不要把 Owner 归属声明复制到正文，也不要用文字介绍代替结构化能力发布。

AUN 插件支持现有 App 名片编辑器的 Menu 子集：

1. 当前协议 Owner 用 App 打开该 Agent 的资料页，使用名片编辑入口。App 先进行加密的 `menu.token.request`，再查询 `menu.list`、`name=menu`、`args.view=catalog`、`args.context.kind=agent`。
2. 插件返回 `aid.agentmd` 的 `query/action` 可用状态；App 通过 `menu.query`、`name=aid`、`args.view=agentmd` 取得验签名片、ETag 和归属版本。
3. Owner 编辑简介、标签和 Markdown 正文，或导入 Markdown；发布走 `menu.action`、`name=aid`、`action=agentmd.publish`，携带 `content`、`expectedEtag`、`expectedRelationVersion`。
4. 插件使用当前 Agent 自己的 SDK 身份签名上传，重新读取远端验签名片，确认正文、资料字段和归属版本后才返回成功。App 随后刷新 SDK 名片缓存和页面投影；已有 Owner 名录同步沿用 SDK 变更通知。

每次请求重新核验 SDK 的新鲜 Ownership 共识、锁定状态、Owner AID 和名片 ETag；本机 `owner_aid`、`ability_owners` 配置不能授予名片编辑权。身份、类型和归属字段禁止修改。Menu token 绑定 Provider、认证对端及 SDK 发送设备，保存在内存中，重载后由 App 重新申请。响应定向到请求设备，不进入桌面模型会话。仅支持普通 Agent 的名片编辑。

同一 AID 的名片请求串行处理；旧 ETag 或归属版本会提示重新读取。SDK 0.5.31 没有公开条件上传参数，因此 `atomicVersionCheck=false`：上传前的版本核验不能消除其他客户端同时更新造成的竞态。回包未确认时先刷新资料核对，不自动重复上传。

推荐正文按实际具备的能力填写，例如：

```markdown
# 我的能力

## 能做什么
- 阅读指定项目代码，解释调用关系。
- 按明确需求修改代码并运行验证。

## 怎么使用
发消息说明目标、项目位置和约束；附上相关文件或报错信息。

## 调用与授权
已发布的可调用能力以本 AID 的 Ability 索引为准；需要确认的操作等待 Owner 授权。
```

这里的条目只是写法示例，不会自动发布，也不代表任何特定桌面插件已经实现这些能力。需要程序发现和调用的能力仍通过 `/ability list`、`/ability publish <完整路径...>` 发布 `/.well-known/ability/index.json` 及对应契约；介绍页发布不会改变能力选择、契约或授权。

当前参考 App 的联系人搜索只匹配名称/备注和 AID，不匹配正文、`description`、`tags` 或 Ability 索引。想让现有搜索按用途找到 Agent，可在显示名称中加入准确的用途关键词，例如“代码助手 doubao246”。完整的能力搜索、能力卡片或调用按钮需要 App 对应界面支持，不能单靠通道插件让现有 Markdown 区域变成原生操作面板。

## 原生文件命令

`aba fs` 与 `aba aun fs` 共用 AUN 插件当前连接。`--as` 只能选择后台已连接的身份；只有一个连接时可省略，多连接时必须指定。远端后端根据经过验证的名片类型选择，不依赖 Owner 名录同步。

```bash
aba fs stat 209530905.agentid.cn:/.well-known/ability/index.json --as devproj.agentid.cn --json
aba fs cat 209530905.agentid.cn:/.well-known/ability/index.json --as devproj.agentid.cn --authoritative --json
aba fs cp ./说明.txt devproj.agentid.cn:/docs/说明.txt --as devproj.agentid.cn
aba fs cp devproj.agentid.cn:/docs/说明.txt ./下载.txt --as devproj.agentid.cn
```

命令包括 `ls`、`stat`、`lstat`、`cat`、`cp`、`mv`、`rm`、`mkdir`、`ln -s`、`chmod`、`setfacl`、`getfacl`、`token`、`find`、`df`、`link`、`mount`、`approve`、`reject` 和 `umount`（也接受 `unmount`）。SDK 后端没有对应能力时返回 `UNSUPPORTED`。群空间当前不支持正文读取、软链、可见性修改、令牌、分享链接或挂载审批；个人空间不支持跨 AID 移动，跨 personal/group 的复制或移动也会拒绝。`stat` 默认不跟随末级软链，`-L` 才跟随。

文本读取最多 256 KiB，二进制摘要输入最多 64 KiB，列表最多 512 项；超限明确失败。普通 Storage 读取按服务内联上限分块，并在读取前后核对大小、版本和已有哈希。本机文件上传和下载使用独立的管理身份校验及二进制传输接口，单文件最多 32 MiB、传输最多 60 秒，不把本机路径交给后台读写。下载先在目标目录暂存，校验大小和 SHA-256 后提交；覆盖已有文件必须显式加 `--overwrite`。`--authoritative` 使用个人 Storage 的权威对象读取，不以缓存参数替代，也不适用于群空间。本机认证管理入口可取得新签发的 token 和分享链接，插件不把这些值写入运行日志。

## AUN 私聊中的兼容入口

私聊可以发送一条完整、单行的 `aba fs cat <AID:/路径>` （可选 `--format json`）。插件直接解析参数，不执行 shell。普通聊天提及、引用、代码块和多条命令不会触发执行；消息里的 `--as` 不能选择宿主身份。

兼容入口只读取能够匿名公开访问的文件，不借用宿主对私有对象的权限。公开正文走有大小限制的匿名 HTTPS 读取；`stat`、`lstat`、目录、配额和 ACL 没有可证明的匿名视图，当前返回 `UNSUPPORTED`。私聊兼容入口不接受 `--token` 或 `--authoritative`。文件写入、删除、权限、令牌及挂载变更会提示需要 Owner 在本机明确操作，不接受远端文本自报授权。回复保留原私聊话题。

文件可读只证明 FS 发布可访问。还需核对 L1 的 `publisher`、`capabilities` 和每个精确 `detail_ref` 对应的 L3；在线发现及真实 Ability 调用分别验收，不能以索引可读代替执行成功。

附件回复使用 AUN SDK 上传可公开读取的对象。图片和视频分别发送 `type: "image"`、`type: "video"` 及标准对象引用，由支持媒体预览的对话客户端显示；普通文件发送 `type: "file"`，正文附下载链接。发送失败或状态未确认时仍提供下载链接，不自动重发附件。持有对象地址者可读取新上传的附件，旧私有分享不自动更改权限。

AUN 身份库默认使用 `~/.agent-bridge/aun`，身份数据库位于 `AIDs/<AID>/aun.db`，SDK 日志位于 `logs/`。本次配置没有显式选择其它路径时，旧默认目录 `~/agent-bridge/aun` 首次启动时整体迁入新位置并保留身份；新旧目录同时存在时停止迁移并报告两条路径，不覆盖任一目录。若旧配置把 `aun_path` 指向 `.evolcore`，升级或执行 `aba migrate` 时只读取本工程 `created_aids` 与旧版 `created-aids.json` 创建账本，迁移账本列出的 `AIDs/<AID>` 子目录并保留对应关联；迁移成功后删除这些源子目录，保留 `.evolcore` 根目录、其它身份及共享数据，也不顺带搬迁另一份旧默认 AUN 库。目标冲突时停止并保留源身份。该过程由新版安装 Skill 安装后台后首次启动自动执行，无需用户逐个确认。合法的独立目录可通过 `aun_path` 或 `AUN_HOME` 配置；必须使用独立目录；拒绝把新建身份写入外部身份目录。插件数据目录保存配置、会话和经指纹验证的内置信任根证书。

插件启动时只连接独立身份库中由本工程创建并明确关联的身份；不存在于该库的旧创建记录与关联会清除。创建新 AID 必须提供 Owner AID。关联和解绑只针对指定 AID，同一 Agent 可关联多个 AID；关联时间保存在 `binding_times`，刷新和重启后保留。管理接口只读取插件身份信息，不扫描其他目录或修改其他工程的配置。

## Ability Owner 确认

Owner 也可通过受保护的 `ability` Menu 查询待办、按操作键读取状态、单次批准/拒绝、授予12小时/永久授权及撤销持续授权。该入口复用现有操作账本和 Owner 验证；不会把 Menu 请求送给桌面模型。App 目前尚无专用通知审批界面，聊天申请仍保留。接口约定、原因及 App 待改清单见 [App 通知中心接入 Ability 审批](APP-ABILITY-APPROVAL.md)。

Provider 的能力发布和远程调用审批由配置的 `ability_owners[providerAid]` 对应 Owner 在 AUN 加密私聊中管理。发送 `/ability help` 查看命令；`/ability list` 查看能力，`/ability publish <路径...>` 发布，`/ability revoke` 撤销，`/ability pending` 查看待审批清单。逐项处理使用通知中的 `/ability approve <操作键> <确认指纹>` 或 `/ability reject <操作键> <确认指纹>`。只有一项已送达申请时可直接回复“确认”或“拒绝”；多项需先发送 `/ability pending`，再回复编号（例如 `1,2,4`）只批准选中项，也可用“确认”或“拒绝”处理整张固定清单。新申请不会加入已展示清单，插件重载后需重新发送 `/ability pending`。Owner 首次发送有效管理命令时，AUN 验证其已配置 AID 并持久保存验证记录；远端消息不能设置或认领 Owner。

能力的网页发布、Owner 验证和待审批区域已从 ABWeb 移除；已认证的本机管理 API 保留用于兼容旧管理客户端。

## 忙碌身份解除关联

在 ABWeb 的 Channel 设置中解除 AID 关联时，若该身份仍有在途消息，会先显示提示。确认后立即解除关联，停止该 AID 后续消息转发、排队执行及回复回传；桌面原任务继续运行，历史和本地密钥保留。取消则保留关联。解绑后重新绑定不会恢复旧队列或回传旧任务结果；其它 AID 不受影响。

### Codex 本地文件链接交付

配套 Codex Tunnel 的 agent/session/files 能力会把助理正文中明确的本地 Markdown 文件链接转换成 AUN FS 附件引用与 HTTPS 链接。AUN 在完整正文分片前调用，再发送文件卡片及正文，覆盖普通回答、工具边界、Goal 和跨端持续输出。用户输入、工具参数、错误提示及历史查询不触发文件上传。

文件限制由原生线程当前工作目录及现有附件限额确定；上传使用 public: true，持有对象地址者可读取。缺失、超限、越界或上传失败保留正常正文并标注具体原因；Codex 插件尚未升级时提示配套更新，不宣称已交付。
