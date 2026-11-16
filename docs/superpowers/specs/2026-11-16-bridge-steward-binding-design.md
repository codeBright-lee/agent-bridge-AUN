# Bridge 与上级管家绑定方案

状态：待用户审查。2026-11-16 补充标准 EvolCore Agent 在绑定后的本地登记流程。本轮只修订方案文档；下文的 Bridge 新命令、回包和技能生成均为拟议行为，尚未实现。

## 1. 建议与目标

建议复用现有 `manager`（桌面 Agent 管理员）作为 Bridge 的统一入口，在 AUN 插件增加一次性绑定邀请。用户把邀请链接或临时引导技能交给上级管家，管家使用自己的 AUN 身份提交申请；本机确认后，Bridge 保存调用白名单，管家在自身环境继续完成长期技能的安装、启用和索引刷新，后续才能在新会话中发现并调用本桥。

这里的“绑定”是**调用者授权加调用端持久登记**，不改变 AUN 协议的 Owner，不创建或转移管家身份，也不重新绑定每个桌面的 AID。首版上级管家明确为一个标准 EvolCore Agent；采用其现有技能和消息命令，不依赖 EvolCore 新增插件或修改源码。

预期效果：

1. 在 Bridge 点击“绑定上级管家”，获得邀请链接、可复制的绑定指令和 `SKILL.md`；同一邀请可显示为二维码。
2. 上级管家的 Agent 执行一次绑定指令，用自己的 AID 证明调用身份。
3. 本机展示实际申请者及授权范围，用户确认后保存白名单，返回可关联的业务确认；这时只算“Bridge 已授权”。
4. 上级管家继续执行引导：查询本桥帮助与能力目录，生成无短期凭据的长期技能，在有权限的本机会话内安装、仅为当前 Agent 启用并刷新索引，然后读回验证。
5. 管家报告本地就绪后，下一次新会话从技能索引找到本桥，加载技能、刷新 `/ablist --json`，再通过 `/abcall workbuddy <任务>` 等命令调用桌面，结果沿原 AUN 话题返回。

首版按“一台 Bridge 单独绑定一次”设计；同一管家可绑定多台 Bridge，各台保存自己的授权与桌面目录。

## 2. 已有实现与缺口

| 位置 | 当前能力及对方案的影响 |
| --- | --- |
| `src-ts/plugins/manager/index.ts`、`abilities.ts`、`commands.ts` | 已支持统一管理 AID、完整命令帮助、桌面能力目录、文本和附件透传；无需再做路由层或模型调度层。 |
| `plugins/manager/config.schema.json` | `allowedPeers` 保存具体调用者 AID，不能为空或通配符；`allowedAgents=[]` 表示允许全部已支持的本机桌面。 |
| `src-ts/plugin-manager.ts` | 宿主在管理分发和实际调用前核对 `allowedPeers`、`allowedAgents`、插件状态及请求生命周期；配置保存可以重载 manager。 |
| `src-ts/plugins/aun/messages.ts` | `allow_from` 是 AUN 通道级来源过滤；留空或包含 `*` 时不限制来源，不能为了新增一个 Peer 把原开放配置改成单人白名单。 |
| `src-ts/plugins/aun/menu.ts` | `access-policy.json` 保存各接收 AID 的联系人策略和 `allowedAids`；已有串行写入、原子替换、版本校验和聊天申请流程。 |
| `src-ts/plugins/aun/index.ts` | 已有本机控制 API 调用、动态 CLI 命令注册、设置页面和 AUN 入站分流，可承载绑定流程。 |
| `src-ts/plugins/aun/public/` | 已有 AUN 身份管理页，可增加绑定卡片，无需新增 ABWeb 插件功能。 |

缺口有两处：Bridge 侧缺少一次性证明身份并保存授权的入口；管家侧缺少把这次授权变成持久技能、让后续新会话可以发现它的步骤。只保存 Bridge 白名单或只把 `SKILL.md` 发到聊天里，都不构成完整闭环。

只读参考了 EvolCore 的 `src/core/initialization/service.ts`、`src/ecweb/init-menu.ts` 和 `src/ecweb/pairing.ts`：它采用短期绑定凭据、加密 AUN 身份及初始化页面；该绑定实际涉及 Owner 关系。本方案借鉴操作方式，采用本工程自己的调用授权语义。当前本地参考版本的 CLI 列表未包含 `ec init aun`，不将该命令或其二维码格式视作现成的 Bridge 接口。

工程根目录没有可查询的 `graphify-out/graph.json`，上述关系按源码和调用链核对。

### EvolCore 最新源码核对

按用户要求，查看代码前已在 `~/dev-lih/evolcore` 执行 `git pull --ff-only`，从 `7e998821` 更新到 `044390c0d7338c09b270265219073b691ff3e255`。拉取后只读查看源码与说明，未手工修改该工程文件，也未运行安装、配置或技能命令；原有未跟踪文件保持原状。

