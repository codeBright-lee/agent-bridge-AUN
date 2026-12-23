# .246 巡检历史与低通过率只读调查

日期：2026-12-23，北京时间。本轮为用户追加的只读复查，没有领取新的每日修复批次，没有调用 `inspection-run`、`inspection-tick` 或发送聊天消息。

## 结论

今天的桌面巡检已经运行，并非没有启动。成功少包含桌面连接失败、Agent 状态不满足、AUN 回复投递失败和历史公共接口超时；不能全部算成模型没有回答或各插件分别损坏。豆包和 ZCode 今天均有本机生成正确答案的证据，但往返链路没有完成，仍不能改记为巡检通过。

界面及 `inspection-status` 目前只展示最近一批，完整历史文件实际上已保存。另一个问题是 10:15 修复任务使用旧维护入口，该入口拒绝新版配置中的 `aids`，导致读取结果阶段就停止。

## 已保存的历史

原始目录：`C:\Users\molian\.agent-bridge\desktop-inspection\9f8953369555beea2a154935\runs`。每批有 `report.json`，每个目标有独立 `result.json`，另有 worker 日志及启动、退出回执。

本次读取到 2026-12-11 至 12-23 的 15 批、132 项结果。样本包含手动巡检和限定目标验收，不等同于 15 天自动巡检，也不能当作全部 Agent 的长期可用率。

| 原始状态 | 项数 |
| --- | ---: |
| passed | 32 |
| unknown | 56 |
| timeout | 24 |
| error | 19 |
| wrong | 1 |

56 项 unknown 中有 41 项记录同一公共入口 `GET /api/plugins/aun/identities` 的 `TimeoutError`。应优先调查共同链路，不能把这 41 项拆成 41 次已证实的独立插件故障。部分早期 daemon 日志已轮转，本次没有取得足以确定该公共超时根因的同期证据。

唯一 wrong 保存的是 WorkBuddy 的 `THREAD_STORE_WRITE_BUSY / EPERM` 错误文字，并非已证实的加法计算错误。历史报告保留原判定，复查结论单独记录。

## 今天的逐项证据

批次：`654f8009-be88-463d-ab93-005fdcaea974`。开始 `10:00:07.819`，结束 `10:03:29.090`。原始汇总：1 通过、3 timeout、2 error、1 unknown。

| 目标 | 巡检原判定 | 同期日志、原生调用记录说明 |
| --- | --- | --- |
| Hermes | passed | 收到认证回复 `ACC-cce2685e99a3b726 76`。 |
| DSH | timeout | `10:01:09.704` 原生任务失败，`DSH CDP Runtime.evaluate 超时`；巡检未收到认证失败回包。 |
| 千问 | timeout | CDP 9228 拒连，自动重连、启动后仍 `QWEN_CDP_START_FAILED`；`10:01:20.262` 记录原生任务失败，巡检未收到认证失败回包。 |
| Codex Tunnel | timeout | `10:00:31.283` 在“检查任务能力”阶段 `NOT_ALLOWED`，提示身份关联或 Agent 状态已变化。该守卫同时检查多项条件，现有日志不足以确定具体哪项，不据此归因为 socket 断开。 |
| WorkBuddy | error | `10:00:35.871` 只读布局兼容检查失败；未向桌面输入或发送。 |
| 豆包 | error | 本机 `10:01:11.167` 已生成 `ACC-2e8b1a7696cabdc1 177`；后续 AUN 链路重连遇到 Gateway `47.98.178.248:443 ECONNREFUSED`。不能将“消息确认未写出”误读成本机从未执行。 |
| ZCode | unknown | 本机 `10:00:59.347` 已生成 `ACC-fcee482038f87e38 77`；`10:01:27.897` 明确记录“AUN 回复投递”失败，Gateway 同样拒连。巡检还保存了命令查询 HTTP 400，但没有正文，不能断言 HTTP 400 的具体原因。 |

