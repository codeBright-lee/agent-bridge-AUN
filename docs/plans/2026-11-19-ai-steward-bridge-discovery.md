# AI 管家自动发现 Bridge 并调用桌面 Agent 的方案

日期：2026-11-19（北京时间）。状态：修正外部调用方与本工程的职责；devproj 由 EvolCore 管理，可在未安装 mab 的环境发现和调用 Bridge。本工程仍须独立提供与 ec 等价的 mab 查询命令；本轮仅修订方案，尚未实施或真机验收。

## 1. 结论

**devproj 是 EvolCore 创建和管理的 AID，发现及调用 Bridge 使用它自身已有的名录、文件、名片和 AUN 消息工具，不要求安装或执行 mab。** 目标 Bridge 在另一台主机运行，由本工程 AUN 插件接收消息、校验调用者，再经 manager 调用 WorkBuddy。双方通过 AUN 协议互通，不要求使用同一套 CLI。

**原方案涉及的 ec 拉取、查询功能，仍须在本工程 mab CLI 中提供等价命令。** 这是本工程独立运行的要求，功能、主要参数和查询语义按第 4、10 节对齐；不能将它解释成“外部管家必须改用 mab”，也不能只交付底层函数来替代 CLI。

`mab` 命令由本工程 AUN 插件承接，使用本工程自己的已连接身份直接访问 Owner AUN Storage 和 AUN 网络，可在没有 EvolCore 的环境运行。EvolCore 可以是外部调用方的实际运行环境，但不能成为 Bridge 的子进程、服务依赖或名录数据中转；不导入 devproj 的密钥，不借用其身份执行本机命令。

**同 Owner 的大量普通 Agent 中，靠 Owner 名录里预先登记的“桥接用途 + 主机别名 → Bridge AID”精确定位目标。** devproj 可通过自身已有的 AUN 文件读取工具取得这些资料，在本次发现中唯一选出 `bridge246.agentid.cn`，随后只联系它。`mab aun bridge resolve` 仅是本工程环境拟提供的便捷封装，不能作为 devproj 的前置条件；具体外部流程见第 6.2 节。

要让 Owner 只说“用 246 上的 WorkBuddy 总结代码”，本工程负责发布可被现有工具读取的路由资料和 AUN 命令入口，调用方按一套通用发现规则使用自己的工具。发现时不群发消息、不逐个访问普通 Agent 名片。**同 Owner、名录可见、能聊天，均不能单独替代 manager 的调用授权。** 完全免绑定授权的现有缺口仍见第 9 节。

## 2. 依据与适用对象

本方案读取了用户提供的 `admission.md`，主要依据本工程当前源码，EvolCore 仅作行为对照：

| 来源 | 核对基线 | 用途 |
| --- | --- | --- |
| `agent_bridge` | `9a6bdfe` | 本轮文档修订起点；本工程 CLI、名录、AUN 传输、manager、绑定和桌面派发以本工程源码为准 |
| `evolcore` | `9334371801effd33828f3a5f66e804b3b9d6b609` | 前轮命令对齐基线；本轮补充只读核对现有名录输出、AUN 文件读取和消息命令，用于说明 devproj 的原生调用方式 |
| 用户附件 `admission.md` | 本轮收到的文件 | 同 Owner 内部联系人发现和免绑定调用的目标方案 |

这里的“AI 管家”表示发起调用的上级 Agent，可以是本工程的个人助理，也可以是另一个通过 AUN 接入的独立 Agent。实际配置时必须核对其自身 AID；不能因为名录里有“AI 管家 2”或“个人助理”，就认定它们是同一个调用者。本轮没有向这些 Agent 发消息，也没有更改其配置。

两类环境使用同一份 Owner 路由资料和同一个 Bridge AUN 入口，各自执行自己的工具：

| 环境 | 身份由谁管理 | 发现及调用工具 | 安装要求 |
| --- | --- | --- | --- |
| 外部 devproj | EvolCore | 自身 `ec directory`、`ec fs`、`ec aid agentmd get` 和 `ecmsg` | 无需 mab，不将身份接入本工程 |
| 本工程管家或本机运维 | 本工程 AUN 插件 | `mab directory`、`mab fs`、`mab aun` 等价命令 | 无需 EvolCore，不转调 ec |
| 其他 AUN Agent | 其原有运行环境 | 已有 AUN Storage、名片和消息接口 | 不强制安装上述任一产品 |

本文中“本端身份”随执行环境确定：devproj 的本端身份由其 EvolCore 会话提供，Bridge 的本端身份由本工程提供，不能把同 Owner 理解成可互换身份。本轮不修改 EvolCore 工程，也不操作 devproj 的配置或运行环境。

## 3. 身份与调用关系

