# 2026-11-04 插件补发记录

基线：`ed3c629`；范围：北京时间 2026-11-03 已合入主线的插件改动。比较方式：下载 npm 最新 tarball 并核对 SHA-512，再比较主线编译后的实际发布文件。

## 包对照

| 包 | npm 原版本 | main 原版本 | 本轮发布版本 | 状态 |
| --- | --- | --- | --- | --- |
| `agent-bridge-abweb` | 1.0.15 | 1.0.15 | 1.0.16 | 已发布并完成 registry 安装复测 |
| `agent-bridge-aun` | 1.0.41 | 1.0.43 | 1.0.44 | 已发布并完成 registry 安装复测 |
| `agent-bridge-chatgpt` | 1.0.13 | 1.0.14 | — | 暂缓：.246 未运行 ChatGPT，CDP 不可达 |
| `agent-bridge-claude-cli` | 1.0.3 | 1.0.3 | — | 只有 README 差异，不重发 |
| `agent-bridge-codex-cli` | 1.0.3 | 1.0.3 | — | 没有发布文件差异，不重发 |
| `agent-bridge-doubao` | 1.0.38 | 1.0.38 | — | 1.0.38 已发布；补齐共享启动模块源码后核对一致 |
| `agent-bridge-dsh` | 1.0.15 | 1.0.16 | 1.0.19 | 已发布并完成 registry 安装复测 |
| `agent-bridge-dsh-chrome` | 1.0.0 | 1.0.1 | — | 暂缓：.246 的 CDP 9232 不可达，不能完成真机闭环 |
| `agent-bridge-feishu` | 1.0.8 | 1.0.8 | — | 没有发布文件差异，不重发 |
| `agent-bridge-pa` | 1.0.7 | 1.0.7 | 1.0.8 | 已发布并完成 registry 安装复测 |
| `agent-bridge-qwenwork` | 1.0.28 | 1.0.29 | 1.0.30 | 已发布并完成 registry 安装复测 |
| `agent-bridge-workbuddy` | 1.1.36 | 1.1.39 | 1.1.40 | 已发布并完成 registry 安装复测 |
| `agent-bridge-zcode` | 1.0.8 | 1.0.9 | 1.0.12 | 已发布；升级保留桌面进程和真实对话验收通过 |

## 版本依据

- 已读取 `.225`、`.141`（`100.98.44.120`）、`.246` 的实际插件版本。
- `.246` 的 AUN 为 1.0.43、WorkBuddy 为 1.1.38、DSH 为 1.0.17；候选版本均高于这些版本以及主线和 npm 版本。
- 本次不发布 daemon；主工作区现有未提交的 daemon 锁和 AUN 任务状态通知改动不进入发布快照。

## 验收与发布结果

本轮正式发布 7 个独立插件，均已核对官方 tarball SHA-512 并在隔离目录安装、加载 registry 正式包；包版本、运行时清单、入口和配置 schema 一致。未通过必需真机验收的 ChatGPT、DSH Chrome 没有发布。

6 个包的构建源码为 `1bd75b84a7443c469b66d344dacb174a4c35c234`，ZCode 为 `d2ad59ccae79c5686d56a099d5e979f42d5122dc`，均为 `main` 提交。对应附注标签均已推送。

## 标签规则

每个包 registry 复核成功后，在实际构建源码的 main 提交创建附注标签 `<npm包名>@<版本>`，附注包含 SHA-512 和此记录路径。只给成功发布的包打标签，标签不可移动。

## 已完成验证

