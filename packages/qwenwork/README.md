# 千问办公插件

## 安装与源码

连接已安装、登录的千问办公桌面客户端。需要 Windows 桌面及本机 CDP，安装插件不会代装千问办公。

先完成[后台安装及环境检查](../../docs/手动安装与源码构建.md#方式一从-npm-安装已发布版本)，再在后台所在主机的 PowerShell 中按需运行。已有插件不重复安装，升级请用 ABWeb 的“插件设置”；需要配置时先填写配置再启动。

```powershell
# 查询实际后台地址，不假定端口。
$BridgeUrl = (npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- aba address --json | ConvertFrom-Json).url

# 只下载并校验 agent-bridge-qwenwork，不安装第三方桌面客户端。
Invoke-RestMethod -Uri "$BridgeUrl/api/plugins/install" -Method Post -ContentType 'application/json' -Body '{"packageName":"agent-bridge-qwenwork"}' -TimeoutSec 600

# 配置和桌面准备完成后，启动 ID 为 qwenwork 的插件。
Invoke-RestMethod -Uri "$BridgeUrl/api/plugins/qwenwork/start" -Method Post -TimeoutSec 180
```

[npm 包](https://www.npmjs.com/package/agent-bridge-qwenwork)；实现源码在 [src-ts/plugins/qwenwork/](../../src-ts/plugins/qwenwork/)，本目录保存包清单与配置 schema。修改源码后在仓库根目录运行 `npm run build:packages`；完整步骤见[源码构建指南](../../docs/手动安装与源码构建.md#方式二下载-github-源码并本地构建)。

## 使用说明

供 `agent-bridge-aun` 后台使用的千问办公独立插件。核心包不携带插件副本，安装器只在检测到千问客户端后下载。

插件需要 Windows 千问办公开启 CDP 端口 `9228`。

`executablePath` 配置保存在独立状态目录，插件升级和重启会继续使用。千问桌面升级后，若路径指向带版本号的目录，插件会从同一安装位置查找最高版本的可执行文件；即使旧版本仍保留，也会启动新版。非版本目录中的固定路径仍优先使用；路径失效时再扫描常见安装目录。重载千问插件后，运行日志会显示实际启动的 `executablePath`。

后台每 30 秒检查连接；已有桌面进程但 CDP 断开时，在空闲期间尝试重连，端口连接失败则清理旧实例并以 CDP 模式启动，不发送测试聊天。用户关闭千问后保持离线；收到 Peer AID 消息或其它真实请求时，才按需连接或启动桌面。ABWeb 中显式启动、重载和重启桌面仍可启动程序。AUN、飞书和 HTTP 共用请求队列，恢复不修改 AID 或 owner 配置。`autoStart: false` 禁止自动启动桌面。

原生 CDP 历史读取使用桌面端只读 tRPC 接口列出任务及其 sub-chat，并分页读取用户和助手正文；读取不会点击、切换或发送消息，也不会把配置中的 `chatId`/`subChatId` 当作当前身份。目录和正文受读取上限及客户端返回范围限制，完整性以 `complete` 和 `missingReasons` 为准；`sessionHistory` 的 scope 绑定本插件配置的 CDP 端口。中继、忙碌、恢复中、离线或未就绪时会返回对应拒绝原因。

请求超时或明确返回“API不可用”时只结束本次请求，已经发送的任务不自动重发，避免重复执行。健康接口 `/api/plugins/qwenwork/health` 返回连接状态、`restarts` 和 `recovering`；`lastHeartbeat` 为旧接口兼容字段，当前不会产生心跳。日志可搜索“千问 CDP 自动重连开始”和“千问 CDP 自动重连成功”。daemon 应在已登录的 Windows 用户桌面会话运行。

`/new` 在已确认的空白新任务页可重复执行。远程消息和 `/new` 遇到输入框残留时，先将原文、页面地址和时间追加到插件数据目录的 `draft-recovery.jsonl`，再通过编辑器原生删除操作清理；备份失败、内容发生变化或正在生成回复时不清理。发送消息会点击桌面端“发送消息”按钮并确认输入框清空，避免仅按 Enter 后消息仍停留在输入框。真实通信失败后不会自动重发任务。

提交前等待发送按钮就绪；窗口在插入、点击复查或回复轮询期间被最小化时，插件会恢复千问主窗口并继续确认。只有复查确认尚未点击时最多再尝试一次；仅备份并清理原会话内仍与本次请求完全一致的文字，保留用户后来修改的草稿。点击后无法确认提交状态时不会自动重发或清理输入，避免重复执行。

首轮发送后，千问可能先替换首页输入框，再挂载用户消息。插件会在限定时间内等待本次原文和原生任务身份就绪，再读取回复；等待期间的用户操作、页面变化或任务身份切换仍会使绑定失效。已点击发送后的绑定错误使用 `QWEN_SESSION_BIND_FAILED`，明确提示不会重复提交，不再标为尚未发送。

云端故障、账号额度不足或登录过期仍可能需要修复服务或账号，重连 CDP 本身不能证明上游模型可用。

文件、图片、视频附件经桌面原生上传入口送入本轮任务；回传只采集本轮助手通过“已展示最终文件”工具声明的产物，不扫描普通正文中的任意路径。图片按内容去重，视频以 `video/*` 文件附件交给 AUN，使用分块读取避免大视频导致 CDP 断连。单条最多 8 个附件，单个不超过 32 MiB、合计不超过 64 MiB；实际可处理的格式及内容理解能力由桌面端和模型决定。验证证据见仓库的 `docs/verification/2026-10-20-qwenwork-media.md`。

## 远端任务 Ability

`agent/skill/open` 接受自然语义，例如 `{"intent":"帮我找到股票查询的 skills"}`、`{"intent":"打开短剧剧本创作"}`。插件在本地匹配已保存的入口，再直接通过 CDP 完成“技能·扩展 → 技能 → 技能市场 → 搜索 → 目标详情 → 使用 → 带技能的新对话”，寻找入口不向桌面模型发送消息。返回 `status`（`opened` 或 `already-open`）、`routeId`、`skillId`、`skillName`、`path` 和 `modelInvoked:false`；目标技能已在完整默认模板中加载时直接复用。该能力同样遵守宿主的发布、授权与执行确认要求。

目前保存两条实测链路：股票对应“A 股行情与基本面速查—鲸腾”，短剧对应“短剧剧本创作”，支持已验证的桌面 `2.4.3-26120204`。这些映射随插件包持久保存，重载后可用；不需要调用者传 `stock` 或 `drama`。未知或同时命中两条的语义、版本或技能详情不符、入口缺失、页面被用户操作时明确停止；不调用模型猜测路径，也不自动安装技能。保留用户草稿和待发附件，只有已保存技能的完整默认模板允许切换；已被远程任务绑定的空白页不接管。

这一步只负责打开并加载技能。股票查询和剧本生成需后续在该技能对话中执行，加载成功不代表行情 MCP 可用或产物已返回。普通聊天及 `agent/task/run` 保持原有契约，不会把任意聊天文本自动改成导航；调用方应将查找技能的语义交给 `agent/skill/open`。

当前源码声明 `agent/task/run`、`agent/task/recent`、`agent/task/read`、`agent/task/switch` 和 `agent/task/new`。原生 CDP 的 `run` 接受 `{"task":"需要执行的自然语言任务"}`，未选择任务时独立新建；`switch` 或 `new` 成功后，同一 Provider 与已认证 Peer 的后续 `run` 续聊并返回 `text`、`sessionId`，重载清除选择。切换前后核对真实活动 ID，目标不存在时不新建替代任务。

任务身份来自唯一可见编辑器的原生 `chatId`、`subChatId`；URL 和“新任务”外观不能证明身份。千问明确声明 `version: 2`、`mode: shared` 时，按其原生共享模式读取任务，不要求隔离身份或附加 `expectedScope`；其他启动状态仍经当前账号 scope 查询验证。读取前后都会核对启动模式，模式变化时丢弃结果，不自动降级重试。切换到其他任务需要该任务已加载的唯一原生侧栏入口；入口缺失或不唯一时明确拒绝，不改写 URL 或猜测目标。

尚未分配原生 ID 的空白页返回 `qwenwork-pending:` 临时句柄，首轮 `run` 后更新为原生 ID；页面状态变化后失效，`read` 不接受临时句柄。relay 中继及仅有 direct 接口的 CLI 客户端明确不支持四项管理能力，`run` 保留原文字契约，不声称返回本地原生会话 ID。

需在 AUN 中验证 Provider 的 Owner、选择发布并逐次确认执行；升级不会自动公开。任务按目标 Agent 的权限执行，Ability 仅交付文字，附件会明确提示尚未交付。参数和契约见仓库[桌面 Agent Ability 使用说明](../../docs/desktop-agent-ability.md)。
