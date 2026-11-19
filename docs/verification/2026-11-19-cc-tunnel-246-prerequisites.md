# cc-tunnel `.246` 真机验收前置核对

日期：2026-11-19（北京时间）
工作分支：`feature/cc-tunnel-session-channel`

## 核对结果

使用仓库 `AGENTS.md` 指定的 `.246` SSH 目标和密钥只执行只读探测，主机名为 `DESKTOP-HANKUMD`。

| 项目 | 结果 |
| --- | --- |
| 系统 | Windows 10 Enterprise LTSC 2024，24H2，build 26100 |
| PowerShell | `5.1.26100.9818` |
| Node.js | `v24.22.1`，位于 `C:\Program Files\nodejs\node.exe` |
| Claude Code | `2.1.319`，命令位于当前用户 npm bin 目录 |
| Agent Bridge | `GET /api/health` 返回 `status=ok`、15 个插件 |
| AUN | 插件健康状态 `ready`，`connected=true`；当前健康信息含 9 个 AUN 身份 |
| 测试 AID | 运行时身份中没有已绑定 `cc-tunnel` 的专用测试 AID；现有 `bridge246-verify-1116-v2.agentid.cn` 绑定到 `manager` |
| ACP-APP Android | 未提供可确认在线的 Android 测试端点或测试账号 |
| Claude 测试项目 | 未提供明确获准的项目路径 |

## 结论

主机具备兼容的 Node.js 与 Claude Code，Agent Bridge 和 AUN 当前在线。测试 AID、Android 测试端点和获准项目路径尚未具备，因此本轮停止在前置核对，没有向 `.246` 安装插件、修改 AUN 绑定或配置，也没有发送测试消息；不以合成测试替代真实端到端验收。本轮未发布 npm。

继续真实验收需要一个可绑定 `cc-tunnel` 的专用 AUN 测试 AID、明确允许读取的 Claude 项目路径，以及可登录或可确认在线的 ACP-APP Android 测试端点。
