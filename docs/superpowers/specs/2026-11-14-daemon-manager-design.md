# 常驻后台更名与桌面 Agent 管理插件设计

日期：2026-11-14。状态：方案与名称已确认，已在 `feat/daemon-manager` 实现并完成 `.246` 隔离验收，现合入 `main`；本次合并候选未正式发布，未替换在线后台。

## 已确认需求

- 原后台 npm 包 `mu-agent-bridge` 更名为 `mu-agent-daemon`，表示常驻后台；英文使用标准拼写 `daemon`。
- 新增 npm 插件 `agent-bridge-manager`，显示名为“桌面 Agent 管理员”，插件 ID 为 `manager`。
- `personal-assistant` 保留，显示名从当前“桌面AI管理”改为“AI管家”；不删除其命令、模型、技能、记忆或既有绑定，不强制迁移使用者。
- 管理插件绑定独立 AID，仅管理当前 daemon 所在主机的桌面 Agent。
- `/abhelp` 参考 EvolCore `/evolhelp` 的结构化帮助，完整列出本插件提供的管理命令；`/ablist` 查找本机桌面 Agent ID 及对应 AID。
- 管理插件没有大模型，不配置模型，也不以模型理解自然语言；明确指定目标的消息直接转发，结果直接回传。
- 本轮只生成文档。后续代码实现、后台更名、真机验收和正式发布分别执行，不在本轮修改运行配置。

## 现有实现与方案比较

| 方案 | 工作与影响 | 结论 |
| --- | --- | --- |
| 新增独立管理插件，复用宿主管理接口 | 保留个人助理；新增薄命令入口，仅补齐本机桌面筛选和透传接口 | 已选定 |
| 在个人助理中增加无模型运行模式 | 与技能、记忆、模型配置混在一起，也不能形成清晰独立入口 | 不采用 |
| 将管理逻辑全部塞进 daemon 并直接绑定 AID | 需在后台增加另一套消息处理入口，绕开现有插件生命周期 | 不采用 |

现有可复用代码：

- `src-ts/plugin.ts` 的 `RequestManagement` 已定义 Agent 列举、调用、AID 列举/创建/绑定、会话查询等接口。
- `src-ts/plugin-manager.ts` 的 `createRequestManagement()` 已按可信 AUN 请求注入管理能力，检查请求生命周期、来源与目标白名单，并限制递归调用管理插件。它不只服务于个人助理。
- `src-ts/plugins/personal-assistant/tools.ts` 的 `parseExplicitCommand()` 和 `index.ts` 的显式命令分支，已演示不经过模型的 AID 管理和 Agent 调用。
- `src-ts/session-management.ts` 已有本地归档与原生会话只读查询，也包含可能调用总结模型的路径；不能整体无条件开放给新入口。
- `src-ts/channel-sessions.ts`、`src-ts/plugin-manager.ts` 已提前拦截部分会话命令，个人助理专属入口按插件 ID 判断；新插件不能假定所有消息都会直接到达自己的 `handle()`。

“移出来”在本方案中的含义是新增独立使用入口，复用后台已有能力；不从个人助理中删除既有功能，也不复制个人助理工具执行器、模型客户端或学习模块。

## 身份、配置与消息路径

| 名称 | 含义 |
| --- | --- |
| `mu-agent-daemon` | 当前主机上的常驻后台 npm 包，承载插件、会话和通道 |
| `agent-bridge-manager` / `manager` | 新增管理插件包名 / 插件 ID |
| `personal-assistant` / AI管家 | 原个人助理插件 ID / 新显示名，包名仍为 `agent-bridge-pa` |
| 管理 AID | 在本机 AUN 身份配置中绑定到 `manager` 的独立 AID |
| 桌面 Agent ID | 当前宿主已安装桌面插件 ID，例如 `workbuddy`；不是 AID、PID 或会话 ID |
| 桌面 AID | 本机 AUN 身份绑定到某个桌面插件的 AID，允许一个插件有多个绑定，也允许尚未绑定 |

