# ABA 最小安装实施计划

目标：主包及离线载荷只携带后台和 AUN、ABWeb、manager；桌面插件按需下载，短命令统一为 aba，并重新生成体积更小的安装 Skill。

架构：复用现有 npm 插件安装、WindowsBridge、AutomaticSetup 和回滚；只抽出后台已有依赖的纯 WorkBuddy 路径函数，不增加依赖或新安装框架。

技术栈：TypeScript、Node.js、npm、Windows API、MinGW、7-Zip。

- [x] 基线：独立工作区运行完整测试，保存结果。基线已有 Windows Terminal 并发顺序用例偶发失败，原用例单独复测通过。
- [x] 打包：在 `tests-ts/bundled-package.test.ts` 增加实际 npm 文件清单与隔离加载回归；修改 `package.json` 和构建清单，移除不需要的生产依赖，更新锁文件。
- [x] 发现：在 `tests-ts/installer-node.test.ts` 与提供者发现回归中验证仅检测到的桌面插件安装、单项失败继续及已有插件保留；复用 Windows 路径查找和现有安装 API。
- [x] 命令：更新 npm bin、帮助和页面的 aba 文案；Windows 新任务和命令入口使用 aba，核验旧 mab 的归属再迁移，添加迁移与回滚验证。
- [x] 技能：移除 AUN 生成技能中的 EvolCore 专有指令；更新安装 Skill 一次收集授权参数的说明；优化 helper 编译参数，生成 ZIP 并实测体积。保留登录任务和 CLI 所依赖的维护入口及其模块，并验证实际加载。
- [x] 本地：专项和完整测试、构建、隔离安装及 `git diff --check` 通过后提交本轮文件，源码提交 `7964cbda7b56d6b2f7e3505cfa548d65ddf0ae24`。
- [x] 真机：在 `.246` 隔离安装同一源码产物，验证 helper、aba、AUN、ABWeb、manager、无 Feishu、桌面探测及后台健康、重启和回滚；证据见 `docs/validation/2026-12-08-aba-minimal-install.md`。未运行需要可交互桌面的完成对话框测试。
- [x] 交付：生成并校验可追溯 Skill ZIP，保存验证记录；不发布 npm，不升级其它主机，不生成 MSI。

验证命令：`TMPDIR=/tmp/aba-install-20261208 npm test`、`npm run build:packages`、`npm pack --dry-run --json`、`git diff --check`。产物在独立临时目录实际安装，执行其 `node_modules/.bin/aba --help` 并加载包内三个插件。
