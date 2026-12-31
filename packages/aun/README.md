# AUN 通道插件

## 安装与源码

负责 AUN 身份、加密消息和 AID 关联。安装器默认包含；已安装时跳过下载步骤。

先完成[后台安装及环境检查](../../docs/手动安装与源码构建.md#方式一从-npm-安装已发布版本)，再在后台所在主机的 PowerShell 中按需运行。已有插件不重复安装，升级请用 ABWeb 的“插件设置”；需要配置时先填写配置再启动。

```powershell
# 查询实际后台地址，不假定端口。
$BridgeUrl = (npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- aba address --json | ConvertFrom-Json).url

# 只下载并校验 agent-bridge-auncore，不安装第三方桌面客户端。
Invoke-RestMethod -Uri "$BridgeUrl/api/plugins/install" -Method Post -ContentType 'application/json' -Body '{"packageName":"agent-bridge-auncore"}' -TimeoutSec 600

# 配置和桌面准备完成后，启动 ID 为 aun 的插件。
Invoke-RestMethod -Uri "$BridgeUrl/api/plugins/aun/start" -Method Post -TimeoutSec 180
```

[npm 包](https://www.npmjs.com/package/agent-bridge-auncore)；实现源码在 [src-ts/plugins/aun/](../../src-ts/plugins/aun/)，本目录保存包清单与配置 schema。修改源码后在仓库根目录运行 `npm run build:packages`；完整步骤见[源码构建指南](../../docs/手动安装与源码构建.md#方式二下载-github-源码并本地构建)。

## 使用说明

Codex 私聊同一话题收到新消息时默认立即插入：先中断旧任务、取消旧排队消息，再沿用原生会话处理新指令，保留终端和历史。ACP-APP 的 `input_mode: interrupt` 采用同一流程；明确发送 `input_mode: follow_up` 时保留排队。当前不提供原生 `steer` 追加，按立即插入处理。中断结果未确认时会返回失败说明，不把新指令排到未知任务之后。其它话题互不影响，`/stop` 仍只停止而不发送新指令。

## 清理 Owner 名录中的离线桥接

```sh
aba aun bridge cleanup --self bridge246.agentid.cn --json
aba aun bridge cleanup --self owner.agentid.cn --remove bridge-old.agentid.cn --json
```

第一条命令查询当前身份所属 Owner 的共享名录和 Gateway 在线状态。第二条命令要求名录写权限，逐个指定完整 AID，批量移除时重复使用 `--remove`。任一目标在线、状态未知、仍有本机绑定或归属核验失败时，整批取消。写入使用读取时的版本号，成功后回读确认。此操作只移除名录条目，保留 AID 和密钥。

如果 Owner 使用 App 同步联系人，请在 App 内删除旧联系人，防止之后的同步重新发布旧条目。

## 公共话题数据库与历史维护

所有桌面 Agent 共用 AUNCore 的 `state/aun/threads.sqlite`，桌面插件不分别保存 AUN 话题。数据库使用 Node.js 内置 SQLite，按话题、消息、摘要和命令幂等凭证分表，事务提交不再整体替换 `threads.json`。WAL 模式允许读写并行；写锁最多等待约五秒，等待期间让出事件循环，业务回调只执行一次。

首次访问自动严格校验并迁移已有 `threads.json`，保留原文件作为迁移时备份。完成后只读写 SQLite，生成 `.sqlite.migrated` 标记；数据库损坏或已迁移数据库丢失时明确报错，不以空库或过期 JSON 覆盖。初次迁移需要可用磁盘空间和原 JSON 读取权限；它无法修复永久磁盘故障。旧版文件替换时的 EPERM 发生在 AUN 收件登记阶段，尚未提交 CDP；桌面白屏不能据此归因。

主库最大 64 MiB；WAL 超过 16 MiB 时先尝试截断，仍被长期读者占用则暂缓新增写入。WAL 阈值是写入前压力门槛，单次事务或长期读取可能使日志暂时越界，不能将主库上限解释为整个目录的硬上限。主库、WAL、SHM、旧 JSON 备份和其他插件日志分别占空间。容量用尽时保留原提交并返回 `THREAD_STORE_LIMIT`，不自动删除历史、映射或幂等凭证。普通业务仍通过兼容快照校验，身份检查按主键读取元数据；不是所有历史查询都已改为 SQL 分页。

以下是本机管理员维护命令，远端摘要读取接口不开放清理。统计为整个共享库，清理只作用于指定 `--self`，可信当前上下文有对端时进一步限制该对端。

```text
aba aun thread storage show --self <本端AID> --json
aba aun thread storage clean --before 30d --self <本端AID> --json
aba aun thread storage clean --before 30d --execute --self <本端AID> --json
aba aun thread storage compact --self <本端AID> --json
```

`clean` 默认只预览，`--execute` 才清理：仅删除七天以前、已关闭／归档／删除且未在运行的话题正文。保留话题身份、桌面会话映射、摘要、墓碑、首条消息身份、已清正文的消息编号与方向，以及命令幂等凭证。它不会清理 WorkBuddy 等客户端自身数据，也不发送或重发桌面任务。清理后空闲页可供新消息复用，需要减小主文件时显式执行 `compact`；数据库忙时压缩会报错，稍后再试。幂等账本仍受原有一万项上限约束，不自动丢弃旧凭证。

备份时先通过正常管理入口停止 AUN 插件、确认无本机 CLI 正在访问，再一并复制 `threads.sqlite`、存在的 `-wal`／`-shm` 和 `.migrated`；不能只复制仍在写入的主文件。恢复前保留故障副本，使用同一时刻的整套数据库文件，不混用不同时间的日志。迁移后的旧 JSON 不再更新，禁止直接降回仅识别 JSON 的 1.0.112 及以前版本，否则会遗漏迁移后的消息。回退应保留 SQLite 并修复兼容版本；需要导出旧格式时必须停写后从当前库完整导出，不能直接启用迁移备份。数据库维护不会重启桌面客户端。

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

关联 Claude Code 通道时，新话题首条、既有原生话题及普通话题均可发送图片和普通文件。附件按 AUN FS 引用下载校验，交给该话题绑定的 Claude UUID 对应进程读取，回合结束清理临时文件；纯附件消息也可发送。其它 Agent 原生话题仍保留原有附件限制。

通过 AUN 发送 `/abhelp` 或无效管理命令时，默认只回复简短说明，避免好友审批卡片被完整目录撑满。完整机器帮助请显式发送 `/abhelp --json`；`/ablist --json` 和 `/abcall` 执行结果保持完整。名片发布支持协议有效期内、与签名原件一致的归属档案，过期或不一致的档案仍拒绝编辑。

## Bridge 上级管家绑定

本插件通过 AUN SDK 运行。先在 AUN 身份页连接本工程身份，并把该身份关联到 `manager`；一个 manager 需使用一个明确的管理 AID，且当前 Owner 已确认。绑定只授予调用权限，不创建管家身份，不改变 AUN Owner，也不重新关联桌面身份。

AUN 身份页将关联 `manager` 的身份置于首个“Agent 管理员”标签，其他 Agent 和未关联身份集中在同一级的“桌面 Agent”子标签；切换分类和自动刷新不会清除创建草稿。身份表格按行交替底色显示，通道级配置不再在网页中展示。

在 ABWeb 的 AUN 设置中打开“上级管家”，选择真实已连接的 manager 身份，在“上级管家 AID”填写管家 Agent 自身的 AID，核对桌面范围和完整会话历史读取权限后，点击“授权并生成邀请”。这一步已作出该目标 AID 的授权决定；目标 Agent 执行一次临时技能，通过认证后自动保存准入并进入 `bound`，无需再点击“允许绑定”。无需填写桥别名。新预授权邀请有效期为 24 小时，可以复制 JSON、绑定指令、下载临时 `SKILL.md`，或扫描包含相同 JSON 的二维码；未验证公网地址时不会生成手机访问链接。临时技能含一次性凭据，不要放入长期技能库。URL fragment 中的邀请仅在本地校验展示，打开页面不会自动申请或修改权限。

```bash
aba aun pair create --self bridge.agentid.cn --caller steward.agentid.cn --json
aba aun pair list --json
aba aun pair reject <邀请ID> --json
aba aun pair unbind <绑定ID或邀请ID> --json
aba aun pair skill <绑定ID> --json
```

页面和 CLI 共用 `POST /api/plugins/aun/commands`，请求为 `{ "protocolVersion": 1, "argv": ["pair", "list"] }`，响应为 `{ok,message,data}`。所有绑定命令要求本机回环来源或已认证管理身份；生成授权邀请、取消邀请、解绑及兼容旧记录的批准还必须持有有效的 `managementSession`，写入前重验会话和生命周期。授权会话在生成邀请前一次校验，目标 Agent 申请后无需再次批准。CLI 可使用已有管理配对会话，没有有效会话时请使用已登录页面。页面沿用 `mab-login-token` 对应的 Bearer 管理登录，邀请不能代替登录。`pair approve <邀请ID> --json` 仅保留旧账本人工批准兼容；`pair revoke <绑定ID或邀请ID> --json` 保留为解绑的旧命令。

`--self` 是本机 Bridge 的 AID，`--caller` 是上级管家 Agent 自身的 AID，两者必填。新账本记录保存 `expectedCallerAid` 和可选字段 `preauthorized: true`，实际认证申请后才填写 `callerAid`；其它身份不能认领该邀请。新预授权邀请及其新申请的有效期均为 24 小时，重启不续期。字段可选是为了读取旧账本：没有 `preauthorized: true` 的旧邀请仍进入 `pending`，保留原十分钟期限并须按原流程批准，不会自动获得授权或续期。旧账本及已绑定记录保持可读，既有别名保留。

将生成的临时技能交给指定 AID 的管家 Agent 执行。上级管家先核对当前已认证身份与预期身份一致，再通过自身已认证的 AUN 接口向 Bridge 发送加密私聊 `/bridge bind <邀请ID> <一次性凭据> <当前管家AID>`，并确保自身联系人准入允许接收本桥回复。Bridge 重验邀请中的 Bridge、Owner、关联和桌面范围，串行保存联系人准入与 manager 白名单并回读，全部通过才返回 `bound`。身份、范围变化或保存失败均不报成功；不使用不存在的 `/bridge confirm`，也不通过二十分钟轮询等待第二次授权。`allowedAgents=[]` 表示所有受支持的本机桌面（包括后续新增），非空时仅限所列桌面。授权包括对应桌面的完整会话历史读取；本流程新增的管家禁止新建或改绑身份。

已绑定记录点击“解绑”，未完成邀请点击“取消邀请”（`pair reject`）。解绑后可为同一 AID 生成新邀请重新测试；旧邀请、旧绑定及残留技能均不能恢复授权。解绑仅移除本流程新增的授权来源，不自动取消在途任务；若管家原本已有独立手工管理授权或同 Owner 默认权限，该授权仍有效。若清理的是最后一个额外 `allowedPeers`，名单会保存为空，manager 继续为同一 Owner 的来源服务。

保存授权或解绑可能重载 manager，请在无在途任务时操作。`allow_from` 若已配置严格来源名单，应由管理员先加入预期管家 AID；绑定不会自动扩大该名单。已有手工管理授权的 Peer 保留原权限，本绑定不额外授予身份创建与改绑权限，也不收窄原手工权限。

授权后先显示“Bridge 已授权，等待管家本地登记”。`bound` 回包直接带中文 `nextAction` 和完整 `skill` 三文件材料，指引 Agent 在同一次技能执行中继续查询 `/abhelp --json`、`/ablist --json` 并完成本地登记；也可用“获取持久技能”或 `/bridge skill <绑定ID>` 恢复读取。三文件是 `SKILL.md`、`references/connection.json` 和 `references/catalog.json`；浏览器下载后须按这三个相对路径组装技能目录。调用端必须通过自己环境的原生持久技能接口导入、仅为当前 Agent 启用、刷新并读回技能索引。`catalog.json` 是 `observedAt:null` 的空模板，安装时用实际 `/ablist --json` 响应填入；后续实时查询不自动改写快照。页面不会安装技能，也不依赖任何特定 Agent 平台的命令。没有接口或本地权限时保留“Bridge 已授权，本地登记未完成”，不能伪造已保存成功。

同一 AID 重新绑定会生成同名技能：仅身份组合一致，且已确认旧 `bindingId` 已撤销或失效时，才可替换旧连接材料；身份、绑定编号、模板版本和内容摘要完全相同的材料可直接复用。其他同名冲突必须停止并报告，不能覆盖另一身份或仍有效的绑定。

调用端验证新会话能发现技能后，以自身 AID 发送 `/bridge ready <绑定ID> <技能名> <模板版本>`。`callerSetupStatus=reported_ready` 仅表示管家自报就绪，Bridge 未独立核验远端磁盘，仍需真实调用验收；尚未报告时不能视为双端完成。回包丢失可通过 `/bridge status <邀请ID或绑定ID>` 恢复业务状态，不应重新绑定或重复执行状态未知的桌面任务。

身份库默认位于 `~/agent-bridge/aun`，可使用独立的 `aun_path` 或 `AUN_HOME`。旧配置指向隔离身份目录时切换到独立默认目录并清除旧关联。`aba aun status --json` 的 `data.details.identityStoreSource` 和 `identityStorePath` 报告当前运行实例的实际路径；来源为 `config`、`AUN_HOME` 或 `default`。旧身份需要在独立目录重新创建，不能直接沿用。

操作与新会话验证见仓库文档 `docs/bridge-steward-binding-validation.md`，其中包含用户可直接发送的测试话术、真实桌面通过条件及解绑重绑说明。

## 群邀请与群聊

已关联身份收到有效群邀请后自动接受，离线邀请会在连接恢复后补收；当前不增加邀请白名单或审批。入群与聊天、管理授权分开，原有消息准入仍然生效，manager 身份的群消息不进入管理命令链路。

群聊按自身 AID、群 AID 和话题隔离；同群同话题的不同发言人共享会话，与私聊分开。回复保留原群、原话题和原消息引用，插件重启后恢复已保存的会话。此功能不提供群话题管理命令；群附件尚未真机验收。

## 私聊话题候选

关联 `codex-tunnel` 后，已确认 Owner 可在选定话题发送 `/history` 或 `/resume`，读取最近 20 条 Codex 用户与助理文字。支持 `/history 10` 和按回包中的游标读取更早消息；不会调用模型或打开终端。只读取当前话题对应的原生线程，读取、分片发送及重连重试前均重新核验权限与绑定。切换话题本身不自动拉取历史。

本候选支持话题目录、详情、名称/分类/业务状态、软删除、通信历史与摘要版本；CLI 使用 `aba aun thread --help`，Android 使用现有 topic Menu 和受限摘要 cli.exec。管理入口目前要求共识 Owner。真实历史分叉、retained subtasks、renew、群话题管理与其他角色仍待实现，Android UI 尚未验收；本候选明确列出已实现的功能与待实现范围。

## 名录与旧身份修复

```bash
aba directory list --self agentrouter.agentid.cn --page 1 --limit 20 --format json
aba directory show test001.agentid.cn --self agentrouter.agentid.cn --format json
aba aun repair-owner old.agentid.cn --owner owner.agentid.cn --json
aba aun repair-old-aids --json
```

`aba aun directory` 与 `aba directory` 等价；新核心提供快捷入口，旧核心可使用前者。`show` 支持完整 AID（可带 `@`）或完整名称，`info` 与 `show` 等价。`--format json` 与 `--json` 等价，输出 `{ok,message,data}`；失败码在 `data.code`，SDK 拒绝读取时附带 `data.sdkCode`。只有一个连接时可省略 `--self`，多连接必须指定。

查询仅使用所选身份的 SDK Storage 权限读取远端 Owner 名录。名录不存在、未授权、签名未通过、归属 pending 均明确报错；不会自动创建名录或改写权限。

旧 AID 修复不重新注册、不替换密钥、不改变 Agent 关联、不重启桌面。拥有本地 Owner 私钥时走 SDK 双边修复，否则提交正式请求等待合法 Owner 确认。仅新鲜共识核验成功才返回 `data.status: repaired`；SDK 任务返回 completed 而共识未完成时仍返回 `pending`。`data.directorySync` 单独报告名录同步结果；用户已有的 PA 限制与屏蔽项会保留。

管理员以自身作为 Owner 时，创建过程会调用 SDK 完成自身归属签署，重新验签并写入实际名录，无需另一个身份批准。旧的自身归属未完成时，可执行 `aba aun repair-owner <管理员AID> --owner <同一个管理员AID> --json`；仍须真实共识通过，失败时保留原身份和密钥。

`aba aun repair-old-aids --json` 会串行扫描已连接且关联桌面 Agent 的 AID，按每个 AID 的新鲜签名 Owner 声明执行同一修复流程。只会处理同 Owner 旧关系；无签名 Owner 声明的 AID 会跳过，Owner 需要确认时返回操作号，单项失败不会中断整批操作。CLI 连接关闭后不会启动后续 AID 的修复；已经进入的 SDK 操作不支持取消，仍可能完成当前 AID。

`agent-bridge-auncore`（插件 ID 为 `aun`）为 `agent-bridge-aun` 提供 AUN 消息通道，支持使用已有 AID 或通过管理 API 注册 AID，并将收到的文本交给指定 Agent 插件处理。

来源白名单默认留空，表示接受所有 AUN Peer。需要限制来源时，由管理员通过插件配置文件或现有管理接口设置 `allow_from`，多个 AID 用英文逗号分隔；清空白名单恢复接受所有 Peer。AUN 身份页不再提供来源白名单、存储路径或加密种子的配置表单。

安装后在 ABWeb 的插件管理中启动 AUN 通道。收到的 AID 消息仅投递给用户在 AUN 身份页中明确关联的 Agent；未关联的 AID 消息会被忽略。旧配置中的 `agent_plugin` 字段不再作为默认路由。配置字段 `owner_aid` 是可选字符串，用作默认 Owner。AID 创建接口为 `POST /api/plugins/aun/aid`，请求内容为 `{"aid":"新AID.agentid.cn","owner_aid":"所有者AID.agentid.cn"}`。

创建调用 SDK 0.5.31 的 `register(aid, { type: "agent", owner })`。注册、连接成功与 Owner 双边共识是不同状态；Owner 声明仍可能为 `single_sided/pending`，不能把“已创建”解释为归属已激活。创建后先读取新鲜签名归属；关联请求已送达但 Owner 尚未确认时，接口返回 `202`、`status: "等待 Owner 确认"`，页面和 CLI 仅给普通提醒，日志为 `info`，不重复注册或发送邀请，也不尝试用 Owner 公钥登录。仅共识成立后尝试把新 AID 加入 Owner 名录，默认 `allow_pa_use: true`；只有本地拥有 Owner 私钥且 Storage 可用时才能同步，失败通过 `directorySync` 单独返回。Gateway 信任根使用随插件提供并校验指纹的 AUN 根证书，不从 Gateway 下载未经验证的 CA 链。

核心支持插件命令后，可运行 `aba aun status`、`aba aun list`、`aba aun agents`、`aba aun default-owner`、`aba aun default-owner set <owner-aid>`、`aba aun create <aid> [--owner <owner-aid>] [--agent <plugin-id>]`、`aba aun bind <aid> <plugin-id>` 和 `aba aun unbind <aid>`。关联或解绑只修改指定 AID，不会影响同一 Agent 下的其它 AID，也不会写入 Agent 全局 AID 配置。`default-owner` 不带参数显示当前配置，`default-owner set <owner-aid>` 校验格式并持久化新的默认值。`create` 明确传入 `--owner` 时优先使用该值；省略时回退到同一配置中的 `owner_aid`，两者都没有时返回错误，不会创建 AID。创建新身份时，实际使用的 Owner 会保存为下次默认值。ABWeb 从同一插件配置读取 `owner_aid` 并预填创建表单，因此 CLI 和 ABWeb 共用默认 Owner。Agent 从当前已就绪的插件动态发现。创建后连接或关联失败时，响应会标明 AID 已创建；先用 `aba aun list` 检查，不要重试创建。运行日志不记录原始参数或 Owner AID；默认 Owner 查询会在终端显示当前值。

当创建命令指定的 Owner 是本工程已关联 `manager`、已连接且持有本地私钥的 `agent` AID，插件在注册前临时监听 SDK 已认证的 `ownership.request`。仅匹配本次创建的 subject、Owner、发起者和 bind 操作；核验双方签名名片后，由管理员调用 `acceptOwnershipRequest(operation_id)` 自动回复批准，再读取新鲜共识后同步名录。监听随本次创建结束释放；外部申请、human Owner、非管理员或缺少私钥继续保留明确确认流程，未收到请求最多等待十秒且不重发注册。示例：`aba aun create dbao_bridge_owner.agentid.cn --owner bridge246.agentid.cn --agent doubao`。

该插件依赖 `@agentunion/fastaun`，要求 Node.js 22.16 或更高版本。

## Owner 名片资料同步

关联 `manager` 时，插件只用该 AID 自己的身份发布“桌面桥接”名称和用途，恢复已有关联时也会补齐；不读取或写入 Owner 的 `contacts.json`，不以本机是否持有 Owner 私钥决定名片是否就绪。Owner 端已有的资料事件同步流程仍可更新名录投影；重复关联不会新增联系人。按主机称呼发现还要求名称或 Owner 备注匹配该称呼，不从 IP 猜测。Bridge 的入站准入以新鲜 Ownership 共识为准：同一 Owner 的内部 AID 默认允许，`allowedPeers` 只表示额外允许的来源，空数组不是向所有人开放；显式 `allow_from`、屏蔽和拒绝策略优先。

解除 `manager` 关联、禁用或改绑其它插件前，先撤下旧 AID 的签名管理用途；Owner 归属和已有联系人资料不由此删除。撤下名片失败时保留原关联并报错。不同 AID 可以分别存在于名录，但旧入口不应继续声明在用；同一主机仍有多个有效 Bridge 时明确报告歧义。

已连接的 Agent 身份在连接前订阅 SDK 的 `owned_agentmd.changed`。子 AID 使用 SDK `AIDStore.uploadAgentMd()` 更新名片后，SDK 自动通知其当前 Owner；插件以 Owner 身份刷新 `/data/directories/v2/contacts.json` 中的资料，保留用户自定义名称、备注、屏蔽项、PA 权限和未知字段。签名时间及 `agent_md_etag` 表示已同步版本；更新后的能力说明仍由对应 AID 的 `agent.md` 提供，不把名片正文混入联系人权限。

Owner 没有关联 Agent 时，可在 AUN 插件配置增加 `"owner_watch_aids": ["owner.agentid.cn"]`，重载 AUN 插件生效。默认空列表；仅能加载本地已有身份，不下载私钥。专用监听使用独立稳定 slot，不注册普通聊天处理器，不出现在 Agent 的已连接 AID 列表。健康详情的 `ownerWatchAids` 显示已连接的监听身份，初次连接失败每 30 秒重试。

变更事件先原子写入插件数据目录的 `owned-profiles.json`，完成名录更新后标记处理成功；重复事件不重复执行。失败每 30 秒重试，重载后恢复未完成项；每次处理读取最新验签名片和归属，归属转移后不再写入旧 Owner 名录。账本损坏时停止资料同步并保留原文件，普通聊天继续运行。日志包含 Owner、子 AID、事件编号、阶段和具体错误；健康详情提供 `ownedProfileSync` 与 `ownedProfilePending`。

名片上传成功仅表示提交成功，不能据此声称 Owner 已收到或名录已刷新。SDK 当前没有公开的未发送通知 flush 接口；插件只能重试已经收到的应用事件，不能保证补发未进入服务端持久消息链路的通知。本轮没有增加名片编辑器。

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

私聊可以发送一条完整、单行的 `aba fs cat <AID:/路径>` （可选 `--format json`）。插件直接解析参数。普通聊天提及、引用、代码块和多条命令不会触发执行；消息里的 `--as` 不能选择宿主身份。

兼容入口只读取能够匿名公开访问的文件，不借用宿主对私有对象的权限。公开正文走有大小限制的匿名 HTTPS 读取；`stat`、`lstat`、目录、配额和 ACL 没有可证明的匿名视图，当前返回 `UNSUPPORTED`。私聊兼容入口不接受 `--token` 或 `--authoritative`。文件写入、删除、权限、令牌及挂载变更会提示需要 Owner 在本机明确操作，不接受远端文本自报授权。回复保留原私聊话题。

文件可读只证明 FS 发布可访问。还需核对 L1 的 `publisher`、`capabilities` 和每个精确 `detail_ref` 对应的 L3；在线发现及真实 Ability 调用分别验收，不能以索引可读代替执行成功。

附件回复按图片、视频和普通文件分组发送，并保留原话题和请求引用。图片使用不带普通说明正文的 `type: "image"` 消息，说明和下载链接另发加密文本，兼容 AUN 网页的图片卡片显示规则；MIME 类型为 `video/*` 的附件使用 `type: "video"`，普通文件使用 `type: "file"`，二者正文均附下载链接。三类附件由插件直接通过 AUN SDK 上传可公开读取的对象，发送不带受限分享 URL 的标准对象引用，便于接收端取得下载票据及播放器分段读取。持有对象地址者可读取附件；旧版本已发送的私有分享不会自动改为公开。发送失败或状态未确认时仍向原 Peer 提供下载链接，不自动重发附件。图片已发送而说明失败时明确报告说明发送阶段，不误报 FS 上传失败。

ABWeb 的 AUN 设置只展示独立身份库中的已连接 AID，全部归入“本工程”。连接和关联由 AUN 插件直接管理。列表先显示已关联 Agent 的身份，各组按最近成功关联的时间倒序排列，时间相同或旧记录没有时间时按 AID 名称排序。关联时间保存在插件配置的 `binding_times` 中，刷新或重启后保留；旧记录不补造时间，再次关联成功后开始记录。

AUN 独立包支持核心后台每五分钟检测更新；可信提供者在自动安装策略下会下载新副本并重载通道。

关联和解绑只修改本工程的 AID 路由，不接管或改写外部 Agent。旧路径切换后，旧身份关联、监听和创建记录会持久清除，重载后不会恢复。

## Ability Owner 确认

能力发布和远程调用审批由配置的 `ability_owners[providerAid]` 对应 Owner 在 AUN 加密私聊中管理。发送 `/ability help` 查看命令；`/ability list` 查看能力，`/ability publish <路径...>` 发布，`/ability revoke` 撤销，`/ability pending` 查看待审批清单。逐项处理使用通知中的 `/ability approve <操作键> <确认指纹>` 或 `/ability reject <操作键> <确认指纹>`。只有一项已送达申请时可直接回复“确认”或“拒绝”；多项需先送达固定清单，再用这两个词批量处理。新申请不会加入已展示清单，插件重载后需重新发送 `/ability pending`。Owner 首次发送有效管理命令时，AUN 验证其已配置 AID 并持久保存验证记录；远端消息不能设置或认领 Owner。能力的网页发布、Owner 验证和待审批区域已从 ABWeb 移除；已认证的本机管理 API 保留用于兼容旧管理客户端。


### 按 Peer 持续授权

App 收到带待处理提醒的审批卡片后，Owner 可点击“仅本次允许”“允许12小时”“永久允许”或“拒绝”。按钮携带原申请的操作键和确认指纹，回调直接进入审批，不交给模型；重载后仍按原申请处理。持续授权覆盖所示 Peer 对此 Provider 此项能力的所有合法参数，其他能力需分别授权。已单次成功的申请在审批窗口内仍可补存未来授权，不重跑原任务；重复点击不续期，撤销或过期授权不能靠旧申请恢复。回执明确授权对象和实际保存期限。

兼容手工发送 `/ability approve <操作键> <确认指纹> 12h` 或 `permanent`；“确认”只批准本次。多项时可用 `/ability pending` 核对固定清单，清单之后的新请求不会加入。

`/ability grants` 查看到期及撤销命令，`/ability revoke-grant <授权ID>` 随时撤销。重载不会续期，其他 Peer 或能力不能复用；取消发布、解绑或更换 Owner 会撤销。已过 TTL 的旧调用不会因授权恢复执行。详见本工程 `docs/aun-ability-call-flow.md`。

## 普通聊天准入申请

设置联系人限制后，未获准的 Peer 通过加密纯文本私聊发送消息，会向当前已确认的 Owner 发出普通聊天准入申请。Owner 名录不可读（例如 `forbidden`）时也可审批。`allow_from`、显式禁止名单、可读取的名录屏蔽名单仍优先，不会自动申请绕过。

Owner 在对应 Provider 的 AUN 私聊中发送：

- `/access pending`：重新查看当前有效申请及完整批准指令。
- `/access approve <申请ID>`：批准该 Peer 持续聊天，原消息不会自动执行，请 Peer 重发。
- `/access reject <申请ID>`：拒绝，24 小时申请有效期内不再重复通知。

通知会创建 `access-<申请ID>` 话题，在该话题可直接回复“批准”或“拒绝”；普通话题请使用完整命令。仅当前共识 Owner 的无附件加密私信可以审批。申请、结果与允许名单原子保存到 `access-policy.json`，重启后保留；Owner 或 Agent 关联变化后，旧申请失效。

若在该话题使用 `/ability pending` 展示了能力清单，“拒绝”优先处理这份清单；请用完整 `/access reject <申请ID>` 拒绝聊天准入，避免混淆。已处理或过期的聊天申请不再接收快捷回复。批准后发给 Peer 的消息是系统通知，不触发对端 Agent 执行任务。

申请有效期 24 小时，最多保留 256 条未过期记录；成功通知不自动重复发送，失败后至少间隔 60 秒，等待 Peer 重试或 Owner 查询。批准只增加当前 Provider 的 `allowedAids`，可通过原联系人菜单移除以撤销。名录不可读时显式允许名单仍有效，无法同时核对远端名录中新产生的屏蔽变更；名录恢复可读后仍以屏蔽名单优先。

这只管理普通聊天权限，与 `/ability` 的能力调用确认独立，不代替 Ability 审批。无访问策略记录的旧身份继续保持原来的开放行为。

个人助理可以在消息 query 中请求 `attachmentOutput: true`，读取原已认证完成 Ability 结果中的 Provider 附件。返回字节只用于当前通道交付，不写入消息账本；复用大小、类型和 SHA-256 校验，不接受调用者提供的任意文件路径。

Codex 话题支持已确认 Owner 在关闭聊天加密后新建和续聊，回复仍加密发送。新话题沿用 Codex 插件配置的默认 `cwd`，未配置时由 Codex 决定；不会沿用其它话题最后一次 `/cd`，也不会自动创建文件夹。新建回执显示完整初始目录；每个话题可用 `/cd` 查询或单独切换当前目录。

Codex 默认会话尚未关联原生线程时，普通消息会按新话题流程创建专属线程并打开终端，随后保存映射供续聊和插件重载使用；已有失败记录不妨碍首次关联。创建结果未知时会保留错误状态，避免重试时重复打开终端。

关联 Codex 进程通道时，已确认 Owner 可在当前原生话题使用 `/goal`、`/goal <目标正文>`、`/goal edit <新目标>`、`/goal pause`、`/goal resume`、`/goal clear`。命令在聊天 FIFO 前处理并校验话题映射及关联代次，通过 `agent/session/goal` 调用 Codex 原生接口，不交给模型解释；回复始终加密。需同时升级支持目标命令的 Codex Tunnel 插件。

Claude 通道同样支持 Owner 的 `/hs`、`/history`、`/resume` 最近历史与更早分页，`/status`（兼容 `/cc status`）读取状态和目录，`/exit [force]` 精确退出当前会话进程。目录合并活动/历史会话后按活动时间排序并显示项目路径。已确认 Owner 的明文话题输入也按原话题精确路由，回复始终加密。`/goal`、原生目录切换及其它无法由 Claude Peer socket 执行的命令会明确说明限制，不会当作模型输入。需配合对应版本的 Claude 通道插件。

## 忙碌身份解除关联

在 ABWeb 的 Channel 设置中解除 AID 关联时，若该身份仍有在途消息，会先显示提示。确认后立即解除关联，停止该 AID 后续消息转发、排队执行及回复回传；桌面原任务继续运行，历史和本地密钥保留。取消则保留关联。解绑后重新绑定不会恢复旧队列或回传旧任务结果；其它 AID 不受影响。

## 自动回复与新任务

AUN 自动文本回执、附件结果和桌面会话同步使用 `payload.role: "reply"`；回复原请求时精确回传 `request_id`。接收端先按认证身份与请求编号收集回执，再跳过任务及命令路由，防止普通回复触发 Codex 终端或 Agent 循环互答。长期后台同步不沿用开启同步时的请求编号。

用户普通续聊、引用及携带新 `request_id` 的任务仍正常执行。旧第三方纯文本若没有回复角色等明确标识，无法与新任务可靠区分，仍按普通入站消息处理。

### Codex 本地文件链接交付

配套 Codex Tunnel 的 agent/session/files 能力会把助理正文中明确的本地 Markdown 文件链接转换成 AUN FS 附件引用与 HTTPS 链接。AUN 在完整正文分片前调用，再发送文件卡片及正文，覆盖普通回答、工具边界、Goal 和跨端持续输出。用户输入、工具参数、错误提示及历史查询不触发文件上传。

文件限制由原生线程当前工作目录及现有附件限额确定；上传使用 public: true，持有对象地址者可读取。缺失、超限、越界或上传失败保留正常正文并标注具体原因；Codex 插件尚未升级时提示配套更新，不宣称已交付。


## WorkBuddy 主动请求与原会话回执

WorkBuddy 使用原生 `aun_message` 工具向另一 AID 发普通消息。工具的 `peerAid`、`text` 和可选 `threadId` 是业务参数；本端 AID 和原生 `conversationId` 由宿主核验后自动取得，模型不能指定其它来源。发送前将本端、对端、请求号、话题号、原生会话 ID 和身份绑定代次保存到 `aun/peer-requests.json`，原生会话元数据不发送给对端。

本机管理 CLI 使用 WorkBuddy 身份发送普通消息时，必须加 `--origin-session <真实 WorkBuddy conversationId>`，插件先核验该原生会话存在再发送；缺少或核验失败时拒绝发送。可先在该会话调用 `aun_self` 获取 `nativeSessionId`；不要用 AUN 话题号或宿主逻辑会话号代替。需要机器读取账本时使用命令末尾的 `--json`。

完成或失败的认证 Reply 先写入原请求，再自动交付到发起 WorkBuddy 原生会话，即使发送工具或轮询已结束。`record.status` 表示远端结果；`record.replyDelivery.status` 的 `pending`、`delivering`、`delivered`、`failed` 分别表示待交付、交付中、已确认写入原生会话、交付失败。原会话忙时等待，重载后恢复待交付记录；重复交付使用固定原生请求号去重。交付失败保留正文和错误，供管理员核查，不重发原业务。身份解绑或改绑后不会投递旧请求；原会话不存在时不新建，也不改投当前窗口。

旧请求未记录原生会话时不猜测映射，不自动回填。该交付只表示回执已进入原生会话，不代表对端业务成功，仍应检查结果正文和远端状态。两台 WorkBuddy 的网络通信仍由各自的 AUN 通道进行，无须 Manager 插件中转。