| EvolCore 依据 | 已确认的行为 |
| --- | --- |
| `src/cli/skill-command.ts`；`kits/skills/ec-skill/scripts/skill.mjs` 的 `cmdLoad` | `ec skill load` 输出技能正文和绝对 `skillDir`，不会执行正文、安装技能或保存 Bridge 连接。真正的“执行技能”是 Agent 读完步骤后逐条调用工具。 |
| 同文件的 `cmdInstall`、`cmdEnableDisable`、`assertPermission` | 技能正文只能装到 `$EVOLCORE_HOME/skills/`；Agent 的 `skills/` 只放开关和生成索引。安装默认禁用；安装需 daemonowner，当前 Agent 的启用需其 owner/admin，群聊写操作被拒绝。 |
| `src/core/skill/switch-resolver.ts`、`index-generator.ts`、`startup.ts` | 按 Agent 开关解析技能；索引注入 `name` 与 `description`，不是整个正文；目录监控默认关闭，修改后需 `ec skill refresh <当前AID>`。 |
| `src/channels/aun.ts` 的 `PROACTIVE_ALLOW_TYPES` 与私聊分流 | `notice` 不进入 Agent 聊天执行。不能假设 Bridge 发一条系统通知就会唤醒管家安装技能。 |
| `src/core/message/aun-request-registry.ts` 的 `prepare`、`resolveIncoming`；`kits/docs/evolcore/msg.md` | `--return required` 建立 `request_id` 关联；同目标来源的 `role=ack` 不结束等待，终态结果才完成请求。Bridge 的绑定命令可用此机制回业务结果；现有 manager 普通文本回复不自动关联请求编号。 |
| `src/cli/ecmsg-gateway.ts`；`kits/docs/evolcore/msg.md` | 托管 Agent 首选 `ecmsg send`，发送身份来自当前会话；跨关系发送、加密、请求查询均使用已有机制，不能伪造 `from`。入站联系人准入仍需尊重。 |
| `kits/docs/evolcore/memory.md`、`kits/templates/system-fragments/memory.md` | `ec memory note` 先写当前关系的待整理原料；整理异步执行，不能把 note 成功当成 Agent 级长期召回已完成，也不能直接编辑受管记忆文件。 |
| `kits/skills/ability/SKILL.md` | `ec ability list --self` 是 EvolCore 本地能力实例查询，不是外部 Bridge 连接登记；本桥的文本命令目录不能伪装为已发布的 AUN Ability。 |

## 3. 方案比较

| 方案 | 优点 | 代价 | 建议 |
| --- | --- | --- | --- |
| 一次绑定现有 manager，再调用本机桌面 | 复用现有鉴权、目录、附件和回包；每台机器只需一个入口 | 继承 manager 的现有权限范围，需要明确展示 | 推荐首版 |
| 分别绑定每个桌面 AID | 授权可按桌面细分 | 多次配置、多个入口，新增桌面后需补绑定 | 不采用 |
| 新增独立 HTTP/MCP 网关 | 可提供新的工具接口 | 需要外网可达地址、另一套凭据和调用协议 | 本次不做 |

绑定通过 AUN 完成，因此管家不必访问 Bridge 的本机 HTTP 端口，不依赖新增公网服务或修改 EvolCore。

## 4. 交互与首次绑定

### 本机发起

在 AUN 设置页增加“上级管家”区域，选择当前已关联 `manager` 的 Bridge AID，点击“生成绑定邀请”。创建前核对：manager 已安装且有有效配置，目标身份已连接，配置中的管理 AID 与 AUN 关联一致，能够读取本机策略与当前 Owner。

首版要求一个 manager 使用一个明确的管理 AID；多 AID 关联不一致、Owner 不能确认或配置不完整时，提示先通过现有管理入口修复，不自动创建身份或修改 Owner。

邀请有效期固定为 10 分钟，包含随机邀请 ID、256 位随机凭据、Bridge AID 和到期时间。用户可以复制完整邀请、复制绑定指令或下载临时技能；不要求用户理解协议 JSON。

拟议本机命令，复用 `mab <插件> <命令>` 机制：

```text
mab aun pair create --self <BridgeAID> --json
mab aun pair list --self <BridgeAID> --json
mab aun pair approve <邀请ID> --json
mab aun pair reject <邀请ID> --json
mab aun pair revoke <绑定ID> --json
```

`pair` 与现有 `mab aun bind <aid> <plugin-id>` 分开：后者仍只表示 AID 与本机插件的关联。创建邀请不授予调用权限；邀请不能用于登录 ABWeb 或访问后台管理 API。

页面与 CLI 共用已有 `POST /api/plugins/aun/commands`，请求仍使用 `protocolVersion: 1` 与 `argv`，不另建一套绑定 HTTP API。`runCommand` 对 `pair` 分支增加明确的管理身份和请求来源检查，不能因为通用命令路由存在就省略鉴权。`create` 一次性返回邀请、临时技能正文和二维码；`list` 不返回原凭据，返回申请/绑定状态及无凭据的长期技能正文，页面在浏览器中生成下载文件。

