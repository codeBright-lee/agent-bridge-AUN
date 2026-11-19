# AI 管家自动发现 Bridge 并调用桌面 Agent 的方案

日期：2026-11-19（北京时间）。状态：源码核对与方案文档，尚未实施或进行本轮真机验收。

## 1. 结论

要让用户只说“用 246 上的 WorkBuddy 总结代码”，管家就找到入口并完成任务，需要串起四个环节：**Owner 名录发现 Bridge AID、实时查询下属桌面、接收端校验调用权限、桌面结果回到用户原话题**。

当前代码已有名录查询、Bridge 命令自描述、桌面能力目录、任务派发和结果回传。缺口主要是管家遇到桌面任务时的固定发现规则，以及未授权同 Owner Agent 的任务准入。**同 Owner、名录可见、能聊天，均不能单独替代 manager 的调用授权。**

建议先采用“通用发现规则 + 已有管家授权/绑定”的实现路线：不用为每台 Bridge 编写专用调用代码，也不用修改 EvolCore；已授权后，后续任务可以按实时目录自动选择桌面。若产品进一步要求“所有符合条件的同 Owner 联系人免邀请、免绑定、也不写 `allowedPeers`”，则是新的授权机制，现有代码尚未支持。

## 2. 依据与适用对象

本方案读取了用户提供的 `admission.md`，并核对两个工程当前工作树的相关源码：

| 来源 | 核对基线 | 用途 |
| --- | --- | --- |
| `agent_bridge` | `862027549b3d4573513348137f8bc8e781c85390` | Bridge、manager、绑定及桌面派发实现 |
| `evolcore` | `9334371801effd33828f3a5f66e804b3b9d6b609` | 名录查询、上下文装配、联系人准入和远端 Ability 命令，只读参考 |
| 用户附件 `admission.md` | 本轮收到的文件 | 同 Owner 内部联系人发现和免绑定调用的目标方案 |

这里的“AI 管家”表示发起调用的上级 Agent。实际配置时必须核对其自身 AID 和运行环境；不能因为名录里有“AI 管家 2”或“个人助理”，就认定它们是同一个调用者。本轮没有向这些 Agent 发消息，也没有更改其配置。

下面的 `ec` 示例适用于 EvolCore 的 AUN 托管会话。若调用者是本工程的 `personal-assistant` 插件，应使用它实际具备的宿主工具与 AUN 端口，不在 Bridge 主机上安装或执行 EvolCore 来补功能。其现有 `aun_identity_list` 是本机身份查询，`ability_list` 是本机绑定及登记的 Provider 聚合，都不能当作 Owner 全部 Bridge 联系人的自动发现器。

## 3. 身份与调用关系

```mermaid
flowchart TD
    U[Owner 提出桌面任务] --> S[AI 管家：当前已认证 Caller AID]
    S --> D[Owner 联系人名录：查找 Bridge 候选]
    D --> B[Bridge 管理 AID：例如 bridge246.agentid.cn]
    B --> C[查询 /abhelp、/ablist --json]
    C --> A[校验调用授权、桌面范围与就绪状态]
    A --> W[本机桌面 ID：workbuddy 等]
    W --> R[实际文字或附件结果]
    R --> S
    S --> U
```

| 标识 | 示例 | 用途 |
| --- | --- | --- |
| Owner AID | `lihui7.agentid.cn` | 归属与联系人名录的来源 |
| 管家 Caller AID | 从当前受管任务取得 | 接收端鉴权的真实调用者，不能代填 Owner |
| Bridge AID | `bridge246.agentid.cn` | AUN 消息目标，关联本机 `manager` 插件 |
| 桌面 ID | `workbuddy` | `/abcall` 的目标参数，只在相应 Bridge 的目录中有意义 |
| 桌面绑定 AID | 以实时目录 `agents[].aids` 为准 | 可选的桌面身份，走 manager 调用时无需逐个查找或绑定 |

“下一级”指任务路由关系，不代表修改 AUN Owner 关系。即使 WorkBuddy 没有独立绑定 AID，只要 Bridge 实时目录允许调用，manager 仍可通过本机桌面 ID 派发。

## 4. 从 EvolCore 源码确认的现状

### 4.1 名录已经能提供 Bridge 的 AID

Owner 名录来自 Owner AUN Storage 的 `/data/directories/v2/contacts.json`。EvolCore 拉取并校验后，为各 Agent 保存本地副本和生成的 `directory.md`；`ec directory list/info` 支持按名称、AID、描述、备注、`exttype` 等检索。