插件采用现有 `type: agent` 与 `capabilities: [chat, management, health]`。这里的 `chat` 只表示具备消息入口；现有通道要求目标为 Agent 插件，不表示包含模型。采用 `type: management` 会失去现有 AUN Agent 路由和请求级管理能力注入，因此不新增插件类型。

管理 AID 使用既有 AUN 创建/绑定流程配置，无需为 daemon 新增第二套 AUN SDK 或网络身份。插件配置只包含已有语义的 `aid`、`allowedPeers`、`allowedAgents`；不增加 `endpoint`、`model`、`apiKey`、`modelProvider`、`selfAid` 等重复身份或模型配置。`aid` 沿用宿主维护的绑定字段，AUN 真实绑定为路由依据。

`allowedPeers` 必须配置具体 AID，至少包含操作者；新插件不接受空列表或 `*`，避免沿用个人助理“空列表放行全部”的默认值。`allowedAgents` 为空表示允许当前支持的本机桌面插件，填写时只能缩小范围；不能借此加入 CLI、个人助理、其他管理插件或跨机 Provider。

```mermaid
flowchart LR
    U[已授权操作者] --> A[AUN 管理 AID]
    A --> M[manager：校验与命令分发]
    M --> H[宿主请求级管理接口]
    H --> D[本机桌面 Agent]
    D --> R[原结果与附件回传]
    R --> A
```

管理层不调用任何模型服务。用户显式派发的桌面任务可由目标桌面 Agent 自身的模型处理；这与管理入口进行模型规划、总结或改写是两回事。

## 命令范围

第一版采用明确目标的命令，不增加隐式“当前选中桌面”或跨请求默认目标，避免把消息发到错误桌面。

| 命令 | 行为 |
| --- | --- |
| `/abhelp` | 返回 JSON 命令清单、分类和当前调用者可见的可用能力 |
| `/ablist` | 返回所有已安装的受支持本机桌面插件，包括 ID、名称、状态、可用性、不可用原因、可调用性及绑定 AID |
| `/abstatus` | 返回管理插件健康状态、后台版本、管理 AID 和“管理层不使用模型”；不暴露配置秘密 |
| `/abcall <桌面ID> <消息正文>` | 将正文交给指定本机桌面 Agent，原样回传文本、用户可见中间消息及附件 |
| `/abaid list` | 查询本机身份与绑定；单独展示，不把未绑定身份或其他工程身份混入 `/ablist` |
| `/abaid create <AID> [--owner <OwnerAID>]` | 复用已有身份创建接口；失败后提示先查询，不能断言创建未发生或自动重试 |
| `/abaid bind <AID> <桌面ID> [--replace]` | 复用绑定接口；仅接受本机桌面目标，覆盖须显式 `--replace` |
| `/absessions list [桌面ID] [--page 页码 --snapshot 编号]` | 按现有会话授权读取本机归档目录 |
| `/absessions show <编号>` | 读取当前来源有效快照中的归档，不扩大原有可见范围 |
| `/absessions native-list <桌面ID> [--page 页码]` | 读取目标已实现的桌面原生会话目录，不支持时明确报错 |
| `/absessions native-show <编号>` | 读取当前来源有效快照中的原生会话 |
| `/absessions today [桌面ID]`、`/absessions last <1-24>h [桌面ID]` | 只读时间范围内记录，不接受 `--summary` |

命令、参数及帮助从同一份最小命令定义生成，避免帮助写了但分发器不支持。全部命令在当前授权检查后执行；帮助不能替代执行时重新鉴权。

`/abcall` 只解析命令头和目标 ID，分隔符之后正文保留换行、空格与原有斜杠文本，不经过自然语言解析或再次当作 manager 命令。允许携带附件；其他管理命令带附件时明确拒绝。普通正文、单独附件、未知命令都回复如何使用 `/abhelp`、`/abcall`，不猜测目标、不触发总结、不兜底交给模型。

