# 合入代码审查与 .225 插件版本核验

日期：2026-12-23，北京时间。本轮审查刚合入的巡检历史功能，复核正式 npm 标签，并确认 `.225` 的已安装插件均为 npm 最新正式版。没有修改产品源码、第三方客户端 JS、身份、绑定或会话，没有重新发布已有版本。

## 审查范围与合入结果

审查主线 `ea11842b` 的巡检历史功能，以及后续 `d8b914e8`、`8488da68` 的只读真机验收入口；读取维护 CLI 校验与分流、报告读写、桌面刷新调用链和对应测试。按单用户桌面、每天一批巡检的既有使用规模评估。

原分支 `t3/e6d01d3d` 的功能提交 `987031cb` 与 `main` 的 `ea11842b`，稳定 patch-id 均为 `0374ffd5bd778c1482e54d9a8ee633bef0358869`。功能补丁没有漏合或冲突改写；原分支其他尚未合入的改动不属于本次功能补丁。

发现两项问题：

1. **P2：巡检结束后，历史摘要可能一直停留在“等待”。** 定位：`desktop/AgentBridge.Desktop/MainWindow.Service.cs:77`。历史只随 `LoadServiceSettingsAsync` 刷新；现有定时器先执行 `inspection-tick`，将 `inspectionRunning` 更新为 false，随后在网络空闲等通常条件下跳过整个设置刷新。临时 Avalonia Headless 程序直接调用实际 `MainWindow`，从“等待1”切换为已完成，再推进三个定时周期：只调用三次 `inspection-tick`，最新状态已结束，历史仍显示“通过0、等待1”。最小建议是在运行转为结束时补刷当前历史页，保留页码。否则最近结果和历史摘要会不一致，必须手动刷新或切页。
2. **P2：只读真机验收入口不能恢复非文本剪贴板。** 定位：`desktop/AgentBridge.Desktop.Tests/DesktopInspectionLiveTests.cs:102`。入口只保存 `TryGetTextAsync()`，原内容为截图或文件时得到 null；“复制全部”覆盖内容后，finally 因非空判断跳过恢复。应保存并恢复原有全部数据格式；无法恢复时在覆盖前跳过复制实测并记录。此项由源码调用链确认，没有在用户真实剪贴板上执行破坏性复现，不属于正式桌面“复制全部”的产品行为。

建议：巡检历史功能正式发布前先修复问题1；再次在人使用的桌面执行该真机入口前修复问题2。本轮只交付审查结果，没有将问题描述为已修复。

## 本轮验证

- TypeScript 编译通过。
- 巡检与桌面维护专项：37 项通过，0 失败、0 跳过。
- 桌面 UI：204 项通过。
- 桌面 CLI、路径与单实例通信：26 项通过。
- 额外的历史刷新复现程序确认问题1；既有测试未覆盖该结束状态转换。
- `git diff --check` 通过。

本轮未重新运行完整 `npm test`，因为没有产品代码改动或新发布物。此前准确已提交源码的完整测试，以及工作区原有两项未合入测试失败，已在 `2026-12-23-inspection-history-main-193.md` 记录；本轮未删除或改写这些测试。临时复现程序和原始日志保存在同名 JSON 的证据目录。

## .225 实际安装与加载状态

主机：`molian@192.168.31.225` / `DESKTOP-807RE41`。按专用密钥及 `IdentitiesOnly` 连接，从实际 `paths.json` 和 `daemon-address.json` 定位后台；PID `28596` 的 Node 与 CLI 路径均匹配当前安装。后台 `/api/health` 为 `status=ok`、7 个插件。

| 组件 | npm 包 | 实际版本 / npm latest | 加载状态 |
| --- | --- | --- | --- |
| 后台 | `agent-bridge-aun` | `1.0.117` | 运行中 |
| Web 管理 | `agent-bridge-abweb` | `1.0.33` | ready |
| AUN 通道 | `agent-bridge-auncore` | `1.0.102` | ready |
| 桌面管理员 | `agent-bridge-manager` | `1.0.8` | ready |
| DSH | `agent-bridge-dsh` | `1.0.53` | ready |
| 豆包 | `agent-bridge-doubao` | `1.0.65` | ready |
| 千问 | `agent-bridge-qwenwork` | `1.0.51` | ready |
| WorkBuddy | `agent-bridge-workbuddy` | `1.1.55` | ready |

重新从 npm registry 读取上述八包的 latest 并下载真实 tarball，校验 SHA-512 完整性，再把包内非依赖文件的 SHA-256 与实际安装路径逐项对比：304 个文件全部一致。后台 `build-source.json` 为 `9b2ff18f179438e0750cacde065f84bff5a22cbe`，`dirty=false`。插件 API 返回的实际加载版本与包版本一致。

核验开始时已经是最新版，本轮无需重复安装或重启。未安装 ZCode，未为“更新全部”额外安装插件。

**健康限制：** 插件加载 ready 不等于桌面通信正常。逐插件健康查询中，豆包、WorkBuddy、AUN 和 Web 为 ready；DSH 为 degraded（`fetch failed`，CDP 端口9226未连接），千问为 degraded（当前离线，按需连接或启动）；管理员未配置模型。本轮没有在 `.225` 发送任务或验收 CDP 自动恢复，不能据此声称 DSH/千问已通信成功，也没有在无消息需要时重启用户客户端。未比对 node_modules 依赖文件。

## 正式发布标签复核

以下六个附注标签均已在远端 `origin` 核实，指向 `main` 上实际构建源码：

| 标签 | 准确构建源码 |
| --- | --- |
| `agent-bridge-aun@1.0.117` | `9b2ff18f179438e0750cacde065f84bff5a22cbe` |
| `agent-bridge-dsh@1.0.53` | `9b2ff18f179438e0750cacde065f84bff5a22cbe` |
| `agent-bridge-workbuddy@1.1.55` | `9b2ff18f179438e0750cacde065f84bff5a22cbe` |
| `agent-bridge-qwenwork@1.0.51` | `9b2ff18f179438e0750cacde065f84bff5a22cbe` |
| `agent-bridge-doubao@1.0.65` | `4791237f5156dcd2337150dc9b66e4054c049bc9` |
| `agent-bridge-zcode@1.0.26` | `4791237f5156dcd2337150dc9b66e4054c049bc9` |

未移动已有标签，未给尚未正式发布的巡检历史功能创建正式发布标签。包完整性、每包文件数、主机状态、复现输出和证据文件摘要见 [机器可读记录](2026-12-23-merge-review-and-225-plugins.json)。后续发布继续使用 `<npm包名>@<版本>`，将标签放在 tarball 实际构建源码提交，而不是后来的验收文档提交。