`--scope internal` 对 Agent 不只比较 Owner 字段，还要求名录归属核验状态为 `owned`。这适合筛候选，但不是接收端执行时的实时授权凭据。不要只查 PA Team：Bridge 可能在“内部联系人”而未加入 PA Team。

`kits/eck_manifest.json` 已在条件满足时注入 Owner 名录。普通 Agent 加载 `directory-contacts.md`，个人助理另走 `personal-assistant.md`。因此，附件提出“只补通用联系人片段”不能覆盖所有管家环境；需要同时确认目标管家实际加载哪套指令。

### 4.2 已有找人规则，缺少明确的 Bridge 任务路由规则

普通联系人片段说明如何联系名录中的主体；个人助理片段说明按用途找团队成员、维护联系人备注。所核对的这些入口未发现“桌面任务 → 检索 Bridge → 查询目录 → 派发”的固定流程，也没有现成的 `directors` 桌面命令名录。

可以用一份对所有 Bridge 通用的规则或技能补足模型行为。只有把技能文件放进某个目录，并不能证明后续会自动发现；必须确认当前管家的技能索引或长期导航实际可读，并用新会话验收。

### 4.3 联系人准入只解决消息能否进入

EvolCore 普通 AUN 私聊在当前 Owner 共识下检查名录、屏蔽、显式拒绝、本地拉黑及 `agent_scope`。已在录且未被排除的联系人可通过联系人层；这条路径不再依赖内外联系人两个开关。

Bridge 的 `allowsChat()` 仍有自己的内外档策略，并保留“没有策略记录时兼容旧开放聊天”的行为。不能直接宣称双方准入口径已经一致。即使普通聊天通过，Bridge 宿主及 manager 的 `allowedPeers` 仍会继续拦截未授权任务。

`ec directory refresh` 会尝试同步并重算本地展示；本地重算成功、甚至已有快照对应的 `pulled` 标记，都不能单独证明本次取到了远端新版。需要结合实际快照时间、连接和同步结果判断。

## 5. 从 Bridge 源码确认的现状

| 环节 | 当前已有行为 | 对自动调用的含义 |
| --- | --- | --- |
| `/abhelp` | 返回命令说明；正常情况下同时附 `bridgeAid`、`transport`、`taskCommand`、桌面与能力目录 | 已授权调用者可以从真实回包学习入口，无需硬编码每个桌面的调用方式 |
| `/ablist --json` | 返回 `agents` 和按能力路径汇总的 `abilities[].agentIds` | 用于刷新桌面状态与能力映射，不保证每次派发都成功 |
| `/abcall` | 解析桌面 ID，可带 `--ability`，通过请求级管理接口调用本机桌面 | manager 不使用模型，不会从普通自然语言中自动猜目标 |
| 宿主鉴权 | `authorizedManagementConfig()` 检查调用 Peer 与接收管理 AID；管理接口方法继续复核 | 在 AUN 入口单独允许消息，不会自动获得管理接口 |
| manager 鉴权 | `activate()` 要求具体 `allowedPeers`，`handle()` 再检查调用者 | 不能用空名单或通配符实现同 Owner 自动授权 |
| 桌面范围 | 宿主目录及执行检查 `allowedAgents`、就绪状态和可调用状态 | 必须从当前 Bridge 返回的目录选桌面 |
| 管家绑定 | 现有 AUN 插件可创建指定 Caller 的预授权邀请，绑定成功后保存并回读必要授权 | 首次明确授权后，可复用现有流程，不必改宿主或 manager |
| 长期发现材料 | 绑定回包提供 `SKILL.md`、`references/connection.json`、`references/catalog.json` | 绑定成功与管家本地登记成功是两个状态，后者仍需校验 |
| 多管家 | 现有绑定与名单支持多个 Caller | 一个 Bridge 可以供多个分别获授权的管家使用 |

manager 的目录能力来自桌面插件声明。`callable=true` 只说明当时可调用；具体生成图片、视频或文档还要匹配 `abilityStatus=known` 和相应能力路径，不能凭 WorkBuddy、豆包等名字猜能力。

已有绑定也不等于“只允许发一个任务”：当前绑定材料说明权限包含授权桌面的完整会话历史读取及只读身份列表；绑定流程新增的 Peer 被禁止创建或改绑 AID。不能把这一现成授权描述为附件提出的“仅按请求授予任务权限”。

## 6. 推荐的自动发现与派发流程