- 首次候选包完整测试：1224 项，1220 通过、4 项 Windows 专项因 Linux 环境跳过、0 失败；专项 436 项，435 通过、1 项 Windows 专项跳过。
- ZCode 保留桌面进程修复后完整测试：1225 项，1221 通过、4 项 Windows 专项跳过、0 失败。候选版 `1.0.11` 只用于验证升级链路，正式候选使用更高版本 `1.0.12`。
- 所有包预检通过；7 个本轮发布包已实际打包、隔离安装和加载，`.246` 运行文件散列与候选包一致。
- 真实 Peer `devproj.agentid.cn` 对 WorkBuddy `209530905.agentid.cn`、千问 `qw246.agentid.cn`、ZCode `zcode246.agentid.cn`、DSH `dshfor246.agentid.cn`、个人助理 `pa246.agentid.cn` 均完成两轮加密往返，第二轮正确延续首轮的验收代码。
- 个人助理经真实 AUN 执行技能分享，确认正文与引用导出、未导出私有元数据；经助理调用 WorkBuddy 收到正确代码。临时 `skills.shareDir` 配置已恢复。验收技能仅写入 devproj 专用目录，验证后已清理；分享产物保留在远端验收目录。
- AUN 候选代码除版本号外与昨日已验收的 `1.0.43` 相同。本轮已取得 Owner 指令格式错误的加密回执；WorkBuddy 升级后旧 Owner 证明失效，新的受保护 Ability 调用尚未由 Owner 再次确认，未将该项记为本轮成功。
- 第一次从旧 ZCode 切换候选时，旧实现结束其自有桌面进程；已在本机修复 `preserveDesktop` 处理并补回归。修复版升至最终 `1.0.12` 时，升级前的 6 个 ZCode 进程均保留，最终版再次完成两轮真实 AUN 对话。没有手动结束桌面 Agent 或重启 daemon。

Windows 跳过项：重复桌面进程清理、安装向导自定义路径检测、安装向导旧后台隔离和卸载后台停止。本轮不运行可能影响主机安装入口的 Windows 向导或卸载测试。

## npm 发布记录

时间为 UTC；北京时间加 8 小时。完整 SHA-512、源码提交及官方包安装复测结果见 [registry 记录](../verification/2026-11-04-plugin-release-registry.json)。

| 标签 | 正式发布时间（UTC） | 源码提交 |
| --- | --- | --- |
| `agent-bridge-abweb@1.0.16` | 2026-11-04T01:04:31.500Z | `1bd75b8` |
| `agent-bridge-aun@1.0.44` | 2026-11-04T01:10:01.613Z | `1bd75b8` |
| `agent-bridge-pa@1.0.8` | 2026-11-04T01:11:52.601Z | `1bd75b8` |
| `agent-bridge-qwenwork@1.0.30` | 2026-11-04T01:13:17.673Z | `1bd75b8` |
| `agent-bridge-workbuddy@1.1.40` | 2026-11-04T01:14:22.979Z | `1bd75b8` |
| `agent-bridge-dsh@1.0.19` | 2026-11-04T01:16:39.675Z | `1bd75b8` |
| `agent-bridge-zcode@1.0.12` | 2026-11-04T01:18:32.349Z | `d2ad59c` |

- npm 本轮多次返回 HTTP 202，上传成功后还需等待后台处理。仅在正式元数据与 tarball 可读取、散列一致且隔离安装成功后记为发布成功；没有重复上传相同版本。
- 按版本号安装曾受 npm 聚合元数据传播延迟影响，随后使用经校验的官方 registry tarball URL 完成正式包安装复测。
- 豆包 `1.0.38` 的主线构建 SHA-512 与已发布包完全相同，不重复发布；已补记 `agent-bridge-doubao@1.0.38` 附注标签并推送。

## 发布后五分钟主机检查

最后一个包发布于 `2026-11-04T01:18:32.349Z`，本次取样在 `01:23:46–01:23:51 UTC`，已超过 5 分钟。`.225`、`.141`（`100.98.44.120`）仅通过 SSH 读取本机管理接口和已安装文件，没有手动安装、触发检查、重载、重启 daemon 或操作桌面进程。升级日志中的启停行为由其现有自动升级流程触发。

