# AI 管家自动发现 Bridge 并调用桌面 Agent 的方案

日期：2026-11-19（北京时间）。状态：按“完全独立于 EvolCore”要求修订的方案文档，尚未实施或进行本轮真机验收。

## 1. 结论

本工程必须在没有安装、启动或接入 EvolCore 的情况下完成发现和调用。**由本工程 AUN 插件使用自身已连接身份，直接访问 Owner AUN Storage，读取并校验名录，发现 Bridge AID，查询桌面目录，再经 AUN 派发并接收结果。** EvolCore 是独立的外部系统，只是可能的调用方环境之一。

要让用户只说“用 246 上的 WorkBuddy 总结代码”，需要在本工程内串起四个环节：**AUN 插件直接读取 Owner 名录、发现 Bridge 并查询实时桌面、接收端校验调用权限、桌面结果回到用户原会话或话题**。这些环节都不依赖 EvolCore 的 CLI、daemon、名录缓存、技能索引或话题系统。

现有 AUN 插件已经实现直接读取 Owner 名录，manager 已有桌面目录、任务派发及通道结果回传。待补的是插件内的 Bridge 候选筛选、发现与派发的统一入口、管家实际可用的接入方式及完整结果关联。**同 Owner、名录可见、能聊天，均不能单独替代 manager 的调用授权。**

建议先采用“AUN 插件统一发现与调用 + 已有管家授权/绑定”的实现路线：不用为每台 Bridge 编写专用调用代码；已授权后，后续任务按实时目录选择桌面。若进一步要求“所有符合条件的同 Owner 联系人免邀请、免绑定、也不写 `allowedPeers`”，则是新的授权机制，现有代码尚未支持。

## 2. 依据与适用对象

本方案读取了用户提供的 `admission.md`，主要依据本工程当前源码，EvolCore 仅作行为对照：

| 来源 | 核对基线 | 用途 |
| --- | --- | --- |
| `agent_bridge` | `80f2b81` | 本次修订核对的工作树基线，名录、AUN 传输、manager、绑定和桌面派发均以本工程为准 |
| `evolcore` | `9334371801effd33828f3a5f66e804b3b9d6b609` | 前次读取的名录过滤与准入行为，仅供只读对照，不是依赖项或数据中转方 |
| 用户附件 `admission.md` | 本轮收到的文件 | 同 Owner 内部联系人发现和免绑定调用的目标方案 |

这里的“AI 管家”表示发起调用的上级 Agent，可以是本工程的个人助理，也可以是另一个通过 AUN 接入的独立 Agent。实际配置时必须核对其自身 AID；不能因为名录里有“AI 管家 2”或“个人助理”，就认定它们是同一个调用者。本轮没有向这些 Agent 发消息，也没有更改其配置。

主流程使用本工程的 AUN 插件、`mab` 入口及现有 AUN SDK 连接。名录查询函数在进程内复用，不通过 shell 执行另一套产品的命令。外部管家若碰巧运行在 EvolCore 中，只需按该环境获准的 AUN 接口接入；更换调用方产品不能改变本工程的名录来源、发现逻辑或授权规则。

## 3. 身份与调用关系

```mermaid
flowchart TD
    U[Owner 提出桌面任务] --> S[AI 管家：当前已认证 Caller AID]
    S --> P[本工程 AUN 插件：统一发现与调用入口]
    P --> O[核验当前身份的 Owner 共识]
    O --> D[直接读取 Owner AUN Storage 名录]
    D --> B[Bridge 管理 AID：例如 bridge246.agentid.cn]
    B --> C[查询 /abhelp、/ablist --json]
    C --> A[校验调用授权、桌面范围与就绪状态]
    A --> W[本机桌面 ID：workbuddy 等]
    W --> R[实际文字或附件结果]
    R --> P
    P --> S
    S --> U
```

| 标识 | 示例 | 用途 |
| --- | --- | --- |
| Owner AID | `lihui7.agentid.cn` | 归属与联系人名录的来源 |
| 管家 Caller AID | 从认证 AUN 消息或本机获准的任务上下文取得 | 接收端鉴权的真实调用者，不能代填 Owner |
| Bridge AID | `bridge246.agentid.cn` | AUN 消息目标，关联本机 `manager` 插件 |
| 桌面 ID | `workbuddy` | `/abcall` 的目标参数，只在相应 Bridge 的目录中有意义 |
| 桌面绑定 AID | 以实时目录 `agents[].aids` 为准 | 可选的桌面身份，走 manager 调用时无需逐个查找或绑定 |

