# WorkBuddy 插件

插件保留旧桥的 CodeBuddy CLI 调用，并支持 WorkBuddy 桌面端 CDP。默认 `auto` 优先使用 CLI；CLI 未登录时直接返回登录错误，不切换桌面端账号。没有 CLI 时才使用 CDP。未连接桌面端时默认自动启动 `WorkBuddy.exe`，CDP 默认端口为 `9229`。

将本目录作为本地插件安装，或发布后安装 `agent-bridge-workbuddy`；在 AUN 通道配置中把 `agent_plugin` 设为 `workbuddy`。插件串行处理消息；CLI 按 AUN 对端续接会话，CDP 使用当前桌面会话。可用 `transport` 固定为 `cli` 或 `cdp`。

当提示中以“只要、调用、使用、找、用”等表达指定专家（例如“只要 AI 短剧剧本专家，帮我写开场”）时，插件会切换到 WorkBuddy 桌面端，在专家中心按名称搜索并召唤唯一匹配的专家，再发送原始提示。专家请求需要桌面端 CDP；普通提示继续优先使用 CLI。简称没有唯一匹配时会提示用户指定完整专家名称。
