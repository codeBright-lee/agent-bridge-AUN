# Hermes Desktop 插件

## 安装与源码

连接同用户的 Hermes Desktop 本地 Gateway。先安装 Hermes Desktop 并完成模型配置；本插件不会代装 Hermes。

先完成[后台安装及环境检查](../../docs/手动安装与源码构建.md#方式一从-npm-安装已发布版本)，再在后台所在主机的 PowerShell 中按需运行。已有插件不重复安装，升级请用 ABWeb 的“插件设置”；需要配置时先填写配置再启动。

```powershell
# 查询实际后台地址，不假定端口。
$BridgeUrl = (npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- aba address --json | ConvertFrom-Json).url

# 只下载并校验 agent-bridge-hermes，不安装第三方桌面客户端。
Invoke-RestMethod -Uri "$BridgeUrl/api/plugins/install" -Method Post -ContentType 'application/json' -Body '{"packageName":"agent-bridge-hermes"}' -TimeoutSec 600

# 配置和桌面准备完成后，启动 ID 为 hermes 的插件。
Invoke-RestMethod -Uri "$BridgeUrl/api/plugins/hermes/start" -Method Post -TimeoutSec 180
```

[npm 包](https://www.npmjs.com/package/agent-bridge-hermes)；实现源码在 [src-ts/plugins/hermes/](../../src-ts/plugins/hermes/)，本目录保存包清单与配置 schema。修改源码后在仓库根目录运行 `npm run build:packages`；完整步骤见[源码构建指南](../../docs/手动安装与源码构建.md#方式二下载-github-源码并本地构建)。

## 使用说明

通过官方 Python 客户端连接同用户的 Hermes 本地 Gateway，支持健康检查、文本及附件输入、新建与恢复会话。需要先安装官方 Hermes Desktop，并在相同用户下完成模型配置。插件复用 Hermes 的模型设置，不读取或另存模型 KEY。

Windows 默认安装根目录为 `%LOCALAPPDATA%\hermes`，其他系统为 `~/.hermes`；自定义安装可配置 `hermesHome` 和 `pythonPath`。Python 入口通过官方依赖管理器加载当前环境。网关鉴权复用官方同用户私有管道票据，不开放远程网关端口。

连接健康检查最多等待 120 秒，覆盖官方 Gateway 的 60 秒冷启动预算、依赖加载和首次 RPC。连接或会话操作超时明确提示未提交任务；生成任务仍使用 `timeoutMs`，超时不代表桌面任务已取消，也不会自动重发。

会话返回 Hermes 的真实 ID，保存该 ID 即可续聊；`newSession` 创建独立会话。支持文本文件等普通文件以及 PNG/JPEG/WebP 图片输入，文件经官方 `file.attach` 引用，图片经 `image.attach_bytes` 及 `prompt.submit` 提交；不把附件内容伪装成文本。单个附件最多 32 MiB、每条最多 8 个、合计最多 64 MiB，并受 Hermes 自身更严格的限制约束。附件暂存失败时不提交任务。暂未实现模型生成附件的回传。任务按调用顺序执行，不自动批准工具或交互确认；需要确认时请在桌面操作。取消、卸载与超时只停止等待，已经提交的桌面任务可能继续运行；请在桌面检查，避免盲目重发。

## 远端任务 Ability

当前源码声明 `agent/task/run`、`agent/task/recent`、`agent/task/read`、`agent/task/switch` 和 `agent/task/new`，使用原生 Gateway 接口。`run` 接受 `{"task":"需要执行的自然语言任务"}`，未选择任务时独立新建；`switch` 或 `new` 成功后，同一 Provider 与已认证 Peer 的后续 `run` 续聊并返回 `text`、持久会话 `sessionId`，重载清除选择。

`recent` 使用 Gateway 的持久化目录（`session.list scope=stored`），不宣称历史完整。`read` 只读 Gateway 已加载会话的用户和助手文字，不自动恢复或切换；未加载时需先显式 `switch`。`switch` 仅验证精确持久 ID，未加载的目标不在前 200 条可验证目录中时需先在桌面加载，正在运行的任务会拒绝切换或续聊；不以新建任务替代消失的目标。

需在 AUN 中验证 Provider 的 Owner、选择发布并逐次确认执行；升级不会自动公开。任务按目标 Agent 的权限执行，Ability 仅交付文字。参数和契约见仓库[桌面 Agent Ability 使用说明](../../docs/desktop-agent-ability.md)。