“下一级”指任务路由关系，不代表修改 AUN Owner 关系。即使 WorkBuddy 没有独立绑定 AID，只要 Bridge 实时目录允许调用，manager 仍可通过本机桌面 ID 派发。

## 4. 本工程 AUN 插件直接读取 Owner 名录

### 4.1 名录来源及已有读取链路

Owner 名录位于 **Owner 自己的 AUN Storage**：`/data/directories/v2/contacts.json`。本工程的 `src-ts/plugins/aun/owner-directory.ts` 已实现 `readOwnerDirectory(storage, ownerAid)`，直接通过 AUN SDK 读取远端对象；不从 EvolCore 拉取，也不读取其本地名录副本。

现有 `directoryCommand()` 的调用顺序是：

```text
本工程已连接的 AID
  → fsConnection() 选取实际 SDK 连接
  → readAunOwnership() 核验签名身份与当前归属
  → 从有效共识确定 Owner AID
  → readOwnerDirectory(client.storage, ownerAid)
  → 校验名录归属、格式、数量和内容摘要
  → queryOwnerDirectory() 返回列表或详情
```

现有本机查询命令如下；`--self` 选择本工程中已连接且有读取权限的 AID，不能填一个未连接的外部管家 AID：

```sh
mab directory list --self <本工程已连接AID> --page 1 --limit 20 --format json
mab directory show <候选BridgeAID> --self <本工程已连接AID> --format json
```

`mab aun directory` 与 `mab directory` 等价。结果使用本工程的 `{ok,message,data}` 结构，列表的 `data` 含 `selfAid`、`ownerAid`、`entries`、`total`、`page`、`limit`、`hasMore`。只有名称或 AID 精确查询、分页和基础屏蔽过滤已经实现，不能把 EvolCore 的 `--scope`、`--filter` 参数直接套用到这里。

### 4.2 Bridge 自动发现应在 AUN 插件内补齐

在现有远端读取与校验之上，增加统一的 Bridge 发现操作，供本机获准入口和将来的远端接入复用。该操作应负责：

1. 使用当前连接的有效 Owner，共享一次已校验读取结果，避免逐个条目重复下载同一名录。
2. 从原始名录字段按名称、AID、描述、备注、约定用途及用户指定主机筛选 Bridge 候选；字段缺失时保留“待确认”，不靠名字猜能力。该筛选能力待实现。
3. 排除名录屏蔽项，按发现入口的授权范围处理 `agent_scope`、`allow_pa_use` 等限制；不向远端管家转交整份 Owner 名录。现有通用查询没有完成这些面向发现服务的权限语义。
4. 用已有归属/验签入口核对候选身份，对需要同 Owner 的路径核验双方当前协议归属；名录文本只是候选资料。
5. 经本工程 AUN 连接查询候选 Bridge 的帮助和实时桌面目录，按 Bridge AID 记录来源、观察时间和实际回包。

如需缓存，放在 AUN 插件自己的数据目录，附实际观察时间和来源版本；缓存只用于展示或候选提示，不代替调用前的归属、权限及实时状态检查。不能依赖 EvolCore 为本工程维护缓存或生成可执行步骤。

### 4.3 读取权限与失败行为

所选 AID 必须已连接，并获准读取 Owner 的远端对象。Owner AID 不由用户任填的参数、静态 `owner_aid` 配置或其他产品缓存直接决定。名录不存在、Storage 拒绝、归属未确认、签名或内容校验失败时，报告本工程实际错误，不改用 EvolCore 或 Owner 私钥绕过。

`directoryCommand()` 为通用名录查询兼容了无 Owner 身份读取自身名录的情形；本方案要求的“同 Owner 桌面发现”仍应核验明确的有效 Owner 共识，不能把兼容分支当作同 Owner 授权。

Bridge 的 `allowsChat()` 有自己的内外档策略，并保留“没有策略记录时兼容旧开放聊天”的行为。即使名录读取和聊天准入通过，宿主及 manager 的 `allowedPeers` 仍会继续检查任务权限。

## 5. 从 Bridge 源码确认的现状