### 上级管家提交自己的 AID

临时技能要求 Agent 获取当前可用的自身 AID，然后向邀请指定的 Bridge AID 发送加密私聊：

```text
/bridge bind <邀请ID> <一次性凭据> <管家AID>
```

同时核对管家侧原有入站准入：最新 EvolCore 允许主动向未入录目标发消息，但仍对回包执行联系人准入。若 Bridge 不在管家允许的联系人范围，先由管家侧 owner 通过其原有入口处理，否则可能请求已经送达、关联结果却被隔离；不能声称仅更新 Bridge 白名单就一定双向可用，也不能通过关闭管家全部准入规则解决。

Bridge 把命令中的管家 AID 与 SDK 收到的认证发送者 AID 比较，两者必须完全一致。实际白名单只保存认证发送者；网页输入、URL 参数或消息正文均不能单独证明身份。

绑定命令由 AUN 在普通来源过滤、联系人准入和模型/桌面分发之前处理。这个入口只允许验证邀请、登记申请和查询本人的申请状态；持有邀请也不能发送任务、修改普通准入策略或使用其他管理命令。无有效邀请的来源不获得任何准入例外。

一个邀请只接受一个申请者；原申请者重复提交返回同一状态，其他 AID 不能抢占或替换。进入待确认状态即锁定申请者，不提前增加调用白名单。

### 本机确认与完成

本机卡片展示认证管家 AID、Bridge AID、当前 Owner、有效期、桌面范围和实际权限清单。用户点击“允许绑定”，或执行本机 `pair approve`，才开始保存授权。确认接口使用宿主的 `managementActor` 身份；本机写接口校验同源请求，远程管理要求已有 Bearer 登录凭据，不能用邀请代替登录。CLI 使用原有本机控制通道。

保存并回读有效后，界面先显示“Bridge 已授权，等待管家本地登记”。Bridge 向原请求返回加密、携带相同 `request_id` 的业务终态结果；可以另发系统通知供人查看，但通知不承担唤醒 Agent 或执行技能的职责。绑定消息不作为桌面任务执行，也不重放绑定前被拒绝的任务。

临时引导在管家原来的、已获用户授权的任务中使用以下形态发起请求，每一行都作为独立工具调用，不拼接 shell 命令：

```text
ecmsg send '/bridge bind <邀请ID> <一次性凭据> <当前管家AID>' --to <BridgeAID> --encrypt yes --return required --timeout 60s --format json
ec msg request get <当前管家AID> <原request_id> --format json
```

`ecmsg` 从当前托管上下文确认发送身份；指令内的管家 AID 只是交叉校验。`pending` 只查原请求，不重新申请；若需要远端回读，才发送只读的 `/bridge status <邀请ID>`。查询在邀请有效期和当前任务期限内有限进行，任务结束后保留原请求编号，由同一授权用户在管家会话中继续本地登记，不假设 `notice` 能自动续跑。不得去掉托管上下文、模拟宿主终端或借 Bridge 对话取得安装权限。

拟议回包固定为 `type=json`、`kind=bridge.binding.result`，带 `request_id`、`invitationId`、`bridgeAid`、`callerAid` 和业务状态。待确认回包使用 `role=ack`；确认、拒绝或过期的终态使用 `role=result`。只有结果中 `bindingState=bound`、身份与邀请一致才进入本地登记；`request_state=completed` 也可能承载拒绝结果，不能单独作为成功判断。成功结果另带 `bindingId`、确认时间、实际权限范围及无凭据的固定技能模板/文件清单。

请求回包丢失不撤回已经保存的白名单。`/bridge status` 对认证申请者返回同一业务事实和可恢复的长期技能材料；短期凭据不再返回。只有 `/bridge bind` 和 `/bridge status` 属于新增的关联 JSON 控制命令，AUN 层按原始 `request_id` 回传终态。`/abhelp`、`/ablist --json` 继续是原 manager 文本命令：发送方按普通 AUN 文本消息接收后续回复，不能使用 `--return required` 并假定 manager 会自动回显 request ID。若回复尚未到达或联系人准入隔离，停止本地目录快照与安装，等原回复实际收到后继续；不要重发绑定命令。