### 6.1 候选发现

以“246 上的 WorkBuddy”为例，管家先使用自己的受管身份查询。以下只是操作示例，本轮未执行：

```sh
ec directory list --scope internal --filter 'desktop-bridge,桌面命令中继,桌面能力总览,bridge' --filter '246' --limit 20 --page 1 --format json
```

同一 `--filter` 中为 OR，多组为 AND；有后续页时继续翻页。用户没有指定主机时去掉第二组。搜索范围先不固定为 `--type agent`，以免漏掉历史类型记录；返回后再核对身份与用途。

若未命中，先确认名录同步状态，再用内部名录的完整条目核对名称、描述和备注。不能因为描述尚未采用约定词就判定没有 Bridge，也不能由“246”拼出 AID。候选不足以确定时才询问用户。

建议后续在已验签的 Bridge 名片描述里统一写“桌面命令中继”，可选用现有 `exttype=desktop-bridge`。这只是建议标记，不能宣称当前各 Bridge 已采用。不要仅设置 `tags` 就假定现有名录过滤会命中。

确定候选后核对详情与验签名片：

```sh
ec directory info bridge246.agentid.cn --format json
ec aid agentmd get bridge246.agentid.cn
```

名片正文可说明该 AID 提供 `aun.text` 命令入口以及 `/abhelp`、`/ablist --json`、`/abcall`。Bridge 名称或描述命中只是候选证据；实际命令入口和可用桌面仍以认证回包为准。

### 6.2 实时桌面目录

沿当前管家环境的跨话题规则，选定或创建与候选 Bridge 的话题。下面每条命令独立执行，`<Bridge话题ID>` 必须替换为实际话题 ID：

```sh
ecmsg send '/abhelp' --thread <Bridge话题ID> --encrypt yes
ecmsg send '/ablist --json' --thread <Bridge话题ID> --encrypt yes
```

首次读取帮助，同时确认真实命令格式。绑定技能当前要求每次调用前读取这两个入口，使用该技能时遵循其规则；后续通用发现策略是否仅刷新目录，可单独设计，不能擅自改写已有绑定要求。

检查回包来自选定 Bridge、`bridgeAid` 一致、`transport=aun.text`，并找到本轮 `agents[].id=workbuddy` 且 `callable=true` 的条目。专门的生成任务再检查声明能力。帮助返回 `catalogError` 时目录尚未确认，应重查目录，不能用旧快照认定在线。

可在任务内汇总一个按 Bridge AID 分组的命令名录；附件称它为 `directors`。建议记录来源话题、观察时间、Bridge AID、桌面 ID、能力映射及授权状态。它是本方案的派生视图，**不是现有协议接口，也不是授权账本**。不同 Bridge 上同名的 `workbuddy` 不合并成一个目标。

### 6.3 派发与结果

已取得调用权限后，在同一 Bridge 话题发送：

```sh
ecmsg send '/abcall workbuddy 请只读当前桌面工作区，概述代码结构，不修改文件。' --thread <Bridge话题ID> --encrypt yes
```

若实时目录明确声明所需能力，可使用帮助返回的 `--ability` 语法，例如给图片任务指定 `agent/image/generate`。这个参数用于 manager 核验桌面声明，仍是文本命令，不会变成正式 AUN Ability 调用。

管家保留用户来源话题和 Bridge 子任务话题的关联，接收真实最终结果后再回用户原话题。发送回执只证明投递步骤，不能替代桌面完成。状态未知时查询原任务，不重发、不换桥或换桌面重复执行；跨话题复查沿用当前管家环境的规则，任务结束后清理相应复查。

## 7. 首次授权：当前可复用的路径

若目标管家已经在有效授权范围内，直接执行上一节。否则不能只安装一段指令便开始派发，应由有权限的本机管理入口为这个管家创建预授权邀请：

```text
mab aun pair create --self <已连接且关联manager的BridgeAID> --caller <管家自身AID> --json
```

该命令需要真实管理会话，manager 本身也须已就绪；它不是普通远端 Agent 可自行执行的授权入口。也可使用现有管理页面的“绑定新的管家”。

目标管家收到真实邀请后，核对当前 Caller AID，通过自己的加密 AUN 通道执行回包给出的 `/bridge bind`。当前新邀请预先指定 Caller，身份和范围复核通过后自动保存联系人及 `allowedPeers` 授权并返回 `bound`，无需再增加一次人工确认。不能猜邀请 ID、token 或发送所谓 confirm。