透传以已通过通道解码和附件校验的消息内容为边界，不承诺网络报文逐字节一致。保留附件类型、名称、数据、流式回调、取消信号与超时；不总结、不改写、不重复发送已经回传的中间文本。桌面结果的 `sessionId` 不得覆盖管理入口会话 ID，沿用个人助理已有的结果隔离原则。

管理 AID 通过 `/abaid bind` 不得替换自己的绑定，避免远程误操作使管理入口失联；自身身份初始化或更换仍走本机已有配置入口。

## `/abhelp` 与 EvolCore 对照

只读参考 `~/dev-lih/evolcore/src/core/command/slash-handler.ts` 的 `/evolhelp` 分支及其导入的帮助条目，不执行或修改 EvolCore。参考协议字段为 `command`、`aliases`、`args`、`description`、`category`、`roles`、`common`，外层为 `commands`、`categories`。新插件沿用这套基本形状，文案使用中文，不冒充 EvolCore 的角色和运行时。

```json
{
  "commands": [
    { "command": "/abhelp", "description": "查看全部管理命令", "category": "帮助", "roles": ["authorized-peer"] },
    { "command": "/ablist", "description": "列出本机桌面 Agent ID 与 AID", "category": "桌面管理", "roles": ["authorized-peer"], "common": true },
    { "command": "/abcall", "args": "<桌面ID> <消息正文>", "description": "向指定本机桌面透传消息", "category": "桌面管理", "roles": ["authorized-peer"], "common": true }
  ],
  "categories": ["常用", "帮助", "桌面管理"],
  "unsupported": [
    { "command": "/model", "reason": "管理插件没有模型，不提供模型切换" }
  ]
}
```

上例仅展示字段形状；实现必须输出上一节全部适用命令及真实分类。`unsupported` 是本项目补充的对照信息，不能放进可执行 `commands`。普通 `/abhelp` 即可得到完整清单，不要求操作者再问自然语言“有哪些命令”。

| 现有或参考命令 | 新入口的对应关系 |
| --- | --- |
| `/evolhelp`、`/help` | 采用 `/abhelp`，不覆盖通道已有 `/help` |
| 个人助理 `agents_list`、`agents_call`、`/assistant agent call` | `/ablist`、`/abcall`，只取本机桌面范围 |
| `aun_identity_list`、`/assistant aid create`、`/assistant aid bind` | `/abaid list/create/bind` |
| `/status`、`/check` | `/abstatus` 与 `/ablist` 展示真实管理层和目标状态 |
| `/sessions` 的无模型只读查询 | `/absessions` 白名单子集，保留来源隔离和快照期限 |
| `/new`、`/s`、`/name`、`/del`、`/fork`、`/rewind`、`/compact`、`/renew`、`/pwd` | 不创建管理层模型会话；目标桌面仅通过其已支持入口处理，不宣称通用可用 |
| `/stop`、`/pause`、`/resume`、`/ask` | 不复制 EvolCore 调度器；首版不宣告为管理命令，取消信号仍传递到正在调用的桌面 |
| `/model`、`/effort`、`/baseagent` | 不设置管理层模型或后端；`/abcall` 显式选目标 |
| `/perm`、`/fa`、`/fullaccess`、`/observable` | 不复制 EvolCore 权限模式，不提供提权入口 |
| `/restart`、`/reload`、`/upgrade`、`/update`、`/pair`、`/diag` | 后台生命周期继续使用现有本机管理入口，首版不开放远程写操作 |
| `/loop`、`/activity`、`/chatmode`、`/mention` | 不增加后台自动执行或聊天模式 |
| `/file`、记忆、技能、话题帮助项 | 附件使用透传；不引入管理层记忆、技能学习或 EvolCore 话题系统 |
| `/assistant context refresh`、`sessions_today`、`/sessions summary`、`--summary` | 保留在原入口；新插件不引入 Owner 资料学习或模型总结 |