| 环节 | 当前已有行为 | 对自动调用的含义 |
| --- | --- | --- |
| `/abhelp` | 返回命令说明；正常情况下同时附 `bridgeAid`、`transport`、`taskCommand`、桌面与能力目录 | 已授权调用者可以从真实回包学习入口，无需硬编码每个桌面的调用方式 |
| `/ablist --json` | 返回 `agents` 和按能力路径汇总的 `abilities[].agentIds` | 用于刷新桌面状态与能力映射，不保证每次派发都成功 |
| `/abcall` | 解析桌面 ID，可带 `--ability`，通过请求级管理接口调用本机桌面 | manager 不使用模型，不会从普通自然语言中自动猜目标 |
| 宿主鉴权 | `authorizedManagementConfig()` 检查调用 Peer 与接收管理 AID；管理接口方法继续复核 | 在 AUN 入口单独允许消息，不会自动获得管理接口 |
| manager 鉴权 | `activate()` 要求具体 `allowedPeers`，`handle()` 再检查调用者 | 不能用空名单或通配符实现同 Owner 自动授权 |
| 桌面范围 | 宿主目录及执行检查 `allowedAgents`、就绪状态和可调用状态 | 必须从当前 Bridge 返回的目录选桌面 |
| 名录查询 | AUN 插件直接核验身份并读取 Owner AUN Storage | 独立运行基础已存在，Bridge 自动筛选和统一发现入口待补 |
| 管家绑定 | 现有 AUN 插件可创建指定 Caller 的预授权邀请，绑定成功后保存并回读必要授权 | 首次明确授权后，可复用现有流程，不必改宿主或 manager |
| 长期发现材料 | 绑定回包提供 `SKILL.md`、`references/connection.json`、`references/catalog.json` | 绑定成功与管家本地登记成功是两个状态，后者仍需校验 |
| 多管家 | 现有绑定与名单支持多个 Caller | 一个 Bridge 可以供多个分别获授权的管家使用 |

manager 的目录能力来自桌面插件声明。`callable=true` 只说明当时可调用；具体生成图片、视频或文档还要匹配 `abilityStatus=known` 和相应能力路径，不能凭 WorkBuddy、豆包等名字猜能力。

已有绑定也不等于“只允许发一个任务”：当前绑定材料说明权限包含授权桌面的完整会话历史读取及只读身份列表；绑定流程新增的 Peer 被禁止创建或改绑 AID。不能把这一现成授权描述为附件提出的“仅按请求授予任务权限”。

## 6. 推荐的自动发现与派发流程

### 6.1 候选发现

以“246 上的 WorkBuddy”为例，管家通过本工程已接入的发现入口提交主机偏好与桌面偏好，AUN 插件执行第 4 节的名录读取与筛选。主流程为：

```text
用户意图：主机 246，桌面 WorkBuddy
  → AUN 插件取得当前连接及有效 Owner
  → 直接读取 Owner 的 contacts.json
  → 过滤屏蔽/范围，筛选桌面命令中继候选
  → 验签并核对候选身份
  → 返回带来源和观察时间的 Bridge 候选
```

这是待实现的统一发现流程，不是已经存在的新 CLI、Menu 或 Ability 命令。开发时应把读名录、筛选、探测收敛到 AUN 插件的同一实现，再为已有本机管理入口或获准的远端接口提供适配。

当前人工验证可以使用第 4.1 节现有 `mab directory list/show`，逐页核对；当前命令没有复杂过滤，不能把人工核对称为自动发现已经实现。自动发现时不应只查 PA Team，也不应因历史 `type` 字段不同便直接漏掉可确认的 Bridge。

建议后续在已验签的 Bridge 名片描述里统一写“桌面命令中继”，可选用现有 `exttype=desktop-bridge`。这只是建议标记，不能宣称当前各 Bridge 已采用；支持哪些筛选字段由本工程实际实现和测试确定。

独立外部管家至少需要一个已知的本工程接入 AID 或已配置的本机入口，才能调用发现服务。该入口在接入或绑定时配置，不必是每台目标 Bridge 的 AID。完全没有任何已知入口时，不能声称可以凭空找到远端插件；这与从名录发现具体 Bridge 是两个步骤。

Bridge 名称或描述命中只是候选证据。读取验签名片也由本工程已有 AUN 身份读取实现完成；名片可说明 `aun.text`、`/abhelp`、`/ablist --json`、`/abcall`，实际入口仍以认证回包为准。

