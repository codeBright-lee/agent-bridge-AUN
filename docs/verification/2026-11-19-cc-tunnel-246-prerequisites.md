# cc-tunnel `.246` 真机验收前置核对

日期：2026-11-19（北京时间；后续验证记录见文末）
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

## 2026-11-19 前置核对结论

主机具备兼容的 Node.js 与 Claude Code，Agent Bridge 和 AUN 当前在线。测试 AID、Android 测试端点和获准项目路径尚未具备，因此本轮停止在前置核对，没有向 `.246` 安装插件、修改 AUN 绑定或配置，也没有发送测试消息；不以合成测试替代真实端到端验收。本轮未发布 npm。

继续真实验收需要一个可绑定 `cc-tunnel` 的专用 AUN 测试 AID、明确允许读取的 Claude 项目路径，以及可登录或可确认在线的 ACP-APP Android 测试端点。

## 2026-11-20 本地候选安装与只读调用

用户询问插件是否已实现、后台为何看不到新版本，以及是否必须先发布 npm。通过 `.246` 后台本地插件安装接口装入本分支已提交的 `agent-bridge-cc-tunnel@1.0.0` 候选包，无需先发布 npm。后台插件列表确认版本 `1.0.0` 和安装路径：

`C:\Users\molian\AppData\Roaming\npm\node_modules\mu-agent-daemon\plugins\cc-tunnel\1.0.0`

为避免读取真实 Claude 历史，临时建立空目录 `C:\Users\molian\AppData\Local\Temp\cc-tunnel-empty-project-fece17d`，仅将该目录配置为项目白名单并启动插件。后台健康返回 `ready`、`writable=false`。随后从已安装包直接调用 `agent/task/recent`，结果为 `sessions=[]`、`complete=true`、`missingReasons=[]`。这验证了已安装包可加载 Claude Agent SDK，且只读会话列表能力可运行；并未读取用户真实会话，也不是经 AUN 投递或 ACP-APP Android 展示的端到端测试。

验证结束后停止插件，删除本轮生成的 `cc-tunnel` 配置文件和空项目目录。插件包仍安装，后台列表保留 `version=1.0.0`，当前状态为 `disabled`；后台可见版本不以 npm 发布为前提。AUN 状态为 `ready` 且 `connected=true`，配置文件 SHA-256 与变更前相同：`2729E8DB1B25259DFC9AC03664383CE08153B58D7ED6007ABC1195EBF0F1AD9C`；现有 9 个 AUN 身份的绑定映射未变，`bridge246.agentid.cn` 仍绑定 `manager`。未发布 npm，未改动现有 AUN 绑定。

要验证电脑真实会话并在手机话题查看，仍需提供专用测试 AID、获准读取的项目绝对路径和 Android 测试端点；在这些条件具备前，不启用真实历史读取或外发镜像。