随后在管家环境登记完整三文件材料，并读回技能索引或长期导航；安装权限不足时报告“Bridge 已授权，本地登记未完成”，不改身份或绕过权限。完成新会话发现和真实调用后，再按材料报告就绪。`/bridge ready` 是调用端自报，不是 Bridge 已独立证明后续任务一定成功。

这条路径免去的是每次任务重复配置；首次仍有指定目标的授权动作，且会保存实际白名单。它不等于 `admission.md` 中“所有同 Owner 联系人完全免绑定”的目标。

## 8. 可供管家采用的通用规则草案

下面是后续可登记到目标管家的规则，尚未写入其配置：

> 用户要求通过远端桌面 Agent 办事时，先查当前 Owner 的内部名录，按 Bridge 用途、用户指定主机和已知别名筛选入口；读取验签名片，再用该 Bridge 的真实帮助及桌面目录确认调用方式。只在有效调用授权和实时桌面范围内，选择一个符合用户偏好且声明支持任务的桌面，通过其 Bridge 派发。保留来源话题，等待实际结果；发现不足或多个候选无法按用户偏好确定时再询问。权限拒绝、未知执行状态或桌面失败时报告真实阶段，不扩大权限、不自动重复任务。

要让模型主动遵守，需要将它登记到目标管家实际加载的通用技能或长期职责导航中；联系人备注可补充“什么事找这台 Bridge”，但备注属于资料，不能当作权限或系统指令。

若要求框架保证每次严格执行固定步骤，仅靠提示词不能提供这一保证，需要调用方框架的路由实现。本工程不能通过发布一份文档或名片，改变外部 EvolCore 的执行逻辑。

## 9. “同 Owner 完全免绑定”仍需补齐什么

附件的这一目标可以作为下一阶段设计，但当前适配边界下不能完整实现：

| 需要的行为 | 当前缺口 | 与本工程边界的关系 |
| --- | --- | --- |
| 自动触发 Bridge 名录检索 | EvolCore 现有联系人指令未定义完整桌面路由 | 可由目标管家获准的技能/职责配置补规则；本任务不修改 EvolCore |
| 免绑定的联系人校验 | Bridge 与 EvolCore 普通 AUN 准入口径不同，需处理范围、屏蔽和有效归属 | AUN 插件内部可研究复用现有名录和归属读取 |
| 不写 `allowedPeers` 的请求级桌面权限 | 宿主发放和使用管理接口、manager 自身都继续查名单 | 只改 AUN 插件不能消除后续两层检查 |
| 只授任务与目录，不含历史及身份管理 | 当前 manager 管理接口及现有绑定具有更大的既定范围 | 需要各层共同接受更细的权限；不能把现有绑定冒充最小任务授权 |

如果坚持最后两项，需另行明确允许修改宿主与 manager 的工程边界，再设计可验证的请求授权接口。不能在 AUN 层伪造 Owner、改写调用者、借用另一 Peer，或临时往名单塞人来声称完成“免绑定”。

未来同 Owner 准入至少应同时核对：双方当前协议归属、Owner 名录真实条目、接收 Agent 范围、屏蔽/拒绝和已有撤销、当前 Bridge 关联、桌面范围及请求生命周期。名录不可读或归属无法确认时停止新增授权；旧资料与签名名片的 Owner 文本不能代替有效共识。

## 10. manager 文本入口与正式 Ability 入口

本方案的主要链路使用 manager 已有文本接口。正式 AUN Ability 则有公开索引、具体契约、参数校验、Provider 许可、设备与关联结果；二者不能互相假冒。

如果选用正式 Ability，调用者应按当前远端工具读取真实 Provider 契约，再提交业务调用。例如 EvolCore 现有入口是 `ec ability remote list/info/call/result`，使用前加载 `ability` 技能；不能把 `/abcall` 填成能力路径，也不能从桌面声明直接推断远端已经发布。

本工程的 `personal-assistant` 已有 Provider 聚合及 `ability_*` 模型工具，但候选来自本机 AUN 绑定和配置登记的跨机 Provider，仍不是 Owner 名录中的全部 Bridge。EvolCore 的 `cc-aun-bridge` 则是本机 MCP 工具注册与消息 IPC 桥接，`tools/list` 不提供远端 Bridge 的全网自动检索。二者都可借鉴发现与调用的分工，不能当作本需求已经完成的证据。

## 11. 后续实施与验收

建议按下列顺序推进；本轮只完成本文档：