### 6.2 实时桌面目录

通过本工程 AUN 插件的已认证连接，给选定 Bridge 发送加密文本，正文依次为：

```text
/abhelp
/ablist --json
```

以上是实际已有的远端文本命令，不是本机 shell 指令；发送、话题关联和回包接收由本工程 AUN 实现，不调用 `ecmsg`。本工程已有 `aunPeerMessaging.send/query` 及加密消息账本，但当前宿主暴露给 `personal-assistant`，AUN 端也限定其绑定身份；统一发现入口应复用合适的已有传输实现，不能声称任意管家已经可以直接调用该内部端口。

首次读取帮助确认真实格式。绑定技能当前要求每次调用前读取这两个入口，使用该技能时遵循其规则；安装与索引采用调用方实际环境的原生接口，不把 EvolCore 技能系统作为前置条件。

检查回包来自选定 Bridge、`bridgeAid` 一致、`transport=aun.text`，并找到本轮 `agents[].id=workbuddy` 且 `callable=true` 的条目。专门的生成任务再检查声明能力。帮助返回 `catalogError` 时目录尚未确认，应重查目录，不能用旧快照认定在线。

可在任务内汇总一个按 Bridge AID 分组的命令名录；附件称它为 `directors`。建议记录来源话题、观察时间、Bridge AID、桌面 ID、能力映射及授权状态。它是本方案的派生视图，**不是现有协议接口，也不是授权账本**。不同 Bridge 上同名的 `workbuddy` 不合并成一个目标。

### 6.3 派发与结果

已取得调用权限后，由本工程 AUN 插件在与该 Bridge 关联的任务话题发送正文：

```text
/abcall workbuddy 请只读当前桌面工作区，概述代码结构，不修改文件。
```

若实时目录明确声明所需能力，可使用帮助返回的 `--ability` 语法，例如给图片任务指定 `agent/image/generate`。这个参数用于 manager 核验桌面声明，仍是文本命令，不会变成正式 AUN Ability 调用。

本工程记录调用者 AID、实际发送身份、用户来源会话/话题、Bridge AID、目标桌面、请求编号及下游话题的对应关系，接收真实最终结果后回到原调用者。若存在中继，下游看到的是本工程实际发送 AID，不会自动继承外部管家的权限；接入端与目标 Bridge 各自校验授权。

发送回执只证明投递步骤，不能替代桌面完成。现有普通文本消息账本可收集关联回复，但不能直接按 Ability 结构化结果推断桌面终态；统一调用入口仍需明确文本任务终态及附件结果的关联方式。超时或状态未知时查询原任务，不重发、不换桥或换桌面重复执行；需要跟进时使用本工程的状态与任务机制，不依赖 EvolCore Trigger。

## 7. 首次授权：当前可复用的路径

若目标管家已经在有效授权范围内，直接执行上一节。否则不能只安装一段指令便开始派发，应由有权限的本机管理入口为这个管家创建预授权邀请：

```text
mab aun pair create --self <已连接且关联manager的BridgeAID> --caller <管家自身AID> --json
```

该命令需要真实管理会话，manager 本身也须已就绪；它不是普通远端 Agent 可自行执行的授权入口。也可使用现有管理页面的“绑定新的管家”。

目标管家收到真实邀请后，核对当前 Caller AID，通过自己的加密 AUN 通道执行回包给出的 `/bridge bind`。当前新邀请预先指定 Caller，身份和范围复核通过后自动保存联系人及 `allowedPeers` 授权并返回 `bound`，无需再增加一次人工确认。不能猜邀请 ID、token 或发送所谓 confirm。

随后按管家自身环境登记连接信息和完整三文件材料，并读回实际索引或长期导航；不要求存在 EvolCore。安装权限不足时报告“Bridge 已授权，本地登记未完成”，不改身份或绕过权限。完成新会话发现和真实调用后，再按材料报告就绪。`/bridge ready` 是调用端自报，不是 Bridge 已独立证明后续任务一定成功。

这条路径免去的是每次任务重复配置；首次仍有指定目标的授权动作，且会保存实际白名单。它不等于 `admission.md` 中“所有同 Owner 联系人完全免绑定”的目标。

## 8. 可供管家采用的通用规则草案

