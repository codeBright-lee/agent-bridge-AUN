# cc-tunnel Linux `.239` 验证说明

日期：2026-11-19（北京时间）

> 时点说明：本文记录研究阶段的 Linux 合成验证。验证当时 `cc-tunnel` 插件尚未实现；后续实现状态见[设计文档](../superpowers/specs/2026-11-19-cc-tunnel-session-channel-design.md)和[实施计划](../superpowers/plans/2026-11-19-cc-tunnel-session-channel.md)。

## 结论

Claude Code 电脑会话通道并非 Windows 专属。Linux `.239` 上已验证 Claude Agent SDK 可读取合成会话记录，且 `cc-aun-bridge` 只读参考实现可以通过 Linux AF_UNIX socket 写出会话投递帧。这支持在 Linux 上实现相同的历史读取与通道传输机制。

本次没有运行 `cc-tunnel`（验证当时插件尚未实现），没有连接真实 Claude 终端、AUN 或 Android。测试证明底层平台机制可运行，不证明手机已能看到真实电脑会话，也不证明真实 Claude 终端会接受该私有投递协议。

## `.239` 环境

| 项目 | 实测值 |
| --- | --- |
| 主机 | `192.168.31.239`，主机名 `molianvm` |
| 系统 | Ubuntu Linux x86_64，内核 `6.8.0-149-generic` |
| Node.js | `v22.22.2` |
| Claude Code CLI | `2.1.318` |
| Claude Agent SDK | `@anthropic-ai/claude-agent-sdk@0.3.300`，从 EvolCore 只读参考依赖加载 |

`agent_bridge` 项目本身尚未依赖 Claude Agent SDK。因此本次 SDK 验证直接导入只读参考目录中的本机依赖，只为研究平台行为；正式插件不得依赖该跨仓库路径，须在本工程清单中声明、固定并随插件打包。

## 测试方法与结果

所有文件都位于当前 EvolCore 会话 `$TMPDIR/cc-tunnel-linux-test/attempt-3/` 下的隔离测试目录。测试设置独立 `HOME` 和 `CLAUDE_CONFIG_DIR`，只创建合成 JSONL、合成运行登记、随机会话 UUID、测试令牌及本地 Unix socket 服务端。

| 检查 | 结果 | 说明 |
| --- | --- | --- |
| SDK 列出项目会话 | 通过 | `listSessions` 在自定义配置根的合成项目中只找到该合成会话 |
| SDK 读取会话正文 | 通过 | 返回 `user` 与 `assistant` 角色，消息 UUID、文字与合成记录一致 |
| Linux 活进程发现 | 通过 | `discoverSessions()` 对一个存活的父进程 PID 使用 `kill(pid, 0)` 判定，并读出对应会话登记 |
| Linux 失效 PID 过滤 | 通过 | 合成的不存在 PID 被排除，未进入活动会话列表 |
| 参考代码 AF_UNIX 投递 | 通过 | 未修改的 `cc-aun-bridge/src/inject/deliver.ts` 连接本地 Unix socket，写出认证帧和用户消息帧 |
| 投递内容结构 | 通过 | 认证令牌、AUN 来源字段、显示名、Unicode 正文及 `<cross-session-message>` 外部消息包装均匹配预期 |

测试结果 JSON 保存在 `$TMPDIR/cc-tunnel-linux-test/attempt-3/linux-239-result.json`，生命周期随当前 EvolCore 会话结束。源代码与测试目录之外的真实用户会话没有读取或修改。

## 平台判断

电脑会话查看使用 Node.js 文件访问与 Claude Agent SDK 的本地会话 API。SDK 在 Linux `.239` 对合成 JSONL 的枚举和读取已通过；相同插件在 Windows 上运行时读取其本机 Claude 数据，架构不要求 Windows 专属服务。Android 端只接收 AUN 标准文字消息，目标主机是 Linux 或 Windows 不改变消息协议。Android 是否以预期样式显示尚未实测。

手机文字写入 Claude 会话使用本机进程间通信。参考实现按平台分支：Windows 使用命名管道，Unix 使用 AF_UNIX。`.239` 验证了 Unix 分支。两者都依赖 Claude 本机的运行会话登记和私有令牌/帧协议，因此操作系统可传输不等于 Claude 版本长期兼容；实际终端收件与后续回答必须按目标版本分别闭环测试。

## Codex 源码对照（非 `.239` 运行测试）

本机 `codex-cli 0.169.0` 与 GitHub `openai/codex` 的 `rust-v0.169.0` 源码版本对应。Git 克隆遇到 GitHub TLS/API 限制后，改用官方版本源码归档并解压到 `~/github-src/codex` 供只读检查；归档不含 `.git` 元数据。没有读取本机 Codex rollout、会话索引或数据库正文，也没有启动 Codex 推理或执行 `app-server` RPC。

源码显示默认数据根为 `~/.codex`，`CODEX_HOME` 可覆盖；持久线程正文按日期写在 `sessions/YYYY/MM/DD/rollout-*.jsonl`，归档目录为 `archived_sessions/`。线程状态另使用 `state_5.sqlite`，分页历史投影使用 `thread_history_1.sqlite`。app-server v2 有 `thread/list` 与 `thread/read` 历史接口，`thread/resume` 则负责恢复线程运行时。这个设计同样有“持久历史”和“当前运行实例”之分，适合将 Codex 通道建立在 app-server JSON-RPC 上进行后续验证。

源码检查不是 `.239` 的 Codex 实测：本轮没有用隔离 CODEX_HOME 生成合成线程，没有验证另一 app-server 进程能否观察用户终端尚未落盘的活动，也没有验证恢复后输入是否送达用户原终端。Codex 的通道能力和 Linux 可用性仍待专门的合成与真机测试，不能把本说明里的 Claude Linux 测试结果外推到 Codex。

## 限制与待验收项

- 本次 AF_UNIX 服务端是合成接收器，只确认发送端连接并写出预期字节；没有验证真实 Claude Code 终端处理消息。
- 没有调用模型，避免在没有必要时发起计费请求；因此没有验证电脑端回答产生和同步。
- 没有发起 AUN 消息，没有连接 Android 设备，也没有验证手机通知、历史加载和消息渲染。
- 没有运行 Windows 测试，不能据此作出 Windows 与 Linux 的完整比较或宣称 Windows 闭环通过。
- 参考实现的 `sessionsDir()` 固定使用当前用户的 `~/.claude/sessions`。SDK 读取自定义 `CLAUDE_CONFIG_DIR` 中的历史已经通过，但活动终端发现不会自动跟随该变量；自定义根下的双向通信需要先实现显式配置与路径验证。
- `cc-aun-bridge` 的运行登记、对端令牌和 socket 协议是 Claude 本地私有接口。CLI 或 Claude Code 更新后必须重新检查真实终端的登记格式与收件行为。
- 本次研究时本工程尚无 `cc-tunnel` 插件或 AUN 只读投影；本次是在 Linux 主机验证 SDK 和只读参考代码，不是本工程产品验收。

本工程后续已实现只读历史和 AUN 增量镜像，但尚未在 `.239` 完成真实 Claude、AUN 与 Android 闭环。若将 Linux 纳入真机验收，应在 `.239` 隔离测试用户与专用 Claude 项目中验证“会话记录落盘 → 插件读取 → AUN 镜像 → Android 同话题显示”；手机写入原终端仍属于独立的双向阶段，需另做真实终端收件验收。本次合成 socket 测试不能代替这些闭环。

## 关联设计

[Claude Code 电脑会话通道设计](../superpowers/specs/2026-11-19-cc-tunnel-session-channel-design.md)
