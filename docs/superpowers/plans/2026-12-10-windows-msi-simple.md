# Windows MSI 精简安装实施计划

> 执行方式：使用 subagent-driven-development 与 dispatching-parallel-agents 技能，独立文件并行实现，集成及验收顺序执行。用户已批准设计并指定 `.193` 进行真机测试。

**目标：**提供仅携带 Node.js 和维护工具的 MSI，以可见流程完成在线安装、管理员初始化、桌面绑定及可选彻底卸载。

**架构：**复用现有 TypeScript 安装器、浏览器向导及 WiX MSI。在线安装只切换后台 `app` 与清单，保留 MSI 管理的运行时和工具；AID 初始化共用 GUI 与脚本逻辑。

**技术栈：** TypeScript、Node.js 原生测试、npm、Windows API、WiX、PowerShell。

## 1. 管理员与桌面身份

- [x] 在 `tests-ts/installer-node.test.ts` 增加默认自身 Owner、自定义管理员、已有身份绑定、跳过与续装回归，先执行确认失败。
- [x] 修改 `installer/node/automatic.ts`，导出 `SetupOptions`：可选 `bridgeAid`、`ownerAid` 和按客户端 ID 保存的 `agents`（`mode` 为 `create`、`bind` 或 `skip`，可选 `aid`）；构造器末尾接受该选项。
- [x] 修改 `installer/node/ui.ts`，同表单填写管理员/Owner，桌面新建/已有/跳过，完成页直接完成；通过原认证本机接口传输并校验输入。
- [x] 修改 `installer/node/console.ts` 配合脚本选择；保留现有调用方构造器参数。
- [x] 编译并运行身份及向导回归，确认保留绑定与失败重试行为。

## 2. 精简 MSI

- [x] 在独立 `tests-ts/installer-online-msi.test.ts` 添加构建载荷检查及维护入口回归，先确认缺失行为。
- [x] 修改 `scripts/build-installer.mjs`，删除后台 tgz 和生产依赖内嵌，保留官方 Node/npm、编译脚本、辅助程序、`install-source.json`；清单标识在线 MSI，记录版本、源码及哈希。
- [x] 修改 `installer/Product.wxs`，清晰说明在线安装与三步流程；保留升级、修复、标准卸载及可选清理。
- [x] 更新构建命令兼容入口及必要测试，验证源码和 Node 归档完整性。

## 3. 在线安装和卸载集成

- [x] 扩展 `installer/node/npm-install.ts` 的参数：`--aid`、可选 `--owner`、重复 `--create id=aid`、`--bind id=aid`、`--skip id`；缺省 Owner 仅在新装采用自身，不重置已有进度。
- [x] 先写 `tests-ts/installer-npm.test.ts` 的失败回归，再实现只切换 `app` 与运行清单的 MSI 安装，下载前不停止旧后台，健康失败回滚。
- [x] 修改 `installer/node/entry.ts`：在线 MSI 启动已有向导并显示下载进度，GUI 与脚本复用在线下载和初始化；仅在完成后台后允许重试身份绑定。
- [x] 更新 `installer/node/windows.ts` 和独立卸载脚本交付：核验后清除在线下载后台，程序文件清理由原 MSI 或外部脚本完成，失败保留载荷；未初始化可卸载。
- [x] 同步 `installer/README.md`、`docs/安装升级迁移卸载.md`、安装 Skill 及必要构建文件清单。

## 4. 验证和交付

- [x] 运行相关安装专项、`npm run build:packages`、安全的完整回归及 `git diff --check`；攻击性测试按项目规则跳过。
- [x] 审阅需求覆盖与代码调用链，修正问题并重新验证，使用中文提交本轮文件。
- [x] 核对 `.193` SSH 配置及密钥，以显式身份执行 `hostname`，核对实际桌面与已装版本。
- [x] 在 `.193` 准备隔离构建工具，构建高于现有版本的 MSI，核对载荷及哈希，验证安装/修复/升级/卸载、后台健康与回滚。
- [x] 验证真实 AUN 自身 Owner 注册与共识、新建/已有身份桌面绑定；无法完成的必要验收记录真实证据，不声明通过。
- [x] 提交验证记录；验收通过后复制新版 MSI 至实际桌面并校验，再清除本工程旧 MSI/重复副本并重新列举。保留原主机配置和正式后台。

真机发现 registry 原有 AUN 1.0.89 未完成自身 Owner 签署，因此按完整发布门槛另行发布必要的 AUN 1.0.90；未发布总包或其它插件，不修改外部工程，不升级其它主机。最终结果见 `docs/releases/2026-12-10-windows-msi-simple.md`。
