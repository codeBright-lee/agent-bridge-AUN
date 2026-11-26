# Claude Tunnel 会话能力对齐真机验收

日期：2026-11-24（北京时间）

源码提交：`960129babf6fb92db99e31e6eadb7333bcd53947`

测试主机：`.246`（`DESKTOP-HANKUMD`），通过显式恢复密钥连接。候选包在独立目录 `C:\Users\molian\cc-parity-release-960129b` 安装，未替换在线 `cc-tunnel`（`1.0.3`）或 `aun`（`1.0.78`）。

候选物：

- `agent-bridge-cc-tunnel@1.0.4-test.20261124.2`，SHA-256：`fd579a3dae0c7a7e321345ae82a0c890b5fd7ed6860e25362819d104f8a2f9fe`
- `agent-bridge-aun@1.0.79-test.20261124.1`，SHA-256：`26887380f18f1194d9eb966663e171f04d04138e05a36715bf2f0477c4f9bde9`

真实闭环使用 AUN SDK、Owner 加密消息和隔离 `ChannelSessions`，未使用模拟消息或模型替代。验收结果 `ok=true`，报告见同名 JSON：

- 两个新话题分别创建不同 Claude UUID/PID；甲乙甲续聊保持口令和原生进程隔离。
- 目录刷新不重复，返回完整 `cwd`，按可信时间排序；历史 `/hs` 最新页和更早游标通过。
- `/status` 不进入模型；`/goal`、`/compact`、`/model`、`/permissions`、`/plan`、`/clear`、带参数 `/cd` 和未知原生命令明确提示 Peer socket 限制。
- 重载候选 AUN/Claude 后，原 UUID/PID 仍可续聊。
- `/exit` 只关闭本轮两个精确会话；清理回执全部成功。原有 Claude PID `18452`、会话 `8f399a29-0416-4f27-91f0-7f5812b6093c` 全程保留。

原生命令边界：本机 Claude 虽提供原生 `/goal`，当前 `messagingSocketPath` Peer socket 会跳过 slash command；通道不伪造 SDK 新进程，也不声称已透传 `/goal`。手机 UI 未实测，`phoneUiVerified=false`。

本轮未发布 npm，未升级正式在线插件；测试临时计划任务已注销。
