# Windows 桌面 npm 自更新实施计划

目标：首次安装成功后进入托盘；后续从公开 npm 包更新完整桌面目录，支持启动确认与失败恢复。

架构：复用 MSI 安装的 `desktop/agent-bridge-desktop.exe` 作为稳定入口。应用内下载器用 .NET 标准库读取 npm 元数据、验证 SHA-512、解开 tarball 并核验现有 `desktop-build.json`。版本目录及指针按安装目录隔离；独立更新进程等待原进程退出，启动新版本、核验就绪凭证，失败恢复原指针并启动旧版本。后台与插件版本不变。

## 1. 回归与实现

- [x] 在 `desktop/AgentBridge.Desktop.Tests/DesktopUpdateTests.cs` 增加真实目录、tarball、完整性、版本比较、更新切换成功与失败恢复验证；在测试入口调用。先运行确认功能缺失。
- [x] 新增 `desktop/AgentBridge.Desktop/DesktopUpdates.cs` 实现上述流程，复用 `SingleInstance` 关闭当前桌面，不按名称强杀其它进程。
- [x] 修改 `Program.cs` 接入稳定入口和更新助手；`App.cs` 生成就绪回执，后台检查更新并通过托盘启动；关于窗口提供手动检查。
- [x] 登录启动指向稳定入口；卸载时清理本安装作用域的更新缓存；MSI 成功初始化后以 `--tray` 启动，保留修改配置入口。

## 2. 打包与验证

- [x] 新增 `scripts/build-desktop-npm.mjs`：验证 `build-desktop.mjs` 清单后生成公开 npm 包，`files` 仅包含 `payload/`、中文说明，包版本与程序集一致，无安装脚本或令牌。
- [x] 增加 `tests-ts/desktop-npm-package.test.ts` 包内容回归及 MSI 成功启动动作回归，先失败后实现。
- [x] 核对主线、npm 与相关测试机桌面版本后递增版本；运行专项、.NET CLI/界面测试、完整 `npm test`、`npm run build:packages` 和 `git diff --check`。构建源码先提交。

## 3. Windows 验收与发布

- [x] 将提交源码构建物部署 `.246`，通过交互任务验证托盘启动、版本切换、失败恢复和缓存清理；窗口重新打开已在 registry 包复验通过，保留身份与后台数据。
- [x] 对桌面 npm 包执行 `npm pack --dry-run`，隔离安装并加载真实 EXE；比对包内文件与构建清单。
- [x] 通过门槛后发布 npm；核对 registry 版本及完整性，隔离安装 registry 包复验。使用既有 `.env` 发布配置验证账号，不提交凭据。
- [x] 在 `docs/releases/` 记录源码、完整性和真机结果；仅将本轮构建源码与发布文档纳入 main，在实际构建提交创建附注发布标签并同步推送。

执行方式：在当前会话逐项实施，不创建额外 worktree，不提交其它轮次的 AUN 改动。

## 执行证据与范围

- 实际构建源码：`53d402b6b85a69375c6a9d37b52adbb4e37210b4`；桌面包 `agent-bridge-desktop-win32-x64@1.0.145`。完整 npm 测试：3572 通过、0 失败、40 跳过；跳过项为 39 项 Windows 条件用例及 1 项飞书驱动用例。桌面更新专项、23 项 CLI 验证、106 项界面回归、干净源码 `build:packages`、包预检与差异检查通过。
- `.246` 的隔离成功切换与启动回执失败恢复均通过，运行在交互会话 2，托盘模式主窗口隐藏，隔离进程和缓存已清理，既有 PID 11020 未关闭。
- MSI 成功初始化后启动托盘的源码与动作回归已完成；本轮不构建或交付新 MSI，不把单独 EXE 启动测试作为 MSI 安装事务验收。旧桌面首次接入更新器仍需更新安装载荷。
- npm 普通用户配置返回 E401 后，使用开发机 `.env` 的既有发布配置完成账号匹配校验；认证值不写入文档、仓库或日志。本次上传由 registry 接受后等待公开版本可用，未重复上传同版本。

- registry 包 Windows 复验确认隐藏启动、重新打开窗口、成功切换、失败恢复均通过；隔离测试缓存及脚本清理通过。详见 `docs/releases/2026-12-16-desktop-npm-1.0.145.json`。
