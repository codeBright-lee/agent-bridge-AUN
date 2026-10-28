# 千问办公重载启动设计

## 目标

千问办公只允许一个桌面实例。ABWeb 对 `qwenwork` 执行重载时，先结束当前用户下同一安装路径的千问办公进程树，再由插件启动带 `--remote-debugging-port=9228` 的实例，保证 CDP 可连接。

## 方案

沿用 `src-ts/plugins/desktop-launch.ts` 的 `terminateWindowsDesktop`：它按完整可执行路径、当前 Windows 用户和根进程筛选，并用 `taskkill /T /F` 结束进程树。千问插件在 `deactivate("reload")` 完成当前队列后调用该逻辑；普通 `stop`、`uninstall` 和 CDP 断线恢复不结束桌面进程。

重载清理完成后，现有 `PluginManager.reload` 重新激活插件。激活先连接配置的 CDP 端口；连接失败且 `autoStart` 未关闭时，通过 `findWindowsExecutable` 找到当前版本，并用已有 `launchAndWait` 加上 `--remote-debugging-port=<端口>` 启动。找不到程序或结束失败时保留原始错误并阻止宣称重载成功。

为便于回归测试，插件已有的 `restartDesktop` 注入钩子只用于测试替代实际进程清理，不改变生产配置或协议。

## 验证

- 增加插件重载测试，确认只在 `reload` 调用桌面重启钩子，`stop` 不调用。
- 运行千问插件相关测试、完整 TypeScript 构建与 `git diff --check`。
- 构建并预检 `agent-bridge-qwenwork@1.0.25`，发布后在 `.246` 通过现有插件升级/重载接口验证版本、健康状态、CDP 端口和新进程参数。

## 风险边界

重载会结束当前用户下同一路径的全部千问进程，包括手动启动的普通实例；这是千问单实例约束所要求的行为。非 Windows 环境和注入客户端不执行桌面清理。任务队列未完成前不会杀进程。
