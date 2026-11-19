# Claude Code 通道

`cc-tunnel` 只读列出明确配置的 Claude Code 项目会话，并读取 Claude Agent SDK 可重建的主会话用户与助理文字。插件不启动推理、不切换会话，也不向原终端写入内容。它声明 `agent/task/recent`、`agent/task/read` 和 `agent/session/changes` 三项读取能力，不声明 `switch` 或 `run`。

安装后至少配置一个绝对路径项目白名单。`claudeConfigDir` 留空时沿用后台进程的 `CLAUDE_CONFIG_DIR`，未设置时使用当前用户的 `~/.claude`。显式配置的路径必须与后台环境一致。

普通聊天入口固定返回只读说明。会话历史能力由 AUN 插件提供给 Owner 话题目录和增量镜像；列举会话本身不外发历史正文。

Owner 在 Claude 会话对应的 AUN 话题中可使用：

```text
/cc status
/cc history 20
/cc mirror on
/cc mirror status
/cc mirror off
```

镜像默认关闭。首次开启只同步最近 20 条可见源消息；更早内容用 `/cc history` 主动读取。开启后 AUN 插件每 2 秒检查一次已落盘历史，按源消息 UUID、文字块序号和分片序号去重，并强制加密发到同一话题。长文字会切片；镜像不承诺逐 token 更新。

发送回执未知、Claude 历史锚点变化、Owner 变化或 AUN 绑定代次变化都会停止镜像。`/cc mirror status` 可查看状态；确认后执行 `/cc mirror reset` 会将游标移至当前末尾并保持暂停，未确认及当前尚未同步的内容不会补发。核对后再执行 `/cc mirror on`。重建不能撤回已经进入 AUN 话题的历史消息。
