# .141 桌面插件升级恢复记录

主机：`m2lih@100.98.44.120`（原 .141）；源码：main 的 `8b68df8`。本轮没有修改 daemon、AUN 绑定、会话目录或自动更新策略。

## 升级失败原因

- 千问、WorkBuddy、ZCode 的 CDP 端口实际返回 HTTP 200，但 Windows 的 `Get-NetTCPConnection -State Listen` 无法提供对应监听者。旧版将重复进程清理失败当成激活失败，导致自动更新回滚。可信提供者、自动更新开关均已开启；未发现较高测试版本遮盖。
- 豆包配置指向 `Doubao_update/launcher/Doubao.exe`。旧发现逻辑优先选择更新临时目录；Windows 返回 `14001`（并行配置无效）。已安装的 `app/Doubao.exe` 可以运行。

## 修复范围

共享模块在端口归属不明时跳过清理，保留全部桌面实例并继续已成功的 CDP 连接；只有确认归属才清理重复实例。豆包程序查找优先选择已安装的版本目录或 app，兼容旧配置自动恢复，不删除登录目录。

| 插件 | .141 原运行版 | 原 npm 正式版 | 本次候选/正式版 |
| --- | --- | --- | --- |
| 千问 | 1.0.28 | 1.0.30 | 1.0.31 |
| WorkBuddy | 1.1.36 | 1.1.40 | 1.1.41 |
| ZCode | 1.0.8 | 1.0.12 | 1.0.13 |
| 豆包 | 1.0.34，failed | 1.0.38 | 1.0.39 |

版本选择时已对照 npm、main 和 .141/.246；四个新版本均高于原有版本。本轮只构建提交内容，未包含主工作区其他未提交改动。

## 验证证据

- 专项 84 项，82 通过、2 项 Windows 测试在 Linux 跳过。
- 完整 `npm test`：1,227 项，1,222 通过、5 跳过、0 失败。包含全包构建。
- 四个包的发布预检、`npm pack --dry-run`、实际打包、隔离安装和编译入口/清单/schema 加载通过；`git diff --check` 通过。
- Windows 真机另行执行豆包路径回归与“端口查询失败/空结果/PID 0/未知 PID 不结束进程”安全回归，2 项通过、0 跳过。其余 Windows 安装器及进程树清理测试本轮未运行，避免操作实际安装环境。
- .141 使用既有插件升级 API 加载候选，四个 CDP 端口均返回 HTTP 200；千问 PID 36888、WorkBuddy PID 29444、ZCode PID 24912 及其启动时间均未改变。
- 使用真实 Peer `devproj.agentid.cn`，四个正式绑定 AID 全部完成双轮加密往返和代码记忆验证。没有调用 ec CLI。
- 首次 ZCode 界面未选择模型、发送按钮禁用，插件拒绝提交，豆包因 `ENVIRONMENT_INVALID` 返回本地电脑环境未就绪。没有将首次失败记为通过。ZCode 清理本轮测试草稿，客户端恢复到已选择模型的状态后再次验证成功；豆包进入桌面的工作模式并等待其本地环境初始化到 READY（100%），再次往返成功，未重启桌面或改为普通聊天规避本地电脑功能。
- .246 的 ZCode、豆包同包候选升级和双轮往返亦通过。

原始证据：

- [首次验收，保留失败记录](../verification/2026-11-04-141-upgrade-peer.json)
- [ZCode 再次验收](../verification/2026-11-04-141-zcode-retry-peer.json)
- [豆包本地环境恢复后验收](../verification/2026-11-04-141-doubao-retry-peer.json)
- [.246 验收](../verification/2026-11-04-246-recovery-peer.json)

## 正式发布与最终状态

四个包均已正式发布。官方完整元数据、tarball SHA-512 与候选一致；本机隔离安装正式 tarball、加载运行时清单和 schema 均通过，已创建对应 main 包级附注标签。

| 包 | 正式版 | 正式发布时间（UTC） |
| --- | --- | --- |
| agent-bridge-qwenwork | 1.0.31 | 2026-11-04T02:38:22.503Z |
| agent-bridge-workbuddy | 1.1.41 | 2026-11-04T02:40:36.441Z |
| agent-bridge-zcode | 1.0.13 | 2026-11-04T02:39:46.532Z |
| agent-bridge-doubao | 1.0.39 | 2026-11-04T02:41:10.104Z |

- .141 四包已从官方 tarball 重新安装，通过现有升级 API 加载；安装来源均为 `https://registry.npmjs.org/`，295 个发布文件逐个 SHA-256 一致，未保留本地测试 tgz 作为运行包来源。
- .141 再次调用现有插件下载 API，四个精确版本均能从 npm 按包名下载，全部 HTTP 200。发布处理刚结束时短暂出现 ETARGET，索引同步后已恢复；未重复发布同一版本、未修改 npm registry 设置。
- .141 12 个已安装插件均为 npm latest 且 ready；daemon 为 1.0.79、latest；更新策略仍为 auto-install，所有插件可信且开启自动更新。原有千问、WorkBuddy、ZCode 根进程和启动时间保持不变。
- 正式包加载后四个 Agent 再次完成两轮加密 AUN 回复，第二轮正确记住第一轮代码。豆包保持本地电脑模式。
- .246 的 ZCode、豆包已替换为同散列正式 registry 包，避免遗留候选包来源。本轮未操作 .225。

完整记录：

- [正式包版本、散列及发布标签](../verification/2026-11-04-141-recovery-registry.json)
- [.141 最终版本、来源和运行文件核对](../verification/2026-11-04-141-recovery-inventory.json)
- [.141 按包名正式下载验证](../verification/2026-11-04-141-formal-download.json)
- [.141 正式包双轮对话验收](../verification/2026-11-04-141-formal-peer.json)
- [.246 正式包核对](../verification/2026-11-04-246-recovery-formal-inventory.json)

本轮没有逐一测试其它八个插件的业务功能，仅核对其运行状态、自动更新设置和当前版本。桌面客户端后续自身升级可能改变接口或本地执行环境，需要重新进行相应真机验收。