| 插件 | 正式版本 | .246 实际版本 | .225 实际版本 | .141 实际版本 |
| --- | --- | --- | --- | --- |
| `agent-bridge-abweb` | 1.0.16 | 1.0.16，已核对散列 | 1.0.16，已核对散列 | 1.0.16，已核对散列 |
| `agent-bridge-aun` | 1.0.44 | 1.0.44，已核对散列 | 1.0.44，已核对散列 | 1.0.44，已核对散列 |
| `agent-bridge-pa` | 1.0.8 | 1.0.8，已核对散列 | 1.0.8，已核对散列 | 1.0.8，已核对散列 |
| `agent-bridge-qwenwork` | 1.0.30 | 1.0.30，已核对散列 | 1.0.30，已核对散列 | 1.0.28，未升级成功 |
| `agent-bridge-workbuddy` | 1.1.40 | 1.1.40，已核对散列 | 1.1.40，已核对散列 | 1.1.36，未升级成功 |
| `agent-bridge-dsh` | 1.0.19 | 1.0.19，已核对散列 | 1.0.19，已核对散列 | 1.0.19，已核对散列 |
| `agent-bridge-zcode` | 1.0.12 | 1.0.12，已核对散列 | 1.0.8，未升级成功 | 1.0.8，未升级成功 |

- `.246`：7 个最终发布包均为 `ready`，实际文件 SHA-256 与正式 tarball 对应文件全部一致；本轮真实 AUN 通信证据见下方。
- `.225`：6 个包自动升级成功，版本和文件散列一致；ZCode 已自动下载 `1.0.12`，但新版本激活报“未找到 ZCode.exe”，自动回滚至 `1.0.8`。没有手动修复该机。
- `.141`：ABWeb、AUN、个人助理和 DSH 共 4 个包自动升级成功，版本和文件散列一致；千问、WorkBuddy、ZCode 均已检测并下载新版，激活阶段失败后回滚，保留旧版本。
  - 千问：首次失败为 CDP `9228` 拒绝连接；随后在 `Get-NetTCPConnection` 查询 `9228` 监听者时无匹配并报错。
  - WorkBuddy：`Get-NetTCPConnection` 查询 CDP `9229` 监听者时无匹配并报错。
  - ZCode：`Get-NetTCPConnection` 查询 CDP `9231` 监听者时无匹配并报错。
  - 另有已在上一轮发布的豆包 `1.0.38` 升级回滚，错误 `spawn UNKNOWN`；本轮未重发豆包，也未手动处理该机。
- 旧版本清单中的 `ready` 只表示生命周期状态；上述回滚日志已经证明新版本未激活成功，不能据此认定桌面通信正常。`.225`、`.141` 本轮没有额外发送聊天验收消息。

完整的只读取样、每个包的更新状态及日志见 [主机版本和文件核对](../verification/2026-11-04-plugin-release-hosts.json)、[自动升级日志](../verification/2026-11-04-plugin-release-upgrade-logs.json)。日志只取最近 100 条后筛选升级事件，省略了错误字段中的 PowerShell 编码脚本，保留真实错误内容。

## 证据

- [latest、npm view 与 main 标签复核](../verification/2026-11-04-plugin-release-latest.json)
- [正式发布与 registry 安装复测](../verification/2026-11-04-plugin-release-registry.json)
- [正式包逐文件 SHA-256](../verification/2026-11-04-plugin-release-files-sha256.json)
- [npm tarball 与主线逐文件比较](../verification/2026-11-04-plugin-package-comparison.json)
- [五个真实 AID 的两轮往返](../verification/2026-11-04-plugin-release-peer-real.json)
- [个人助理技能分享及调用 WorkBuddy](../verification/2026-11-04-pa-share-and-call-real.json)
- [ZCode 最终版两轮往返](../verification/2026-11-04-zcode-final-peer-real.json)
- [.246 最终文件散列及 ZCode 升级进程证据](../verification/2026-11-04-plugin-release-246.json)
- [本轮 Owner 回执与未完成的确认边界](../verification/2026-11-04-aun-ability-candidate-real.json)
