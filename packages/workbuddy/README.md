# WorkBuddy 插件

插件保留旧桥的 CodeBuddy CLI 调用，并支持 WorkBuddy 桌面端 CDP。默认 `auto` 优先使用 CLI；CLI 未登录时直接返回登录错误，不切换桌面端账号。没有 CLI 时才使用 CDP。未连接桌面端时默认自动启动 `WorkBuddy.exe`，CDP 默认端口为 `9229`。

将本目录作为本地插件安装，或发布后安装 `agent-bridge-workbuddy`；在 AUN 通道配置中把 `agent_plugin` 设为 `workbuddy`。插件串行处理消息；CLI 按 AUN 对端续接会话，CDP 使用当前桌面会话。可用 `transport` 固定为 `cli` 或 `cdp`。
