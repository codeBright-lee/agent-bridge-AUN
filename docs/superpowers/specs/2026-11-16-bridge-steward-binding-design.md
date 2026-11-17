# Bridge 与上级管家绑定方案

状态：2026-11-17 按“Bridge 生成指定 AID 的邀请即授权、目标 Agent 一次执行技能完成认证绑定”修订，增加明确解绑及同 AID 重新绑定规则；本轮本地与 `.246` 真实绑定、解绑、同 AID 重绑及桌面调用验收通过，在线 AUN 为 `1.0.73`，见 [本轮验证](../../verification/2026-11-17-bridge-binding-one-step.md)。此前两阶段流程的验证见 [2026-11-16 验证记录](../../verification/2026-11-16-bridge-steward-binding.md)，不能代替本轮验收。调用端原生持久技能导入及新会话发现须单独真实验收，不能由 Bridge 模拟完成；本轮不发布 npm。

## 1. 建议与目标

建议复用现有 `manager`（桌面 Agent 管理员）作为 Bridge 的统一入口，在 AUN 插件增加一次性绑定邀请。用户在 Bridge 指定上级管家 Agent 自身的 AID、核对权限并生成邀请时，已作出该目标的授权决定。管家执行一次临时技能，用自己的 AUN 身份完成认证后，Bridge 自动保存调用准入并回读，不再等待第二次人工批准。AUN 插件随 `bound` 结果返回下一步指引、可移植的长期技能包和 Bridge AID；管家在同一次技能执行中通过自身支持的持久技能接口保存并启用它，后续新会话才能发现并调用本桥。

绑定、解绑仅操作 **Bridge AID ↔ 上级管家 AID**；不提供 WorkBuddy、DSH 等下属桌面插件的绑定或解绑操作，桌面由 Bridge 内部继续管理。

这里的“绑定”是**调用者授权加调用端持久登记**，不改变 AUN 协议的 Owner，不创建或转移管家身份，也不重新绑定每个桌面的 AID。当前使用场景中的上级管家是标准 EvolCore Agent，但 AUN 插件的协议、命令和数据格式不依赖 EvolCore；Bridge 发布环境可以没有 EvolCore、`ec` 或 `ecmsg`。

预期效果：

1. 在 Bridge 选择本机 Bridge AID 并填写上级管家 Agent 自身的 AID，核对桌面范围及完整会话历史读取权限，点击“授权并生成邀请”；生成限定给该身份的邀请、可复制指令和临时 `SKILL.md`，同一邀请可显示为二维码。
2. 上级管家的 Agent 执行一次绑定指令，用自己的 AID 证明调用身份。
3. Bridge 校验实际认证身份和邀请快照，自动保存联系人准入及白名单，回读有效后直接返回 `bound`，附 `nextAction` 和完整 `skill` 三文件；这时只算“Bridge 已授权”。
4. 上级管家继续执行引导：通过 AUN 插件查询本桥帮助与能力目录，取得无短期凭据的长期技能包，并用当前 Agent 环境支持的持久技能接口保存、启用和验证；不执行 `ec` 命令。
5. 管家报告本地就绪后，下一次新会话从该环境的技能索引发现本桥，读取保存的 Bridge AID，重新查询 `/ablist --json`，再通过 `/abcall workbuddy <任务>` 等 manager 命令调用桌面，结果沿原 AUN 话题返回。

首版按“一台 Bridge 单独绑定一次”设计；同一管家可绑定多台 Bridge，各台保存自己的授权与桌面目录。

新邀请以可选账本字段 `preauthorized: true` 标记上述授权决定。没有该标记的旧记录仍保留原 `pending` 和本机 `approve` 流程，不自动提升权限。已绑定记录提供“解绑”，未完成邀请提供“取消邀请”；同一 AID 解绑后可生成新邀请，旧邀请或旧技能不能恢复授权。

## 2. 已有实现与缺口

| 位置 | 当前能力及对方案的影响 |
| --- | --- |
| `src-ts/plugins/manager/index.ts`、`abilities.ts`、`commands.ts` | 已支持统一管理 AID、完整命令帮助、桌面能力目录、文本和附件透传；无需再做路由层或模型调度层。 |
| `plugins/manager/config.schema.json` | `allowedPeers` 保存具体调用者 AID，不能为空或通配符；`allowedAgents=[]` 表示允许全部已支持的本机桌面，非空列表限制目标桌面。 |
| `src-ts/plugin-manager.ts` | `createRequestManagement()` 在管理 API 使用前核对 `allowedPeers`、`allowedAgents`、插件状态及请求生命周期；AUN 当前只为已列入 `allowedPeers` 的来源创建管理对象，但仍会把消息交给 manager。`listAgents()` 的 `callable` 已包含 `allowedAgents` 判定，`callAgent()` 与会话查询再次检查范围。本功能增加 manager 分发前的 AUN host gate，避免未授权或本流程账本失效的 Peer 进入 manager。 |
| `src-ts/plugins/manager/index.ts`、`src-ts/plugins/manager/abilities.ts` | `ManagerPlugin.handle` 在解析命令前检查 AUN `allowedPeers`；目录的 `callable` 是当次可调用状态快照，不能代表未来调用保证。当前 `bridgeCatalog.agents` 仍包含 `callable=false` 的桌面元数据，本功能须从管家目录中裁掉未授权项。新绑定 Peer 不得使用 `/abaid create`、`/abaid bind`；其桌面历史读取仍按授权范围提供。 |
| `src-ts/plugins/aun/messages.ts` | `allow_from` 是 AUN 通道级来源过滤；留空或包含 `*` 时不限制来源，不能为了新增一个 Peer 把原开放配置改成单人白名单。 |
| `src-ts/plugins/aun/menu.ts` | `access-policy.json` 保存各接收 AID 的联系人策略和 `allowedAids`；已有串行写入、原子替换、版本校验和聊天申请流程。 |
| `src-ts/plugins/aun/index.ts` | 已有本机控制 API 调用、动态 CLI 命令注册、设置页面和 AUN 入站分流，可承载绑定流程。 |
| `src-ts/control-server.ts` | 配置 GET 返回版本，PATCH 兼容原正文并支持条件保存，冲突返回 409；不增加独立绑定 HTTP API。 |
| `src-ts/plugins/aun/public/` | 已有 AUN 身份管理页，可增加绑定卡片，无需新增 ABWeb 插件功能。 |

已有 AUN、manager 能力足以承载入口；缺口集中在一次性绑定授权、未授权消息的宿主前置拦截、只向管家展示已授权桌面，以及调用端持久技能登记。只保存 Bridge 白名单或只把 `SKILL.md` 发到聊天里，都不构成完整闭环。Bridge 侧的绑定、状态、帮助、技能包生成与校验由 AUN 插件实现；插件不得调用 `ec`/`ecmsg` 子进程。

只读参考了 EvolCore 的 `src/core/initialization/service.ts`、`src/ecweb/init-menu.ts` 和 `src/ecweb/pairing.ts`：它采用短期绑定凭据、加密 AUN 身份及初始化页面；该绑定实际涉及 Owner 关系。本方案借鉴操作方式，采用本工程自己的调用授权语义。当前参考源码没有可复用的 `ec init aun` Bridge 接口或二维码协议。

工程根目录没有可查询的 `graphify-out/graph.json`，上述关系按源码和调用链核对。

### EvolCore 只读参考核对

参考提交：`044390c0d7338c09b270265219073b691ff3e255`。下表只用于提取技能索引、消息回执和权限行为，不将 EvolCore 命令、库、配置目录或 Agent 索引作为本功能的运行依赖。