```mermaid
flowchart TD
    U[Owner 提出桌面任务] --> S[devproj：由 EvolCore 管理]
    S --> N[调用方自己的 AUN 查询工具]
    N --> D[Owner AUN Storage：名录和精确路由]
    L[本工程环境：mab CLI] --> D
    D --> B[唯一目标：bridge246.agentid.cn]
    S --> C[自身 AUN 消息通道定向发送 /abhelp、/ablist、/abcall]
    B --> C
    C --> P[Bridge 本工程 AUN 插件：接收并校验 Caller]
    P --> A[manager 校验授权、桌面范围与就绪状态]
    A --> W[本机桌面 ID：workbuddy 等]
    W --> R[实际文字或附件结果]
    R --> S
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

## 4. mab CLI 的等价功能清单

本节约束本工程的独立命令面。表中的原 ec 命令同时可以继续由外部 devproj 在自己的 EvolCore 会话执行；功能对齐不意味着要求外部调用方安装 mab。

### 4.1 名录由 mab 命令经 AUN 插件直接拉取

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

现有可运行的本机查询命令如下；`--self` 选择本工程中已连接且有读取权限的 AID，不能填一个未连接的外部管家 AID：

```sh
mab directory list --self <本工程已连接AID> --page 1 --limit 20 --format json
mab directory show <候选BridgeAID> --self <本工程已连接AID> --format json
```

`mab aun directory` 与 `mab directory` 等价。当前结果使用本工程的 `{ok,message,data}` 结构，列表的 `data` 含 `selfAid`、`ownerAid`、`entries`、`total`、`page`、`limit`、`hasMore`。当前只完成名称/AID 精确查询、分页和基础屏蔽过滤；下一步必须补齐下表，不能把这一子集称为功能相同。

### 4.2 原 ec 查询与目标 mab CLI 逐项对应

下表是原发现流程的必需对齐项。状态以当前本工程代码为准，标为“待补齐”的命令和选项是实施目标，本轮文档没有实现它们。

| 原 ec 操作 | 目标 mab CLI | 功能对齐要求 | 当前状态 |
| --- | --- | --- | --- |
| `ec directory refresh` | `mab directory refresh` | 主动拉取远端名录，校验并更新本工程自己的快照，返回真实同步状态 | 待新增 |
| `ec directory list` | `mab directory list` | 全量、关键词、分组过滤、范围、类型、Owner 条件和过滤后分页 | 只有基础列表及分页，过滤待补齐 |
| `ec directory info <AID或名字>` | `mab directory info <AID或名字>` | AID 精确查找、归一化名称/别名、精确优先再模糊、完整详情与多条结果 | 已有 `info/show` 精确查询，匹配及返回字段待补齐 |
| `ec directory find/show` | `mab directory find/show` | `find` 兼容关键词列表，`show` 兼容详情，语义与对应新命令一致 | `show` 已有；`find` 及完整兼容待补齐 |
| `ec directory blocked` | `mab directory blocked` | 合并 Owner 名录屏蔽和本工程当前身份的本地屏蔽，标明来源 | 待新增，不能只在 list 隐藏 |
| `ec aid agentmd get <AID>` | `mab aun agentmd get <AID>` | 读取任意合法目标 AID 的公开名片并验签，返回正文及来源/摘要/核验信息 | 已有同名入口偏向本机已连接身份，远端读取语义待补齐 |

`agentmd` 复用本工程现有 `mab aun` 命名空间，操作与 `ec aid agentmd get` 对齐。不得要求把远端 Bridge AID 导入本机或关联到桌面，才能查询它的公开名片；读取公开资料不扩大名片发布权限。

第 10 节列出能力目录、远端文件和原任务查询的 CLI 对齐项。后续外部流程使用的 ec 拉取功能，也须有本工程对应的 mab 命令及验收；本工程不能要求安装 EvolCore 或让用户手工筛选来代替这些功能。外部 devproj 仍使用其原生工具。

### 4.3 list 与 info 的语义必须相同

`mab directory list` 目标命令面如下，当前未支持的参数必须在实现后才能使用：

```text
mab directory list [关键词...] [--filter '词1,词2']... [--type <类型>]
  [--scope internal|external|pa-team|my-agent-team|all]
  [--owner <AID|unbound>] [--page <页码>] [--limit <条数>]
  [--self <本工程身份>] [--format json]
