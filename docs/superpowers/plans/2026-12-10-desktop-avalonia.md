# Avalonia 桌面托盘管理器实施计划

> 执行方式：先完成小样，再由主线程分阶段实现、测试与复核。用户已同意按此计划直接实现。

**目标：** Windows 独立管理器完成后台准备与启停、桥接管理员初始化、只读扫描、选择接入及进度恢复；保留 Mac 的窗口和 CLI 兼容边界。

**架构：** Avalonia/C# 独立 UI 通过参数列表和 JSON 输入调用随安装包交付的 `node/entry.js desktop`。现有安装业务继续使用 `WindowsBridge`、`AutomaticSetup` 和 npm 安装器；长任务脱离 UI 执行、持久保存进度，不增加常驻中间服务。

**技术栈：** .NET 10、Avalonia 11.3.23、FluentTheme、Node.js/TypeScript、WiX MSI。无自有 C++/Rust UI 桥接；本工程既有 Windows 维护宿主继续复用。

## 小样依据

- `.worktrees/desktop-avalonia` 分支 `feat/desktop-avalonia`，从 `a5600eb3` 建立。
- 安装器基线专项 85 项通过。
- .NET 10 SDK、Avalonia 11.3.23 已从官方来源恢复；Release 窗口与 TrayIcon 代码编译通过，0 警告、0 错误。
- `--probe-cli /usr/bin/node desktop/probe-cli.cjs "中文 参数" "含空格的程序路径"` 实际子进程往返通过。
- Windows 自包含发布与 `.246` GUI/托盘验收在任务四完成。Mac 无可用验收环境时仅报告编译/平台边界，不宣称 Mac 全部可用。

## 任务一：结构化维护命令与只读扫描

涉及 `installer/node/desktop.ts`、`installer/node/entry.ts`、`installer/node/automatic.ts`，测试 `tests-ts/installer-desktop.test.ts`。

- [x] 先写测试：无后台仍返回状态；扫描不产生安装、AID 创建或重启；只选客户端才安装；之前跳过项可以重新选择；已有成功关联保留；冲突/无效输入拒绝。
- [x] 执行红灯验证：`TMPDIR=/tmp/agent-bridge-desktop-tests npm run build` 和 `node --test dist/tests-ts/installer-desktop.test.js`，缺少入口时必须失败。
- [x] 实现 `entry.js desktop <operation>`，从 stdin 读取最多 1 MiB JSON；stdout 只返回 `{protocolVersion:1,ok,message,data}`，诊断进入日志/错误流，失败退出码非零。
- [x] 固定操作：`status`、`scan`、`start`、`stop`、`restart`、`setup`、`onboard`、`task`、`cancel`、`autostart`。状态包含后台健康、已保存身份、任务和可用安装记录；无安装时仍可查状态。非 Windows 修改型操作明确拒绝，不能运行计划任务。
- [x] `setup` 复用 npm 安装；`onboard` 复用 `AutomaticSetup`。新增显式选择范围后，未选项不下载、不创建、不启动、不发测试；未带该范围的旧 CLI 行为保留。允许重试此前跳过项，但不改已创建/已绑定身份的原选择。
- [x] 后台长任务在同用户独立任务中运行，保存 taskId、状态、逐项进度和结果；查询、取消、并发互斥及失效任务均有明确结果。独立于界面存活，保存输入与恢复凭证，取消采用既有 AbortSignal，不直接杀正在切换安装的进程。
- [x] 运行新增及既有安装器专项，`git diff --check` 后只提交本任务。

协议输入示例：

```json
{"bridgeAid":"bridge-demo.agentid.cn","ownerAid":"bridge-demo.agentid.cn","agents":{"qwenwork":{"mode":"create"}},"noDesktopRestart":true}
```

`onboard` 无选中客户端时仅初始化桥接管理员；重启许可默认关闭。`status.data` 提供 `running`、`bridgeAid`、`ownerAid`、`agents`、`task`、`installed`，`scan.data.agents` 返回 `id`、`label`、`executablePath`、`detected`、`aid`、`status`。任务对象至少有 `id`、`status`、`message`、`steps`、`error`。实际接口必须在开发文档记录且与 UI 一致。

## 任务二：正式管理器与进程隔离

涉及 `desktop/AgentBridge.Desktop/`，新增 `desktop/AgentBridge.Desktop.Tests/` 和 `desktop/README.md`。