| EvolCore 依据 | 已确认的行为 |
| --- | --- |
| `src/cli/skill-command.ts`；`kits/skills/ec-skill/scripts/skill.mjs` 的 `cmdLoad` | `ec skill load` 输出技能正文和绝对 `skillDir`，不会执行正文、安装技能或保存 Bridge 连接。真正的“执行技能”是 Agent 读完步骤后逐条调用工具。 |
| 同文件的 `cmdInstall`、`cmdEnableDisable`、`assertPermission` | 技能正文只能装到 `$EVOLCORE_HOME/skills/`；Agent 的 `skills/` 只放开关和生成索引。安装默认禁用；安装需 daemonowner，当前 Agent 的启用需其 owner/admin，群聊写操作被拒绝。 |
| `src/core/skill/switch-resolver.ts`、`index-generator.ts`、`startup.ts` | 按 Agent 开关解析技能；索引注入 `name` 与 `description`，不是整个正文；目录监控默认关闭，修改后需 `ec skill refresh <当前AID>`。 |
| `src/channels/aun.ts` 的 `PROACTIVE_ALLOW_TYPES` 与私聊分流 | `notice` 不进入 Agent 聊天执行。不能假设 Bridge 发一条系统通知就会唤醒管家安装技能。 |
| `src/core/message/aun-request-registry.ts` 的 `prepare`、`resolveIncoming`；`kits/docs/evolcore/msg.md` | `--return required` 可建立平台内的请求关联，ACK 与终态分开处理。此行为用于理解异步交互；Bridge 实现使用 AUN 插件自己的 `bindingRequestId` 和状态账本，不依赖该请求注册表。 |
| `src/cli/ecmsg-gateway.ts`；`kits/docs/evolcore/msg.md` | 托管 Agent 首选 `ecmsg send`，发送身份来自当前会话；跨关系发送、加密、请求查询均使用已有机制，不能伪造 `from`。入站联系人准入仍需尊重。 |
| `kits/docs/evolcore/memory.md`、`kits/templates/system-fragments/memory.md` | `ec memory note` 先写当前关系的待整理原料；整理异步执行，不能把 note 成功当成 Agent 级长期召回已完成，也不能直接编辑受管记忆文件。 |
| `kits/skills/ability/SKILL.md` | `ec ability list --self` 是 EvolCore 本地能力实例查询，不是外部 Bridge 连接登记；本桥的文本命令目录不能伪装为已发布的 AUN Ability。 |

### ACP-APP 只读参考：上级 Owner 把关系保存在哪里

2026-11-17 只读核对 `~/dev-lih/ACP-APP`，参考提交 `8272ae2ba7283232ecd9707a837fdd6baed22510`。下列路径是该工程的实现依据，不是 Bridge 的运行时依赖；本次不修改 App 或调用其真实 RPC。

| 关系或数据 | 实际保存位置 | 源码依据与边界 |
| --- | --- | --- |
| AUN 正式 Owner 关系 | Agent 的签名 `agent.md` 声明、NS 投影，以及 Owner Storage 默认 bucket 的 `sub_aids/<subAid>/owner.md` | `aun-so/rust/crates/aun-sdk/src/ownership_v21_backend.rs:344`、`ownership_v21_workflow.rs:1064,1147`。协议操作维护双方一致性；不等同于 App 名单，也不等同于本次 Bridge 调用授权。 |
| Owner 绑定个人助理 | Owner 云存储默认 bucket 的私有 `data/directories-internal/v1/contacts-state.json`，字段 `personal_assistant_aid`；向获准读取名录的 Agent 发布 `data/directories/v2/contacts.json`，字段 `personal_assistant.aid`。解绑时私有字段和发布文档的顶层 `personal_assistant` 均显式设为 `null`。本地持久队列承载修改，再以版本条件写入私有状态和发布文档，回读并跨设备合并 | `evol/lib/services/personal_assistant_service.dart:379` → `contact_registry_repository.dart:1690,3094,3112`；字段见 `evol/lib/models/contact_registry_models.dart:326,438`。这是 Owner 选择哪个 Agent 担任个人助理的关系，不能用于登记一座 Bridge 或保存其桌面调用白名单。 |
| 个人助理本地设置 | 默认生产调用链通过 `AbilityLocalRepository` 保存 `assistant_settings`，文件为 `<ApplicationSupportDirectory>/AIDs/<环境、Owner和设备的组合摘要>/ability_local.json` | `evol/lib/services/personal_assistant_service.dart:1147`、`ability_local_repository.dart:47,162`。联系人绑定和本地设置用途不同；旧的 `agentGrants` 偏好不能替代能力授权账本，也不能因旧注释提到私有 `personal-assistant` 云对象，就认定当前默认链路会把设置同步到该对象。 |
| AUN Ability 授权 | 授权仓储 AID 的私有云对象 `authorization-internal/index.json`、`authorization-internal/applications/<UUID>.json` 和 `authorization-internal/grants/<UUID>.json`；当前设备在 `ability_local.json` 的 `authorization_grants` 保存本地投影和拒绝状态 | `evol/lib/services/ability_authorization_repository.dart:21,112,171,355`、`ability_local_repository.dart:174,244,288`。能力申请、Owner 决策、授权签发及撤销由专门协议维护；把能力目录写进技能文件不等于取得该授权，本次 Bridge manager 文本入口也不冒充这套 Ability 授权。 |
| “我的 Agent”名单 | 本地 `<ApplicationSupportDirectory>/AIDs/<ownerAid>/my_agents.json`；Owner 云存储的 `data/directories-internal/v1/agent-membership/<aid>.json` | `evol/lib/services/my_agent_list_store.dart:136,209,900`、`directory_storage.dart:97`。保存收录、隐藏及同步状态，不是 Owner 事实或 Bridge 授权凭据。 |
| Owner 操作本地投影及历史 | SDK 存储根下 `AIDs/<aid>/messages.db`，表 `ownership_v21_tasks`、`ownership_v21_events`、`ownership_v21_inbox` | `evol_aun_flutter/rust/crates/evol-message-store/src/lib.rs:115,8127`。用于恢复 App 显示投影和事件历史，不表示会自动重放协议动作；已完成的历史记录不能证明当前授权仍有效。 |
| Owner 关系显示缓存 | SharedPreferences 的 `remote_agent_ownership_cache_v2`，兼容旧键 `remote_agent_ownership_cache_v1` | `evol/lib/services/remote_agent_ownership_service.dart:305,1306,1400`。按当前 AID 与目标 AID 组合缓存显示结果，不是单独的授权依据。 |
| 联系人名录读取授权 | Owner 私有 `data/directories-internal/v1/owner-grants/<ownerAid>.json` 记录；实际读取权限通过 `/data/directories/v2/contacts.json` 的 Storage ACL 管理，主体限定该 Owner 的下属 Agent | `evol/lib/services/directory_grant_store.dart:17,29`、`owner_agent_acl.dart:5`、`directory_access_service.dart:196,255`。当前链路不再读取旧的逐 AID grant 账本；`storage.set_acl` / `storage.remove_acl` 与回读决定权限，关系字段本身不会授予读取或 Bridge 调用权限。 |

个人助理绑定对应的联系人本地文件位于 `<ApplicationSupportDirectory>/AIDs/<Owner AID 原文的 SHA-256>/contact_registry/`：`contact_registry_directory_v3.json` 保存已确认发布内容，`contact_registry_snapshot.json` 保存配套私有状态，`contact_registry_outbox.json` 保存待发布意图（`evol/lib/services/contact_registry_local_store.dart:60,248,321`）。这些文件用于 App 离线恢复和同步，不应由 Bridge 直接编辑。

还需区分 App 层刷新与 SDK 查询语义：App 的 `verifyForAuthorization` 传入 `force: true`，但所读 Rust SDK 的公开 `checkOwnershipConsensus` 仍允许复用观察版本未变的已验证内存或磁盘结果；未命中时查询 NS，公开查询不读取 `owner.md`（`client_ownership_query.rs:223,279`、`ownership_v21_workflow.rs:1064`）。不能把 `force` 描述成每次都重新读取双方存储，也不能据此推断本工程 JavaScript SDK 的相同行为。

对本方案的结论：借鉴 App 将关系、授权、显示缓存分开保存的方式，仍保留三项独立持久数据：

1. **Bridge 端授权与流程**：AUN 插件数据目录的 `bridge-bindings.json` 保存 `bridgeAid`、认证 `callerAid`、`bindingId`、Owner/关联快照、授权范围、状态、时间及调用端就绪自报；实际调用继续检查 manager 配置中的 `allowedPeers` / `allowedAgents` 和 AUN 的 `access-policy.json`，不能只凭账本或技能文件放行。实现见本工程 `src-ts/plugins/aun/index.ts:672,1990`。
2. **管家端跨会话发现**：按第 5 节保存并启用当前 Agent 专属的 `SKILL.md`、`references/connection.json` 和安装时 `catalog.json` 快照；Bridge AID、调用 AID、绑定编号和调用方法都放在这里。App 的个人助理绑定或“我的 Agent”名单不提供这份技能索引，也不会替管家的 Agent 完成本地安装。
3. **AUN 正式身份关系**：沿用现有协议管理 Owner，不因绑定、撤销或安装技能而修改 `agent.md`、Owner Storage 的 `owner.md` 或 App 的 `personal_assistant` 字段。本功能只新增调用授权，不把 Bridge 变成管家的下属身份。

