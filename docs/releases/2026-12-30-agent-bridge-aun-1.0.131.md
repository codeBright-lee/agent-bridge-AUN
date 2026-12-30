# 后台 1.0.131 与 WorkBuddy 单文本安装验收

## 发布来源

- npm 包 `agent-bridge-aun`，上一正式版本 `1.0.130`，本版 `1.0.131`，通道 `latest`。
- 构建源码为 `main` 的 `d166bdb408ed0f928463b2c7de1024e26a6624a6`（重试安装期间中断的本机只读请求）。附注标签 `agent-bridge-aun@1.0.131` 指向该提交，已推送到 Codeup 和 GitHub。
- 官方归档有 161 个文件。相较 `1.0.130` 的实际 npm 归档，新增 1 个、修改 12 个。归档 SHA-256 为 `50075944a79e20fa2c6f1ee79ce5bf64428011b5ccdd9d71e78d29a04601df08`，npm integrity 为 `sha512-r7F4M/8xmjt1VhQIRvs9fqCugoZWCbfJ2a+3i1LQdGCHRC7BSiwafDxoc+J7q1+sB4V/woPiMimJkLrosXMciw==`。
- 本次发布后台包。源码随主线包含 WorkBuddy 与豆包共享桌面恢复的兼容改动，未同步发布这两个独立插件。

## 修复和验证

- `1.0.128` 的安装来源清单出现 `sourceCommit: "unknown"`，由 `1.0.130` 修复。随后 `.193` 的 WorkBuddy 两次通过 `1.0.130` 预检，但在启动新后台并访问本机 `/api/plugins` 时连接中断，两次均回滚到 `1.0.129`。
- `1.0.131` 为安装期间瞬时中断的本机 GET 请求加入最多三次退避重试。回归测试验证 GET 断开后恢复，以及 POST 断开时仍只发送一次。
- 完整 `npm test` 共 4,256 项，4,204 通过、0 失败、52 跳过。定向复测 3 项通过。包构建、发布预检、归档清单比对、隔离实际安装和 CLI 加载通过。
- `.246` 隔离真机验证了 `1.0.128 → 1.0.131`、健康失败回滚、再次升级、重启、数据保留，以及 WorkBuddy 与豆包的 CDP 端口归属和同页重连。验收前后该机的正式后台均为离线。
- npm 元数据先于默认归档下载地址更新。等 `.193` 能从该地址正常取包后，才开始 WorkBuddy 测试。正式归档与 `.246` 验收候选逐字节一致，隔离安装后的 161 个包文件也与 npm 归档一致。

## `.193` 的 WorkBuddy 安装

实际主机为 `DESKTOP-56VQH0B`。原始 [安装 Skill](../../skills/agent-bridge-install/SKILL.md) 全文原样发送到 WorkBuddy 新任务。交付文本及 npm 包内 Skill 的 SHA-256 均为 `5c294ba3fea33fd096f51d900043c68f8cf8076df0451f8c58ce52bf952583ce`。WorkBuddy 通过 Skill 中的 `npm exec …@latest` 命令执行预检和正式安装；SSH 用于读取独立任务回执与核验后台状态。

- WorkBuddy 会话 `27271b9e-73e2-4d0e-9eb4-2271d0186796`。`aba install --preview`、`aba install`、`aba address --json`、`aba status` 均报告退出 `0`。独立任务 `AgentBridge-Install-e407f53a-c3ed-48b3-a2ee-356cee7d6e18` 的 `result.json` 为 `{"code":0}`，安装结果为 `completed:true`、`failures:[]`。
- 原后台 `1.0.129` 已原地升级到 `1.0.131`。安装后实际地址为 `127.0.0.1:26107`，验收时 PID 为 `10080`，健康状态 `ok`，6 个插件全部 `ready`。后台的 161 个包文件均与官方归档的文件摘要一致。
- Owner、Bridge AID、原 4 项绑定及绑定时间一致。WorkBuddy、豆包、DSH 的原关联均已恢复，安装沿用既有消息测试回执。WorkBuddy 的真实 CDP 端口为 `58693`，以安装日志为准。
- 运行日志和 `result.json` 位于 `%LOCALAPPDATA%\agent-bridge-aun\install-runs\AgentBridge-Install-e407f53a-c3ed-48b3-a2ee-356cee7d6e18\`。维护日志为 `%LOCALAPPDATA%\agent-bridge-aun\maintenance.log`。

本轮 `.193` 验收覆盖原地安装及核验。未测试该版本的卸载重装或无 Node.js 的新机器。
