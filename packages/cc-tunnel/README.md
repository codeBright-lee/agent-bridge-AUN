# Claude Code 通道

`cc-tunnel` 将 AUN 文字消息交给用户已经打开的 Claude Code 交互进程处理，并把同一进程已结束回合、写入会话转录的文字回复交回原 AUN 对话。插件通过 Claude Code 当前运行登记的本机 socket/命名管道投递，不启动 `claude -p`、不调用 Anthropic API，也不把本机读取历史当成 Claude 回复。该投递协议是 Claude Code 私有接口，须按平台和版本在真机验收。

安装后至少配置一个绝对路径项目白名单和一个 `allowedPeers` AUN AID 白名单。只有允许的 Peer 可通过关联到该插件的 AID 访问 Claude 会话。首条普通聊天消息在唯一活动会话中选择目标；插件将 Claude 原生 session ID 回存为该 AUN 对话的会话 ID，后续消息固定投递到同一会话。多个活动会话时拒绝猜测；可从 AUN 会话目录创建明确绑定的 Claude 原生话题。

`claudeConfigDir` 留空时沿用后台进程的 `CLAUDE_CONFIG_DIR`，未设置时使用当前用户的 `~/.claude`。显式配置的路径必须与后台环境一致。活动会话必须是配置项目中的 `entrypoint=cli` 交互进程；每次投递前重新验证 PID 创建时间、项目路径、socket、会话 ID 和短期令牌。

普通 AUN 聊天与已绑定原生话题均支持双向文字。插件仅在会话转录出现本次唯一请求标记，且后续助理记录含 `stop_reason=end_turn` 时回传。默认等待 10 分钟，轮询读取转录；超时、进程变化、分支变化或转录不完整时报告失败，不自动重发，也不改用其它模型。工具调用和思考内容不会回传。

插件另声明 `agent/task/recent`、`agent/task/read`、`agent/session/changes`、`agent/task/switch` 和 `agent/task/run` 能力。会话历史能力由 AUN 插件提供给 Owner 话题目录和增量镜像；列举会话本身不外发历史正文。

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
