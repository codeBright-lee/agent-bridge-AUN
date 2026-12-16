# Windows 桌面 npm 自更新实施计划

目标：首次安装成功后进入托盘；后续从公开 npm 包更新完整桌面目录，支持启动确认与失败恢复。

架构：复用 MSI 安装的 `desktop/agent-bridge-desktop.exe` 作为稳定入口。应用内下载器用 .NET 标准库读取 npm 元数据、验证 SHA-512、解开 tarball 并核验现有 `desktop-build.json`。版本目录及指针按安装目录隔离；独立更新进程等待原进程退出，启动新版本、核验就绪凭证，失败恢复原指针并启动旧版本。后台与插件版本不变。

## 1. 回归与实现

- [ ] 在 `desktop/AgentBridge.Desktop.Tests/DesktopUpdateTests.cs` 增加真实目录、tarball、完整性、版本比较、更新切换成功与失败恢复验证；在测试入口调用。先运行确认功能缺失。
- [ ] 新增 `desktop/AgentBridge.Desktop/DesktopUpdates.cs` 实现上述流程，复用 `SingleInstance` 关闭当前桌面，不按名称强杀其它进程。
- [ ] 修改 `Program.cs` 接入稳定入口和更新助手；`App.cs` 生成就绪回执，后台检查更新并通过托盘启动；关于窗口提供手动检查。
- [ ] 登录启动指向稳定入口；卸载时清理本安装作用域的更新缓存；MSI 成功初始化后以 `--tray` 启动，保留修改配置入口。

## 2. 打包与验证

- [ ] 新增 `scripts/build-desktop-npm.mjs`：验证 `build-desktop.mjs` 清单后生成公开 npm 包，`files` 仅包含 `payload/`、中文说明，包版本与程序集一致，无安装脚本或令牌。
- [ ] 增加 `tests-ts/desktop-npm-package.test.ts` 包内容回归及 MSI 成功启动动作回归，先失败后实现。
- [ ] 核对主线、npm 与相关测试机桌面版本后递增版本；运行专项、.NET CLI/界面测试、完整 `npm test`、`npm run build:packages` 和 `git diff --check`。构建源码先提交。

## 3. Windows 验收与发布

- [ ] 将提交源码构建物部署 `.246`，通过交互任务验证托盘启动、版本切换、失败恢复、窗口重新打开和缓存清理；保留身份与后台数据。
- [ ] 对桌面 npm 包执行 `npm pack --dry-run`，隔离安装并加载真实 EXE；比对包内文件与构建清单。
- [ ] 通过门槛后发布 npm；核对 registry 版本及完整性，隔离安装 registry 包复验。若 npm 登录失败，停止发布并报告实际错误，禁止提交凭据。
- [ ] 在 `docs/releases/` 记录源码、完整性和真机结果；合入 main，在实际构建提交创建附注发布标签并推送提交与标签。

执行方式：在当前会话逐项实施，不创建额外 worktree，不提交其它轮次的 AUN 改动。
