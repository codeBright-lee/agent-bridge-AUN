# 巡检历史合并后的 .246 真机验收

日期：2026-12-23，北京时间。用户指出上次 `.193` 隔离候选验收没有覆盖指定的 `.246`，并明确要求在刚发布的插件环境中验证合并后的改动。本次使用已有 `main`，没有新建分支或 worktree，没有重新领取每日批次或发送巡检消息。

## 结论与准确源码

`main` / `ca58ecd125bdccd9f81204eaf964b0b5acc5b8cf` 已在 `.246` 运行真实 Windows 候选窗口，巡检历史功能的 31 项检查通过；刚发布后台与五插件的 246 个非依赖文件与 npm registry 对应 tarball 逐项 SHA-256 一致。

候选由既有 `scripts/build-desktop.mjs` 构建，50 个文件通过清单校验；真机测试入口是已提交的 `DesktopInspectionLiveTests`。`.246` 当前没有独立 `dotnet.exe`，因此测试 runner 使用自带运行时的 Windows 构建，不安装系统运行时。实际加载的候选桌面 DLL 与已校验清单一致。传输归档 SHA-256：`68ae4bd4f4d4e8df73431bfa3e7af73c34d227e2cea01277757c22406cf9fb1a`。

本次没有修改业务源码。完整测试引用上轮准确提交 `cdd32139` 的结果（3909 通过、0 失败、43 跳过）；已核对该提交与本次候选的 `src-ts`、`installer/node`、`tests-ts`、包清单、锁文件、插件和脚本均无差异，未重复运行 npm 全量。桌面候选和自带运行时验收程序本轮均重新构建，构建后恢复 .NET 自动恢复造成的锁文件变动，再次核验候选清单通过。提交前执行 `git diff --check`。

## 当前 .246 环境

SSH 主机名 `DESKTOP-HANKUMD`，使用 `restore_20261023` 专用密钥与 `IdentitiesOnly`。安装根由 `paths.json` 定位，为 `C:\Users\molian\AppData\Local\mu-agent-bridge`；状态目录为 `C:\Users\molian\.agent-bridge\state`。

原托盘 PID `22996`，实际路径为 `C:\Users\molian\.agent-bridge\verification\calls-e105c98e\desktop-ui-runtime\agent-bridge-desktop.exe`。该旧验收副本清单声明 `1.0.145`，其 `agent-bridge-desktop.dll` 与旧清单不符，现场证据已保留。本次采用独立候选目录在同一登录桌面运行真实窗口，使用原安装根、实际 Node、候选维护入口和原历史目录；没有覆盖或重启原托盘。

registry 核对及实际安装文件验证：

| 包 | 实际版本 | 核验文件数 | 结果 |
| --- | --- | ---: | --- |
| 后台 `agent-bridge-aun` | 1.0.117 | 123 | 与 registry 一致 |
| DSH `agent-bridge-dsh` | 1.0.53 | 24 | 一致，ready |
| WorkBuddy `agent-bridge-workbuddy` | 1.1.55 | 23 | 一致，ready |
| 千问 `agent-bridge-qwenwork` | 1.0.51 | 26 | 一致，ready |
| 豆包 `agent-bridge-doubao` | 1.0.65 | 23 | 一致，ready |
| ZCode `agent-bridge-zcode` | 1.0.26 | 27 | 一致，ready |

每个 registry tarball 先核对 `dist.integrity`，再生成文件摘要，与 `.246` 实际包目录比较；六包合计 246 个文件，无缺失或摘要差异。没有因为已有较新发布而降级、重装或重新发布同版本。WorkBuddy tarball 首次只读下载失败，补充一次只读下载成功后核验完整性；不涉及重复发布或远端升级。

## 真机检查

验收通过当前登录用户的所属一次性交互任务运行，时间 `16:14:26` 至 `16:14:34`，计划任务及程序退出码均为 0，`ok=true`。

验收前只读查询 `inspection-status`，确认原巡检没有运行。测试读取今天已经结束的批次 `654f8009-be88-463d-ab93-005fdcaea974`，没有将历史失败重新标记为通过，也没有重放请求。其报告路径为：

```text
C:\Users\molian\.agent-bridge\desktop-inspection\9f8953369555beea2a154935\runs\654f8009-be88-463d-ab93-005fdcaea974\report.json
```

31 项检查覆盖：只读 CLI 历史查询及单批报告对账；真实窗口列表和详情；七目标已有的问题、回复和错误字段；真实 Windows 剪贴板全文复制及换行；原始日志按钮与真实文件路径；整个历史目录的文件集合及内容摘要前后一致。

测试窗口停止后台刷新定时器并阻止初始化，仅调用 `inspection-list`、`inspection-read`。验收前后原托盘 PID 与 EXE 摘要未变，后台均为 `status=ok`、17 个插件，全部插件版本和状态前后一致。所属一次性任务已删除，剩余所属任务和进程均为 0；最终后台继续健康。

## 边界与保留事项

- 本次验证合并后的巡检历史功能及其在当前已发布环境中的读取行为，未重发五插件聊天消息；插件真实 AUN 冷启动闭环沿用各包独立发布记录，不能把本次历史查看当作新的聊天闭环。
- 未正式切换托盘、安装 MSI、发布 npm 或创建发布标签；候选沿用开发版本号，仅用于隔离验收。
- 未实际唤起原始报告的系统关联程序；多页切换由本地回归覆盖，本机现有历史不足两页。
- ChatGPT、Codex CLI、Codex Tunnel 在本次验收前后均为既有 `failed`，未纳入本次通过结论，未修改其配置或冒称修复。
- 保留 `.gitignore` 与两项 AUN/ACP 测试的原有未提交修改，三个文件摘要与此前基线完全一致；原有未跟踪目录也保留。没有修改 EvolCore 或 ACP-APP。

准备脚本首次因无 BOM 的 UTF-8 被 Windows PowerShell 错误解析，脚本未执行；补齐 BOM 后仅执行文件准备并通过清单校验。真实 UI 验收只启动一次。原始日志及脚本保存在 `/home/lihui/.agent-bridge/diagnostics/2026-12-23-inspection-history/main-246/`。

机器可读通过结果、包完整性、已有失败插件、任务清理及证据文件摘要见 [验收证据](2026-12-23-inspection-history-main-246.json)。