## 3. 方案比较

| 方案 | 优点 | 代价 | 建议 |
| --- | --- | --- | --- |
| 一次绑定现有 manager，再调用本机桌面 | 复用现有鉴权、目录、附件和回包；每台机器只需一个入口 | 继承 manager 的现有权限范围，需要明确展示 | 推荐首版 |
| 分别绑定每个桌面 AID | 授权可按桌面细分 | 多次配置、多个入口，新增桌面后需补绑定 | 不采用 |
| 新增独立 HTTP/MCP 网关 | 可提供新的工具接口 | 需要外网可达地址、另一套凭据和调用协议 | 本次不做 |

绑定通过 AUN 完成，因此管家不必访问 Bridge 的本机 HTTP 端口，不依赖新增公网服务或修改 EvolCore。AUN 包中的所有命令处理、持久状态和消息回复均由本工程实现；不得通过执行宿主机 `ec` 命令来补功能。

## 4. 交互与首次绑定

### 本机发起

在 AUN 设置页增加“上级管家”区域，只从已连接且已关联 `manager` 的本端 AID 中选择 Bridge AID。`mab aun pair create --self <BridgeAID> --caller <上级管家AID>` 的 `--self` 表示这台 Bridge 当前已连接的发送身份，不表示上级管家的 AID，也不负责连接或关联身份。若身份未连接或未关联 `manager`，明确提示先用现有 AUN 身份管理入口处理；不自动执行 `mab aun bind` 或切换身份。创建前还要核对 manager 有效配置、管理 AID 与 AUN 关联一致，并能读取本机策略及当前 Owner。

首版要求一个 manager 使用一个明确的管理 AID；显式 `manager.aid` 必须与 AUN 当前唯一关联一致。兼容没有 `manager.aid` 的旧部署时，从已就绪可信 AUN 的当前关联中确认唯一管理 AID，不写入或猜测身份。多 AID 关联不一致、Owner 不能确认或配置不完整时，提示先通过现有管理入口修复，不自动创建身份或修改 Owner。

邀请凭据为 256 位安全随机值，只保存 SHA-256 摘要；验证时使用固定长度缓冲区和 `timingSafeEqual` 比较，不保存或记录明文。新邀请保存 `preauthorized: true`、目标 AID 及 Bridge、Owner、关联、桌面范围快照，从创建起 24 小时内可认证绑定，新预授权申请的保存期限同为 24 小时。正确目标通过 AUN 认证后锁定 `callerAid`，自动执行保存授权事务；只有回读通过才返回 `bound`。同一申请者重发返回原业务状态，不重复写入；其他 AID 不得抢占。取消、拒绝或过期后邀请失效。旧账本没有 `preauthorized: true` 时仍按原十分钟邀请期限进入 `pending`，按 `confirmationExpiresAt=requestedAt+10分钟` 等待原本机批准，已有到期时间不续期；该兼容窗口不用于新邀请，也不自动批准旧记录。用户可以复制完整邀请、复制绑定指令或下载临时技能，不要求理解协议 JSON。

拟议本机命令，复用 `mab <插件> <命令>` 机制：

```text
mab aun pair create --self <BridgeAID> --caller <上级管家AID> --json
mab aun pair list --self <BridgeAID> --json
mab aun pair reject <邀请ID> --json
mab aun pair unbind <绑定ID或邀请ID> --json
mab aun pair skill <绑定ID> --json
```

`pair` 与现有 `mab aun bind <aid> <plugin-id>` 分开：后者仍只表示 AID 与本机插件的关联。创建邀请已作出指定目标的授权决定，但认证绑定并保存成功前不放行调用。`pair approve <邀请ID> --json` 仅用于旧账本的人工批准兼容；`pair revoke <绑定ID或邀请ID> --json` 保留为 `unbind` 的旧命令。邀请不能用于登录 ABWeb 或访问后台管理 API。

页面与 CLI 共用已有 `POST /api/plugins/aun/commands`，请求仍使用 `protocolVersion: 1` 与 `argv`，不另建绑定 HTTP API。`pair` 加入 `runCommand` 的受保护命令集合；所有操作至少要求本机回环来源或已认证管理身份。`create`、`approve`、`reject`、`unbind`、`revoke` 额外要求宿主提供的有效 `managementSession`，仅有 `managementActor="local"` 不足以作出授权决定；写入前重验管理身份、会话和生命周期。CLI 可使用已有管理配对会话，没有有效会话时提示使用已登录的管理页面。新流程的授权认证在生成邀请前完成，认证 bind 后不再增加人工批准步骤。URL fragment 邀请不参与登录判断。`--self` 必须是已连接且已关联 manager 的本端 Bridge AID，不会自动连接或关联身份；不满足时返回明确的预检错误。`create` 一次性返回邀请、临时技能正文和后端生成的二维码 SVG；`list` 不返回原凭据，返回申请/绑定状态及无凭据的长期技能正文。

### 上级管家提交自己的 AID

用户在网页的“上级管家 AID”中填写目标 Agent 自身的 AID；CLI 使用必填参数 `--caller`。新邀请和账本先保存 `expectedCallerAid` 及 `preauthorized: true`：输入指定授权目标，实际身份仍须由认证消息证明。认证发送者与预期不符时拒绝申请，邀请保持可用；正确目标执行引导技能后自动完成授权保存，无第二次人点“允许绑定”。临时技能、邀请 JSON 和复制指令均携带确定的目标 AID，Agent 执行前须核对当前身份。`preauthorized` 是可选账本字段，旧账本缺少它时保留原申请与批准规则，不迁移或扩大已有授权。

临时技能要求 Agent 获取当前可用的自身 AID，然后向邀请指定的 Bridge AID 发送加密私聊：

```text
/bridge bind <邀请ID> <一次性凭据> <管家AID>
```

同时核对管家侧原有入站准入：最新 EvolCore 允许主动向未入录目标发消息，但仍对回包执行联系人准入。若 Bridge 不在管家允许的联系人范围，先由管家侧 owner 通过其原有入口处理，否则可能请求已经送达、关联结果却被隔离；不能声称仅更新 Bridge 白名单就一定双向可用，也不能通过关闭管家全部准入规则解决。

Bridge 把命令中的管家 AID 与 SDK 收到的认证发送者 AID 比较，两者必须完全一致。实际白名单只保存认证发送者；网页输入、URL 参数或消息正文均不能单独证明身份。

`receiveMessage` 在 `normalizeAunMessage`（包含 `allow_from`）和去重后进入精确绑定控制分支，再继续文件处理、`menu.allowsChat` 和话题/manager 分发。控制分支只处理无附件的精确 `/bridge bind`、`/bridge status`、`/bridge help`、`/bridge skill` 和 `/bridge ready` 私聊命令。新邀请的认证 bind 只在既定授权范围内保存所需联系人准入；其余控制查询不修改策略。有效 `bound` 之前不放行同一来源的普通聊天或 manager 命令；未匹配协议的消息仍走原文件处理和 `menu.allowsChat`，准入失败仍走原聊天申请路径。这样尚未加入联系人名单的 AID 可以凭短期邀请完成认证绑定，不会被静默转成普通聊天申请。

`NormalizedAunMessage` 不包含加密或目标元数据，因此绑定分支必须同时检查原始 SDK payload：`encrypted === true`、`to` 与当前接收 AID 完全一致、`from` 与已认证申请者一致、`group_id` 不存在且无附件。只从原始 payload 的 `from`、`to`、`encrypted`、`group_id` 读取这些字段；不得从命令正文或归一化文本推断。格式不符时只返回通用拒绝，不把命令转交模型、manager 或文件处理器。该控制分支不修改 `allow_from`；严格 `allow_from` 中未列出的申请者仍不能绑定。

