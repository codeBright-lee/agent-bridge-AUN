# Agent Bridge 独立桌面

使用 Avalonia 11.3.23 与 C#/.NET 10。界面不加载 ABWeb，也不内嵌浏览器。Windows 首版通过随安装包提供的 Node.js 调用既有安装维护业务；外部 ABWeb 入口始终在系统浏览器打开。

## 运行与验证

开发机需安装 .NET 10 SDK、Node.js，以及本工程 npm 依赖。先运行 `npm run build`，再运行：

```sh
dotnet run --project desktop/AgentBridge.Desktop.Tests -c Release
dotnet run --project desktop/AgentBridge.Desktop.Tests -c Release -- --ui
dotnet run --project desktop/AgentBridge.Desktop.Tests -c Release -- --friends-ui
dotnet run --project desktop/AgentBridge.Desktop -- --install-root <安装目录>
```

开发期可额外传入 `--node <Node可执行文件>`、`--entry <编译后的installer/node/entry.js>`。优先使用显式安装目录，其次使用程序相邻的维护入口，再尝试本用户标准安装位置和 `~/.agent-bridge/paths.json`，避免解压版调用另一套旧 CLI。路径通过参数列表传递，不使用 shell 拼接。

窗口提供桥接身份、桌面 Agent、诊断与设置、通话记录和联系人页面。首次初始化、打开桌面或重新扫描时，会为已发现且尚未关联的程序创建短 AID 并关联，Owner 为 Bridge。MSI 安装初始化会检查实时连接，未就绪时复用“重启并连接”恢复对应客户端，使用后台分配的调试端口；请在安装前保存工作。日常打开桌面或重新扫描的自动关联不重启客户端。上述过程均不发送测试聊天，消息测试由桌面 Agent 页单独执行。已有关联与手动取消关联的选择保留。手动接入仍需确认选择与重启许可，手选程序位置也需确认后才保存。

已发现的程序按行显示，已关联的 Agent 自动勾选，可取消关联；未发现程序不显示。已关联项目不会重复作为新建或绑定任务提交。未关联项目默认不勾选，刷新和重新扫描会同步后台实际关联。

全新后台运行后，由后端明确返回 `needsInitialization:true` 时自动初始化管理员；请求仅包含空 `agents` 与 `noDesktopRestart:true`。后台准备任务完成后沿用同一流程。已有身份或初始化进度不自动修改。桌面在提交前保存本地意图凭证；刷新、重新打开或 CLI 回执丢失后仅查询原任务，不自动重复提交。UI 测试需要可用的桌面显示环境；Linux 可设置 `DISPLAY`。

第 1 页显示实时 Owner、归属状态和修复进度。可编辑修复目标，留空表示 Bridge 自身；后台刷新和旧任务完成均保留用户草稿。`ownerEditable:true` 时可提交；经 Gateway 核验确为未锁定的单边声明时，可明确改填新目标并归档原凭证。已锁定外部归属需由原 Owner 正式转移，`ownerTargetLocked:true` 时只允许继续核验原目标。通知提交、操作凭证和确认结果均显示在该页；自身归属也通过标准 SDK 提交 Gateway，双重核验声明和共识后才确认完成。

顶部“联系人”整合好友、好友申请和黑名单三个视图，按当前 AID 展示数据。身份选择器包含桥接身份与全部已绑定桌面 Agent，桥接排在前面，不依赖是否扫描到程序。桥接身份页的“管理桥接联系人 / 发送申请”直接定位桥接好友视图。刷新保留当前身份；未发送的申请草稿按身份保存。

好友来自后台核验的 `contacts`，包括升级前已批准或已接受且当前仍有效的关系，以及同 Owner 关联 Agent、Owner、个人助理与名录来源。已删除或屏蔽的历史不会恢复成好友；界面不根据历史申请补写授权。删除好友只撤销当前身份的好友准入，以后可重新申请，不解除桌面关联、不清除身份或会话。加入黑名单撤销好友准入并持续阻止通信，后续申请自动拒绝；移出黑名单不会自动恢复好友。三种操作均先确认双方 AID 及影响，提交原关系与归属版本，回读后更新。真实 Owner 不显示删除或屏蔽按钮，归属变更须正式转移。