这里的“本机生成正确答案”由原生入站调用的 `request`、校验码、时间与巡检 `threadId` 关联核实；只有原生执行成功仍不满足巡检的真实通信通过条件。

当前源码 `installer/node/common.ts` 的 `BridgeApi.request` 会保留错误的 `data` 和 `cause`，但外层错误文字只带 HTTP 状态；巡检只保存文字时，HTTP 400 正文不能从报告还原。这是后续诊断信息改进点，本轮没有扩大错误正文输出，避免把无关响应或凭据写入巡检日志。

## 10:15 定时修复任务为什么没有继续

本机 runId：`810e7fa5-efa1-4488-a6b4-d9c9b376f156`。原记录位于 `~/.agent-bridge/daily-repair-loop/days/2026-12-23.md`，已以 `blocked` 正常收尾并释放所属锁；没有重新领取或改写其终态。

当时调用安装目录 `node/entry.js desktop inspection-status`，输入 `{}`，退出码 1，`ok=false`，错误为“巡检操作包含不支持的参数。”。

本次只读复现确认：旧安装的 `validateInspectionInput("inspection-configure", config)` 仅允许 `enabled`、`time`，当前真实配置还含 `aids`。旧 `config()` 读取时调用该验证器，因而连无参数的 `inspection-status` 也失败。当前源码已支持 `aids`；不能把它描述成当前源码仍缺同一校验分支。

桌面源码 `BridgeLocation.Resolve` 优先使用当前桌面相邻的 `maintenance/entry.js`，保留原 `--install-root`。旧安装入口与更新后的桌面维护模块混用，是任务读取结果失败的已证实原因。后续需要让定时任务和当前桌面选择同一维护入口，不能通过删除真实 `aids` 配置规避。

T3 定时任务的 `lastRunStatus=succeeded` 仅表示任务线程执行结束；实际修复批次状态为 `blocked`，桌面巡检结果也未全部通过。这三层状态应分别展示，不能互相代替。

## 日志缺口与拟定范围

- 现有 `runs` 已保留历次报告；界面和 CLI 缺少历史列表与单批次查询入口。
- 最近批次界面没有显示 `report.error`，零目标的批次级失败可能只留下编号和时间。
- 原始日志目录目前只是文本路径，缺少直接打开、复制详情的入口。
- 本机 10:15 自动修复日志与 `.246` 10:00 桌面巡检在不同主机、不同目录，不能把线程执行结束显示成巡检通过，也不应直接修改另一个工程的界面。

具体拟议界面与只读接口见 `docs/superpowers/specs/2026-12-23-desktop-inspection-history-design.md`。用户随后确认方案 A；实现和验证进展见本文末尾。

## 证据保存与验证边界

本机完整证据目录：`/home/lihui/.agent-bridge/diagnostics/2026-12-23-inspection-history/`。

| 文件 | 内容 |
| --- | --- |
| `246-history.json` | 全部 15 批原始报告及配置快照。 |
| `246-entry-diagnosis.json` | 旧入口配置校验复现、进程及目录快照。 |
| `246-today-correlated.json` | 今日报告、调用记录及初步筛选日志。 |
| `246-today-delivery.json` | 今日精确关联的 16 条 daemon 日志、调用记录、话题快照。 |
| `summary.json` | 本次机器可读汇总和实际操作边界。 |
| `manifest.json` | 原始文件字节数及 SHA-256。 |

调查中后台 PID 多次变化，并出现其他工作流正在进行的真机测试，未部署、重启或抢占桌面。没有修改远端配置、已安装 JS、EvolCore、ACP-APP 或现有巡检记录。没有 npm 发布、标签或 `.193` 升级。

最初调查阶段只提交调查和设计提案文档；当时未执行专项测试、完整 `npm test`、构建或真机修复验收，因为没有源码实现或候选发布物。统计和关联结论通过原始 JSON 自检，提交前运行 `git diff --check`。


