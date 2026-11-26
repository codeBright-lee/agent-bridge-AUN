# 2026-11-26 Codex、CC、AUN 发布记录

本次从 `main` 提交 `20d325ab6158a5ad56104043c30fda5229e2309e` 构建并发布三个包：

| 包 | 上一正式版本 | 新版本 | 包 SHA-256 |
| --- | --- | --- | --- |
| `agent-bridge-codex-tunnel` | 1.0.1 | 1.0.2 | `79fb393d6aa62e38026106635ce9165cb6488ebbb2aee897eb27a9c60dc595d6` |
| `agent-bridge-cc-tunnel` | 未发布 | 1.0.4 | `715a983e4a88b9f5b731c1b0a5033deba4271b45c4158014e51a3bec3ef22636` |
| `agent-bridge-aun` | 1.0.78 | 1.0.79 | `6c92fa6bbf03614e995e3b1e9ffd51a477db47df2d255bb96e71e82f17280fd6` |

## 验证

- 本地完整测试：2588 项，2562 通过，26 项 Windows 条件测试跳过，0 失败。
- AUN 专项测试：778 项，778 通过，0 失败。
- `.246`：真实 AUN 加密往返、Codex 新话题和 Goal 正文聚合通过；CC 真实图片与文本附件、双话题隔离、历史、重载续聊和临时文件清理通过。结果均为 `ok=true`。
- `.239`：通过标准插件升级接口从 registry 安装三个包；三个插件 `ready`，daemon PID、AUN 绑定和已有 Codex 进程保持不变。
- registry：三个版本均可读取；完整性、包文件和隔离安装加载复测通过。

## 追溯标签

- `agent-bridge-codex-tunnel@1.0.2`
- `agent-bridge-cc-tunnel@1.0.4`
- `agent-bridge-aun@1.0.79`

根 `mu-agent-daemon@1.0.102` 本轮未发布：根版本变更仍未提交；总包新增的飞书桌面插件仍受[后台输入验收失败](../verification/2026-11-25-feishu-desktop-background.md)阻断，且本轮没有完成 daemon 升级、重启、健康与回滚验收。`agent-bridge-feishu-desktop@0.1.3` 同样保留未发布状态。其余插件本地版本与 npm 一致。

Codex 和 AUN 的正式包与 `.246` 已测测试包逐文件核对，仅清单和编译入口的版本字面量不同；CC 真机验收使用本次实际发布的同一 tarball。完整性、发布时间和主机状态详见[结构化发布记录](2026-11-26-codex-cc-aun.json)，真机原始结果见[Codex](../verification/2026-11-26-codex-aggregate-246.json)及[CC](../verification/2026-11-26-cc-attachments-246.json)。

CC 取消或超时只结束调用者等待，原会话继续完成检测，避免过早删除附件。回合结束后清理文件；插件重载、进程身份变化或投递结果未知时保留文件，尚未实现这些异常场景的跨重载自动清理。

没有升级 `.141`、`.225` 或 daemon；Android/Windows ACP-APP 人工界面留给用户验收。