对有效 `/bridge bind`，AUN 插件按 `bindingRequestId` 建账并用同一已连接的 Bridge AID 发送者身份回复。回复是单独的加密 AUN 私聊，不携带 `thread_id`，因此不声称回复到原话题；JSON 业务对象作为 `payload.type="text"` 的 `text` 正文发送，包含 `kind`、`bindingRequestId` 和 `bindingState`，不使用未定义的外层 `type=json` 或 `role` 字段。授权保存完成后的发送调用显式使用入站对应的 `aid`、认证 `sender`、`sendText(aid, sender, ..., undefined, true)`；SDK 从该 AID 的连接签名发送，不能伪造 `from`。如果回包丢失，申请者用 `/bridge status <邀请ID>` 查询。

同一 Bridge AID 对每个认证来源每 10 分钟最多处理 5 次无效 `/bridge bind` 凭据，超限后该来源在窗口内统一收到限流拒绝；另设每个 Bridge AID 每 10 分钟最多 100 次无效绑定请求的全局上限。计数器有大小上限和过期清理，不复用聊天 `requestLimit`，错误回包不泄露邀请 ID 是否存在。持有邀请不能发送桌面任务、修改普通准入策略或使用其他管理命令。

一个邀请只接受一个申请者；原申请者重复提交返回同一状态，其他 AID 不能抢占或替换。新邀请认证通过即锁定申请者并开始授权保存，回读成功前不放行调用；只有兼容旧邀请进入等待本机批准的 `pending`。

### 认证后自动完成与后续登记

本机在生成邀请前展示目标管家 AID、Bridge AID、有效期、桌面范围和实际权限清单；Owner 由后台生成时核验并存入快照，生成后的记录卡展示其 AID。用户点击“授权并生成邀请”时完成授权决定。目标 Agent 认证 bind 后，插件重验身份快照、显式禁止、当前配置及授权范围，复用原批准事务串行保存准入并回读，直接完成 `bound`。新邀请不显示“允许绑定”，不调用不存在的 `/bridge confirm`，不安排二十分钟轮询等待第二次批准。没有 `preauthorized: true` 的旧 `pending` 仍由有效管理会话通过原 `pair approve` 或兼容卡片批准，不因升级自动授权。

保存并回读有效后，界面先显示“Bridge 已授权，等待管家本地登记”。AUN 插件在绑定账本中生成并持久保存 `bindingRequestId`，通过上一段定义的 Bridge AID 加密私聊另发业务终态；它不是原 AUN `thread_id` 的回复，绑定请求没有可依赖的原话题关联。可以另发系统通知供人查看，但通知不承担唤醒 Agent 或执行技能的职责。绑定消息不作为桌面任务执行，也不重放绑定前被拒绝的任务。

上级管家使用自身已认证的 AUN 消息接口发送 `/bridge bind <邀请ID> <一次性凭据> <当前管家AID>`。AUN 插件以 SDK 提供的认证发送者为准，生成 `bindingRequestId`，新邀请在同一次处理内完成授权保存并回复终态。传输 ACK 只证明投递，不构成授权成功。若业务回包丢失，管家通过 `/bridge status <邀请ID>` 查询同一业务事实，不重新绑定；状态查询每个绑定每分钟最多 5 次。意外收到旧流程 `pending` 时报告兼容状态并停止自动推进，不能自动批准或长时间轮询。任务结束后可由同一授权用户在后续会话继续本地登记，不假设 `notice` 能自动续跑。

JSON 正文固定为 `kind=bridge.binding.result`，带 `bindingRequestId`、`invitationId`、`bridgeAid`、`callerAid`、`status` 和 `bindingState`。新邀请成功用 `status=bound`，未完成或失败不得伪报；`pending` 仅表示旧邀请待批准。其他业务状态包括 `rejected|expired|failed|revoked|invalidated`，不使用 AUN 传输层没有定义的 `role` 字段。消息由处理该请求的 Bridge AID 调用 `sendText(aid, sender, text, undefined, true)` 另发加密私聊，SDK 负责签名，不能伪造 `from`。只有 `bindingState=bound`、身份与邀请一致才进入本地技能登记。成功结果另带 `bindingId`、授权保存时间、实际权限范围、中文 `nextAction` 和完整 `skill` 三文件材料：`SKILL.md`、`references/connection.json`、`references/catalog.json`。`nextAction` 明确要求在本次技能执行中继续查询帮助、取得真实目录并保存、仅当前 Agent 启用、刷新和读回；目录文件仍是 `observedAt:null` 的模板，不伪造已查询目录或本地安装成功。

回包丢失不撤回已经保存的白名单。`/bridge status` 对认证申请者返回同一业务事实和可恢复的长期技能材料；解绑后仍可只读查询 `bindingState=revoked`，本绑定来源不再接受 manager 命令；原有独立手工授权仍按原入口管理。`/bridge bind`、`/bridge status`、`/bridge ready`、`/bridge help` 和 `/bridge skill` 由 AUN 插件解析、鉴权、持久化并回复；当前桌面目录由 manager 的 `/abhelp`、`/ablist --json` 提供，`/abcall` 仍由现有 manager 处理，不新增 `/bridge catalog`。目录查询响应仅用于当前会话选路；只有技能首次安装时，Agent 才将实际收到的目录作为 `catalog.json` 快照保存。后续 `/ablist --json` 查询不得自动写回快照；失败、超时或被调用端联系人准入隔离时不得更新。发送和接收使用 AUN 消息协议，不通过 `ecmsg`、shell 或 EvolCore 请求查询命令。

```mermaid
sequenceDiagram
    participant U as 本机用户
    participant B as Bridge 的 AUN 插件
    participant S as 上级管家 Agent
    participant L as 管家本机持久技能库与索引
    participant M as 现有 manager
    participant D as WorkBuddy 等桌面
    U->>B: 核对上级管家 AID 和权限，授权并生成邀请
    U->>S: 交付临时技能或绑定指令
    S->>S: 核对当前认证 AID 与邀请目标一致
    S->>B: 加密 AUN 消息 /bridge bind
    B->>B: 重验认证身份、授权快照和禁止项
    B->>B: 自动保存准入、管理白名单并回读
    B-->>S: bound、bindingRequestId、nextAction 和完整三文件 skill
    B-->>U: Bridge 已授权，等待管家本地登记
    S->>M: 加密发送普通文本 /abhelp、/ablist --json
    M-->>S: 普通 AUN 文本回复到达管家
    Note over S,B: bound 已带完整材料，丢失时用 status 或 skill 恢复
    S->>S: 用 AUN 返回资料组装可移植技能包
    Note over S,L: 安装时保存一次实际目录快照 catalog.json
    alt 当前 Agent 环境支持持久技能登记
        S->>L: 保存 → 仅当前 Agent 启用 → 刷新并读回
        L-->>S: 技能内容与新会话索引验证
        S->>B: /bridge ready，报告本地就绪
        B-->>S: 已记录管家报告
    else 权限或本地保存未完成
        S-->>U: Bridge 已授权，本地登记待完成
        Note over S,L: 由目标 Agent 环境的授权管理员继续，不重复远端绑定
    end
    Note over S,L: 本地就绪后，下一次新会话
    L-->>S: 注入技能名称与描述，加载长期技能
    S->>M: 重新查询本桥当前桌面及能力
    Note over S,L: 查询结果仅用于本次会话选路，不自动写回 catalog.json
    S->>M: /abcall workbuddy 任务
    M->>D: 原有管理调用
    D-->>S: 经原 AUN 话题返回结果
```

## 5. 链接、二维码与技能

邀请链接采用现有 AUN 页面加 URL fragment 的形式：`<现有管理页地址>#bridge-invite=<邀请数据>`。fragment 用于携带短期邀请，不进入 HTTP 请求路径或访问日志。页面仅在浏览器本地解码并展示邀请说明、复制指令和临时技能下载；打开链接、预览链接及扫描二维码均不修改白名单，管理 API 仍要求原有认证。

只有实际可访问的管理页地址才能生成可跨设备打开的链接。本机回环地址不能作为远程管家或手机可达地址；没有已配置且验证可达的地址时，直接提供邀请文本和技能文件。不会为了绑定自动开启公网监听、端口转发或假设已经存在 AUN Web 代理。

二维码仅编码同一邀请链接；没有可达链接时可以编码带版本的邀请 JSON，供通用扫码器提取后交给管家。邀请类型使用本工程名称，例如 `agent-bridge.bind`，不得伪装为 `evolcore.bind`。现有 Android App 对这个类型的自动识别未经验证，首版不承诺其原生扫码后直接完成绑定；命令和技能是必备闭环。