```mermaid
sequenceDiagram
    participant U as 本机用户
    participant B as Bridge 的 AUN 插件
    participant S as 上级管家 Agent
    participant L as 管家本机 EC 技能目录与索引
    participant M as 现有 manager
    participant D as WorkBuddy 等桌面
    U->>B: 生成邀请并交给管家
    S->>B: 原授权任务发送绑定请求并保留 request_id
    B-->>S: 关联 ACK，仅表示等待确认
    B-->>U: 展示认证申请者及权限
    U->>B: 确认一次
    B->>B: 保存准入、管理白名单并回读
    B-->>S: 关联终态：已授权及无凭据技能材料
    S->>M: 加密发送普通文本 /abhelp、/ablist --json
    M-->>S: 普通 AUN 文本回复到达管家
    S->>S: 继续执行引导，生成长期技能及连接资料
    alt 当前授权任务有安装、启用与刷新权限
        S->>L: install → enable --level agent → refresh
        L-->>S: info、load 与索引读回验证
        S->>B: /bridge ready，报告本地就绪
        B-->>S: 已记录管家报告
    else 权限或本地保存未完成
        S-->>U: Bridge 已授权，本地登记待完成
        Note over S,L: 由管家侧管理员继续，不重复远端绑定
    end
    Note over S,L: 本地就绪后，下一次新会话
    L-->>S: 注入技能名称与描述，加载长期技能
    S->>M: 重新查询本桥当前桌面及能力
    S->>M: /abcall workbuddy 任务
    M->>D: 原有管理调用
    D-->>S: 经原 AUN 话题返回结果
```

## 5. 链接、二维码与技能

邀请链接采用现有 AUN 页面加 URL fragment 的形式：`<现有管理页地址>#bridge-invite=<邀请数据>`。fragment 用于携带短期邀请，不进入 HTTP 请求路径或访问日志。页面仅在浏览器本地解码并展示邀请说明、复制指令和临时技能下载；打开链接、预览链接及扫描二维码均不修改白名单，管理 API 仍要求原有认证。

只有实际可访问的管理页地址才能生成可跨设备打开的链接。本机回环地址不能作为远程管家或手机可达地址；没有已配置且验证可达的地址时，直接提供邀请文本和技能文件。不会为了绑定自动开启公网监听、端口转发或假设已经存在 AUN Web 代理。

二维码仅编码同一邀请链接；没有可达链接时可以编码带版本的邀请 JSON，供通用扫码器提取后交给管家。邀请类型使用本工程名称，例如 `agent-bridge.bind`，不得伪装为 `evolcore.bind`。现有 Android App 对这个类型的自动识别未经验证，首版不承诺其原生扫码后直接完成绑定；命令和技能是必备闭环。

首版包含二维码展示，复用工程已安装的 `qrcode`，同步为独立 AUN 包声明该直接依赖并验证独立安装，不能依赖根包偶然提供它。二维码只在本地生成，不调用外部二维码服务。

### 5.1 “执行技能”与长期安装

临时引导和长期调用技能承担不同职责。临时引导作为用户交给管家的任务资料，Agent 读取后执行首次申请及后续登记，不要求先把带一次性凭据的文件装进永久技能目录。成功后应删除临时导出或移除其中的邀请凭据。

长期技能是管家日后真正加载的 EC 技能。`ec skill load` 只是读取，Agent 还要按照正文操作；收到一份文件、读过正文、写过聊天记录，都不能宣称完成永久安装。

建议每个“管家 AID + Bridge AID”生成一个独立技能，名称为 `bridge-desktop-<组合摘要>`，摘要取两者组合 SHA-256 的前 32 个十六进制字符，完整名称少于 64 字符。不能只按 Bridge 命名，否则同一 EvolCore 主机上的两个 Agent 可能共用或覆盖不同调用身份的资料。

引导先使用管家文件工具，在当前已授权项目目录下生成完整安装源目录，例如 `<CURRENT_PROJECT>/BridgeSkills/<技能名>/`。这不是新的 EvolCore 配置目录，也不依赖当前 shell 的工作目录。目录内容：

```text
bridge-desktop-<组合摘要>/
  SKILL.md
  references/
    connection.json
    catalog.json
```

Bridge 提供纯文本模板与结构化事实，管家补入实际查询到的目录；首版无需在技能中增加执行脚本。安装源必须是完整目录，保留目录名与 frontmatter 的 `name` 一致。不要直接执行 `ec skill install /路径/SKILL.md`：当前单 `.md` 安装实现根据文件名推导技能名，`SKILL` 不符合要求，而且不会携带这些引用文件。

### 5.2 管家本地必须保存的信息

| 保存位置 | 字段与内容 | 用途与边界 |
| --- | --- | --- |
| `SKILL.md` 的 `name`、`description` | 稳定技能名、本桥别名、可通过本桥使用的桌面/任务类型、何时加载此技能 | 名称和描述进入当前 Agent 的索引，后续用户只说“用 WorkBuddy”也能发现本桥；不要把所有正文注入提示词。 |
| `connection.json` | `schemaVersion`、`bridgeAid`、`callerAid`、`bindingId`、`boundAt`、`transport=aun.text`、固定命令模板、技能模板版本 | 稳定的连接及调用地址，避免新会话再次向用户索要 Bridge AID；`callerAid` 必须与当前运行身份一致。 |
| 同一连接资料 | 本次确认的 `allowedAgents` 范围和 manager 权限说明 | 说明授权覆盖全部还是指定桌面，以及现有身份/历史权限；只是已确认事实，不能替代 Bridge 实时鉴权。 |
| `catalog.json` | 查询时间 `observedAt`、来源 `bridgeAid`、桌面 `id`/显示名/状态、`callable`、`abilityStatus`、已声明的能力 `path`/`name`/`summary`、能力到桌面 ID 的映射 | 帮助下次发现和选路；明确标注为安装时快照，字段仅在真实查询返回时保存，未知能力不补造。当前 `/ablist --json` 不提供插件版本，不添加虚构版本字段。 |
| 原任务或 EC 原生请求记录 | 绑定请求 `request_id` 和核验结果来源 | 中断后查询原结果、恢复登记；不是登录凭据，不需要把短期正文复制进长期技能。 |

