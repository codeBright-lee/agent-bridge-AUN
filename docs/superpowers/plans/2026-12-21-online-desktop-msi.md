# 桌面 MSI 在线下载实施计划

目标：只替换文件来源，保留既有安装交互；直接在当前 main 实施。

1. 为 `scripts/build-desktop-npm.mjs` 补充首次安装配套测试，运行 `node --test dist/tests-ts/desktop-npm-package.test.js` 确认缺失功能失败；扩展构建函数接收已验证便携包，复制 `setup.zip` 并生成摘要，不复制桌面和 Node 运行时。原有 `payload/` 不变。
2. 为 `installer/online-bootstrap.ps1` 增加下载、校验、切换和卸载验证；官方 Node 从官方版本目录解析，桌面固定包名而不固定版本，通过 `npm install agent-bridge-desktop-win32-x64@latest --registry=https://registry.npmjs.org --ignore-scripts` 下载。下载失败保留旧程序，切换失败恢复备份。
3. 调整 `scripts/build-installer.mjs` 和 PowerShell 构建入口：桌面在线模式不接受本地桌面载荷，只打包下载引导。保留后台安装工具旧构建函数供已有脚本与测试兼容。
4. `installer/Product.wxs` 增加在线桌面预处理条件，在原安装向导前下载配套；保留目录、快捷方式、升级标识、初始化入口和 Agent 选择。卸载原清理动作后移除在线文件。
5. 运行安装器专项、完整 `npm test`、包构建与 `git diff --check`；更新安装文档，提交本轮文件。再在 .246 隔离目录验证 Windows 下载脚本、MSI 安装/修复/升级/卸载及原交互入口。正式 npm 发布与 MSI 交付只在所需验证通过后进行。

不修改桌面关联行为、AID 规则、好友协议、ACP-APP 或 EvolCore。
