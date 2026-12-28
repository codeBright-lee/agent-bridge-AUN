# agent-bridge-zcode

## 安装与源码

通过 CDP 连接已安装、登录的 ZCode 桌面客户端。需要 Windows 交互桌面。

先完成[后台安装及环境检查](../../docs/手动安装与源码构建.md#方式一从-npm-安装已发布版本)，再在后台所在主机的 PowerShell 中按需运行。已有插件不重复安装，升级请用 ABWeb 的“插件设置”；需要配置时先填写配置再启动。

```powershell
# 查询实际后台地址，不假定端口。
$BridgeUrl = (npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- aba address --json | ConvertFrom-Json).url

# 只下载并校验 agent-bridge-zcode，不安装第三方桌面客户端。
Invoke-RestMethod -Uri "$BridgeUrl/api/plugins/install" -Method Post -ContentType 'application/json' -Body '{"packageName":"agent-bridge-zcode"}' -TimeoutSec 600

# 配置和桌面准备完成后，启动 ID 为 zcode 的插件。
Invoke-RestMethod -Uri "$BridgeUrl/api/plugins/zcode/start" -Method Post -TimeoutSec 180
```

[npm 包](https://www.npmjs.com/package/agent-bridge-zcode)；实现源码在 [src-ts/plugins/zcode/](../../src-ts/plugins/zcode/)，本目录保存包清单与配置 schema。修改源码后在仓库根目录运行 `npm run build:packages`；完整步骤见[源码构建指南](../../docs/手动安装与源码构建.md#方式二下载-github-源码并本地构建)。

## 使用说明

ZCode 桌面端 CDP Agent 插件，支持文本、附件收发和健康检查。适配 ZCode v4 的 Lexical 输入框与时间线，复用 WorkBuddy 插件的请求队列和逻辑会话绑定。

在已登录的 Windows 桌面会话中运行 daemon，后台启动或重载插件即可连接 ZCode。CDP 端口拒绝连接时，插件默认从 Windows 注册表（App Paths、应用打开命令）、当前用户／公共开始菜单快捷方式自动查找 `ZCode.exe`，再查当前环境的安装目录，并传入 CDP 参数启动。无需填写某个用户名下的固定路径。

若 ZCode 已通过普通方式打开但未开启 CDP，请从托盘菜单选择“退出”，再重载插件；关闭窗口通常只是隐藏到托盘，Electron 单实例无法在运行中追加调试参数。插件不会关闭人工启动的桌面。也可手动从快捷方式解析程序后启动：

```powershell
$shell = New-Object -ComObject WScript.Shell
$link = Get-ChildItem ([Environment]::GetFolderPath('Programs')) -Filter ZCode.lnk -Recurse | Select-Object -First 1
& ($shell.CreateShortcut($link.FullName).TargetPath) --remote-debugging-port=9231
```

仅在 ZCode 已完全退出时，新启动参数才会生效；直接从 Windows SSH 会话启动可能落入会话 0，应让 daemon 在交互桌面运行。插件停止或重载时会结束自身启动且仍持有的进程；人工启动的桌面只断开连接，重载后继续复用。

配置示例：

```json
{"cdpPort":9231,"timeoutMs":60000,"autoStart":true,"startupTimeoutMs":30000,"startupArgs":["--lang=zh-CN"]}
```

默认端口为 `9231`，也可以设置 `ZCODE_CDP_PORT`；配置优先级沿用平台端口解析规则。发送消息时，插件保护桌面草稿和正在运行的任务，只读取本轮用户消息之后新增的助手回复，等待生成结束且内容稳定后返回。回复中的 PNG、JPEG 或 WebP 图片，以及最终助手回复中正式文件链接交付的普通文件和视频，会作为附件回传；超时或断线后不会自动重发任务，请先检查桌面状态。

`executablePath` 为可选的安装路径覆盖，留空即自动发现；`startupArgs` 按数组原样传入，无需拼接命令或添加引号。CDP 地址固定为回环地址，端口由 `cdpPort` 管理，附加参数不能覆盖二者。设置 `autoStart:false` 可只连接已开启 CDP 的桌面。

通过通道发送时，逻辑会话绑定 ZCode 原生任务；可使用 `/new` 创建新任务。恢复历史绑定时会按原生任务 ID 自动展开侧栏的“显示更多”列表；找不到原任务时会保留现有会话，不会创建替代任务。原任务的已输入文字和待发附件不阻止切换，插件直接调用原生切换入口，不清空或改写这些内容；草稿如何随任务保存由 ZCode 自身处理。生成中或待确认权限时仍不会切换，并返回具体原因。向当前任务追加消息时仍检查草稿，避免混入用户未发送的内容。上一轮的错误横幅不阻止新建、切换任务或用户主动重试；本轮提交后出现的错误会回传给 peer AID。不支持 WorkBuddy 专家选择；Ability 原生历史目录和正文的受限读取见下文。附件采集仅针对本轮最终助手回复，不扫描旧消息或工具输出中的任意路径；读取本机普通文件，保留文件名和字节，图片预览与文件链接按内容去重。单条最多 8 个附件，单个 32 MiB、合计 64 MiB，沿用平台限制；远程工作区文件不能直接从 daemon 主机读取。

Peer AID 发来的附件下载后，通过 ZCode 原生文件控件加入当前任务，等待附件就绪再提交正文。中文文件名、同名文件和完整字节均保留；上传失败或任务变化时返回错误，不丢弃附件继续发送正文。ZCode 本地任务直接引用文件，因此交给桌面的输入文件保留在插件数据目录的 `attachments/agent-bridge-zcode-*` 子目录中，供权限续聊和历史任务再次读取；确认相关任务不再需要附件后才可清理。等待权限选择时先回复选项，下一条任务再发送新附件。

远程验收可通过 SSH 将远端回环端口转发到本地，再让插件连接本地端口；日常使用可在 ZCode 所在主机运行 daemon。CDP 只需监听回环地址。

安装并启动插件和 AUN 通道后，可在管理页面关联本地 AID，也可使用命令：

```sh
aba aun create zcode-lih.agentid.cn --owner lihui7.agentid.cn --agent zcode
# 已有本地身份时使用关联命令
aba aun bind zcode-lih.agentid.cn zcode
```

peer AID 向该身份发送文本后，AUN 通道将消息交给 ZCode，并将本轮回复发回原 peer 和话题。同一话题延续原生任务，无话题会话可使用 `/new` 新建任务；身份私钥由 AUN 本地密钥库管理。

权限面板会返回原 peer AID 和话题，包含操作说明、完整选项及编号。回复编号（例如 `1`）或选项名称（例如 `拒绝`）后，插件只确认原任务的对应选项，再等待最终回复；无效选择会再次显示选项。插件不会自动批准权限，其他 peer 或话题不能代为选择。

等待期间请勿切换任务。桌面人工处理权限后，同一 peer 可发送 `继续` 获取原轮结果。权限面板被替换时会拒绝旧选择，需要在桌面核对；插件重载或 daemon 重启不会恢复未完成的权限等待，请先在桌面处理原任务。当前支持权限面板的按钮选项，自由文本审批反馈和普通问卷交互不在本次范围内。

## 远端任务 Ability

当前源码声明 `agent/task/run`、`agent/task/recent`、`agent/task/read`、`agent/task/switch` 和 `agent/task/new`，激活后委托 WorkBuddy 任务适配器操作 ZCode CDP，未激活时明确拒绝。`run` 接受 `{"task":"需要执行的自然语言任务"}`，未选择任务时独立新建；`switch` 或 `new` 成功后，同一 Provider 与已认证 Peer 的后续 `run` 续聊并返回 `text`、`sessionId`，重载清除选择。

`recent` 仅列出已渲染的可见任务，`read` 只读取当前目标已加载且完成的正文，不切换或宣称历史完整。Ability 的 `switch` 和续聊要求目标仍在可见目录，不为寻找目标展开更多任务或创建替代任务。`new` 在尚无原生 ID 时返回 WorkBuddy 适配器的 `workbuddy-pending:` 临时句柄，首轮成功后更新为 ZCode 原生 ID；空白页身份变化后旧句柄失效。

需在 AUN 中验证 Provider 的 Owner、选择发布并逐次确认执行；升级不会自动公开。任务按目标 Agent 的权限执行，Ability 仅交付文字，附件会明确提示尚未交付。参数和契约见仓库[桌面 Agent Ability 使用说明](../../docs/desktop-agent-ability.md)。