不保存邀请 token、后台登录 token、加密种子、私钥、用户任务正文或桌面历史。技能目录在本机级共享，按 Agent 启用并不等于磁盘保密，所以只放这些非敏感连接资料，技能正文再次核对 `callerAid`；不为其他 Agent 开启本机级通用开关。

不把 `callable=true`、桌面在线、账号登录、生图可用或永久授权未撤销写成长期保证。每次执行前重新查询本桥当前目录；安装时快照用于发现，不能用于跳过验证。首版不要求每次调用改写共享技能目录中的快照；需要更新描述或安装资料时，仍走有权限的技能更新流程。

这些是 Bridge 文本调用入口的技能与连接资料，不写入 EvolCore 的本地 Ability 实例清单，也不伪造标准 Ability 的 `definition_id`、设备 ID 或公开索引。`ec ability list --self` 为空不影响此技能通过已绑定的 Bridge 调用桌面。

### 5.3 安装、仅为当前 Agent 启用、验证

以下均为后续引导要求，**本轮没有在 EvolCore 执行**。每条单独运行，路径和 AID 取当前真实上下文；不修改 `kits/skills`，不直接编辑 `.switches.json`、技能索引或受管记忆。

```text
ec skill where
ec skill validate <安装源目录>
ec skill install <安装源目录>
ec skill enable <技能名> --level agent
ec skill refresh <当前管家AID> --json
ec skill info <技能名> --json
ec skill load <技能名>
```

顺序含义：确认真实路径 → 校验内容 → 安装到本机级 → 仅对当前 Agent 启用 → 让 daemon 重建索引 → 核对来源、状态和实际内容。禁止使用 `install --enable` 作为默认快捷方式，因为当前实现会在本机级写启用开关，可能让同机其他 Agent 继承启用。也不使用 `--force` 自动覆盖已有技能；同名已存在时先核对身份、绑定编号和模板版本，匹配则复用，不匹配则报告冲突。

权限分开判断：`install` 要求当前会话对端为 daemonowner，或者由真正的宿主管理员在终端执行；Agent 级 `enable` 和 `refresh` 需要当前 Agent 的 owner/admin 授权。宿主安装完成后，回到目标管家的获授权会话继续启用与刷新，不伪造环境变量选择身份。标准 EvolCore Agent 不天然具有 daemonowner 权限；权限不足时保留“Bridge 已授权，本地登记待完成”，明确报告需要管家侧管理员完成哪一步，不重新远端绑定。

`info` 必须显示来源为 local、已启用且由当前 Agent 开关决定；`load` 必须成功，读出的身份与本次连接资料一致。还要只读核对 daemon 生成的 `.index-local.md` 已包含该技能的名称和描述；只是文件存在或 `install` 返回成功不算完成。下一次新会话的索引注入另做真实验收，不声称当前已运行模型上下文会自动热更新。

本地验证通过后，由管家原授权任务发送 `/bridge ready <绑定ID> <技能名> <技能模板版本>`。Bridge 核对认证发送者与绑定记录后，只记录 `callerSetupStatus=reported_ready` 和报告时间，页面显示“管家报告已就绪”。该消息是调用端自报的安装结果，不是 Bridge 对远端磁盘的独立证明，不授予额外权限；可以重复发送，失败重试不能重新安装技能或重做桌面任务。

### 5.4 记忆仅作为辅助

长期发现依靠已启用的技能索引，连接事实依靠技能引用文件，不把当前对话的上下文当作数据库。若用户还要求“记住这台 Bridge”，管家可以在其原用户关系中使用 `ec memory note --slug <稳定标识> --tags 'fact,long-term' '<本桥别名、用途、AID、技能名及已验证状态>'`；同一事实已有 note 时使用 `note update`。

note 只是关系级待整理原料，`ec memory consolidate` 又是异步过程；因此这两条都不能代替技能安装与索引验证。不要在“Bridge → 管家”的来信关系中保存用户指令后就声称用户关系或整个 Agent 都会记住，也不自动把连接提升到 Owner 名下所有 Agent。记忆功能未启用或无权限时，如实跳过，不阻断已经完成的技能闭环。

### 5.5 长期技能正文草案