首版由 AUN 后端用 `qrcode` 生成 SVG，放在 `pair create` 的 JSON 响应 `qrSvg` 字段中。页面用本地 Blob URL 展示该 SVG，不新增静态图片路由、MIME 映射、CDN 或前端打包器；现有 `public/app.js` 保持手写普通 JS。根包当前已有 `qrcode` 运行时依赖；独立 `packages/aun/package.json` 也必须声明同版本范围的直接运行时依赖，构建时带入新模块并验证隔离安装。二维码只在本机生成，不调用外部服务。

### 5.1 “执行技能”与长期安装

临时引导和长期调用技能承担不同职责。临时引导作为用户交给管家的任务资料，Agent 读取后执行首次申请及后续登记，不把带一次性凭据的文件放进长期技能库。绑定成功后删除临时导出或移除其中的邀请凭据。

长期技能使用可移植的 `SKILL.md` 与 JSON 引用资料。Bridge 侧由 AUN 插件生成、校验和返回技能模板及连接资料，不调用平台 CLI。AUN 本机命令通过动态插件命令注册，包括 `mab aun pair create/list/reject/unbind/skill`，并保留旧记录的 `approve` 及旧名 `revoke`。`bound` 结果直接带完整三文件；`mab aun pair skill <bindingId> --json`、远端 `/bridge help` 和 `/bridge skill <bindingId>` 提供恢复读取。通过现有 `/ablist --json` 获取实时目录，不新增另一套目录协议。命令解析、权限检查、状态读取和持久化均实现在本工程 `src-ts/plugins/aun/`，不封装或启动 EvolCore 命令。

每个“管家 AID + Bridge AID”生成一个独立技能，只保存一个调用身份与一座桥，名称为 `bridge-desktop-<组合摘要>`，摘要取两者组合 SHA-256 的前 32 个十六进制字符，完整名称少于 64 字符。不能只按 Bridge 命名，否则同一台管家主机上的多个 Agent 可能共用或覆盖不同调用身份的资料。创建邀请时必须填写 `--caller` 指定上级管家 AID，不再提供 `--alias`；新记录以 Bridge AID 为显示名称，旧账本已有别名继续保留并写入技能描述和 `connection.json`。多桥同时匹配任务时，按用户指定的桥别名选择；没有明确偏好且多桥均可用时先询问用户，不自动在多桥重复执行。

技能包目录结构固定为：

```text
bridge-desktop-<组合摘要>/
  SKILL.md
  references/
    connection.json
    catalog.json
```

Bridge 的 AUN 插件提供纯文本模板、结构化连接事实和空目录引用格式；实际目录必须由管家在安装时收到 `/ablist --json` 成功结果后填入，不能把空目录当成已发现能力。技能包使用完整目录，目录名与 frontmatter 的 `name` 一致；首版不增加执行脚本。管家使用当前 Agent 环境提供的持久技能导入接口保存此目录，按当前 Agent 隔离启用并刷新该环境自己的索引。整个流程不得通过 shell 调用平台专属安装命令。

### 5.2 管家本地必须保存的信息

| 保存位置 | 字段与内容 | 用途与边界 |
| --- | --- | --- |
| `SKILL.md` 的 `name`、`description` | 稳定技能名、本桥别名、可通过本桥使用的桌面/任务类型、何时加载此技能 | 由 Agent 环境的技能索引发现，后续用户只说“用 WorkBuddy”也能找到本桥；不要把所有正文注入提示词。 |
| `connection.json` | `schemaVersion`、`bridgeAlias`、`bridgeAid`、`callerAid`、`bindingId`、`boundAt`、`transport=aun.message`、AUN 消息操作模板、技能模板版本 | 一个技能对应一座桥和一个调用 AID；用别名区分多桥，避免新会话再次向用户索要 Bridge AID；`callerAid` 必须与当前运行身份一致。 |
| 同一连接资料 | 生成邀请时授权、认证 bind 时重验的 `allowedAgents` 范围和 manager 权限说明 | 说明授权覆盖全部还是指定桌面、包含完整授权桌面历史读取、禁止新绑定 Peer 创建/改绑身份；只是授权快照，不能替代 Bridge 实时鉴权。 |
| `catalog.json` | 查询时间 `observedAt`、来源 `bridgeAid`、桌面 `id`/显示名/状态、`callable`、`abilityStatus`、已声明的能力 `path`/`name`/`summary`、能力到桌面 ID 的映射 | 帮助下次发现和选路；明确标注为安装时快照，字段仅在真实查询返回时保存，未知能力不补造。当前 `/ablist --json` 不提供插件版本，不添加虚构版本字段。 |
| AUN 插件绑定账本 | `bindingRequestId`、`bindingId`、申请 AID、状态和时间 | AUN 插件侧恢复业务结果、提供只读状态查询；不要求调用端保存平台专属请求编号。 |

不保存邀请 token、后台登录 token、加密种子、私钥、用户任务正文或桌面历史。技能包只放非敏感连接资料；每次使用前再次核对 `callerAid`，不为其他 Agent 开启共享技能开关。

不把 `callable=true`、桌面在线、账号登录、生图可用或永久授权未撤销写成长期保证。每次执行前通过 `/ablist --json` 重新查询本桥当前目录；安装时快照用于发现，不能用于跳过验证。后续真实查询结果只保留在当前会话，不自动写回 `catalog.json`。

这些是 Bridge 文本调用入口的技能与连接资料，不伪造 AUN Ability 的 `definition_id`、设备 ID 或公开索引；技能通过绑定后的 AUN 消息入口调用 manager。

### 5.3 管家侧持久登记与验证

持久技能登记由上级管家的 Agent 环境通过其公开的技能导入接口执行，不在 shell 中拼装或执行平台 CLI。AUN 消息协议不授予 Bridge 写入远端 Agent 私有技能目录或提示词索引的能力；AUN 插件负责等价的 Bridge 侧包生成、校验、读取和登记状态，不接触或远程写入调用端的私有技能目录。

登记顺序：Agent 在同一次临时技能执行中读取 `bound` 回包的 `nextAction` 和 `skill`（丢失时用 `/bridge status` 或 `/bridge skill <bindingId>` 恢复）→ 校验目录结构、frontmatter、Bridge AID 和管家 AID → 等待真实 `/ablist --json` 响应并填入安装快照 `catalog.json` → 保存到该 Agent 可持久发现的技能库 → 仅为当前 Agent 启用 → 调用宿主提供的索引刷新能力 → 读回技能正文及索引条目。

同名技能的身份、绑定编号、模板版本及内容摘要全部一致时可复用。同一管家 AID 与 Bridge AID 解绑后重新绑定会沿用同名技能，只有身份组合一致，且通过 Bridge 状态确认旧 `bindingId` 已撤销或失效时，才可替换为新绑定材料；旧状态不明、仍有效或身份不同均停止并报告冲突。旧技能文件本身不能证明旧授权已结束，也不能恢复旧授权。安装或刷新失败时保留“Bridge 已授权，本地登记未完成”，不得重新申请或扩大远端授权。

保存、启用和刷新只允许目标 Agent 环境已有的管理员授权接口执行；AUN 绑定凭据不提供这些权限。目标环境没有持久技能接口时，AUN 插件仍可通过 `/bridge skill` 提供可移植文件，但必须报告该环境暂不支持自动跨会话发现，不伪称登记成功；此限制不要求该环境安装 EvolCore。

只有技能正文读回成功、当前 Agent 的索引含技能名称与描述、身份资料与绑定记录相符，且结束当前上下文后新会话能发现此技能，才能发送 `/bridge ready <绑定ID> <技能名> <技能模板版本>`。AUN 插件核对认证发送者与绑定记录，只记录 `callerSetupStatus=reported_ready` 和报告时间。该消息是调用端自报状态，不是 Bridge 对远端磁盘的独立证明，不授予额外权限；可以重复发送，失败重试不能重新安装技能或重做桌面任务。

### 5.4 记忆不是必需依赖

跨会话发现依靠目标 Agent 的持久技能索引，连接事实依靠技能引用文件，不把聊天上下文当作数据库。是否额外写入 Agent 记忆由目标环境的用户授权和原生接口决定，不作为绑定闭环条件；不把 AUN 私聊消息当作用户关系级长期记忆。

