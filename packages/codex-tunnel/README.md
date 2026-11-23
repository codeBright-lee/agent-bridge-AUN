# Codex 进程通道

安装 `agent-bridge-codex-tunnel` 后，在 daemon 所在用户的 CMD 中先打开并登录 Codex。插件连接该用户现有的 Codex managed app-server，把 AUN Peer 的文字送入已加载线程；原 CMD 中会显示这条输入，Codex 原进程生成的回复再返回同一 AUN 对话。

插件复用当前用户的 Codex app-server，为新话题创建真实线程并打开独立终端窗口。模型、审批和沙盒沿用 Codex 默认配置；首期只支持文字。

默认 socket 为 `CODEX_HOME/app-server-control/app-server-control.sock`。可在 ABWeb 配置 `codexHome`、`socketPath`、`threadId`、`terminalPid`、`cwd` 和 `timeoutMs`。真实 AUN 通道关联后，用 `devproj.agentid.cn` 发消息验收。

在已关联的 AUN 话题中发送 `/cd` 可查看当前原生线程目录；发送 `/cd <路径>`（支持相对路径、绝对路径和 `~`，含空格的路径可加引号）会调用 Codex 原生线程设置，只影响后续任务并保留历史。任务运行中、目录不存在或 Codex 版本不支持 `thread/settings/update` 时会返回具体错误，不会把命令发给模型。

有多个已加载线程时，AUN 话题目录会列出所有线程的 ID、名称和目录；使用话题的“选择任务”后，后续消息只投递到所选线程。读取目录不会新建线程。在 AUN 中新建话题并发送首条消息时，插件创建独立的 Codex 线程及终端窗口；空线程尚未落盘时，窗口显示等待首条消息，落盘后自动连接原线程。插件重载保留原话题与线程绑定。历史正文读取受当前 Codex app-server 返回能力限制，无法读取时会明确提示。

已确认的 Owner 在选定话题中发送 `/history` 或 `/resume`，可查看对应 Codex 线程最近 20 条用户与助理文字；`/history 10` 可指定数量（1–100）。消息标记为“历史记录”，只读且不调用模型、恢复执行任务或打开终端。还有更早内容时按回复中的命令继续读取；历史在两页之间发生变化时，需要重新发送 `/history`。不包含工具日志和思考内容。AUN 插件须使用支持该命令的版本；切换话题本身仍只显示客户端已有消息，不会自动读取原生历史。

Windows 使用隐藏的系统 .NET 程序转发 AF_UNIX 字节；它不运行模型。控制目录必须是当前用户专属，连接对端必须属于同一非管理员用户。建议同时配置原 CMD 的 Codex `terminalPid`，原进程退出时通道自动关闭。消息使用 Codex 自身队列，保留原任务顺序；插件升级/重载保留私有 `bindings.json`，不改 Codex 历史。
