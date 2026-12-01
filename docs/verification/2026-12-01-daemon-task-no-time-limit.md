# .246 后台计划任务取消运行时限

2026-12-01，北京时间。用户要求核查是否由开机触发后台启动，并移除计划任务的 72 小时自动停止限制。

## 启动时间核查

在 `molian@192.168.31.246`（`DESKTOP-HANKUMD`）回读系统及 `mab` 任务信息：

| 项目 | 回读值 |
| --- | --- |
| 系统上次开机 | 2026-11-14 10:35:11 +08:00 |
| 任务上次启动 | 2026-11-24 15:00:10 +08:00 |
| 触发器 | 仅 `MSFT_TaskLogonTrigger`（用户登录触发） |

这次后台启动发生在系统开机之后。现有记录不能区分当时是用户登录触发还是手动启动，不能称为近期重启系统后自动启动。此前卡死与最终终止的证据边界见 [后台卡死与终止日志排查](2026-12-01-daemon-exit-analysis.md)。

## 修改及远程回读

本地 `start-mab.ps1` 原先未传任务设置，Windows 采用默认 72 小时时限；现显式创建 `ExecutionTimeLimit=([timespan]::Zero)` 的设置并传给 `Register-ScheduledTask`。已核对 `installer/launcher.ps1` 和 `installer/node/windows.ts`，它们原本就显式取消时限，无需修改。

远程既有任务只修改 `Settings.ExecutionTimeLimit`，从有效值 `PT72H` 改为 `PT0S`（无限）。修改前已导出 XML 备份：

```text
C:\Users\molian\AppData\Local\mu-agent-bridge\task-backups\mab-before-no-limit-20261201-105317-342.xml
```

10:57:43 独立回读确认：

- 导出 XML 和有效设置均为 `PT0S`。旧备份 XML 省略此字段，采用 Windows 默认值；修改前有效值已读取为 `PT72H`。
- 移除两份 XML 中的 `ExecutionTimeLimit` 元素后，`OuterXml` 完全相等；动作、触发器、运行身份及其它任务配置均保留。
- 动作仍为 Node.js 执行既有 `mu-agent-daemon` 的 `cli.js start`，身份为 `molian`，触发器仍只有登录触发。
- 任务状态仍为 `Ready`，上次启动仍为 11 月 24 日 15:00:10，最后结果仍为 `267014 / 0x41306`。本轮没有启动或重启后台。

## 验证与范围

将本地脚本复制到 .246 临时目录，用 Windows PowerShell 的 `Parser.ParseFile` 检查，语法错误为 0。只执行 AST 提取的任务设置表达式，得到 `ExecutionTimeLimit=PT0S`；同时检查注册命令确实传入 `-Settings $settings`。没有执行整个启动脚本，没有重新登记或启动任务；临时文件已清理。

传输前后脚本 SHA256 一致：`3604f6fb0836a1da98482be86388e77c9358727c6ee7fc4189696ca0007a87d0`。

既有相关测试通过（1 项）：

```sh
node --test --test-name-pattern='Windows 启动脚本优先新后台' dist/tests-ts/installer-assets.test.js
git diff --check
```

本轮为任务时限配置修正，未升级、部署或发布后台及插件，未运行完整 npm 测试或包构建。未更改失败重试策略，未修复 Codex 旧结果消费循环；取消时限不能解决此前已确认的卡死路径，也不代表桌面巡检已经恢复。
