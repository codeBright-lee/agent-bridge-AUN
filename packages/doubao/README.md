# 豆包插件

## 安装与源码

连接已安装、登录的豆包桌面客户端。需要 Windows 桌面及本机 CDP。

先完成[后台安装及环境检查](../../docs/手动安装与源码构建.md#方式一从-npm-安装已发布版本)，再在后台所在主机的 PowerShell 中按需运行。已有插件不重复安装，升级请用 ABWeb 的“插件设置”；需要配置时先填写配置再启动。

```powershell
# 查询实际后台地址，不假定端口。
$BridgeUrl = (npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- aba address --json | ConvertFrom-Json).url

# 只下载并校验 agent-bridge-doubao，不安装第三方桌面客户端。
Invoke-RestMethod -Uri "$BridgeUrl/api/plugins/install" -Method Post -ContentType 'application/json' -Body '{"packageName":"agent-bridge-doubao"}' -TimeoutSec 600

# 配置和桌面准备完成后，启动 ID 为 doubao 的插件。
Invoke-RestMethod -Uri "$BridgeUrl/api/plugins/doubao/start" -Method Post -TimeoutSec 180
```

[npm 包](https://www.npmjs.com/package/agent-bridge-doubao)；实现源码在 [src-ts/plugins/doubao/](../../src-ts/plugins/doubao/)，本目录保存包清单与配置 schema。修改源码后在仓库根目录运行 `npm run build:packages`；完整步骤见[源码构建指南](../../docs/手动安装与源码构建.md#方式二下载-github-源码并本地构建)。

## 使用说明

供 `agent-bridge-aun` 后台使用的豆包桌面插件。运行前需要豆包桌面端开启 CDP 调试端口。

默认开启 `autoStart`。桌面进程存在但 CDP 断开时，插件在空闲期间尝试重连，端口连接失败则清理旧实例并以 CDP 模式启动；桌面进程不存在时保持离线，直到收到新任务。`executablePath` 可指向现有安装位置，插件会模糊识别同一位置的 `app`、`app-版本号`、`v版本号` 等目录，按数字比较版本，优先使用实际程序，避免依赖旧版路径或上层启动器。

请求的版本与设备参数从当前客户端页面读取，升级后无需手动修改版本号。已提交后中断的任务不会自动重发，避免重复生图；错误码 `710022004` 若同时返回风控决策，会提示在豆包桌面端完成滑块验证，不会把验证挑战当作普通限流自动重试。

兼容旧版“新对话”和豆包 2.40 的“新工作任务”入口，优先使用新工作入口；布局探测区分侧栏排序禁用与按钮实际禁用。界面入口缺失属于布局适配问题，不能通过反复重启或重发业务任务解决。

支持 `/new` 新建独立会话。新会话在首次消息发送时由豆包服务端分配真实会话 ID，插件会按 AUN 会话 ID 保存绑定，重载后继续使用；创建时有未发送草稿或插件正在处理请求会明确拒绝，避免串入其他会话。

消息默认使用 `mode: "local-computer"`，通过豆包原生任务发送链使用本地电脑，读取当前登录态中的工作区、沙箱授权和飞书伙伴设置。运行环境未就绪或当前账号没有任务模式时会明确报错，不会自动降为纯聊天，也不会安装运行环境或扩大授权。桥接会话继续独立绑定，无需共用人工会话；如启动参数使用独立 `--user-data-dir`，须确认该登录态已经开通本地电脑功能。仅需纯聊天时可显式配置 `mode: "chat"`。

`timeoutMs` 默认 180000 毫秒。本地电脑模式收到本轮新的流事件后会重新计时，持续输出的长任务可继续等待最终正文和附件；没有新事件时仍会超时，保留原会话且不重复提交任务。CDP 重连后会先核对原任务的结果和进度。

本地电脑模式的原生选择题及快速回复交互会先把题干和编号选项返回原 AUN 对话。直接回复编号或选项原文即可继续原任务；用户未回答时保留订阅和待答状态，不会被尾部消息覆盖。选项通过豆包自身动作处理器提交，不替用户自动批准。隐藏选项和普通推荐语不会误判成需要回答的问题。

需要 Windows 系统文件选择器或桌面专用授权界面的选项会明确说明需在豆包桌面完成，并保留原任务；不把点击普通文本选项等同于支持系统弹框。提交失败会说明交互编号、动作及错误阶段，结果未知时不重复执行。

支持原生文件、PNG/JPEG/WEBP 图片输入；文件类型遵循桌面端普通附件入口，视频输入会明确报错。回复可回传本轮原生图片、文件卡片和 MP4 视频，异步视频按原问题引用关联。正文里的下载链接和本地路径不会当作附件。每条最多 8 项，单项 32 MiB，总计 64 MiB。

豆包本地产物按本轮原生文件操作块提供的准确路径只读提取，不要求预先配置保存目录。若操作系统拒绝读取，桥接会在原会话请豆包向用户返回所需的最小只读权限申请；桥接不会自动授予权限，也不会重做、移动、复制、修改或删除原文件。

1.0.38 兼容桌面端混淆后的本地电脑消息构造器导出名；升级前还会预加载候选入口和依赖，缺依赖时保留当前插件。

1.0.37 修复权限申请期间保留可读附件，以及符号链接工作区下的相对产物路径解析。

真实 TXT、图片输入及生成图片、视频下载已验证；原生文件卡片采集通过最小协议测试，文件 URI 的原生解析与下载已实测，但因平台限流尚未诱发模型生成的真实文件卡片。详细证据见仓库 `docs/verification/2026-10-20-doubao-media.md`。

## 共享技能

在豆包插件配置中设置 `skillDirs`，填写最多 8 个后台主机上的规范绝对目录。目录内容使用标准 Agent Skills 结构：每个技能一个目录，包含带 `name`、`description` YAML frontmatter 的 `SKILL.md`，可选 `references/` Markdown 文件。豆包只在普通任务显式输入 `/skill run <name> <任务>` 时读取该技能及引用，并把它们作为本轮参考传给桌面端；技能脚本不会执行，普通任务不会自动注入技能。目录重名、文件损坏或容量超限时命令失败，不发送任务。

目前 ABWeb 没有豆包技能目录的专用表单。可通过现有管理接口 `PATCH /api/plugins/doubao/config` 提交以下 JSON，沿用管理接口的认证；保存后按插件配置的重载策略生效。

```json
{ "skillDirs": ["/opt/shared-skills"] }
```

然后向豆包发送 `/skill run daily-summary 整理今天的工作`。也可在 daemon 停止后修改其状态目录内的 `doubao/config.json`，保留已有其他配置，再启动 daemon。状态目录由 `AGENT_BRIDGE_STATE_DIR` 指定；未设置时为 `$APPDATA/agent-bridge/state`，`APPDATA` 未设置时为 `~/.agent-bridge/agent-bridge/state`。

个人助理可用 `/assistant skill share <id>` 将技能导出到管理员配置的目录，再把 `skillDirs` 指向该目录。也可将 Claude Code、Codex、Hermes 等客户端的技能目录加入 `skillDirs`。豆包桥接不会替客户端安装技能或触发其自动发现；各客户端仍需按自己的规则管理技能搜索路径和重载。模型来源接口与豆包普通任务入口隔离，不会处理 `/skill run`。

## 远端任务 Ability

当前源码声明 `agent/task/run`、`agent/task/recent`、`agent/task/read`、`agent/task/switch` 和 `agent/task/new`。`run` 接受 `{"task":"需要执行的自然语言任务"}`，未选择任务时独立新建；选择后，同一 Provider 与已认证 Peer 的后续 `run` 定向续聊并返回 `text`、真实服务端 `sessionId`，重载清除选择。

`recent` 和 `read` 使用原生只读历史；`read` 需先从 `recent` 获取目标快照，快照有效 120 秒。`switch` 验证精确历史 ID 后选择后续 `run` 的原生 `conversationId`，不改变桌面当前显示。`new` 不发送消息，返回 `doubao-pending:` 临时句柄，首轮成功后更新为服务端 ID；空白页变化会使句柄失效，缺少空白页身份验证接口的客户端会明确拒绝新建。

需在 AUN 中验证 Provider 的 Owner、选择发布并逐次确认执行；升级不会自动公开。任务按目标 Agent 的权限执行，Ability 仅交付文字，附件会明确提示尚未交付。参数和契约见仓库[桌面 Agent Ability 使用说明](../../docs/desktop-agent-ability.md)。
