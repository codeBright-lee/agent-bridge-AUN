# Windows 后台命令无控制台验收

日期：2026-12-07，北京时间。源码提交：`ed4937bc261f6779b022e5de904db4bd584bfdde`。

## 原因与修复

普通 npm 包的 `start` / `--serve` 启动路径会执行 `stopDaemon(false)`，通过 PowerShell 查询旧 Node 进程。这里缺少 `windowsHide`，允许 Windows 创建临时控制台。停止、重启、核心升级调用的 PID 核验、`taskkill.exe`、`schtasks.exe`，以及 ChatGPT 安装路径探测和托管桌面进程清理也有相同遗漏，所以安装器之外也会出现窗口闪现。

在 `src-ts/cli.ts` 和共享的 `src-ts/plugins/desktop-launch.ts` 共七处调用补齐 `windowsHide: true`，沿用既有实现和错误处理。该选项在创建进程时禁止控制台，无需等 PowerShell 执行 `-WindowStyle Hidden` 后才隐藏。桌面应用和交互终端的正常显示行为保持原样。

## 本地验证

- 新增两项回归测试，修改前均因缺少隐藏参数失败，修改后通过；覆盖 PID 查询、进程枚举、结束进程、计划任务结束和运行、ChatGPT 路径发现及托管进程清理。
- 在隔离工作区设置 `TMPDIR=/tmp/agent-bridge-hidden-window-tests` 后执行完整 `npm test`：2901 项，2872 项通过、29 项 Windows 平台限定用例跳过、0 失败。首次未设置 `TMPDIR` 的运行失败，原因包含既有 AUN 用例明确依赖该变量；该次结果不作为通过依据。
- `npm run build:packages`、`npm pack --dry-run` 和 `git diff --check` 通过，只读代码复核未发现阻断问题。

## .246 真机验证

使用规定密钥连接 `molian@192.168.31.246`，主机为 `DESKTOP-HANKUMD`。先提交代码，再从该提交的干净工作区构建测试包，通过 npm 安装到 `C:\Users\molian\agent-bridge-validation\windows-no-console-ed4937bc\runtime`。

测试包为 `agent-bridge-aun@1.0.106`，仅用于本轮隔离验收，未发布 npm。完整性为：

```text
sha512-x9ffpKTgg8NSh6JuIB673erXJD+iBE0q49iLm2ssKAU25uNIBKSOEaAkE1u5++SgHfO2eZXszFvOBU8AIaf5PA==
```

安装后的 721 个包文件逐个匹配测试 tarball 的 SHA-256；构建信息指向上述提交且 `dirty: false`。

对照探测中，`windowsHide: false` 分配了非零控制台句柄，`windowsHide: true` 的句柄为 `0`。SSH 会话中的可见状态均为隐藏，因此不以目视观察判断，而以 `GetConsoleWindow()` 是否返回零判断是否创建控制台。

实际启动、停止两轮隔离后台：PID 分别为 `32996`、`15024`，随机端口分别为 `50736`、`50746`，健康均为 `ok`，退出后地址文件清理完成。通过升级器已有的停止回调执行真实 PID 核验和进程枚举，避免修改在线计划任务。七次实际 PowerShell 调用的控制台句柄全部为 `0`；真实 `taskkill.exe` 成功清理本次创建的无业务 Node 进程。两项新增回归测试在 Windows 安装包中再次运行，2 项通过、0 失败。

验收禁用隔离实例对外部已安装插件的自动发现，未加载真实 AID，也未发送对话。未执行攻击性测试。在线后台最终仍为原 PID `24180`、端口 `26107`、健康 `ok`。

## 范围与证据

本轮完成源码修复、Git 提交和 .246 隔离真机验收，未正式发布 npm、未替换在线后台、未升级其它主机。现有安装需要升级到包含修复的发布版本后才会生效；本记录不代表 MSI 安装、真实桌面对话或交互终端的完整验收。

原始脚本、测试日志、tarball、完整性清单和真机结果保存在本机 `/home/lihui/dev-lih/agent_bridge-evidence/2026-12-07-windows-no-console/`，远端结果为上述隔离目录下的 `result.json`。