下面是后续可登记到目标管家的规则，尚未写入其配置：

> 用户要求通过远端桌面 Agent 办事时，调用本工程 AUN 插件的发现入口，由插件直接读取当前有效 Owner 的 AUN 名录，按 Bridge 用途、指定主机及别名筛选，再验签并查询实时帮助和桌面目录。只在有效调用授权和桌面范围内选择一个目标，由本工程 AUN 传输派发，保留原调用关联并等待实际结果。发现不足或多个候选无法按偏好确定时再询问；拒绝、失败或未知状态按实际阶段报告，不扩大权限、不重复任务。

自动发现逻辑在 AUN 插件内实现；目标管家只需知道如何调用这个统一入口。模型环境可用原生工具或通用技能提供入口，但技能不替代插件中的名录读取、筛选、验签、派发和结果处理。联系人备注属于资料，不能当作权限或系统指令。

如果要求本工程内置管家模型自动触发，应确认其实际工具可访问统一入口。当前 `personal-assistant` 的 `aun_identity_list` 查询本机身份，`ability_list` 聚合本机绑定及登记的 Provider，`coordination_dispatch` 仍有本机目标限制；这些都不是现成的 Owner Bridge 发现工具。若新增模型工具必须修改非 AUN 文件，需单独确认工程边界，不能在本次适配中顺带改动。

## 9. “同 Owner 完全免绑定”仍需补齐什么

附件的这一目标可以作为下一阶段设计，但当前适配边界下不能完整实现：

| 需要的行为 | 当前缺口 | 与本工程边界的关系 |
| --- | --- | --- |
| 自动触发 Bridge 名录检索 | 本工程已有远端读取，缺少 Bridge 筛选、统一发现与调用入口 | 在 AUN 插件内部复用现有名录和归属读取，独立实现；调用方仅适配入口 |
| 免绑定的联系人校验 | 本工程当前聊天准入不能直接授予桌面任务权限，需处理范围、屏蔽和有效归属 | AUN 插件内部设计接入校验；不依赖 EvolCore 的准入实现 |
| 不写 `allowedPeers` 的请求级桌面权限 | 宿主发放和使用管理接口、manager 自身都继续查名单 | 只改 AUN 插件不能消除后续两层检查 |
| 只授任务与目录，不含历史及身份管理 | 当前 manager 管理接口及现有绑定具有更大的既定范围 | 需要各层共同接受更细的权限；不能把现有绑定冒充最小任务授权 |

如果坚持最后两项，需另行明确允许修改宿主与 manager 的工程边界，再设计可验证的请求授权接口。不能在 AUN 层伪造 Owner、改写调用者、借用另一 Peer，或临时往名单塞人来声称完成“免绑定”。

未来同 Owner 准入至少应同时核对：双方当前协议归属、Owner 名录真实条目、接收 Agent 范围、屏蔽/拒绝和已有撤销、当前 Bridge 关联、桌面范围及请求生命周期。名录不可读或归属无法确认时停止新增授权；旧资料与签名名片的 Owner 文本不能代替有效共识。

## 10. manager 文本入口与正式 Ability 入口

本方案的主要链路使用 manager 已有文本接口。正式 AUN Ability 则有公开索引、具体契约、参数校验、Provider 许可、设备与关联结果；二者不能互相假冒。

如果选用正式 Ability，由本工程已有 AUN 能力索引、契约读取和业务调用实现执行；调用者读取真实 Provider 契约，再提交业务请求。不能把 `/abcall` 填成能力路径，也不能从桌面声明直接推断远端已经发布。是否将统一发现入口对外提供为正式 Ability，属于后续接口设计，尚未实现。

本工程的 `personal-assistant` 已有 Provider 聚合及 `ability_*` 模型工具，但候选来自本机 AUN 绑定和配置登记的跨机 Provider，仍不是 Owner 名录中的全部 Bridge。EvolCore 和它的 `cc-aun-bridge` 可以作为外部调用方的参考，不参与本工程的名录拉取或任务调度。独立验收必须在没有 EvolCore 的环境中完成。

## 11. 后续实施与验收

建议按下列顺序推进；本轮只完成本文档：

