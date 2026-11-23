# Codex 进程通道

连接用户已经在 CMD 中打开的 Codex managed app-server，通过 AUN 收发文字。插件不运行新的 Codex CLI，不调用模型 API，不创建第二个进程。没有唯一已加载线程时，请在 ABWeb 填写原生 `threadId`。

Windows 使用隐藏的系统 .NET 程序转发 AF_UNIX 字节；它不运行模型。控制目录必须是当前用户专属，连接对端必须属于同一非管理员用户。建议同时配置原 CMD 的 Codex `terminalPid`，原进程退出时通道自动关闭。消息使用 Codex 自身队列，保留原任务顺序；插件升级/重载保留私有 `bindings.json`，不改 Codex 历史。
