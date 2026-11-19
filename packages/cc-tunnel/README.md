# Claude Code 通道

`cc-tunnel` 只读列出明确配置的 Claude Code 项目会话，并读取 Claude Agent SDK 可重建的主会话用户与助理文字。插件不启动推理、不切换会话，也不向原终端写入内容。

安装后至少配置一个绝对路径项目白名单。`claudeConfigDir` 留空时沿用后台进程的 `CLAUDE_CONFIG_DIR`，未设置时使用当前用户的 `~/.claude`。显式配置的路径必须与后台环境一致。

普通聊天入口固定返回只读说明。会话历史能力由 AUN 插件提供给 Owner 话题目录和后续镜像流程；列举会话本身不外发历史正文。
