# DeepSeek Harness 插件

## 安装与源码

连接 DeepSeek Harness 或 DSH NEXT 桌面会话。先安装并登录 DSH；平台和 CDP 设置见下文。

先完成[后台安装及环境检查](../../docs/手动安装与源码构建.md#方式一从-npm-安装已发布版本)，再在后台所在主机的 PowerShell 中按需运行。已有插件不重复安装，升级请用 ABWeb 的“插件设置”；需要配置时先填写配置再启动。

```powershell
# 查询实际后台地址，不假定端口。
$BridgeUrl = (npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- aba address --json | ConvertFrom-Json).url

# 只下载并校验 agent-bridge-dsh，不安装第三方桌面客户端。
Invoke-RestMethod -Uri "$BridgeUrl/api/plugins/install" -Method Post -ContentType 'application/json' -Body '{"packageName":"agent-bridge-dsh"}' -TimeoutSec 600

# 配置和桌面准备完成后，启动 ID 为 dsh 的插件。
Invoke-RestMethod -Uri "$BridgeUrl/api/plugins/dsh/start" -Method Post -TimeoutSec 180
```

[npm 包](https://www.npmjs.com/package/agent-bridge-dsh)；实现源码在 [src-ts/plugins/dsh/](../../src-ts/plugins/dsh/)，本目录保存包清单与配置 schema。修改源码后在仓库根目录运行 `npm run build:packages`；完整步骤见[源码构建指南](../../docs/手动安装与源码构建.md#方式二下载-github-源码并本地构建)。

## 使用说明

此插件通过 CDP 操作 DSH 桌面输入框，桥接消息和模型回复会出现在 DSH 的会话历史中。需要 `mu-agent-bridge >=1.0.71`、DeepSeek Harness 或 DSH NEXT 桌面版和 Node.js 22 及以上版本。

## 启动 DSH

先确认 DSH 没有正在执行的任务，再退出 DSH。使用原 Windows 用户和原桌面数据目录启动，并开启本地调试端口：

```powershell
& "$env:LOCALAPPDATA\Programs\DeepSeek Harness\DeepSeek Harness.exe" --remote-debugging-address=127.0.0.1 --remote-debugging-port=9226
```

DSH NEXT 使用对应的新程序名：

```powershell
& "$env:LOCALAPPDATA\Programs\DSH NEXT\DSH NEXT.exe" --remote-debugging-address=127.0.0.1 --remote-debugging-port=9226
```

自动发现支持新旧程序名；有效的 `executablePath` 配置优先，旧路径失效后重新查找安装。兼容检测读取完整文件版本，保留 `2.0.24-next`、`0.2.2-rc.5` 等后缀；识别版本后仍需通过布局检查，不因版本号较新直接允许操作。

端口只监听本机回环地址。插件激活或收到真实消息时，若端口拒绝连接，默认按需启动带调试参数的 DSH 桌面；`autoStart: false` 可禁止自动启动。已有桌面进程但 CDP 断开时，插件在空闲期间尝试重连，端口连接失败时清理旧实例并以 CDP 模式启动；页面尚未就绪时不强制重启。用户关闭桌面后保持离线，下一条 Peer AID 消息才按需启动。ABWeb 中显式启动、重载和重启桌面仍可启动程序。连接的不是 DSH 会话页时会明确失败，不会回退后台 CLI。

## 配置

首选调试端口为 `9226`，可在插件配置中用 `cdpPort` 修改。自动启动时若首选端口被其他程序占用，插件会让系统分配空闲端口，并同步给桌面和 CDP 客户端；ABWeb 健康状态及启动日志显示实际端口。实际端口保存在插件数据目录的 `desktop-cdp.json`，重载后继续使用；修改首选端口后不再复用旧记录。桌面启动默认等待 `60000` 毫秒，可通过 `startupTimeoutMs` 调整；该配置也影响单次 CDP 连接等待。`timeoutMs` 默认 `240000`，表示等待回复的毫秒数。`sessionsRoot` 默认读取 `DSH_HOME/sessions`，未设置 `DSH_HOME` 时读取 `%USERPROFILE%\\.dsh\\sessions`。

普通聊天通过 CDP 发送，`executablePath` 可指定自动启动的桌面程序，不读取 `patchPath`。个人助理的独立模型入口沿用原有 headless CLI；模型映射保存在插件数据目录中，与桌面聊天会话分开。两条路径共用请求队列，普通聊天不会在 CDP 失败后回退 CLI。

## 文件和图片

普通文字会原样发送，不追加附件处理说明。收到真实文件或图片时，插件通过 DSH 原生上传控件附加到消息；文件读写仍由 DSH 当前模型、工具权限和工作区决定。对于支持附件回传的 AUN 通道，插件仅回传本轮成功 `present` 且位于临时输出目录中的文件，完成后清理临时文件。单个附件最多 32 MiB，每条最多 8 个、总计 64 MiB。

## 桌面切换与续聊

任务执行期间可以在 DSH 桌面切换会话或工作区。插件继续按原会话的持久化日志等待本轮完成，向原通道回传对应回复和文件，保持桌面选中的页面。下一条来自该通道的消息会沿用切换后的会话；选择记录在插件重载后保留。不同 Peer、话题的会话分别绑定，若桌面选中了其他通道已绑定的会话，插件拒绝发送，避免串话；可切回原会话或用 `/new` 新建。

任务被取消、执行错误或始终没有可验证的完成记录时仍会明确报错，不会重复提交。此功能依赖 DSH 桌面 v4 持久化日志，不适用于 DSH Chrome。

普通聊天恢复绑定会话时，若桌面明确报告未找到可切换的目标，插件会创建独立新会话并提交当前消息，后续续聊和重载沿用新会话。此时原会话的上下文不会转移。草稿、生成中、通道归属冲突、连接错误及提交后超时仍按原校验处理，不会因此重发任务。显式按 ID 切换的任务能力保持精确目标语义。

## 远端任务 Ability

DSH 声明 `agent/task/run`、`agent/task/recent`、`agent/task/read`、`agent/task/switch` 和 `agent/task/new`。所有能力都要在 AUN 中由 Provider Owner 选择发布，并对每次调用逐次确认；安装或升级不会自动公开。

`agent/task/run` 参数为 `{"task":"需要执行的自然语言任务"}`。未选择任务时保持原行为，在独立新会话中执行；先调用 `switch` 或 `new` 后，同一 Provider 与认证 Peer 的后续 `run` 会继续该任务，并返回 `text` 与真实 `sessionId`。任务可能读写文件、使用工具或访问网络，按目标 Agent 的权限执行。

`agent/task/recent` 读取当前 DSH 侧栏中可验证的任务 ID、标题和时间说明，不发送消息或切换会话；`agent/task/read` 读取指定任务的用户/助理文字，不返回推理、工具记录或附件。桌面版读取本机持久化历史，网页插件只读取当前活动任务，结果会标注范围和缺失原因。`agent/task/switch` 只切换已有任务，`agent/task/new` 新建并选择空白任务；两者都不发送模型消息。选择只在插件实例内保存，重载后清除；不同 Provider 或 Peer 互相隔离。

本接口仅交付文字。若后端产生图片或文件，结果会提示尚未通过 Ability 交付；原有聊天附件入口仍可用。