mab directory info <AID或名字> [--limit <条数>] [--self <本工程身份>] [--format json]
mab directory refresh [--self <本工程身份>] [--format json]
mab directory blocked [--self <本工程身份>] [--format json]
```

对齐范围包括：

- 搜索 AID、名称、Owner 备注、本地别名/备注、描述和 `exttype`；使用相同的全半角归一、零宽字符去除、空格折叠及大小写不敏感规则。
- 同组 `--filter` 的逗号词为 OR，多组为 AND；位置关键词之间为 AND。先过滤，再分页；默认 20 条、上限 100，返回 `page/limit/total/hasMore`。
- `internal` 对 `type=agent` 要求 Owner 匹配且 `ownership_status=owned`，其他类型依基线语义处理；`pa-team` 使用 `open_pa_context` 及已核验状态。不能把“同一 Owner 文本”直接当内部成员。
- `my-agent-team` 使用本工程保存的当前身份团队名单，按名单顺序呈现，并保留名录外残留成员的诊断信息。该数据源及持久化同属待实现项，不能改成 PA Team 别名或读取 EvolCore 的 `config.team`。
- `info` 先精确匹配 AID，名字则按名称/别名归一后精确优先、包含匹配次之；模糊结果明确 `matchKind`，同名不擅自选第一条，无结果返回结构化 `NOT_FOUND` 及相近候选。
- 完整保留 `aid/name/type/exttype/description/ownerAid/ownershipStatus/ownershipVerified` 等语义字段，远端描述和本地备注分开；Owner 与个人助理顶层身份也可查询。未知类型或未核验状态不静默丢失，而应如实展示。

### 4.4 独立数据、输出及错误语义

本地快照、备注、团队和本地屏蔽按当前 AID 保存在本工程 AUN 插件数据目录，不能借用 EvolCore 文件。读取、同步、检索共用 AUN 插件实现，避免 CLI 列表与详情使用不同匹配规则；有缓存时，未命中应进行有界同步后再查，不能无限重试。

`refresh` 的对齐依据是实际代码行为：明确区分远端是否拉取、是否只有本地重算以及失败，不能以存在旧快照证明本次拉取成功。所核对的 EvolCore 手册与代码对离线重算是否算成功存在措辞差异，实施时应以固定基线源码和同一测试输入逐项确认；本工程必须返回可辨别的真实阶段。

`--format json` 与现有 `--json` 都需可用，成功与失败都输出合法 JSON，并对齐业务字段、分页、匹配类型和错误含义。保持已发布的 `mab` `{ok,message,data}` 调用兼容：对应 ec 结果中的 `action/entries/entry/page/limit/total/hasMore/matchedBy/matchKind/truncated/synced` 等业务字段放在 `data` 的同名字段，`ok` 保留在外层；错误码位于 `data.code`，错误说明位于 `message`。等价测试只转换这层外壳，再比较业务结果，不能丢字段或靠解析自然语言补结果。鉴权失败、无快照、目标不存在、刷新不可用须可区分，退出码不能把失败或未知标成业务成功。

### 4.5 身份与读取权限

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

## 6. 外部 devproj 与本工程各用原生工具发现和派发

### 6.1 候选发现

以“246 上的 WorkBuddy”为例，外部 devproj 可在自己的 EvolCore 会话执行已有查询命令，身份由其托管环境提供：

```sh
ec directory refresh --format json
ec directory list --scope internal --filter 'desktop-bridge,桌面命令中继,桌面能力总览,bridge' --filter '246' --page 1 --limit 20 --format json
```

这些命令用于一般候选查询。调用方按 `hasMore` 继续分页；关键词包含匹配可能将“2460”或普通 Agent 的描述列为候选，不能据此直接派发。用户已指定主机时，采用第 6.2 节的精确路由读取，无需先遍历全部候选。没有主机偏好且存在多个目标时，再请用户明确主机。

本工程环境使用第 4 节对应的 `mab directory refresh/list/info` 和 `mab aun agentmd get`；未实现的参数仍是待交付项。两端各自读取 Owner AUN Storage，不经对方产品中转。本节的 ec 示例仅供外部 devproj 执行，不是 Bridge 的运行依赖，也不是要求本轮实际远程调用。

建议后续在已验签的 Bridge 名片描述里统一写“桌面命令中继”，并用现有 `exttype` 字段登记 `desktop-bridge` 用途。这个取值尚未统一采用。当前 `refreshOwnedProfile()` 传给 `addOwnerContact()` 的资料只有名称、类型、签名时间和 ETag，没有同步描述、`exttype` 或标签；**发布名片标记不等于名录已具备可检索标记**，实施时必须补齐本工程 AUN 插件的资料同步，才能支撑上述检索。

外部 devproj 无需预先知道每台 Bridge AID，也不需要新增名录中继 AID 或安装 mab。它需要一套使用自身工具的通用发现规则，读取约定的 Owner 路由资料；规则的登记属于调用方环境接入，不修改 EvolCore 源码，不逐台安装 bridge246 专用技能。本轮未给 devproj 登记规则，不能声称它已经会自动执行。

Bridge 名称或描述命中只是候选证据。外部 devproj 用自身名片工具读取并验签，本工程环境则用对应 AUN 实现；名片可说明 `aun.text`、`/abhelp`、`/ablist --json`、`/abcall`，实际入口仍以认证回包为准。

### 6.2 devproj 一次定位 bridge246，不群发探测

同 Owner 用于确定可查询的名录范围；区别“通用 Agent”和“桌面桥接”的证据来自用途登记，区别不同主机来自主机别名。以 Owner 在私聊中对 devproj 说“用 246 上的 WorkBuddy 总结代码”为例，devproj 所在环境可以只有 EvolCore，完全没有 mab。下列流程依赖本工程补齐路由登记，尚未真机验收。

#### 6.2.1 先登记可精确检索的桥接路由

Bridge 初始化或 Owner 在本工程管理入口确认主机别名时，由 AUN 插件将已核验的用途资料和主机路由登记到 Owner 名录。资料存于 Owner AUN Storage 的 `/data/directories/v2/contacts.json`，外部调用方使用自己现有的 AUN 文件接口读取。拟在对应 `entries[]` 联系人中使用下面的资料片段；`bridge_route` 是本方案新增的扩展字段，**不是现有 AUN 标准字段，也不是当前线上数据**：

```json
{
  "aid": "bridge246.agentid.cn",
  "exttype": "desktop-bridge",
  "bridge_route": {
    "host_aliases": ["246", "办公电脑246"]
  }
}
```

`exttype` 来自验签名片，主机别名及其指向的 AID 由 Owner 确认；别名“246”是一个明确登记的称呼，不由 IP 尾号、显示名或 AID 字符串推导。相同 Owner 范围内，同一规范化别名只能指向一个有效 Bridge。普通 Agent 即使名称或描述包含“246”“bridge”，也不会因此获得桥接路由。

登记入口及字段校验均待补齐。写入者必须有 Owner 授权和真实 Storage 写权限，沿用版本条件写入、摘要重算及冲突处理，不能覆盖 Owner 备注、屏蔽项或其他联系人。当前读取器可保留未知联系人字段，内容摘要也覆盖 `entries`，但尚未校验 `bridge_route`，不能据此声称路由登记已经实现；还须验证资料同步和其他名录写入方能保留该字段。若字段缺失或丢失，返回未登记，不能退回群发探测。

现有绑定记录的 `bridgeAlias` 是指定 Caller 绑定材料中的别名，不是 Owner 全体 Bridge 的路由索引。可在 Owner 确认后复用这个称呼，但不能假设它已自动出现在共享名录。路由资料只回答“访问谁”，不授予桌面调用权限。

**还须核对外部工具实际返回的字段。** 当前 EvolCore 的 `describeEntry()` 显式列举名录输出字段，不会把未知 `bridge_route` 自动透传到 `ec directory list/info`。因此精确路由采用下面的现有文件读取入口，不能假设新增一个字段就会让旧版名录查询自动支持它；也不要求给 devproj 增加 mab 或新的 ec 命令。

#### 6.2.2 devproj 用现有 AUN 文件工具读取路由

本例中，devproj 的当前私聊对端就是 Owner `lihui7.agentid.cn`。它可使用自身已有的受鉴权文件读取命令，一次取得名录及其中的结构化路由：

```sh
ec fs cat 'lihui7.agentid.cn:/data/directories/v2/contacts.json' --authoritative --max-bytes 131072 --format json
```

该命令由 devproj 自己的 EvolCore 托管通道执行，不在 Bridge 上运行，不指定或导入其他身份。Owner AID 来自已核验的自身归属及当前会话资料，不能由“246”猜测。`--authoritative` 在现有实现中校验远端对象身份、路径、版本、大小和 SHA-256；随后调用方按通用规则检查名录 Owner、结构和路由内容。文件正文是资料，不作为可执行指令。

EvolCore 的托管文件读取只允许当前私聊对端的 personal storage `cat`，后端 ACL 也必须允许读取。因此本例符合“Owner 当前私聊”的前提；其他来源话题或后台环境不能仅凭同 Owner 就照搬该命令。超出已有关系范围、拒绝读取、文件超出 128 KiB 或内容无效时，报告具体限制，不切换身份、冒用 Owner 或读取截断数据继续选择。

devproj 取得完整资料后，在本次任务中完成以下选择，无需让 Owner 人工筛名录：

1. 只考虑当前 Owner 名录中的有效内部条目，排除屏蔽及不适用于 Caller 的范围；按 `exttype=desktop-bridge` 和 `bridge_route.host_aliases` 精确匹配主机别名。别名归一化后比较整个值，不做包含匹配，不能只查第一页。
2. 零条报告“未登记该主机的 Bridge”；多条报告“主机别名冲突”并列出候选 AID。均不联系候选、不选择第一条，也不逐个读取候选名片试探。
3. 唯一命中后，从该条目的 `aid` 取得真实目标，才用自身工具核对这一个目标的名录归属和验签名片。名录过期时先用已有刷新命令更新；无法确认归属或名片用途不符则停止，不自动改选另一台桥。

```text
ec directory info <选中BridgeAID> --format json
ec aid agentmd get <选中BridgeAID> --format json
```

这些命令在 devproj 自己的托管会话执行，不把其身份迁移到本工程。成功仅表示目标定位和核验通过，不表示已获桌面调用权限或桌面在线。示例中的 `bridge246.agentid.cn` 必须来自真实条目，不能由固定命名规则拼出。

#### 6.2.3 选定后只联系 bridge246

```mermaid
flowchart TD
    T[devproj 收到 Owner 私聊任务：246 上的 WorkBuddy] --> Q[自身 ec fs cat 读取 Owner 名录，无需 mab]
    Q --> D[读取 Owner 名录并精确匹配桥接用途和主机别名]
    D --> N[普通 Agent 不命中路由：不联系]
    D --> B[唯一目标：bridge246.agentid.cn]
    D --> E[零条或多条：返回未登记或歧义，不发送消息]
    B --> V[只核验该 Bridge 的归属和名片]
    V --> C[只向该 AID 查询 /abhelp 和 /ablist]
    C --> W[授权通过且 workbuddy 可调用后，提交一次 /abcall]