“全部命令添加进来”按本机管理需求落实为完整可执行帮助和完整功能对照；不将没有底层实现的 EvolCore 命令伪装为可用能力。既有 AUN Owner、FS、Ability、menu 控制请求继续由 AUN 自己处理，不作为 manager 的任意透传管理后门。

## 本机范围、权限与最小接口补齐

当前 `listAgents()` 返回全部 Agent 插件，不能直接等同于桌面清单。第一版桌面集合明确采用当前已有适配器 ID：`workbuddy`、`qwenwork`、`doubao`、`chatgpt`、`dsh`、`dsh-chrome`、`zcode`、`hermes`。同时检查它们确实存在于当前宿主且类型为 Agent。列表保留未就绪、被禁用或未绑定 AID 的已安装桌面，标明不可用；不把“未发现桌面”伪装成空的 AUN 绑定。

不列入 `claude-cli`、`codex-cli`、`personal-assistant`、`manager`、通道插件或远端 Provider。第一版不新增桌面能力标签或插件注册框架；将来新增桌面插件时同步扩充这个小集合和测试。

所有按 ID 执行的入口都复用同一个本机桌面检查，不能只在 `/ablist` 过滤。身份绑定和会话查询同样检查目标；从旧快照读取时也要确认记录属于允许的本机桌面。AID 是清单属性，`/abcall` 第一版只按桌面插件 ID 定位，不解析任意远端 AID。

需要的最小宿主调整：

1. 现有 `callAgent(id, task)` 仅接受文本；以兼容的可选附件参数补齐传入附件，并在宿主执行现有附件边界校验。现有调用方保持兼容，不透传调用者自报的管理对象。
2. 对 `manager` 在通道通用会话、自然语言总结拦截前，进入请求级管理分发；保留认证、去重、取消、回复、归档及生命周期约束。未知文本在 manager 返回用法，不能进入现有总结快捷入口。
3. `/absessions` 映射到现有只读查询前，限定为上表语法并过滤桌面目标；禁止模型总结路径。沿用宿主快照的来源、会话和时效校验，不重新建立历史数据库。
4. 新插件必须依赖包含这些接口的 daemon 版本；旧宿主缺少附件或分流能力时明确报告不兼容，不静默丢附件或转入模型路径。

现有 `callAgent()` 仅 WorkBuddy 已有经过验证的管理逻辑会话关联，其他桌面不保证独立会话。首版沿用其已验证行为，在帮助中说明限制；不声称所有桌面都具备跨 Peer 会话隔离。不能把管理会话 UUID 无条件当成各桌面的真实会话 ID。

## 后台 npm 包更名与兼容

这是包身份迁移，不是把源码中的 `bridge` 全文替换为 `daemon`。新插件包名继续使用 `agent-bridge-*`；CLI 的 `mab`、`agent-bridge` 命令名、现有配置目录、服务标识和锁路径先保持兼容，后台显示名称和实际更新目标改为 `mu-agent-daemon`。

必须同步检查以下调用链：

- 根 `package.json`、`package-lock.json`；运行时版本信息和打包说明。
- `packages/*/package.json` 与 `plugins/*/package.json` 的 `agentBridge.requires`。新构建声明新宿主依赖，加载器保留识别旧 `mu-agent-bridge` 依赖键，保证旧插件能在新宿主上按版本门槛加载；两个键同时存在时都校验，不能绕过要求。
- `src-ts/plugin-manager.ts` 的依赖校验、`src-ts/core-updater.ts` 的 registry 查询、安装目标与回滚、`src-ts/control-server.ts` 的宿主信息、`src-ts/daemon-lock.ts` 的提示。
- `scripts/build-packages.mjs`、`scripts/publish-packages.mjs`、Windows 安装与恢复脚本、相关测试 fixture；`plugin-catalog.ts` 的既有发现关键词继续兼容，新插件使用相同发现约定。
- `src-ts/plugins/aun/sdk-loader.ts` 中与宿主包名有关的查找路径；只调整本项目查找兼容，不修改 EvolCore。
- README 和当前安装/升级文档说明新包名；历史发布记录、历史标签和旧验收证据保留原名。