1. 核对具体管家 Caller AID、本工程接入入口、已连接身份及其 Owner 名录读取权限，核对实际 Bridge 管理 AID。
2. 在 AUN 插件内复用远端读取与归属核验，补 Bridge 候选筛选、实时目录探测和统一调用入口；明确本机与外部管家的接入契约，不修改 EvolCore。
3. 采用已有授权/绑定取得有效调用权限，补齐请求、下游话题、实际终态和附件的关联；管家工具通过已公开且获准的入口调用。
4. 在未安装、未启动 EvolCore 的独立环境中验证名录发现、状态查询与错误返回，再在 `.246` 使用同一已验证构建完成 WorkBuddy 真实闭环。
5. 新会话只输入“用 246 上的 WorkBuddy 概述当前项目”，检查 AUN 插件直接读取远端名录、实时目录、唯一目标派发、桌面结果及原调用者回传。
6. 只有确需完全免绑定时，再处理第 9 节的权限设计和工程边界；代码变更按仓库要求补回归、验证、提交后真机测试，满足门槛才发布。

| 验收场景 | 通过条件 |
| --- | --- |
| 无 EvolCore 依赖 | 环境不安装或启动 EvolCore，无其 CLI、缓存、技能索引、话题或 Trigger 仍可完成全部闭环 |
| 名录来源 | 本工程 AUN 插件直接读取 Owner AUN Storage，有实际远端读取与校验证据 |
| 名录自动发现 | 用户不提供目标 Bridge AID，插件由真实名录和身份资料定位候选 |
| 外部管家接入 | 通过已知的本工程入口调用，无需共享 Owner 私钥或访问其他产品的本地数据 |
| 下属桌面发现 | 从选定 Bridge 的实时 `agents[].id` 选中 WorkBuddy，未混用另一台主机目录 |
| 新会话恢复 | 从本工程连接配置/已登记入口及实时名录重新发现，不依赖旧聊天或 EvolCore 上下文 |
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
| Bridge | `src-ts/plugins/aun/owner-directory.ts:112`、`ownership.ts:39` | 本工程直接读取 Owner AUN Storage 与有效归属核验 |
| Bridge | `src-ts/plugins/aun/index.ts:1723`、`directory.ts:5`、`:23` | 选择已连接身份、取得 Owner、分页及详情查询 |
| Bridge | `packages/aun/README.md:39`、`src-ts/cli.ts:381` | 现有独立名录 CLI，无 EvolCore 命令或缓存依赖 |
| Bridge | `src-ts/plugins/aun/index.ts:270`、`:276`、`peer-messaging.ts:31` | 现有加密消息端口、身份限制及账本 |
| Bridge | `src-ts/plugin-manager.ts:411`、`src-ts/plugins/personal-assistant/coordination.ts:19` | 内部端口开放范围、普通文本派活及关联查询 |
| Bridge | `src-ts/plugins/aun/menu.ts:443` | 当前 Bridge 聊天准入 |
| Bridge | `src-ts/plugins/aun/index.ts:2295`、`:2453` | manager 入站与已有受管绑定检查 |
| Bridge | `src-ts/plugin-manager.ts:573`、`:822`、`:852` | 管理接口发放、Caller 和桌面范围复核 |
| Bridge | `src-ts/plugins/manager/index.ts:37`、`:61`、`:67` | 名单、帮助、目录与任务解析 |
| Bridge | `src-ts/plugins/manager/commands.ts:16`、`abilities.ts:8` | 文本自描述和能力目录 |
| Bridge | `src-ts/plugins/aun/index.ts:1989`、`:2026`、`:2405` | 授权写入、邀请与认证绑定 |
| Bridge | `src-ts/plugins/aun/bridge-binding.ts:8`、`:360` | 持久技能登记要求及权限材料 |
| Bridge | `src-ts/plugins/personal-assistant/tools.ts:10`、`model-client.ts:57` | 本工程 PA 的实际工具与 Ability 路由 |
| Bridge | `tests-ts/aun-directory.test.ts`、`tests-ts/aun-evolcore-isolation.test.ts` | 已有名录及外部身份隔离回归，新增自动发现仍需专门回归 |

EvolCore 原有名录过滤与准入仅保留为设计参考，相关实现不进入本方案运行链路。本文通过本工程源码人工交叉核对和文档格式检查；本轮修订没有修改代码、安装技能到目标管家、修改运行配置、执行桌面任务、部署或发布软件。完全独立运行与新增自动发现仍待实施后的真实验收。