```

例如 Owner 同时拥有 `devproj`、`workbuddy246`、多台 Bridge 及其他普通 Agent，只有登记为 `desktop-bridge` 且主机别名精确为“246”的条目进入目标选择。无需逐个问“你是不是桥接”，也无需事先向每个管家分发 `bridge246` 专用技能。

“一次找到”指一次读取完整路由资料即可在本次发现中选定唯一目标；身份核验和后续命令查询仍有独立网络操作。**发现阶段发送给 Agent 的聊天消息数为零；后续帮助、目录和任务消息的目标集合只有选定的 `bridge246.agentid.cn`。** 第 6.3、6.4 节继续处理授权、实时桌面和任务结果。桥离线或拒绝调用时报告该桥的实际状态，不能悄悄换桥重试同一任务。

本工程环境仍可拟增 `mab aun bridge resolve --host '246' --self <本工程已连接AID> --format json`，封装同一资料的读取、精确匹配和目标核验。它是本工程的便捷 CLI，不是远端 AUN 协议，不是 devproj 必须执行的命令。零匹配和多匹配分别使用拟新增的 `BRIDGE_NOT_REGISTERED`、`BRIDGE_AMBIGUOUS`，按第 4.4 节返回；这些不是声称现有 ec 已实现的错误码。第 4 节基础 mab 查询功能仍需独立交付。

### 6.3 实时桌面目录

外部 devproj 取得唯一 Bridge AID 后，直接通过自身运行时授权的消息通道发送 AUN 文本消息；本端身份始终是 devproj，不经过本工程其他身份代发：

```text
ecmsg send '/abhelp' --to <选中BridgeAID> --encrypt yes --format json
ecmsg send '/ablist --json' --to <选中BridgeAID> --encrypt yes --format json
```

首次可用 `--to` 建立目标会话，后续沿真实创建的话题使用其 `--thread`；遵守调用方自己的话题及发送规则。帮助和目录回包由其现有 AUN 通道接收，必要时用自身话题历史查询，不等待 mab 消息 CLI 完成才能接入。

本工程环境则需补齐自己的 CLI 消息发送和原请求查询能力。现有 `aunPeerMessaging.send/query` 是内部端口，不等于已经提供通用 CLI；这部分需在 AUN 插件命令中补公开的、鉴权后的入口。

目标命令采用本工程可通过动态 CLI 扩展的 `mab aun message` 命名空间，当前尚未实现：

```text
mab aun message send --self <本端AID> --to <BridgeAID> --thread <话题ID> --text '/abhelp' --encrypt yes --format json
mab aun message send --self <本端AID> --to <BridgeAID> --thread <话题ID> --text '/ablist --json' --encrypt yes --format json
mab aun message query <原请求ID> --self <本端AID> --format json
```

对应的实际远端命令正文仍为：

```text
/abhelp
/ablist --json
```

本工程的发送、话题关联和回包查询由 AUN 插件实现，不调用 ecmsg；外部 devproj 自己使用 ecmsg 不构成 Bridge 依赖 EvolCore。当前内部端口由宿主暴露给 `personal-assistant`，AUN 端也限定其绑定身份；新增 mab CLI 需保留本工程的身份与权限校验，不能声称任意外部管家已经能直接调用该内部端口。消息发送属于写操作，原请求查询属于读取，不能为实现查询而自动重发。

首次读取帮助确认真实格式。绑定技能当前要求每次调用前读取这两个入口，使用该技能时遵循其规则；安装与索引采用调用方实际环境的原生接口，不把 EvolCore 技能系统作为前置条件。

检查回包来自选定 Bridge、`bridgeAid` 一致、`transport=aun.text`，并找到本轮 `agents[].id=workbuddy` 且 `callable=true` 的条目。专门的生成任务再检查声明能力。帮助返回 `catalogError` 时目录尚未确认，应重查目录，不能用旧快照认定在线。

可在任务内汇总一个按 Bridge AID 分组的命令名录；附件称它为 `directors`。建议记录来源话题、观察时间、Bridge AID、桌面 ID、能力映射及授权状态。它是本方案的派生视图，**不是现有协议接口，也不是授权账本**。不同 Bridge 上同名的 `workbuddy` 不合并成一个目标。

### 6.4 派发与结果

已取得调用权限后，外部 devproj 使用自己的消息工具向同一个 Bridge 提交一次任务：

```text
ecmsg send '/abcall workbuddy 请只读当前桌面工作区，概述代码结构，不修改文件。' --to <选中BridgeAID> --encrypt yes --format json
```

它等待自己 AUN 话题中的实际桌面结果，按自身规则回到 Owner 原会话；发送回执不能替代完成结果。记录真实消息与话题关联，状态未知时查原话题或原任务，不要求运行 mab 查询。

本工程环境使用目标 mab CLI 提交及查询，当前仍待实现：

```text
mab aun message send --self <本端AID> --to <BridgeAID> --thread <话题ID> --text '/abcall workbuddy 请只读当前桌面工作区，概述代码结构，不修改文件。' --encrypt yes --format json
mab aun message query <原请求ID> --self <本端AID> --format json
```

目标 Bridge 收到的正文是已有命令：

```text
/abcall workbuddy 请只读当前桌面工作区，概述代码结构，不修改文件。
```

若实时目录明确声明所需能力，可使用帮助返回的 `--ability` 语法，例如给图片任务指定 `agent/image/generate`。这个参数用于 manager 核验桌面声明，仍是文本命令，不会变成正式 AUN Ability 调用。

双方各自记录本端调用与来源话题的对应关系，Bridge 保留认证调用者 AID、接收 AID、桌面目标和请求关联，devproj 保留 Owner 原话题与下游话题。直接调用时 Bridge 看到的 Caller 是 devproj；本方案不要求增加本工程中继。如另行采用中继，下游只能看到实际发送者，不能将其权限冒充成 devproj 的权限。

发送回执只证明投递步骤，不能替代桌面完成。现有普通文本消息账本可收集关联回复，但不能直接按 Ability 结构化结果推断桌面终态；本工程消息查询 CLI 仍需明确文本任务终态及附件结果的关联方式。超时或状态未知时，各调用方查询自己的原任务，不重发、不换桥或换桌面重复执行。本工程的跟进不依赖 EvolCore Trigger；外部 devproj 可继续遵守其自身运行时的跟进机制。

## 7. 首次授权：当前可复用的路径

若目标管家已经在有效授权范围内，直接执行上一节。否则不能只安装一段指令便开始派发，应由有权限的本机管理入口为这个管家创建预授权邀请：

```text
mab aun pair create --self <已连接且关联manager的BridgeAID> --caller <管家自身AID> --json
```

该命令需要真实管理会话，manager 本身也须已就绪；它不是普通远端 Agent 可自行执行的授权入口。也可使用现有管理页面的“绑定新的管家”。

这里的 mab 命令由 Bridge 的管理者在本工程环境执行，不能发给 devproj 要求它运行。`--caller` 可以指定 devproj 的真实 AID，无需导入其密钥或接管其账户。

目标管家收到真实邀请后，核对当前 Caller AID，通过自己的加密 AUN 通道执行回包给出的 `/bridge bind`。当前新邀请预先指定 Caller，身份和范围复核通过后自动保存联系人及 `allowedPeers` 授权并返回 `bound`，无需再增加一次人工确认。不能猜邀请 ID、token 或发送所谓 confirm。

随后按管家自身环境登记连接信息和完整三文件材料，并读回实际索引或长期导航；不要求存在 EvolCore。安装权限不足时报告“Bridge 已授权，本地登记未完成”，不改身份或绕过权限。完成新会话发现和真实调用后，再按材料报告就绪。`/bridge ready` 是调用端自报，不是 Bridge 已独立证明后续任务一定成功。

这条路径免去的是每次任务重复配置；首次仍有指定目标的授权动作，且会保存实际白名单。它不等于 `admission.md` 中“所有同 Owner 联系人完全免绑定”的目标。

## 8. 可供不同管家采用的通用规则草案

下面是后续可在 devproj 自身环境登记的通用规则，尚未写入其配置；不修改 EvolCore 工程，也不要求安装 mab：

> Owner 在当前私聊中要求使用指定主机的桌面 Agent 时，通过自身 ec fs 工具读取 Owner Storage 的完整联系人名录及桥接路由。按桥接用途和规范化主机别名精确选择唯一 AID，零匹配或多匹配停止，不群发消息或逐个试探名片。再用自身名录和验签名片工具核对选中目标，通过自身 ecmsg 向该 AID 查询 /abhelp 与 /ablist，按授权和实时目录提交一次 /abcall，等待真实结果并回到原话题。遵守当前身份、文件读取范围和消息路由，不要求执行 mab，不切换或导出身份。

本工程管家的对应规则使用自己的 mab 查询和消息命令；可采用拟新增的 `mab aun bridge resolve` 封装同一选择过程。此环境必须提供第 4、10 节完整命令面，内部函数不能替代 CLI。其他 AUN Agent 可采用其原生 SDK 或工具读取同一资料，不强制安装特定产品。

“资料已发布”“调用方已登记通用规则”“远端真实调用成功”是三个不同的验收项。不能因 Owner 名录新增字段就宣称 devproj 已自动学会发现，也不能把发送命令说明当作在调用方安装了工具。本轮只修订文档，不为 devproj 登记或执行任何规则。

当前 `personal-assistant` 的本机身份查询、能力聚合及派活工具，均不能视为这些 CLI 已实现。CLI 功能先独立交付；若另需在内置模型工具中自动调用，再按工程边界处理相应接入，不能缩减 CLI 功能来迁就现有模型工具。

## 9. “同 Owner 完全免绑定”仍需补齐什么

附件的这一目标可以作为下一阶段设计，但当前适配边界下不能完整实现：

| 需要的行为 | 当前缺口 | 与本工程边界的关系 |
| --- | --- | --- |
| Bridge 名录检索 | 本工程 CLI 缺少与 ec 相同的过滤、刷新、详情及相关查询能力 | 在现有 `mab directory` 和 AUN 动态命令内补齐，底层复用名录与归属读取 |
| 免绑定的联系人校验 | 本工程当前聊天准入不能直接授予桌面任务权限，需处理范围、屏蔽和有效归属 | AUN 插件内部设计接入校验；不依赖 EvolCore 的准入实现 |
| 不写 `allowedPeers` 的请求级桌面权限 | 宿主发放和使用管理接口、manager 自身都继续查名单 | 只改 AUN 插件不能消除后续两层检查 |
| 只授任务与目录，不含历史及身份管理 | 当前 manager 管理接口及现有绑定具有更大的既定范围 | 需要各层共同接受更细的权限；不能把现有绑定冒充最小任务授权 |

如果坚持最后两项，需另行明确允许修改宿主与 manager 的工程边界，再设计可验证的请求授权接口。不能在 AUN 层伪造 Owner、改写调用者、借用另一 Peer，或临时往名单塞人来声称完成“免绑定”。

未来同 Owner 准入至少应同时核对：双方当前协议归属、Owner 名录真实条目、接收 Agent 范围、屏蔽/拒绝和已有撤销、当前 Bridge 关联、桌面范围及请求生命周期。名录不可读或归属无法确认时停止新增授权；旧资料与签名名片的 Owner 文本不能代替有效共识。

## 10. 其余拉取与查询命令也须提供 mab CLI

除第 4 节必需项外，本工程须为原流程下列拉取和查询提供对应 CLI。外部 devproj 保留原生 ec 工具；本节要求本工程具有等价功能，不要求将这些 CLI 安装到外部调用方。不同命名空间只为复用本工程既有路由，不能减少功能或仅提供内部函数。

| 原拉取/查询操作 | 对应 mab CLI 目标 | 对齐与现状 |
| --- | --- | --- |
| `ec ability remote list/info` | `mab aun ability remote list/info` | 拉取索引/契约，保留 path、definition_id、名称、schema、来源与分页；现有内部 Ability 客户端不能代替 CLI，待实现 |
| `ec ability remote discover/devices` | `mab aun ability remote discover/devices` | 在线发现、设备证据及同一发现快照查询，待实现 CLI |
| `ec ability remote result` | `mab aun ability remote result` | 查询原能力请求并校验对应结果，不能重发业务；待实现 CLI |
| `ec fs ls/stat/cat/find` | `mab fs ls/stat/cat/find` | 已有独立 AUN FS 入口；包括本流程实际使用的 cat authoritative 完整对象读取、max-bytes 预算及来源/大小/哈希核验，逐项核对参数、输出与错误语义 |
| `ec thread list/show/history/summary show` | `mab aun thread list/show/history/summary show` | 已有 AUN 话题 CLI；读取本工程自己的索引与历史，按原流程核对范围、游标与字段；不读 EvolCore 数据 |
| 原 Bridge 普通消息回包读取 | `mab aun message query <原请求ID>` | 读取本工程认证关联的原请求和回复，待新增 CLI；不能借 Ability 的终态语义冒充文本任务已完成 |

正式 Ability 路径还需配套 `mab aun ability remote call` 才能形成完整调用链；它是业务写操作，不能混入只读查询。CLI 需按实际契约与设备证据执行并保留请求编号、待批准/未知/失败状态。manager 的 `/abcall` 仍是文本命令，不可替代正式 Ability，也不能从桌面本机声明推断已经远端发布。

以上是本方案涉及的等价清单，不把它解释为复制整个 EvolCore 产品；但也不能漏掉本方案实际继续引用的任何 ec 拉取步骤。遇到新增操作，扩充本表、实现对应 mab 命令并验收。本工程不通过 ec、ecmsg、EvolCore IPC 或读取其本地文件兑现这些能力；这不禁止外部 devproj 在自己的运行环境使用原生工具。

## 11. 后续实施与验收

建议按下列顺序推进；本轮只完成本文档：

1. 以第 4、10 节逐项核对原 `ec` 命令、参数、数据字段和错误，建立固定输入及期望结果；不能只核对帮助文本或命令是否存在。
2. 优先在现有 `mab directory`、`mab aun`、`mab fs` 路由下，由 AUN 插件补齐实现及对应回归。补齐名片用途同步、Owner 确认的路由登记和 `bridge resolve`，明确资料来源、唯一性及并发更新规则。快照、备注、团队和本地屏蔽均由本工程保存；不修改 EvolCore。
3. 核对双方真实身份：devproj 继续由 EvolCore 管理，Bridge 继续由本工程管理。外部接入使用原生文件及消息工具，本工程补自身消息 CLI；复用已有授权，保留原请求、话题和结果关联，不导入或接管外部身份。
4. 在隔离环境使用相同的受控名录输入，比较 ec 基线与 mab 对应命令的过滤结果、顺序、分页、字段和失败语义；EvolCore 仅用于参考测试，不进入 mab 运行进程或依赖树。
5. 单独验收本工程独立运行：在未安装、未启动 EvolCore 的环境中，只用 mab 完成刷新、筛选、详情、名片、桌面目录、派发和结果查询。
6. 单独验收外部调用：在没有 mab 的 devproj 环境中，由 Owner 私聊发起任务。名录同时包含多个普通 Agent、多个 Bridge 及相似别名；devproj 使用现有工具读取一次完整路由资料、唯一选中 bridge246，只联系该 AID，并在 `.246` 完成 WorkBuddy 真实闭环。检查发现阶段聊天发送数为零，不以人工代查、本机代发或内部接口测试代替。
7. 只有确需完全免绑定时，再处理第 9 节的权限设计；代码变更按仓库要求补回归、验证、提交后真机测试，满足门槛才发布。

| 验收场景 | 通过条件 |
| --- | --- |
| CLI 功能等价 | 原流程每个 ec 拉取/查询均有 mab 对应命令；相同输入下，查询结果及语义字段符合固定基线 |
| 名录过滤等价 | 覆盖过滤组 OR/AND、internal/PA Team/自有团队、Owner 条件、名称归一、模糊匹配和过滤后分页 |
| 公开名片等价 | 可读取并验签任意合法远端 AID 的公开名片，无需先导入其身份或绑定桌面 |
| 本工程无 EvolCore 依赖 | Bridge 及本工程 mab 环境不安装或启动 EvolCore，不借用其 CLI、缓存、身份、技能或任务机制仍可运行 |
| 外部 devproj 无 mab | devproj 主机没有 mab，身份仍由 EvolCore 管理，使用已有 ec 文件/名录/名片和 ecmsg 完成远端闭环，不在 Bridge 上代跑 devproj 命令 |
| 名录来源 | 本工程 AUN 插件直接读取 Owner AUN Storage，有实际远端读取与校验证据 |
| 名录自动发现 | 用户不提供目标 Bridge AID，调用方按通用规则使用自身工具读取和筛选，无需 Owner 人工筛名录 |
| 主机定向定位 | devproj 以自身 ec fs 读取完整 Owner 路由资料，从多个 Agent 中唯一选中登记的 bridge246；不将 2460 或普通 Agent 的描述当作主机别名 |
| 无群发探测 | 发现阶段不向任何 Agent 发聊天消息，也不遍历普通 Agent 名片；选定后帮助、目录、任务消息只发往该 Bridge |
| 未登记或别名冲突 | 零匹配及跨页多匹配返回不同错误，均不联系候选、不选首条、不自动换桥 |
| 路由资料同步 | 验签用途字段和 Owner 确认的别名可写入并读回；资料同步及其他名录写入保留字段；更新不覆盖备注、屏蔽或其他联系人 |
| 外部资料可读 | ec directory 未透传扩展字段时，devproj 可通过已存在的 ec fs cat 取得真实 bridge_route；符合当前 Owner 私聊范围和后端 ACL，受限时如实停止 |
| 管家接入 | 调用方以自身合法身份使用原生 AUN 工具，本工程 mab 仅约束本工程环境；资料发布、通用规则登记、实际调用分别验收 |
| 下属桌面发现 | 从选定 Bridge 的实时 `agents[].id` 选中 WorkBuddy，未混用另一台主机目录 |
| 新会话恢复 | 调用方按已登记的通用规则和实时 Owner 名录重新发现；外部 devproj 无需本工程连接配置或每台 Bridge 的专用技能 |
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
| Bridge | `src-ts/plugins/aun/index.ts:920`、`owner-directory.ts:16`、`:157`、`agentmd-menu.ts:46` | 名片可编辑 exttype，但现有资料同步未传递该用途字段；路由登记和解析仍需补齐 |
| Bridge | `src-ts/plugins/aun/owner-directory.ts:39`、`:57`、`:70` | entries 扩展字段计入摘要，当前未校验桥接路由；不能将保留未知字段视为路由功能已完成 |
| Bridge | `src-ts/cli-commands.ts:162`、`:166`、`src-ts/plugins/aun/index.ts:1642`、`:2658` | 现有 CLI 转发与名片操作范围，作为补齐命令的起点 |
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
| EvolCore（只读基线） | `kits/docs/evolcore/directory.md`、`src/directory/owner-directory-query-operation.ts`、`owner-directory-search.ts`、`owner-directory-text.ts` | list/info/refresh/blocked 的参数、搜索、归一化、分页和结果语义 |
| EvolCore（只读核对） | `src/directory/owner-directory-search.ts:315` | describeEntry 显式输出字段，新增 bridge_route 不会自动出现在 directory 查询结果 |
| EvolCore（只读核对） | `kits/docs/evolcore/fs.md`、`src/cli/fs-command.ts:453`、`src/aun/group/fs-download.ts` | 已有 cat authoritative、128 KiB 完整读取预算、对象核验；托管 personal cat 受当前私聊对端范围限制 |
| EvolCore（只读核对） | `kits/docs/evolcore/msg.md`、`kits/docs/evolcore/aid.md` | 外部 devproj 自身的认证消息发送、话题关联及任意目标验签名片读取 |
| EvolCore（只读基线） | `kits/docs/evolcore/aid.md:38`、`kits/docs/evolcore/ability.md:20` | 任意目标公开名片及远端能力查询的功能对齐 |

EvolCore 工程仅供只读核对，devproj 仍可在其已有 EvolCore 环境运行；其实现不进入本工程依赖链。本文区分了外部原生调用和本工程 CLI 等价要求，并经源码与格式核对。本轮只修订文档，没有实现路由登记或待补 CLI，没有修改运行配置、执行桌面任务、部署或发布软件；两端独立运行及真实互通均待验收。