```markdown
---
name: bridge-desktop-<身份与桥的组合摘要>
description: >-
  通过已绑定的 <本桥别名> 使用 WorkBuddy 等本机桌面。
  当用户要把任务交给本桥桌面，或查询其当前能力时加载；具体能力先在线核验。
---

1. 以 ec skill load 返回的绝对 skillDir 为根，读取 references/connection.json；
   只在当前 selfAid 等于 callerAid 时使用，Bridge AID 从资料读取，不要求用户重复填写。
2. 用 ecmsg send 向 bridgeAid 加密发送 /abhelp、/ablist --json；这两条是普通文本消息，
   等待 Bridge 通过 AUN 返回文本回复。不要加 --return required；投递回执不含能力目录，
   也不代表能力查询已完成。
3. references/catalog.json 是安装快照；只从本次真实目录选择 callable=true 的桌面 ID。
   如任务要求生图等具体能力，还需 abilityStatus=known 且声明相应 path。
4. 发送 /abcall <桌面ID> [--ability <任务能力路径>] <任务正文>，附件随同一消息发送。
   消息发送命令独立执行、显式加密，禁止切换身份、伪造 from 或拼接 shell。
5. 在原话题接收最终结果；投递成功不代表桌面任务完成。
6. 文本查询或桌面任务的发送回执不代表对端业务完成；等待 AUN 后续回复。
   超时或执行状态不明时先核查原任务，不自动重发任务、不换桌面重复执行。
7. 白名单失效时停止调用并向用户说明，只有用户要求重新连接才重新绑定；
   不能自行修改 Bridge 配置，也不能将此技能的存在视为权限仍有效。

任务示例：/abcall workbuddy 请整理当前项目的待办事项。
```

EvolCore 托管 Agent 使用原生 `ecmsg send`。绑定使用带 `--return required` 的 `/bridge bind`；普通管理命令使用 `--return none`，例如 `ecmsg send '/ablist --json' --to <BridgeAID> --encrypt yes --return none --format json`，再等待标准 AUN 文本回复到达。发送身份来自当前会话，不要求用户重新提供或由 Agent 自填 `from`。各命令独立执行；任务结果仍通过已有消息机制收取，不使用 `pull` 抢占其他应用收件箱。

## 6. 白名单与授权边界

确认绑定需要处理的现有权限：

| 权限 | 处理方式 |
| --- | --- |
| `manager.allowedPeers` | 合并认证管家 AID，保留原成员，去重；经现有控制 API 保存、重载并回读。 |
| 管理 AID 的联系人准入 | 通过 `AunMenu` 内部受控方法加入该接收 AID 的 `allowedAids`，复用原队列、版本及原子保存，不能从外部直接改 JSON。旧的全开放策略保持开放。 |
| AUN `allow_from` | 留空、通配符或已含管家时不改。严格名单缺少管家时，允许提交绑定申请，但正式确认返回明确的阻塞原因；用户先在原设置补充来源，再批准。首版不自动扩大通道级名单，避免顺带放开其他身份。 |
| 显式屏蔽 | `deniedAids`、可读取的 Owner 名录屏蔽项优先，不能借邀请解除；须通过原入口先解除。 |
| `manager.allowedAgents` | 绑定不改该字段。所有管家共用现有桌面范围；空列表包含后续新增且被后台支持的本机桌面，非空列表只允许所列桌面。确认页明确显示这一动态范围。 |

**需要重点审查：现有 `allowedPeers` 是 manager 的管理授权，不是仅 `/abcall` 授权。** 加入后还可使用已有 `/abaid` 身份管理和 `/absessions` 会话查询，包括有权读取的本机桌面历史。首版建议沿用该权限模型，并在确认页完整列出。若要求“仅能调用桌面、不能查询历史或管理身份”，应改为单独的权限收敛方案，本方案不能把现有管理白名单描述成仅任务权限。

桌面范围只覆盖当前后台支持的 WorkBuddy、千问办公、豆包、ChatGPT、DSH、DSH Chrome、ZCode、Hermes 等本机桌面，不包含任意远端 Provider、CLI Agent、个人助理或其他管理 Agent。实际可调用性仍由原有运行时检查决定。

本流程不发布 AUN Ability、不创建持续 Ability grant，也不宣称可绕过其审批。管家通过现有 AUN 文本命令调用 manager；桌面不必分别拥有 AID。授权本身不保证桌面已启动、账号已登录或具体任务一定成功。

## 7. 持久化、失败处理与撤销

在 AUN 插件数据目录新增 `bridge-bindings.json`，保存邀请摘要和绑定记录。记录包含 schema 版本、邀请/绑定 ID、Bridge AID、认证管家 AID、确认时的 Owner 与关联标识、创建/到期/批准/撤销时间，以及本次新增了哪些已有白名单项。另保存原绑定 `request_id`，供终态回包与恢复查询使用。凭据只保存摘要；完整凭据只在创建返回及临时导出中短期出现，不写入 Bridge 日志或长期技能。

邀请状态采用 `created → pending → applying → bound`，以及 `rejected`、`expired`、`failed`、`revoked`、`invalidated`。10 分钟限制申请与确认，批准后调用授权持续有效，直到撤销、原策略移除或 Owner/管理 AID 关联变化；重启不续期邀请。每个 Bridge 同时最多保留一个有效未完成邀请，重复创建需先取消原邀请。

