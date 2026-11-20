# Codex 进程通道

安装 `agent-bridge-codex-tunnel` 后，在 daemon 所在用户的 CMD 中先打开并登录 Codex。插件连接该用户现有的 Codex managed app-server，把 AUN Peer 的文字送入已加载线程；原 CMD 中会显示这条输入，Codex 原进程生成的回复再返回同一 AUN 对话。

插件不会运行 `codex exec`、`codex --resume`，不会创建第二个 Codex 进程，也不调用 OpenAI API。没有唯一已加载线程时必须在配置中填写原生 `threadId`；插件不猜测线程、不新建线程。首期只支持文本，不支持附件。

默认 socket 为 `CODEX_HOME/app-server-control/app-server-control.sock`。可在 ABWeb 配置 `codexHome`、`socketPath`、`threadId`、`terminalPid`、`cwd` 和 `timeoutMs`。真实 AUN 通道关联后，用 `devproj.agentid.cn` 发消息验收。

Windows 使用隐藏的系统 .NET 程序转发 AF_UNIX 字节；它不运行模型。控制目录必须是当前用户专属，连接对端必须属于同一非管理员用户。建议同时配置原 CMD 的 Codex `terminalPid`，原进程退出时通道自动关闭。消息使用 Codex 自身队列，保留原任务顺序；插件升级/重载保留私有 `bindings.json`，不改 Codex 历史。
