# npm 提供者自动发现与整体版本发布计划

目标：m2lihui 发布的合规平台插件自动进入本机后台，新增管理员无需手动安装；交付包含全部内置插件的 mu-agent-daemon 整体包。

## 已确认的设计

旧后台只扫描本地目录，并只检查已安装插件更新。m2lihui 已默认受信任，问题根因是缺少远端新包发现流程，且 .246 线上核心仍为旧包。

复用 plugin-catalog 的 npm 查询、PluginManager 的信任配置、installPackage 安装校验与启动机制，不增加包名白名单、依赖或第二套安装器。npm 按受信任提供者分页查询，逐包核验 latest 版本的平台声明和实际发布者。插件显式拒绝优先；已安装包或重复 ID 不覆盖。manual 不自动发现安装；download-only 只下载；auto-install 安装并尝试启动，缺少桌面程序或配置时保留可管理的安装记录。查询或单包失败不影响已有插件。

变更范围：src-ts/plugin-catalog.ts、src-ts/plugin-manager.ts、src-ts/cli.ts、对应目录和管理器测试、README，以及待发布包的版本清单/运行时清单/锁文件。外部工程保持只读。

## 执行与验收

- [ ] 先在 tests-ts/plugin-catalog.test.ts 增加分页及实际发布者过滤测试，在 tests-ts/plugin-manager.test.ts 增加空安装、拒绝、策略、重复和失败保留测试。运行构建与专项测试，确认新增用例因缺少功能失败。
- [ ] 实现提供者目录发现，接入启动和定期更新。运行目录、管理器、控制接口及版本相关专项测试，确认原有手动安装与升级行为保持。
- [ ] 核对 npm、main、.246 版本；整体后台和需要补发的插件提升至三者最高值以上，已发布同版本产物不改写。
- [ ] 运行完整 npm test、npm run build:packages、发布预检、npm pack --dry-run、隔离实际安装加载和 git diff --check；提交本轮相关文件。
- [ ] 在 .246 独立目录验证真实 npm 提供者发现、管理员命令与透传，以及各受影响桌面/CLI 插件闭环。后台验证升级、重启、健康与回滚。任一必要项目失败则停止相关发布。
- [ ] 发布通过验收的 npm 包；核对 registry 完整性并隔离安装复测。整体包包含全部 15 个插件，标明未通过真机验收的可选插件限制。
- [ ] 安全迁移 .246 线上后台，验证 abweb 可见管理员并确认实际加载路径和包版本；保留已验证的回滚入口。
- [ ] docs/releases 记录源码提交、上一正式版、版本、完整性及证据；在实际构建 main 提交上创建附注发布标签并推送。

回归命令：npm run build:packages；node --test dist/tests-ts/plugin-catalog.test.js dist/tests-ts/plugin-manager.test.js dist/tests-ts/control-server.test.js dist/tests-ts/version-manager.test.js。

发布边界：真实主机尚缺的桌面程序不得用模拟结果替代验收；不修改 EvolCore、ACP-APP，不输出凭据，不加入无关工作区文件。