Bridge 不实现或依赖某个 Agent 平台的记忆命令。必要的稳定连接信息已经保存在技能包中；无记忆接口时不影响本功能。

### 5.5 长期技能正文草案

```markdown
---
name: bridge-desktop-<身份与桥的组合摘要>
description: >-
  通过已绑定的 <本桥别名> 使用 WorkBuddy 等本机桌面。
  当用户要把任务交给本桥桌面，或查询其当前能力时加载；具体能力先在线核验。
---

1. 从技能库读取 references/connection.json；只在当前 AUN 身份等于 callerAid 时使用，
   Bridge AID 从资料读取，不要求用户重复填写。
2. 通过当前 Agent 环境已连接的 AUN 消息接口，向 bridgeAid 发送 /abhelp、/ablist --json；
   等待 Bridge 通过 AUN 返回文本回复。发送回执不含能力目录，也不代表查询已完成。
3. references/catalog.json 是安装快照；只从本次真实目录选择 callable=true 的桌面 ID。
   本次查询只用于当前会话，不自动写回该文件。如任务要求生图等具体能力，还需
   abilityStatus=known 且声明相应 path。多桥同时匹配时先按用户指定别名选择，仍不明确则询问。
4. 发送 /abcall <桌面ID> [--ability <任务能力路径>] <任务正文>，附件随同一消息发送。
   通过 AUN 加密消息接口发送，禁止切换身份、伪造发送者或拼接 shell。
5. 在原话题接收最终结果；投递成功不代表桌面任务完成。
6. 文本查询或桌面任务的发送回执不代表对端业务完成；等待 AUN 后续回复。
   超时或执行状态不明时先核查原任务，不自动重发任务、不换桌面重复执行。
7. 白名单失效时停止调用并向用户说明，只有用户要求重新连接才重新绑定；
   不能自行修改 Bridge 配置，也不能将此技能的存在视为权限仍有效。

任务示例：/abcall workbuddy 请整理当前项目的待办事项。
```

上级管家使用其当前环境已提供的 AUN 消息接口，发送者身份来自已连接的 AUN 会话；不要求用户重新提供或由 Agent 自填 `from`。绑定操作号由 AUN 插件生成并保存在本机账本中，状态查询使用 `/bridge status`。能力查询和桌面任务仍按普通 AUN 文本命令发送并等待原话题结果；投递回执不是业务结果。

## 6. 白名单与授权边界

生成邀请前展示、认证绑定时重验并保存的现有权限：

| 权限 | 处理方式 |
| --- | --- |
| `manager.allowedPeers` | 合并认证管家 AID，保留原成员，去重；经现有控制 API 保存、重载并回读。 |
| 管理 AID 的联系人准入 | 通过 `AunMenu` 内部受控方法加入该接收 AID 的 `allowedAids`，复用原队列、版本及原子保存，不能从外部直接改 JSON。旧的全开放策略保持开放。 |
| AUN `allow_from` | 留空、通配符或已含管家时不改。严格名单缺少管家时，归一化阶段已拒绝消息，不能提交绑定申请；本机预检/页面提示用户先从原设置加入来源，再重试。首版不自动扩大通道级名单。 |
| 显式屏蔽 | `deniedAids`、可读取的 Owner 名录屏蔽项优先，不能借邀请解除；须通过原入口先解除。 |
| `manager.allowedAgents` | 绑定不改该字段。所有管家共用现有桌面范围；空列表包含后续新增且被后台支持的本机桌面，非空列表只允许所列桌面。生成邀请前明确显示这一动态范围；认证 bind 时范围变化则停止，不静默扩权。 |
| manager 入站与目录 | AUN 在发往 manager 前核对本流程账本状态、加密私聊、接收 AID 和 Owner；宿主再核对 `allowedPeers`，未授权来源不进入 `manager.handle`。仅授权范围内桌面出现在目录，`callable` 是当次状态。 |
| `/absessions` | 包含 `allowedAgents` 范围内本机桌面的完整会话历史读取；生成邀请前必须列出，不把它描述成仅任务调用。 |
| `/abaid create`、`/abaid bind` | 本流程绑定的 Peer 一律拒绝，保留 `/abaid list` 只读查询。已有独立手工管理来源保留原行为，不将其静默转换成新绑定权限。 |
| `pair create/approve/reject/unbind/revoke` | 必须有有效 `managementSession`，并在写入前重验该会话；仅回环 `managementActor` 或 URL fragment 邀请均不足。新邀请在 create 时作出授权决定，approve 仅作旧记录兼容。 |

**现有 `allowedPeers` 是 manager 的管理授权，不是仅 `/abcall` 授权。** 首版沿用桌面调用、目录、只读身份列表与授权桌面的完整历史读取，但对新绑定 Peer 在 AUN 入站明确拒绝 `/abaid create` 和 `/abaid bind`，避免赋予其本机创建身份及修改关联的权限。已有手工管理授权不自动降权；生成邀请前分别列出权限及独立授权来源。若还要求禁止桌面历史读取，应另行收窄会话权限，不能把现有白名单描述成仅任务权限。

桌面范围只覆盖当前后台支持的 WorkBuddy、千问办公、豆包、ChatGPT、DSH、DSH Chrome、ZCode、Hermes 等本机桌面，不包含任意远端 Provider、CLI Agent、个人助理或其他管理 Agent。实际可调用性仍由原有运行时检查决定。

本流程不发布 AUN Ability、不创建持续 Ability grant，也不宣称可绕过其审批。管家通过现有 AUN 文本命令调用 manager；桌面不必分别拥有 AID。授权本身不保证桌面已启动、账号已登录或具体任务一定成功。

## 7. 持久化、失败处理与解绑

在 AUN 插件数据目录保存 `bridge-bindings.json`，记录邀请摘要和绑定事实。记录包含 schema 版本、邀请/绑定 ID、Bridge AID、预期及认证管家 AID、授权时的 Owner、关联与桌面范围快照、创建/到期/授权保存/撤销时间，以及本次新增了哪些已有白名单项。新记录保存可选字段 `preauthorized: true`；旧记录没有该字段时保持人工批准语义，不补造预授权。另保存 AUN 插件生成的 `bindingRequestId`，供终态回复与 `/bridge status` 恢复查询使用。凭据只保存摘要，完整凭据只在创建返回及临时导出中短期出现，不写入 Bridge 日志或长期技能。

新邀请的对外流程为 `created → applying → bound`，认证申请可在账本内短暂经过 `pending` 以复用保存事务，但不等待人工批准。`created` 按 `expiresAt=createdAt+24小时` 截止认证申请，新预授权申请按 `confirmationExpiresAt=requestedAt+24小时` 保存处理期限；首次有效申请必须来自 `expectedCallerAid`，认证通过后写入 `callerAid` 并自动推进。无 `preauthorized: true` 的旧邀请仍为 `created → pending → applying → bound`，保留 `expiresAt=createdAt+10分钟` 的原邀请期限，`pending` 按 `confirmationExpiresAt=requestedAt+10分钟` 等待本机批准，不自动转为新流程。其余状态为 `rejected`、`expired`、`failed`、`revoked`、`invalidated`；进入 `applying` 后邀请到期不打断已开始的保存，失败保持未完成，由本机处理，不能从远端绕过校验重做授权。Bridge 重启读取原时间、不续期，管家重启不改变 Bridge 状态。每个 Bridge 同时最多保留一个有效未完成邀请，重复创建前先“取消邀请”（`pair reject`，包括尚无申请者的 `created`）。

调用端登记另用 `callerSetupStatus` 表示，初始为 `not_reported`，收到有效 `/bridge ready` 后为 `reported_ready`，附技能名、模板版本和报告时间。它不与远端授权状态混用：远端已 `bound` 而本地安装失败时，不回滚白名单、不重新绑定，只继续本地步骤。未报告就绪时界面不能显示双端全部完成，已经报告也不能免除下一次真实调用验证。

新增账本只记录绑定流程与授权来源，实际执行仍通过现有白名单和宿主鉴权。由于配置与联系人策略不在同一个文件中，必须按以下方式处理部分写入，不能把多文件写入描述成单次原子事务：