“好友申请”显示当前身份收到的申请和发出的邀请。可逐行查看、同意或拒绝，也可勾选多条批量同意。待处理置顶，同组最新在前；窄窗可横向滚动查看完整操作。批量逐条核验并分别报告已同意、等待确认和未确认处理的结果。顶部与托盘角标仍统计全部身份中本机有权处理且未过期的申请；通知直接打开联系人内的好友申请视图，优先定位有待办的身份。无审批权限时提示真实 Owner 客户端处理。

整体读取失败保留上次结果并禁用修改。单个身份归属未知或断线时保留其选择项和上次读取内容，标明实际错误；其他已核验身份继续可用。旧后台未提供联系人及管理能力时只读展示显式好友和黑名单，说明需要升级，不提供删除和屏蔽按钮。

联系人修改超时、失败回执或返回处理中时，桌面立即查询 `contactOperations`，按原双方身份、Owner、关系版本、关联、访问版本及动作匹配原操作。未完成时展示阶段和错误，锁定同一身份下该对象的修改、邀请与审批；查不到唯一原操作也保持结果未知，不重新提交。后台恢复后，只有原操作保存的完成结果与当前联系人代次和关系均核验通过，才解除锁定。后台明确返回唯一匹配的 `invalidated`、`unconfirmed`、`retryable:true` 且无完成结果时，说明原操作未生效；桌面提示原因，回读最新版本后允许重新操作，不显示为完成。重新打开桌面也会从后台恢复未完成操作。

桌面保持运行时每 15 秒查询联系人与待办，收起主窗口后仍继续。新申请通过不抢焦点的轻量窗口提示，逐条显示申请人和目标 Agent，点击“查看申请”直达申请视图。审批使用带原 Owner、申请人和版本核验的接口；确认和提交期间禁用重复操作。主窗口打开时新申请也只提示一次，同一目标身份的同一申请 ID 在本次桌面会话中不重复提示，重启后仍待处理的申请可能再次提示。界面不提供聊天窗口。

关闭窗口收起到托盘。托盘提供后台启停、扫描、复制 AID、日志和登录启动设置，以及“仅退出桌面”和“停止后台并退出”。长任务由维护 CLI 独立执行，桌面退出不会结束任务；重新打开后回读进度。取消会请求执行器在安全阶段停止，不强杀正在切换安装的进程。

## 通话记录

“通话记录”按表格显示经过本机后台的入站、出站和本机调用，包含来源、目标、请求与回复预览、状态、开始时间、耗时和可读取的结构化积分。表格交替底色，来源和目标用颜色辅助识别同一身份，仍以显示的 AID 或插件名为准。支持刷新、分页和只读详情，可复制请求、最终回复、关联 ID 与附件元数据。WorkBuddy 实际消费为 0 时显示 0；字段不可读或多条完成消息的积分不完整时显示未知，不从正文或原价推算消费。

记录保存在后台状态目录的 `calls.json`，最多保留最近 4096 条且不超过 32 MiB；请求、回复各最多 60000 字符，详情注明截断。历史记录不自动补录，未经过本机的远端调用不在本表。记录写入失败会留后台错误日志，原调用继续返回实际结果。AID 直接调用也在执行端本地记账，无需为记录强制增加 Bridge 转发；发起端未收到结构化积分时保持未知。

## 桌面与兼容运行时构建

先提交源码，再运行：

```sh
node scripts/build-desktop.mjs --dotnet <dotnet路径> --rid win-x64 --output <空输出目录>
node scripts/build-desktop-portable.mjs --desktop <桌面发布目录> --runtime <Windows Node目录> --native-helper <windows-host.exe> --dependencies <维护依赖node_modules目录> --mobile <手机共享载荷目录> --output <空便携目录>
node scripts/build-desktop-npm.mjs <桌面发布目录> <空npm包目录> <完整便携目录>
node scripts/build-installer.mjs --source-commit <当前完整提交> --installer-version <新MSI版本> --native-helper <windows-host.exe> --output <新版.msi>
```

