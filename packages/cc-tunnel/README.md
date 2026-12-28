# Claude Code 通道

## 安装与源码

连接既有 Claude Code 原生交互进程。启动前必须配置项目与 Peer 白名单，不能用 CLI 插件代替本通道。

先完成[后台安装及环境检查](../../docs/手动安装与源码构建.md#方式一从-npm-安装已发布版本)，再在后台所在主机的 PowerShell 中按需运行。已有插件不重复安装，升级请用 ABWeb 的“插件设置”；需要配置时先填写配置再启动。

```powershell
# 查询实际后台地址，不假定端口。
$BridgeUrl = (npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- aba address --json | ConvertFrom-Json).url

# 只下载并校验 agent-bridge-cc-tunnel，不安装第三方桌面客户端。
Invoke-RestMethod -Uri "$BridgeUrl/api/plugins/install" -Method Post -ContentType 'application/json' -Body '{"packageName":"agent-bridge-cc-tunnel"}' -TimeoutSec 600

# 配置和桌面准备完成后，启动 ID 为 cc-tunnel 的插件。
Invoke-RestMethod -Uri "$BridgeUrl/api/plugins/cc-tunnel/start" -Method Post -TimeoutSec 180
```

[npm 包](https://www.npmjs.com/package/agent-bridge-cc-tunnel)；实现源码在 [src-ts/plugins/cc-tunnel/](../../src-ts/plugins/cc-tunnel/)，本目录保存包清单与配置 schema。修改源码后在仓库根目录运行 `npm run build:packages`；完整步骤见[源码构建指南](../../docs/手动安装与源码构建.md#方式二下载-github-源码并本地构建)。

## 使用说明

`cc-tunnel` 将 AUN 文字消息交给用户已经打开的 Claude Code 交互进程处理，并把同一进程已结束回合、写入会话转录的文字回复交回原 AUN 对话。插件通过 Claude Code 当前运行登记的本机 socket/命名管道投递，不启动 `claude -p`、不调用 Anthropic API，也不把本机读取历史当成 Claude 回复。该投递协议是 Claude Code 私有接口，须按平台和版本在真机验收。

安装后至少配置一个绝对路径项目白名单和一个 `allowedPeers` AUN AID 白名单。只有允许的 Peer 可通过关联到该插件的 AID 访问 Claude 会话。首条普通聊天消息在唯一活动会话中选择目标；插件将 Claude 原生 session ID 回存为该 AUN 对话的会话 ID，后续消息固定投递到同一会话。多个活动会话时拒绝猜测；可从 AUN 会话目录创建明确绑定的 Claude 原生话题。

在 ACP-APP 中刷新话题目录后，每条原生话题对应一个明确的 Claude 会话；选中后发送文字会续聊该会话。通过 App 的“新建话题”进入空话题并发送首条文字时，通道创建新的可见 Claude 交互终端，等待该终端登记本机通信入口后再投递文字。新话题与既有终端分开，切回旧话题仍使用原会话。单项目白名单默认作为新建目录，多项目必须用 `newSessionProject` 明确指定其中一个目录。

Windows 新建使用 `wt.exe`（Windows Terminal）的新标签，在 `cmd.exe /d /k` 中运行 npm 的 `claude.cmd`；Linux 新建使用 `x-terminal-emulator`。启动器须已安装并能在后台用户的桌面环境打开窗口。新窗口正常运行 `claude --session-id <UUID>`，不使用 `-p`、`--resume` 或模型 API，不自动确认登录、项目信任或工具权限。`terminalStartupTimeoutMs` 默认 60 秒；终端尚未就绪时会提示查看电脑窗口。开窗前已持久保存来源话题与新 UUID，即使超时、取消或插件重载，同话题重试也只检查原窗口，不会反复创建终端；原进程已退出则明确报错。

`claudeConfigDir` 留空时沿用后台进程的 `CLAUDE_CONFIG_DIR`，未设置时使用当前用户的 `~/.claude`。显式配置的路径必须与后台环境一致。活动会话必须是配置项目中的 `entrypoint=cli` 交互进程；每次投递前重新验证 PID 创建时间、项目路径、socket、会话 ID 和短期令牌。

普通 AUN 聊天与已绑定原生话题均支持文字、图片和普通文件。附件先由 AUN 下载并校验，再写入目标 Claude 项目下的受控临时目录；socket 投递、转录读取和进程复核始终使用同一个 Claude 原生 UUID，回合结束清理临时文件。插件仅在会话转录出现本次唯一请求标记，且后续助理记录含 `stop_reason=end_turn` 时回传。默认等待 10 分钟，轮询读取转录；超时、进程变化、分支变化或转录不完整时报告失败，不自动重发，也不改用其它模型。工具调用和思考内容不会回传。

插件另声明 `agent/task/recent`、`agent/task/read`、`agent/session/changes`、`agent/task/switch`、`agent/task/run`、`agent/session/status` 和 `agent/session/exit` 能力。会话历史能力由 AUN 插件提供给 Owner 话题目录和增量镜像；列举会话本身不外发历史正文。

最近目录合并活动终端与已保存会话，按可验证的最近活动时间倒序排列；同时间按会话 ID 排序，无时间的排在末尾，不用刷新时间冒充活动时间。每项带完整项目目录，AUN 话题标题显示目录名前缀，详情显示完整路径。目录支持分页，每个白名单项目最多扫描 2000 条；达到上限、目录不可读或会话身份有歧义时明确标记不完整。目录变化使旧分页游标失效，需要重新刷新。

Owner 在 Claude 会话对应的 AUN 话题中可使用：

```text
/cc status
/status
/cd
/hs 20
/history 20
/resume 20
/cc history 20
/exit
/exit force
/cc mirror on
/cc mirror status
/cc mirror off
```

`/hs`、`/history`、`/resume` 和 `/cc history` 均读取当前话题最近的可见文字，页内按时间正序，回复中的游标用于更早一页；此处 `/resume` 只读历史，不启动或恢复进程。会话历史变化会使旧游标失效。旧的宿主 `sessionHistory.readSession` 接口保留正向分页。

`/status` 与 `/cc status` 读取对应 Claude 进程的状态、PID、工作目录和版本；`/cd` 只查看目录。`/exit` 仅关闭精确匹配的空闲进程，保留会话历史；存在未完成通道请求或原生状态非空闲时须明确使用 `/exit force`。Windows 固定进程句柄并核对创建时间；Linux 需要 Python 3 及内核的 pidfd 支持，缺少时明确拒绝，macOS 暂不支持远程退出。不会按进程名关闭其他 Claude 或终端。

当前 Claude Peer socket 将输入标记为跳过原生斜线命令。虽然部分 Claude 版本提供原生 `/goal`，本通道不能据此执行该命令；`/goal`、`/compact`、插件/MCP 斜线命令和带参数的 `/cd` 会明确提示到对应原终端操作，不转成模型任务，也不宣称已设置目标。登录、信任和工具审批仍在原终端处理，不用 SDK 新进程冒充原终端交互。

镜像默认关闭。首次开启只同步最近 20 条可见源消息；更早内容用 `/cc history` 主动读取。开启后 AUN 插件每 2 秒检查一次已落盘历史，按源消息 UUID、文字块序号和分片序号去重，并强制加密发到同一话题。长文字会切片；镜像不承诺逐 token 更新。

发送回执未知、Claude 历史锚点变化、Owner 变化或 AUN 绑定代次变化都会停止镜像。`/cc mirror status` 可查看状态；确认后执行 `/cc mirror reset` 会将游标移至当前末尾并保持暂停，未确认及当前尚未同步的内容不会补发。核对后再执行 `/cc mirror on`。重建不能撤回已经进入 AUN 话题的历史消息。
