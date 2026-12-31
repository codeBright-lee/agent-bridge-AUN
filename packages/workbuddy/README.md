# WorkBuddy 插件

## 安装与源码

连接已安装的 WorkBuddy；CLI 与桌面 CDP 的登录和会话能力不同。先安装、登录 WorkBuddy；需要桌面会话能力时在插件配置中选择 cdp。

先完成[后台安装及环境检查](../../docs/手动安装与源码构建.md#方式一从-npm-安装已发布版本)，再在后台所在主机的 PowerShell 中按需运行。已有插件不重复安装，升级请用 ABWeb 的“插件设置”；需要配置时先填写配置再启动。

```powershell
# 查询实际后台地址，不假定端口。
$BridgeUrl = (npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- aba address --json | ConvertFrom-Json).url

# 只下载并校验 agent-bridge-workbuddy，不安装第三方桌面客户端。
Invoke-RestMethod -Uri "$BridgeUrl/api/plugins/install" -Method Post -ContentType 'application/json' -Body '{"packageName":"agent-bridge-workbuddy"}' -TimeoutSec 600

# 配置和桌面准备完成后，启动 ID 为 workbuddy 的插件。
Invoke-RestMethod -Uri "$BridgeUrl/api/plugins/workbuddy/start" -Method Post -TimeoutSec 180
```

[npm 包](https://www.npmjs.com/package/agent-bridge-workbuddy)；实现源码在 [src-ts/plugins/workbuddy/](../../src-ts/plugins/workbuddy/)，本目录保存包清单与配置 schema。修改源码后在仓库根目录运行 `npm run build:packages`；完整步骤见[源码构建指南](../../docs/手动安装与源码构建.md#方式二下载-github-源码并本地构建)。

## 使用说明

插件保留旧桥的 CodeBuddy CLI 调用，并支持 WorkBuddy 桌面端 CDP。默认 `auto` 优先使用 CLI；CLI 未登录时直接返回登录错误，不切换桌面端账号。没有 CLI 时才使用 CDP。未连接桌面端时默认自动启动 `WorkBuddy.exe`，CDP 默认端口为 `9229`。

CDP 模式下，桌面进程存在但连接断开时，插件在空闲期间尝试重连，端口连接失败则清理旧实例并以 CDP 模式启动；桌面进程不存在时保持离线，直到收到新任务。

### 任务确认

WorkBuddy 等待确认时，AUN 原话题会收到提示、积分说明和选项。支持结构化交互的客户端可在确认卡中选择，普通对话可在原话题回复选项编号或完整选项文字。

`autoApproveAudioTranscription` 默认开启。音频文件转文字出现积分确认，且第 2 项为「本次会话始终允许」时，插件会选择第 2 项，把原提示和所选项回传给 AUN，然后继续原任务。图片、视频和沙箱等其他确认仍由用户选择。

要逐次确认音频转文字，在 ABWeb 的 WorkBuddy 插件配置中将 `autoApproveAudioTranscription` 设为 `false`。该设置适用于此后的确认，应用后，已在 WorkBuddy 中选择「本次会话始终允许」的任务可能继续使用该会话已有的授权。

将本目录作为本地插件安装，或发布后安装 `agent-bridge-workbuddy`；在 AUN 通道配置中把 `agent_plugin` 设为 `workbuddy`。插件串行处理消息。需要 AUN `/new` 时，安装包含该会话能力的最新 WorkBuddy 插件，并将 `transport` 固定为 `cdp`；通用会话层解析命令，插件通过 CDP 创建并核验真实桌面任务。CLI 模式及检测到 CLI 的 `auto` 模式不支持 `/new`，也不接受带会话标识的请求。

CDP 新建、恢复和发送任务均不因输入框已有内容而拒绝；发送时替换已有正文，未发送草稿可能丢失。技能与附件标签不计入正文，生成中、待确认、会话身份和发送正文一致性检查继续生效。

当提示中以“只要、调用、使用、找、用”等表达指定专家（例如“只要 AI 短剧剧本专家，帮我写开场”）时，插件会切换到 WorkBuddy 桌面端，在专家中心按名称搜索并召唤唯一匹配的专家，再发送原始提示。专家请求需要桌面端 CDP；普通提示继续优先使用 CLI。简称没有唯一匹配时会提示用户指定完整专家名称。

桌面 CDP 模式直接回传会话中用户可见的正文、工具提示和选择项，仅排除思考区域，不按提示文案分类。执行中稳定显示的消息经原 AUN 通道先行回传，同次请求去重；该过程回传能力要求主程序 `mu-agent-bridge >= 1.0.34`。插件重载只在桌面任务 ID 与保存的逻辑会话绑定一致时恢复，不切换或确认用户任务。

续聊请求已有桌面任务绑定时，即使用户已切换到其他会话，也会在桌面空闲时恢复原任务。当前会话正在生成或等待确认时保留其页面；原任务仍在后台生成时不重复提交。切换页面后加载历史消息不会触发生成保护。

桌面任务默认且最多等待二十分钟；旧配置或单次请求超过该值也按二十分钟处理，较短的 `timeoutMs` 继续生效。等待期间每三十秒经原通道报告已等待时间和“尚未读取到可确认完成的回复”，提示不混入最终正文。等待超时返回 `WORKBUDDY_REPLY_TIMEOUT`，只结束桥接等待，不点击停止、不退出 WorkBuddy。已取消请求继续观察本轮任务收尾，最长同为二十分钟，不发送进度提示。视频产物不作为附件回传；图片、普通文件、完成文字和选择项仍按原通道回传。

已提交任务的 CDP 读取遇到断线、发送失败或请求超时时，自动关闭旧桥接连接并重连，整个等待周期最多重连三次；确认仍为原桌面会话后继续读取，保留原截止时间及已回传消息，不重新输入或点击发送，不重启桌面进程。无法确认原会话或恢复失败时返回 `WORKBUDDY_CDP_RECOVERY_FAILED`，说明 CDP 端口、首次故障、恢复失败原因及任务未停止；页面脚本错误、产物读取错误和通道发送错误分别保留原原因。

插件默认每天按本机时间（默认 09:00，可用 `dailyPointsHour` 和 `dailyPointsMinute` 调整）检查页面明确标为签到或领取的免费积分，并点击免费任务的“去完成”入口；设置 `dailyPoints: false` 可关闭。购买、加购、充值、兑换及带付费提示的入口会跳过。只有实际点击签到或领取按钮才记录当天完成；没有入口或只进入任务时，重启后可重试。状态保存在插件数据目录的 `daily-points.json` 中。该功能需要 WorkBuddy 桌面端 CDP 在线，CLI 模式不执行。

原生历史仅在 CDP 模式列出当前已渲染的可见任务，按 `limit` 返回，暂无目录后续页。读取仅接受最近列出的任务 ID，且目标必须是当前活动任务；读取本身不切换或发送消息。正文仅包含 DOM 中带稳定消息 ID、角色明确且已完成的用户和助手文字，排除推理、工具与附件内容、草稿及未完成回复，不宣称历史完整。CLI、旧版注入客户端、任务执行中或等待用户选择时明确不支持读取；单页最多 100 条消息，正文超过 60,000 字符会拒绝返回。

## 桌面升级后的连接恢复

已在 WorkBuddy 5.9.3 验证现有 CDP 启动方式：保留显式 `--remote-debugging-port` 参数、`WORKBUDDY_REMOTE_DEBUGGING_PORT` 与插件独立用户目录。收到新请求时若完整错误链确认 CDP 拒绝连接，Windows 插件重新启动桥接桌面，分配不同于失效端口的空闲端口，并同步启动参数、客户端和健康状态。实际端口保存在插件数据目录，插件重载后继续使用；修改首选端口后忽略旧记录。页面、协议错误和禁用自动启动时不执行该恢复。任务已提交后的结果读取仍遵守原有三次重连和不重发约束。后台“重启桌面”（`POST /api/plugins/workbuddy/restart-desktop`）仍可用于显式恢复，操作前需确认桌面无执行中任务。

## 远端任务 Ability

当前源码声明 `agent/task/run`、`agent/task/recent`、`agent/task/read`、`agent/task/switch` 和 `agent/task/new`。CDP 模式下，`run` 接受 `{"task":"需要执行的自然语言任务"}`，未选择任务时独立新建；`switch` 或 `new` 成功后，同一 Provider 与已认证 Peer 的后续 `run` 续聊并返回 `text`、`sessionId`，重载清除选择。`switch` 和续聊只接受当前可见目录中的精确任务 ID，目标消失时明确失败。

`new` 在尚无原生 ID 的空白页返回 `workbuddy-pending:` 临时句柄，首轮成功后返回真实任务 ID；点击或切换导致空白页身份变化后，旧句柄失效。有效空白选择不允许其他 Peer、普通聊天或模型调用接管。CLI 模式不支持四项管理能力，`run` 仍会拒绝未经验证的 CLI 会话隔离。

需在 AUN 中验证 Provider 的 Owner、选择发布并逐次确认执行；升级不会自动公开。任务按目标 Agent 的权限执行，Ability 仅交付文字，附件会明确提示尚未交付。参数和契约见仓库[桌面 Agent Ability 使用说明](../../docs/desktop-agent-ability.md)。


使用原生 `aun_message` 向另一 AID 发普通消息时，配套 AUN 插件保存发起会话的真实 `conversationId`，晚到的完成或失败回执会自动写回该会话。交付使用原生会话 runtime 的 `sendPrompt` 和固定请求号，并回读原生请求确认；不切换当前窗口，不新建替代会话。原会话忙时等待，原会话缺失或提交不确定时保留交付错误，不重发原业务。此功能要求 CDP 连接及配套 AUN 候选版本，CLI 模式不支持原生会话交付。