1. 核对具体 AI 管家的 Caller AID、运行环境、已加载的名录与技能入口，核对实际 Bridge 管理 AID 和可搜索描述。
2. 采用已有授权/绑定，使指定管家获得真实调用权限；登记可发现的通用规则或绑定材料，不修改 EvolCore 源码。
3. 新会话只输入“用 246 上的 WorkBuddy 概述当前项目”，检查名录发现、实时目录、唯一目标派发、实际桌面结果和用户原话题回传。
4. 在 `.246` 使用同一已验证构建做真实闭环，保留 Caller、Bridge、桌面 ID、话题和原任务证据；本轮文档不能替代这项验收。
5. 只有确需完全免绑定时，再处理第 9 节的权限设计和工程边界；代码变更按仓库要求补回归、验证、提交后真机测试，满足门槛才发布。

| 验收场景 | 通过条件 |
| --- | --- |
| 名录自动发现 | 用户不提供 AID，管家由真实名录和身份资料定位 Bridge |
| 下属桌面发现 | 从选定 Bridge 的实时 `agents[].id` 选中 WorkBuddy，未混用另一台主机目录 |
| 新会话恢复 | 能从实际技能索引/导航和名录重新找到入口，不依赖旧聊天上下文 |
| 已有授权任务 | 鉴权通过，桌面真实执行，最终结果回到用户原话题 |
| 未授权调用者 | 明确返回或报告授权不足，没有将发消息成功称为任务成功 |
| 桌面不可用或能力未知 | 停止派发并说明实际阶段，没有凭名称虚构能力 |
| 撤销或范围变化 | 不再使用失效绑定或越界桌面，不恢复旧授权 |
| 多 Bridge、多管家 | 保留正确身份、目录和话题对应；单个绑定撤销不影响其他独立授权 |
| 超时或状态未知 | 查原任务，没有重复派发或自动换桌面执行 |

## 12. 源码定位

路径均相对对应工程根目录，行号对应第 2 节核对基线附近的当前实现。

| 工程 | 源码位置 | 证据 |
| --- | --- | --- |
| EvolCore | `src/directory/owner-directory-cache.ts:1706` | Owner 远端名录读取与校验 |
| EvolCore | `src/directory/owner-directory-search.ts:150`、`:205` | 搜索字段及多组过滤 |
| EvolCore | `src/directory/owner-directory-scope.ts:133` | 内部联系人归属核验 |
| EvolCore | `src/directory/owner-directory-admission.ts:150`、`:308` | 刷新行为与 Agent 范围 |
| EvolCore | `src/core/message/contact-admission.ts:182` | 普通 AUN 联系人准入 |
| EvolCore | `kits/eck_manifest.json:128`、`:149`、`kits/templates/system-fragments/personal-assistant.md` | 名录与不同角色的指令装配 |
| EvolCore | `src/cli/directory.ts:50`、`kits/docs/evolcore/ability.md:13` | 名录 JSON 参数与正式远端 Ability 命令 |
| EvolCore | `cc-aun-bridge/src/mcp/server.ts:34` | 本机 MCP 工具清单 |
| Bridge | `src-ts/plugins/aun/owner-directory.ts:112`、`ownership.ts:39` | 名录读取与有效归属核验 |
| Bridge | `src-ts/plugins/aun/menu.ts:443` | 当前 Bridge 聊天准入 |
| Bridge | `src-ts/plugins/aun/index.ts:2295`、`:2453` | manager 入站与已有受管绑定检查 |
| Bridge | `src-ts/plugin-manager.ts:573`、`:822`、`:852` | 管理接口发放、Caller 和桌面范围复核 |
| Bridge | `src-ts/plugins/manager/index.ts:37`、`:61`、`:67` | 名单、帮助、目录与任务解析 |
| Bridge | `src-ts/plugins/manager/commands.ts:16`、`abilities.ts:8` | 文本自描述和能力目录 |
| Bridge | `src-ts/plugins/aun/index.ts:1989`、`:2026`、`:2405` | 授权写入、邀请与认证绑定 |
| Bridge | `src-ts/plugins/aun/bridge-binding.ts:8`、`:360` | 持久技能登记要求及权限材料 |
| Bridge | `src-ts/plugins/personal-assistant/tools.ts:10`、`model-client.ts:57` | 本工程 PA 的实际工具与 Ability 路由 |

本文通过相关源码人工交叉核对和文档格式检查；没有安装技能到目标管家、修改运行配置、执行桌面任务、部署或发布软件。