## 方案 A 实施与部署门槛

用户已明确确认方案 A：在现有巡检区增加历史分页、批次详情、复制及打开原始日志，提供只读 CLI，复用已有 JSON，不新增数据库。

实现包括：`inspection-list` 每页 20 批和 `inspection-read` 单批查询；严格参数校验；损坏或缺失记录在列表保留错误；配置异常或后台离线时仍可读取；详情返回原始报告、worker 日志及进程回执路径，长回复明确标注预览截断。维护 CLI 复用 `desktop.ts` 已有前缀转发，无需重复增加分支。

桌面新增历史列表、六种状态计数、上一页/下一页、只读详情、复制全部及打开原始报告；最近结果显示批次级错误。刷新保留当前历史页，失败保留旧内容，目录按钮使用巡检自己的根目录。使用文档见 `docs/desktop-service.md`。

最小回归先失败后实现。新增界面检查进一步复现并修复了目录指向后台日志、刷新跳回第一页、遗漏回答不符和等待计数的问题。最终本地验证：

- 巡检与维护 CLI 专项：37 项通过，0 失败。
- 桌面界面回归：204 项通过，包含详情全文复制、换行、分页及不发送消息验证。
- 桌面 CLI、路径与单实例通信：26 项通过。
- 完整 `TMPDIR=/tmp npm test`：3945 项，3902 通过、0 失败、43 项既有平台或显式跳过；其中已执行 `npm run build:packages`。本轮未新增跳过项。Windows 专属用例在本机 Linux 不执行，完整跳过名称保存在日志。
- `git diff --check` 通过。独立只读代码审查未发现可复现的阻断问题。

验证日志保存在本机证据目录的 `implementation/`，包括 `npm-test.log`、`targeted.log`、`dotnet-ui.log`、`dotnet-cli.log`。首次专项命令遗漏 `TMPDIR=/tmp`，既有夹具因临时路径未定义失败，补齐环境后 37 项完整重跑通过；没有通过修改测试或跳过用例绕开。普通 .NET 测试恢复会移除 Windows RID 锁条目，本轮按原 win-x64 目标重新恢复，锁文件最终未变化。

北京时间 `12:34` 重新只读核对 `.246`：SSH `hostname` 成功，当前桌面 PID `22996`，路径为 `C:\Users\molian\.agent-bridge\verification\calls-e105c98e\desktop-ui-runtime\agent-bridge-desktop.exe`，安装根仍为 `C:\Users\molian\AppData\Local\mu-agent-bridge`。其 EXE/清单声明 `1.0.145` 与源码 `53d402b6b85a69375c6a9d37b52adbb4e37210b4`，但 `agent-bridge-desktop.dll` 实际 SHA-256 不匹配该清单；其它清单项未发现不匹配。证据为 `implementation/246-current-instance.json`、`246-versions.json` 和 `246-current-integrity.json`。

因此停止替换当前桌面及后续发布：该验收副本不能作为完整性已核验的现有安装基线，也不能猜测 DLL 来源或覆盖正在运行的程序。此次源码尚未通过 `.246` 真机界面验收；桌面包发布预检、冻结归档隔离安装、npm 发布及 `.193` 升级均未完成。没有沿用 `1.0.158` 生成新的正式发布物；正式 npm 仍为原有版本。

本轮实现是用户确认的功能任务，没有重新领取或改写今天已正常收尾的每日修复 runId，没有批次锁需要释放，也没有触发第二批巡检。远端报告、配置和正在运行的桌面均未修改。

用户随后要求在现有 `main` 合入巡检历史功能并在 `.193` 验收，已完成合入与独立候选界面的真实测试；该次未正式升级或发布。提交、完整测试、两次失败及最终 17 项真机验收结果见 [main 与 .193 验收记录](2026-12-23-inspection-history-main-193.md)。