- [x] 将小样的进程调用提取到 `CliClient.cs`。测试使用真实子进程，覆盖中文/空格参数、stdin、JSON 失败、非零退出、超时/取消；不靠模拟界面按钮断言。
- [x] 实现 `BridgeLocation.cs`：显式 `--install-root`、Windows 默认安装位置、保存路径按优先级解析；支持开发期 `--node` 与 `--entry`，Mac 查找配置路径，不依赖 shell 别名。
- [x] 实现 `App.cs` 与 `MainWindow.axaml`：Fluent 风格独立窗口，身份/桌面 Agent/诊断页；操作通过 `CliClient`，界面从机器结果更新，不解析中文日志。
- [x] 先渲染窗口，再异步查询；CLI 不可用时显示可读诊断。扫描列表可选新建/绑定已有/跳过；确认后发送选择，显示各项状态和任务进度，允许重试与取消。需要重启和测试消息在执行前明示。
- [x] 托盘菜单含打开、扫描、复制 AID、启停、登录启动、日志、外部 ABWeb、两种退出。单实例以用户安装/状态作用域区分，重复启动通知已有实例显示。关闭窗口收起，系统关机/注销正常退出；显式停止不自动拉起。
- [x] 显示窗口时刷新摘要，隐藏时降低查询频率，任务处理中更新进度；每次仅一个查询，重入操作禁用。退出 UI 不杀后台或独立任务。
- [x] 用命令 `dotnet run --project desktop/AgentBridge.Desktop.Tests -c Release` 验证子进程与状态行为，`dotnet build ... -c Release --no-restore` 验证 XAML 和托盘 API，提交代码与中文使用说明。

## 任务三：自包含交付与 MSI 集成

涉及 `scripts/build-desktop.mjs`、`scripts/build-installer.mjs`、`installer/Product.wxs` 与安装器测试。

- [x] 先补测试：桌面发布目录与源码清单不匹配时打包失败，载荷包含完整自包含运行文件；旧的无桌面构建路径保持可测试。
- [x] `build-desktop.mjs` 执行指定 RID 的 `dotnet publish`，产物目录写源码提交与文件哈希；Windows 首版 `win-x64`。参数采用独立参数列表，失败退出非零；提供包体统计。
- [x] MSI 通过明确 `--desktop` 选项纳入发布目录，桌面文件完整性核验后复制。有桌面载荷时开始菜单、安装后配置和修改入口指向管理器；无桌面旧路径可继续工作。
- [x] 更新/修复/卸载前通知 UI 退出释放文件，不按进程名杀其它程序；登录启动与退出 UI 的行为独立。
- [x] 运行受影响安装器专项和 C# 验证，`git diff --check` 后只提交本任务。无 npm 发布，不改变 npm 包版本。

## 任务四：Windows 真机验收与结果记录

- [x] Windows 发布自包含程序并核验哈希，提交后复制到 `.246` 隔离验收目录；通过用户交互会话启动，验证窗口、托盘、隐藏/恢复和进程退出。
- [x] 真实调用 `status`、`scan`，读取现有绑定；对用户状态文件做扫描前后哈希核对，没有变化。窗口交互扫描使用隔离状态，未创建 AID、绑定客户端或重启客户端。
- [x] 记录 Release 产物展开大小及托盘/窗口内存口径。没有 Flutter 同功能样本不宣称两者量化优劣；没有 Mac 真机不把 Windows 结果写成跨平台验收。
- [x] 本地受影响测试与完整 `npm test`，打包与 MSI 专项，`git diff --check`。真实 AID 创建、消息往返和 MSI 安装/升级留待独立验收；不发布 npm、不替代在线可用安装。
- [x] 交付 MSI 时核对用户实际桌面，先复制并核验新版，再清理本工程旧 MSI 与重复副本；MSI 已生成、管理员展开核对，未在含现有后台的测试机执行安装/升级。
- [x] 在 `docs/validation/` 记录源码提交、命令、结果与局限，提交本轮文件。保留可 review 分支，后续按用户意图集成。

## 验收边界

“编译通过”“CLI 通过”“Windows GUI 通过”“Agent 消息闭环通过”“MSI 安装升级通过”“Mac 通过”分别记录。某一层通过不得代替其它层。

2026-12-11 首版结果见 `docs/validation/2026-12-11-desktop-avalonia.md`；构建源码为 `e7dac3d420cf07e335bb6df317ce26298438e0aa`，本计划状态与验收文档在后续文档提交记录。

后续正式交付前仍需完成：

- [ ] 在隔离真实后台上验证从 UI 创建桥接 AID、接入桌面 Agent 和固定短语消息往返。
- [ ] 在隔离 Windows 用户或机器上验证 MSI 安装、修复、跨版本升级、保留登录设置和卸载。
- [ ] 在 Mac 实现维护 CLI 的修改操作、扫描和登录启动适配，并进行 Mac 真机验收。