1. 新邀请在认证 bind 中复用旧批准事务，串行保存 `applying`，记录重验后的授权快照和新增项；此来源的新绑定尚不可进入管理执行。旧记录则须先完成本机批准。
2. 保存指定管理 AID 的联系人准入，再合并保存 `manager.allowedPeers`。保留最新的其他配置，只提交必要字段，不恢复整份旧配置。
3. 回读两处策略、manager 运行状态、Owner、AID 关联及桌面范围；只有均与邀请授权快照一致时保存 `bound`，再由同一 Bridge AID 另发无 `thread_id` 的加密私聊授权结果、`nextAction` 和三文件技能材料，调用端登记状态仍为未报告。
4. 失败或进程中断时禁止将未完成绑定作为调用授权；后续查询回读实际状态，明确显示“未完成”，由本机重试完成或撤销，不自动重放任何桌面任务。

对由本流程新增的 Peer，AUN 在所有发往 manager 的入口及排队执行前检查绑定状态与关联；只有有效 `bound` 的加密私聊才能进入原有管理分发，防止部分保存或通过另一个管理 AID 绕过。每次派发重新检查，已有手工授权来源不转为本流程管理。账本不存在表示尚未使用绑定功能；账本存在但 JSON、schema 或记录无效时，保留原文件，健康详情报告不可用并阻止全部 AUN→manager 新派发，不能当作空账本或全开放策略。恢复有效账本并重载后才恢复。

无效 `/bridge bind` 凭据使用第 4 节独立限流；`/bridge status` 每个认证申请者/绑定每分钟最多 5 次，未知记录查询另按来源限流并返回统一拒绝。新流程不靠轮询等待批准；回包丢失时仅查询恢复状态。收到旧 `pending` 时报告需原本机批准并停止自动推进，收到 `rejected/expired/failed/revoked/invalidated` 时停止自动调用，不猜测确认命令。撤销记录保留原 `bindingRequestId` 与终态，允许认证申请者只读查询，不能下载可用技能或发送就绪报告。

配置 GET 附 `_revision`（当前有效配置的规范序列化 SHA-256）；PATCH 支持 `{_expectedRevision,_changes}`，在同一插件配置串行锁中重读版本、比对并合并必要字段，冲突返回 409 且不写入。旧的普通 PATCH 保持兼容，也使用同一写锁。绑定只提交 `allowedPeers`，不把 `_revision` 写成配置；冲突保持未完成状态并报告本机处理，不能用旧数组回滚覆盖，也不增加一次隐含的自动批准。版本匹配只保证不覆盖读取后的并发变更；其他入口若在绑定保存后再次移除授权，后续回读和派发 gate 必须使该绑定失效。配置保存会重载 manager，可能影响正在执行的管理请求，页面应提示在无在途任务时操作。

Owner、管理 AID 或关联标识变化会使本流程的旧授权失效；既有 `allowedPeers` 残留不能独立复活这类绑定。用户手工移除任何所需白名单后，不自动补回。正常插件升级、重启且上述身份关系不变时保留有效绑定。

本机界面已绑定记录使用“解绑”，未完成邀请使用“取消邀请”（`pair reject`）；CLI 新增 `pair unbind <绑定ID或邀请ID> --json`，原 `pair revoke` 保留。解绑先持久标记 `revoked` 并阻止本绑定来源的后续派发，再移除本流程新增的 `allowedPeers` 和对应 `allowedAids` 项；来源标记必须保留，预先已有的手工授权不得被误删。若管家原本就有独立手工授权，界面必须提示该授权仍有效，不能声称已完全禁止访问。后续手工显式重新授权应先结束原绑定管理记录，避免授权来源混淆。

特别处理“移除最后一个 `allowedPeers`”的情况：现有 schema 不允许空名单，不能写入通配符或伪造一个占位 AID。先阻断该绑定并通过已有控制 API 停止 manager，显示需要配置新的真实管理来源；重新配置前不恢复服务。后续创建新邀请不会自动恢复 manager，须先由管理员恢复有效配置与服务。解绑不强制中断已经进入桌面的任务，也不宣称桌面任务已经取消。

Bridge 解绑不远程删除调用端的技能文件。旧技能只是可能失效的调用说明；后续查询收到拒绝就停止，管家侧用户可按其 Agent 环境的原生权限禁用该技能。旧邀请、旧 `bindingId` 及本地技能不能恢复远端白名单。解绑完成后允许为同一 AID 生成新邀请重新绑定；新邀请须重新认证并保存独立的新绑定，不能复活旧记录。新技能与旧技能同名时，按第 5.3 节确认旧绑定撤销或失效后才可替换材料。

## 8. 预计修改范围

| 范围 | 预计工作 |
| --- | --- |
| `src-ts/plugins/aun/index.ts`、必要的 AUN 辅助模块 | 接入 AUN 本机 `pair` 命令、远端 `/bridge` 命令、原始元数据校验、入站控制分流、状态检查及加密直发；复用本机控制 API 更新 manager 配置，不启动 EvolCore 子进程。健康详情暴露身份存储路径来源。 |
| `src-ts/plugins/aun/bridge-binding.ts`，必要时拆出纯存储文件 | 邀请校验、AUN `bindingRequestId`、绑定状态、固定技能包生成与校验、授权来源与撤销；不另建桌面调用服务。 |
| `src-ts/plugins/aun/menu.ts` | 提供窄的本机准入查询/增删方法，复用既有串行持久化和 Owner 检查。 |
| `src-ts/plugin-manager.ts` | 新增 manager 分发前的具体来源与目标 AID 检查，并在 manager 的 `listAgents()` 结果中裁掉名单外桌面；保留已授权但不可用桌面。配置写入补同插件串行锁和条件保存，防止绑定覆盖并发更新。 |
| `src-ts/plugins/aun/public/` | 授权并生成邀请、认证后自动绑定、旧 pending 兼容、已绑定列表、可移植技能包下载、取消邀请和解绑；保留原身份管理页面行为。 |
| AUN 包清单与中文使用说明 | 补齐二维码的 AUN 直接依赖、打包资源和版本一致性；不在本轮预定发布版本。 |
| AUN、manager 入站回归测试 | 覆盖新流程与原有菜单、消息分流、页面、目录权限、宿主前置拦截及独立包行为。 |

本方案不修改 EvolCore、Android App、manager 插件实现或 WorkBuddy 等桌面插件。允许宿主 `src-ts/plugin-manager.ts` 的来源检查、目录裁剪、配置串行条件保存，以及 `src-ts/control-server.ts` 的配置版本传递；不将其扩大成 EvolCore 适配或共享核心重构。manager 白名单仍经现有配置路由保存，不新增绑定路由或改变外部扫码协议。

本功能的运行时依赖限于本工程 AUN 插件、AUN SDK、已配置的 AUN 身份存储和现有 manager 控制接口。部署环境须显式配置 `aun_path` 或 `AUN_HOME` 指向 AUN 身份存储；本功能不依赖 `ec`/`ecmsg` 可执行文件、`EVOLCORE_HOME`、EvolCore daemon、EvolCore 私有技能目录或其记忆服务。绑定账本写入本工程插件数据目录。AUN 插件生成和校验可移植技能包；目标 Agent 通过自身支持的持久技能接口保存和启用它，不由 Bridge 远程写入目标机器文件。

为兼容既有部署，普通 AUN 身份存储仍保留 `aun_path → AUN_HOME → EVOLCORE_HOME → ~/.evolcore` 选择顺序，但健康详情必须暴露 `identityStoreSource`（`config/AUN_HOME/EVOLCORE_HOME/legacy-default`）及实际路径，不能静默隐藏回退。本功能在无 EvolCore 的验收中必须显式指定前两者之一；不把默认回退成功算作独立运行证明。

EvolCore 代码只用于理解当前使用场景中技能索引、调用身份和授权的行为，不修改、不安装、不导入。本工程在 Bridge 端实现 AUN 消息解析与回复、请求状态恢复、技能包生成/读取/校验和就绪登记，不以调用 `ec` 命令替代。上级 Agent 使用自身已有的 AUN 消息传输和持久技能接口；Bridge 不通过 AUN 协议写入其私有文件或索引。该调用端接口是技能跨会话发现的必要条件，不是 Bridge 发布环境的 EvolCore 依赖。

## 9. 验证与交付门槛

实现时先补 AUN 专项回归，至少覆盖：

