# 本地 Codex、Claude CLI 插件

默认安装 `npm install -g mu-agent-bridge@latest` 包含两个独立插件：`codex-cli`（Codex CLI）、`claude-cli`（Claude Code CLI）。这两个插件与 ChatGPT 桌面插件互不替代，不需要 CDP 端口。

## 使用

1. 在运行 mab 的同一帐号下安装并登录 `codex` 或 `claude`，先确认终端中可以正常使用。bridge 不安装 CLI 本体，也不替用户配置模型或凭据。
2. 打开 abweb，在已安装插件中点击对应 CLI 插件的“配置”，填写已存在的绝对工作目录。程序路径可留空，后台从自己的 PATH 查找；Windows 可填写 npm 的 `codex.cmd` 或 `claude.cmd` 路径。超时默认 240000 毫秒。
3. 保存后点击“启动”，然后在 AUN 或飞书通道选择本插件关联 AID 或帐号。收到文本后，后台调用本机 CLI，并返回真实模型回复。
4. `/new` 开始新的独立会话。不同通道、接收 AID 和 peer 的会话互相隔离，重载或重启后可继续原会话。

单独安装或升级时，在 abweb 的 npm 插件目录查找 `agent-bridge-codex-cli`、`agent-bridge-claude-cli`（发布后可发现）。CLI 未安装、未配置目录或未登录时，不影响其他插件启动。

## 运行约定

- 不传 `--model`，不修改模型、提供者、API 密钥或 CLI 用户配置。
- Codex 使用 `exec --json`，Claude 使用 `--print --output-format json`；恢复时传明确的原生会话 ID，绝不使用“最近会话”。启动时检查 CLI 版本与必要命令支持，不发模型心跳请求。
- 继承后台用户环境。Windows 服务、计划任务和手动终端的用户、PATH、登录信息可能不同；目录需要提前获得 CLI 信任及所需权限。
- 不跳过权限审批；不能在非交互模式完成的操作会失败或超时，并在日志返回具体原因。停止只结束本插件持有的子进程树，不按名称关闭用户手动运行的 CLI。
- 工作目录决定 CLI 读取哪些工程配置。只配置可信目录；CLI 沿用自身现有权限，不由 bridge 限制成只读。
- 本期只支持文本，不自动上传 CLI 生成的文件，不提供原生历史浏览。附件输入会明确拒绝。
- CLI 会话映射保存在插件数据目录的 `cli-sessions.json` 中，采用原子替换写入。请保留 CLI 自己的会话历史；删掉原生历史后不能继续恢复。

## 作为个人助理模型来源

在 ABWeb 的“个人助理 → 配置模型”中可以动态选择 `codex-cli` 或 `claude-cli`。保存为 `modelProvider: "plugin"` 和相应 `modelPlugin`；旧 `modelProvider: "claude-cli"` 配置继续兼容。两条模型入口都不传 `--model`，沿用用户默认模型和登录。

模型调用使用独立的一次性结构化请求，不恢复或写入普通 `cli-sessions.json` 会话映射。Claude 关闭原生工具、MCP 与 hooks，并禁用会话持久化；Codex 使用临时 Schema、一次性会话与只读沙箱，关闭 shell、apps、plugins、hooks、MCP 及工程规则。缺少必要 CLI 参数时会报错，不降为普通任务。取消和停止只终止本次模型子进程，临时 Schema 随后删除。

个人助理仍独立校验模型返回的管理工具名称、参数、次数和授权，不向 CLI 传递管理对象或通道回调。普通聊天继续采用前述原有权限和会话规则。此路径的本地测试使用 CLI 替身，不能代替 Windows 与真实 AUN 往返验收。