调用端登记另用 `callerSetupStatus` 表示，初始为 `not_reported`，收到有效 `/bridge ready` 后为 `reported_ready`，附技能名、模板版本和报告时间。它不与远端授权状态混用：远端已 `bound` 而本地安装失败时，不回滚白名单、不重新绑定，只继续本地步骤。未报告就绪时界面不能显示双端全部完成，已经报告也不能免除下一次真实调用验证。

新增账本只记录绑定流程与授权来源，实际执行仍通过现有白名单和宿主鉴权。由于配置与联系人策略不在同一个文件中，必须按以下方式处理部分写入，不能把多文件写入描述成单次原子事务：

1. 串行保存 `applying`，记录确认时的状态和新增项；此来源的新绑定尚不可进入管理执行。
2. 保存指定管理 AID 的联系人准入，再合并保存 `manager.allowedPeers`。保留最新的其他配置，只提交必要字段，不恢复整份旧配置。
3. 回读两处策略、manager 运行状态、Owner 与 AID 关联；只有均与本次确认一致时保存 `bound` 并返回原请求关联的授权结果，调用端登记状态仍为未报告。
4. 失败或进程中断时禁止将未完成绑定作为调用授权；后续查询回读实际状态，明确显示“未完成”，由本机重试完成或撤销，不自动重放任何桌面任务。

对由本流程新增的 Peer，AUN 在所有发往 manager 的入口检查绑定状态与关联；只有有效 `bound` 的加密私聊才能进入原有管理分发，防止部分保存或通过另一个管理 AID 绕过。每次派发重新检查，已有手工授权来源不转为本流程管理。账本损坏时停止 manager 的新入站派发并报告原因，不按空文件或全开放策略继续。

现有配置 API 没有对 `allowedPeers` 数组的条件更新机制。首版串行化本绑定流程的写入，并要求绑定/撤销期间不要从其他入口同时修改 manager 白名单；检测到变化时报告冲突，保留现场，不用旧数组回滚覆盖。这个限制不能表述成已支持任意并发配置修改；若必须保证跨入口并发不丢更新，需要扩大到宿主 API 的变更范围，另行审查。配置保存会重载 manager，可能影响正在执行的管理请求，页面应提示在无在途任务时操作。

Owner、管理 AID 或关联标识变化会使本流程的旧授权失效；既有 `allowedPeers` 残留不能独立复活这类绑定。用户手工移除任何所需白名单后，不自动补回。正常插件升级、重启且上述身份关系不变时保留有效绑定。

撤销先持久标记并阻止后续派发，再移除本流程新增的 `allowedPeers` 和对应 `allowedAids` 项；预先已有的手工授权不得被误删。若管家原本就有独立手工授权，界面必须提示该授权仍有效，不能声称已完全禁止访问。后续手工显式重新授权应先结束原绑定管理记录，避免授权来源混淆。

特别处理“移除最后一个 `allowedPeers`”的情况：现有 schema 不允许空名单，不能写入通配符或伪造一个占位 AID。先阻断该绑定并通过已有控制 API 停止 manager，显示需要配置新的真实管理来源；重新配置前不恢复服务。撤销不强制中断已经进入桌面的任务，也不宣称桌面任务已经取消。

Bridge 撤销不远程删除 EvolCore 技能。旧技能只是可能失效的调用说明；后续查询收到拒绝就停止，管家侧用户可按原生权限禁用并刷新索引。不能因本地留有技能就自动恢复远端白名单。

## 8. 预计修改范围

| 范围 | 预计工作 |
| --- | --- |
| `src-ts/plugins/aun/index.ts`、`messages.ts` | 接入绑定命令、入站控制分流、状态检查、受认证的管理接口，以及本流程请求编号和关联回包；复用本机控制 API 更新 manager 配置。 |
| `src-ts/plugins/aun/bridge-binding.ts`，必要时拆出纯存储文件 | 邀请校验、双端状态、固定技能包生成、授权来源与撤销；不另建桌面调用服务。 |
| `src-ts/plugins/aun/menu.ts` | 提供窄的本机准入查询/增删方法，复用既有串行持久化和 Owner 检查。 |
| `src-ts/plugins/aun/public/` | 邀请、申请确认、已绑定列表、技能下载和撤销；保留原身份管理页面行为。 |
| AUN 包清单与中文使用说明 | 补齐二维码的 AUN 直接依赖、打包资源和版本一致性；不在本轮预定发布版本。 |
| AUN 回归测试 | 覆盖新流程与原有菜单、消息分流、页面及独立包行为；manager 既有用例作为不改行为的回归验证。 |

本方案不修改 EvolCore、Android App、manager 实现、WorkBuddy 等桌面插件或共享核心。manager 白名单作为运行时配置经现有 API 修改，不属于修改 manager 源码。若实现中发现必须新增宿主接口或改变外部扫码协议，应先更新方案审查范围。