- 无其他独立手工授权的未绑定管家不能进入 manager；新预授权邀请认证 bind 后直接完成保存、回读并返回 `bound`，无需第二次人工批准，随后才能完成 `/ablist` 和 `/abcall`。旧账本缺少 `preauthorized: true` 时仍返回 `pending` 并要求原本机批准，不能自动升级。Bridge 插件重载和 daemon 重启分别恢复绑定、不续期邀请；管家新会话则另验技能索引发现。
- 认证发送者与自报 AID 不一致、未加密、群聊、附件、到期邀请和已用邀请被拒绝；采用普通无害数据，不进行攻击性测试或生成利用载荷。
- 联系人尚未准入但 `allow_from` 允许的有效绑定消息只进入绑定控制处理，不进入文件处理、模型、桌面或普通聊天申请；完成有效绑定前，同来源普通文本仍按原准入拒绝。严格来源过滤继续生效。
- 空 `allow_from` 保持开放；严格名单、联系人屏蔽和 `allowedAgents` 限制被尊重；不能只更新一层就报告成功。
- 重复 bind 不重复写入授权，旧记录重复批准、同时解绑、写入失败、manager 重载失败、通知失败及中断后恢复都有明确状态，未完成记录不能执行；身份、Owner、关联或桌面范围变化时不沿用邀请自动授权。
- 解绑后 `/bridge status` 返回 `bindingState=revoked`，本机界面同步显示已解绑状态；对无独立手工授权的管家，manager 拒绝新调用且桌面不收到新任务。已有独立手工授权保留，来源标记及其他 Peer、配置不丢失；不能宣称该管家已完全禁用。
- 同一 AID 解绑后可生成新邀请并重新绑定，旧邀请、旧绑定和旧技能不能恢复授权。新旧技能同名时仅在身份一致且旧绑定已确认撤销或失效后替换，其他冲突停止。移除最后一个 Peer 会停止 manager，重新配置前不自动恢复服务。
- 账本损坏后重启不覆盖原文件，健康详情报告异常并阻断所有 AUN→manager 新派发；不存在账本的既有手工授权不受影响。无效凭据来源/全局限流、状态查询限流和过期清理用无害输入与可控时钟验证。
- 复制链接和扫码只展示邀请；远端不能使用本机地址，二维码和长期技能不泄露后台登录凭据；临时技能过期不能再绑定。
- 独立安装 AUN 包可以加载新模块、页面资源和二维码依赖；原 manager 帮助、桌面范围、附件和能力校验保持兼容。
- 非空 `allowedAgents` 不泄漏名单外桌面及能力；新绑定 Peer 不可执行 `/abaid create/bind`，允许的 `/absessions` 仍仅返回授权桌面历史。无管理会话的 loopback 来源不能生成授权邀请、批准旧记录、取消邀请或解绑。
- 新预授权邀请及申请使用 24 小时期限，旧无标记账本保留十分钟原期限且不续期；无效 bind 的十分钟限流窗口和状态查询限流均不随邀请期限扩大。
- 传输 ACK 不被当成绑定成功，拒绝及失败状态不会进入本地技能登记；`bound` 直接带中文 `nextAction` 及完整三文件 `skill`，同一次技能执行继续登记，不依赖 confirm 命令或长时间轮询。AUN 插件账本中的 `bindingRequestId` 可由 `/bridge status` 恢复查询；纯 `notice` 不承担后续执行，迟到回包及只读状态查询不会再次创建绑定。
- 长期技能不含邀请凭据，技能名按调用身份与 Bridge 区分，`bridgeAlias` 写入连接资料；安装时真实目录快照保留，后续查询不写回。多桥匹配按别名选择，冲突需询问；空或失败目录不能补造能力。
- 部署包在没有 `ec`、`ecmsg` 和 `EVOLCORE_HOME` 的隔离环境中仍可加载 AUN 插件并完成邀请、授权、目录和技能包读取；测试仅提供显式 AUN 身份存储路径。Bridge 插件不得启动 EvolCore 子进程。
- 未配置路径时健康详情明确报告 `EVOLCORE_HOME` 或 `legacy-default` 回退来源；显式 `aun_path`/`AUN_HOME` 分别覆盖旧路径，不读取默认 EvolCore 目录。
- 目标 Agent 的持久技能接口不得默认对所有 Agent 启用；仅当前 Agent 的开关和索引生效；权限不足、保存失败或刷新失败时保留未完成状态，不能谎报本地就绪。
- `/bridge ready` 仅更新自报状态，不扩权、不重复任务；本地技能快照过期、Bridge 撤销或换 Owner 时不能继续凭旧资料调用。

本地运行相关 AUN 专项、manager 回归、完整 `npm test`、`npm run build:packages` 和 `git diff --check`，通过后先提交代码，再部署该提交的 AUN 候选包到 `.246`。

`.246` 真机验收：使用一个尚未授权的真实上级管家 AID，先确认不能调用，再在已登录管理页核对权限并“授权并生成邀请”；目标 Agent 一次执行技能，认证 bind 后直接收到 `bound`、`nextAction` 和完整三文件，不再点击批准。查询桌面目录，向 WorkBuddy 发出一条无副作用的文本任务，收到实际桌面结果；重载 AUN 与重启 daemon 后分别再次调用。通过网页“解绑”及真实 CLI `pair unbind` 验证状态回包为 `bindingState=revoked`、界面一致，且无独立手工授权的管家无法派发新任务；再为同一 AID 生成新邀请重新绑定，确认旧邀请和旧绑定无法复活。至少再验证一个现场可用的其他桌面；明确记录缺失的桌面及原因，不把模拟结果写成真机通过。本轮实际结果须另附记录，本文不预先声明通过。

双端闭环另需用户指定的上级管家 Agent 在其真实环境执行本地技能登记验收；当前可用 EvolCore Agent 作为一种目标环境，验收不运行 `ec`/`ecmsg` 命令。顺序为：通过 AUN 查询绑定结果 → 获取帮助、目录和技能包 → 使用目标 Agent 的持久技能接口保存 → 仅当前 Agent 启用、刷新并读回 → 报告就绪 → **结束原上下文并新开管家会话**。新会话只提出“用这台 Bridge 的 WorkBuddy 完成一条无副作用的文本任务”，不再提供 Bridge AID 或重贴技能正文；确认它从索引发现技能、读取保存的连接信息、重新查询目录并收到真实结果。还应验证同机另一个 Agent 不会自动启用该技能。仅在原长会话中成功调用，不能证明跨会话持久登记成功。

按项目协作规则，本轮代码与文档验证后提交，代码提交后才能部署对应提交到 `.246` 真机测试；本轮不发布 npm。后续正式发布另须执行版本比较、包预检、隔离安装、真实闭环、registry 完整性复核、发布记录及源码提交附注标签；必要验证失败即停止。

## 10. 本次审查的选择

首版范围：**AUN 插件提供邀请、AUN 状态关联、固定技能材料生成/读取及就绪登记；宿主前置核对 manager 来源并裁剪未授权目录；Bridge 保存具体管家 AID，调用端通过自身持久技能接口保存连接资料和安装时能力快照；桌面范围沿用 `allowedAgents`，新绑定 Peer 禁止创建/改绑身份。** URL 或本机生成的二维码展示邀请，AUN 完成身份验证。EvolCore 是调用端参考环境，不是 Bridge 运行或发布的前置条件。

实现与验收重点：生成邀请前明确包含完整授权桌面历史读取，空 `allowedAgents` 覆盖后续新增的受支持桌面；该操作完成授权决定，目标认证后自动保存并直接进入 `bound`。调用端必须具备可由 Agent 调用的持久技能导入/索引接口。若目标 Agent 没有该接口，提供可移植文件并报告未完成，不能用 Bridge 插件伪造远端安装成功。

本次修订明确：新邀请有效期及新申请期限均为 24 小时；一次技能执行从认证 bind 继续到 `nextAction` 指引的本地登记，不再等待第二次人工批准；旧记录维持原批准与到期行为。解绑保留独立手工授权，可重新生成同 AID 邀请，旧邀请和技能不能恢复授权。绑定凭据不能代替调用端本地技能权限，登记失败时保留“Bridge 已授权，本地登记未完成”。只有新会话的真实验收通过，才可宣称“不再提供 AID，管家仍能直接调用”。