发布前先只读查询 npm 包名可用性和权限，新包名不可用时停止发布，不擅自换名。新包版本按项目发布门槛高于 registry、主线及相关测试主机中的最高版本，不因改名重置版本序列。

旧主机仍使用旧包，不能假定旧更新器会自行发现新名字。迁移工具必须先记录旧版本、配置、服务启动目标与完整性，停止旧后台，安装验证过的新包，指向新入口再启动；验证新后台健康、插件加载及原 CLI 可用后才完成切换。共享原锁路径，避免新旧后台同时运行。失败恢复旧包和服务入口，不删除用户数据。

不立即撤销或覆盖旧 npm 包，不移动旧发布标签。后续若需要旧包自动引导迁移，另行设计与验证旧包过渡发布；本设计不默认它已经具备该能力。

## 实施范围与验收

新增 `src-ts/plugins/manager/`、`plugins/manager/` 的清单与配置 schema、`packages/manager/` 的包清单与中文 README，并纳入现有构建、发现和发布预检。增加 manager 命令专项测试；核心接口、入口分流、包迁移分别在既有测试文件中补最小回归。个人助理除显示名统一为“AI管家”外，功能代码、配置、包名和现有绑定保留；同步其运行时 manifest、包内及内置 `plugin.json`、包说明与当前用户文档中的显示文案，不改写历史证据。兼容接口调整须运行其原有管理与会话测试。

最低验收项：

1. 不配置任何模型，管理插件可启动、绑定独立 AID，帮助与本机列举可用；对管理路径设置模型调用断言，所有模型入口调用次数为零。
2. `/abhelp` 覆盖全部实现命令，参数与实际解析一致；不可用参考命令只出现在说明，不进入可执行目录。
3. `/ablist` 正确列出本机桌面 ID、多 AID、无 AID及不可用原因，排除 CLI、个人助理、manager 和跨机 Provider；执行时使用同一范围校验。
4. 授权操作者可透传含换行文本、图片和文件，收回真实桌面结果；正文与附件无丢失、流式消息无重复、管理会话 ID 未被桌面会话覆盖。未授权、目标失效、超时和取消有明确结果，操作不自动重放。
5. 自然语言“今日总结”、`--summary`、未知命令和单独附件不会进入模型；无模型会话查询继续遵守原授权和快照边界。个人助理原有模型与管理行为通过回归。
6. 新包实际隔离安装、插件加载、旧依赖键兼容、CLI 兼容和升级/回滚路径均经测试；构建、专项测试、完整 `npm test`、发布预检和 `git diff --check` 通过。
7. 本地验证后先提交代码，再用项目指定密钥部署对应提交到 `.246`，验证管理 AID → 本机桌面 → 原消息/附件回传，以及新后台更名迁移、重启、健康和回滚；保留原个人助理做对照。
8. 正式发布须完成项目 npm 全部门槛；registry 复核与隔离安装复测后记录发布证据，在实际构建源码的 `main` 提交上打新包附注标签并推送。未通过必要验证不发布、不升级其他主机。

实施建议分两批：先完成管理插件及所需的最小核心接口，验证个人助理保留和无模型闭环；再完成后台包名迁移及兼容验收。两批各自可审查、提交与回滚，最终管理插件清单依赖实际验证的新宿主版本。

本轮只检查设计与代码事实的对应关系、文档引用及差异格式，不运行功能验收、不部署、不发布；上述条目均为后续验收要求，不能视作已通过。