本工程只生成将来交付的 EC 引导资料与长期技能；实际安装、启用、刷新及保存由上级管家在自己的授权环境执行。当前对 EvolCore 的只读约束不因这份方案自动放开，本轮不替它落盘或安装这些文件。

## 9. 验证与交付门槛

实现时先补 AUN 专项回归，至少覆盖：

- 未绑定管家不能调用；有效邀请只产生申请，本机批准后才能完成 `/ablist` 和 `/abcall`；同一绑定重启后仍可用。
- 认证发送者与自报 AID 不一致、未加密、群聊、附件、到期邀请和已用邀请被拒绝；采用普通无害数据，不进行攻击性测试或生成利用载荷。
- 绑定消息不会进入模型、桌面、普通聊天申请或其他控制命令；系统通知不会引起 Agent 循环回复。
- 空 `allow_from` 保持开放；严格名单、联系人屏蔽和 `allowedAgents` 限制被尊重；不能只更新一层就报告成功。
- 重复申请、重复批准、同时撤销、写入失败、manager 重载失败、通知失败及中断后恢复都有明确状态，未完成记录不能执行。
- 撤销、手工移除、Owner/管理 AID 变更、最后一个 Peer 及已有手工授权的行为与上述规则一致；既有其他 Peer 和配置不丢失。
- 复制链接和扫码只展示邀请；远端不能使用本机地址，二维码和长期技能不泄露后台登录凭据；临时技能过期不能再绑定。
- 独立安装 AUN 包可以加载新模块、页面资源和二维码依赖；原 manager 帮助、桌面范围、附件和能力校验保持兼容。
- 绑定 ACK 不被当成成功，拒绝终态不会进入安装；同 `request_id` 的授权结果可由原任务取回，纯 `notice` 不承担后续执行，迟到回包及只读状态查询不会再次创建绑定。
- 长期技能不含邀请凭据，技能名按调用身份与 Bridge 区分；目录安装保留引用文件，实际 AID、权限范围及能力摘要与查询结果一致；空或失败目录不能补造能力。
- 本机级安装不默认全机启用；仅当前 Agent 的开关和索引生效；安装权限不足、启用失败或刷新失败时保留单独的未完成状态，不能谎报本地就绪。
- `/bridge ready` 仅更新自报状态，不扩权、不重复任务；本地技能快照过期、Bridge 撤销或换 Owner 时不能继续凭旧资料调用。

本地运行相关 AUN 专项、manager 回归、完整 `npm test`、`npm run build:packages` 和 `git diff --check`，通过后先提交代码，再部署该提交的 AUN 候选包到 `.246`。

`.246` 真机验收：使用一个尚未授权的真实上级管家 AID，先确认不能调用，再生成邀请，让其 Agent 提交并由本机批准；查询桌面目录，向 WorkBuddy 发出一条无副作用的文本任务，收到实际桌面结果；重启后再次调用，撤销后再次确认被拒绝。至少再验证一个现场可用的其他桌面；明确记录缺失的桌面及原因，不把模拟结果写成真机通过。图片/附件验证沿用现有能力与附件边界，不使用会修改用户资料的任务。

双端闭环另需用户指定的标准 EvolCore Agent 在其真实环境执行本地安装与登记验收，权限以当次授权为准，本轮不执行。验收顺序为：原授权任务取回绑定结果 → 获取帮助与目录 → 生成目录并安装 → 仅当前 Agent 启用、刷新与读回 → 报告就绪 → **结束原上下文并新开管家会话**。新会话只提出“用这台 Bridge 的 WorkBuddy 完成一条无副作用的文本任务”，不再提供 Bridge AID 或重贴技能正文；确认它从索引发现技能、读取保存的连接信息、重新查询目录并收到真实结果。还应验证同机另一个 Agent 不会自动启用该技能。仅在原长会话中成功调用，不能证明跨会话持久登记成功。

当前轮次不部署、不发布 npm。后续正式发布还须执行项目要求的版本比较、包预检、隔离安装、真实闭环、registry 完整性复核、发布记录及源码提交附注标签；必要验证失败即停止。

## 10. 本次审查的选择

推荐批准的首版范围：**AUN 插件提供邀请、关联回包及固定技能材料，复用 manager 管理授权；Bridge 保存具体管家 AID，标准 EvolCore 管家继续安装、按 Agent 启用并刷新长期技能，保存连接资料和能力快照；桌面范围沿用 `allowedAgents`。** URL 或二维码展示邀请，AUN 完成身份验证和授权，原生 EC 技能索引负责后续新会话的发现。

请重点审查：是否接受 manager 现有的完整权限（含身份管理和历史查询），以及空 `allowedAgents` 会覆盖后续新增的受支持桌面。若这两项需要收窄，应先调整本方案，再进入实现。

本次补充还明确：管家收到确认后必须继续本地登记；原任务权限不足时需要管家侧管理员完成安装，不能依靠一条 Bridge 通知自动提权完成。只有新会话的真实验收通过，才可宣称“不再提供 AID，管家仍能直接调用”。