MSI 需要 Windows、WiX 和既有辅助程序。桌面 npm 包需要先构建包含维护依赖和手机共享服务端的完整便携配套，再生成 `setup.zip`。MSI 只携带下载引导，不接受 `--desktop`、`--desktop-portable` 或 Node 归档等内嵌载荷；安装时下载最新桌面包及所需运行时。开始菜单与安装配置入口打开桌面；安装和升级可分别选择创建开始菜单、桌面快捷方式，默认均勾选，静默安装以 `BRIDGE_CREATE_STARTMENU=0|1`、`BRIDGE_CREATE_DESKTOP=0|1` 控制。MSI 保留修复与卸载，升级清理本工程旧“管理器”入口。二进制为 `agent-bridge-desktop.exe`，以依赖框架模式编译，随包提供官方 .NET 10 Runtime 和旧版更新器要求的四个根目录文件。桌面更新和在线 MSI 使用 npm `latest`。发布后将已发行客户端读取的 `stable` 同步到同一个版本，见[发布流程](../docs/npm-publishing.md#发布者流程)。Node.js 位于 `runtime/`。只有确认没有新版时检查间隔才延长到六小时。忙碌、窗口可见或失败后一分钟重试。

`--tray` 表示登录后收起；`--close-for-update` 只向同用户、同安装/状态作用域的桌面请求退出并等待，供 MSI 释放文件。后台继续由原 CLI 管理。

安装初始化成功后点击“下一步”进入 MSI 完成页；在关闭安装器前可点“上一步”回看并复制刚才的完整记录，再点“下一步”返回完成页。回看入口为 `--installation-history`，只读取按安装目录和状态目录区分的初始化记录，不调用 CLI 或重新初始化；记录缺失时显示原因。记录保存在状态目录或 `%LOCALAPPDATA%\agent-bridge-aun` 下的 `desktop-installation` 子目录，重试历史一并保留。卸载和修改配置的完成页不显示此返回入口。

## 维护协议

入口为 `node/entry.js desktop <操作>`，stdin 接收一个 JSON 对象，最多 1 MiB；stdout 返回一行 `{protocolVersion:1,ok,message,data}`。失败返回 `ok:false` 和非零退出码，诊断进入 stderr 与维护日志。C# 通过独立参数调用包内 Node.js，不解析日志或拼接 shell。

| 操作 | 输入 | 返回或行为 |
| --- | --- | --- |
| `status` | `{}` | `installed`、`running`、`bridgeAid`、`ownerAid`、`ownerEditable`、`ownerTargetLocked`、`ownerRepair`、`ownershipStatus`、`needsInitialization`、`bindingsAvailable`、`agents`、`task`、`autostart`、`autostartAvailable`、`logPath`、`webUrl`、`error`、`supported` |
| `scan` | `{}` | `agents` 数组，包含 `id`、`label`、`detected`、`bound`，以及可选 `executablePath`、`aid`、`aids`、`status`、`existingAids`、`error`；`bound` 表示当前实际关联，只读扫描 |
| `setup` | `{ "noAutostart": false }`，字段可省略 | 启动独立后台准备任务，返回 `task` |
| `onboard` | 管理员、Owner、显式客户端选择和重启许可 | 启动独立初始化/接入任务，返回 `task` |
| `owner-repair` | `{ "ownerAid": "目标完整AID" }` | 启动或恢复管理员 Owner 修复任务，返回 `task`；留空解析为 Bridge 自身；同目标沿用原凭证，未锁定的其他目标须明确提交后替换并归档 |
| `friends-status` | `{}` | `agents` 数组，按已绑定身份返回 `aid`、`pluginId`、可选 `label`、`ownerAid`、`canApprove`、`allowInternalContacts`、`allowExternalContacts`、`allowAllContacts`、`allowedAids`、`deniedAids`、`requests`，新版另含 `contacts`、`contactManagementSupported`、`relationVersion`、`association`、`accessRevision`；单个 Agent 核验失败时返回 `error` 并省略未核验字段 |
| `friends-decide` | `{ "aid": "目标Agent完整AID", "requestId": "申请凭证", "decision": "approve" }`，拒绝为 `reject` | 由对应 Agent 的真实 Owner 同意或拒绝，返回与 `friends-status` 相同的最新结果 |
| `friends-mobile-decide` | 原申请的 `aid`、`ownerAid`、`peerAid`、`requestId`、`revision` 和 `decision` | 页面、托盘与手机复用，重新核对权限与有效期，返回实际 `state` |
| `friends-remove`、`friends-block`、`friends-unblock` | `aid`、`peerAid`、`ownerAid`、`relationVersion`、`association`、`expectedAccessRevision` | 核对当前关系与归属后删除、屏蔽或解除；回执含双方身份、`state`、`accessRevision`、`contactGeneration`、`managementState`，处理中不视作成功 |
| `task` | `{ "taskId": "任务凭证" }` | 回读 `task` |
| `cancel` | `{ "taskId": "任务凭证" }` | 请求执行器安全停止，返回最新 `task` |
| `start`、`stop`、`restart` | `{}` | 通过既有维护逻辑启停后台，返回状态 |
| `calls-list` | `{ "page": 1 }`，页码可省略 | 返回本机通话预览、页码和总数；后台需运行 |
| `calls-read` | `{ "id": "调用ID" }` | 返回单条通话详情 |
| `autostart` | `{ "enabled": true }` | 核验并修改本工程后台登录任务，返回回读值；桌面自身登录入口由 C# 同步设置 |

`onboard` 示例：

```json
{"bridgeAid":"bridge-demo.agentid.cn","ownerAid":"bridge-demo.agentid.cn","agents":{"qwenwork":{"mode":"create"}},"noDesktopRestart":true}
```

管理员和 Owner 可省略，沿用原配置或按既有规则创建。`agents` 与 `noDesktopRestart` 必须明确传入；空 `agents` 默认只初始化管理员；`autoDiscover:true` 时同时为已发现且符合自动关联条件的程序创建并绑定短 AID。客户端 `mode` 支持 `create`、`bind`、`skip`；`bind` 必须给出本地已有 `aid`，手选程序可附 `executablePath`。未选客户端不参与安装、身份创建、重启和测试消息。

好友申请包含 `id`、`peer`、`state`、`createdAt`、`expiresAt`，时间为 Unix 毫秒。仅 `state:"pending"` 且尚未过期时允许审批；`canApprove:false` 时桌面只显示申请和真实 Owner。`allowedAids` 表示对应 Agent 的显式白名单；好友列表以后台核验的 `contacts` 为准，每条包含 `aid`、`sources`、`state` 和对应操作能力。自动准入来源单独标注，不能将全开放策略解释为所有 AID 都是好友。

任务包含 `id`、`operation`、`status`、`message`、`steps` 和可选 `error`。活动状态为 `running`，结束状态为 `completed`、`failed`、`cancelled`；等待执行和请求取消期间由 `message` 说明进度。Owner 修复的操作凭证与通知状态通过步骤详情和 `ownerRepair` 记录回读。任务记录保存在 `%LOCALAPPDATA%\agent-bridge-aun\desktop-runs\<作用域>`，自动初始化意图保存在状态目录的 `desktop-ui` 子目录，作用域区分安装与状态目录；退出 UI 不结束执行器。取消后保留已完成阶段，后续接入复用既有安装进度。当前仅 Windows 支持修改操作。

## 兼容性与资源口径

首版交付 `win-x64`。Avalonia 的窗口代码可跨平台，但当前维护 CLI 的修改型操作、计划任务、登录启动及桌面客户端扫描仍是 Windows 适配；Mac 需要另行实现并真机验收。

本工程没有新增 C++/Rust UI 桥接层；Avalonia、Skia 及 .NET 自身仍有原生运行库。展开包体与空闲进程内存必须按真实发布物测量；不能以开发缓存大小代表安装大小，也不能以框架名称推断与 Flutter 的量化差距。验收记录放在 `docs/validation/`。
