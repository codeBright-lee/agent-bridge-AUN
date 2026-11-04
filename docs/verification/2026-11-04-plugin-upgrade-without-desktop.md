# 缺少桌面程序时保留插件升级：本机验证

日期：2026-11-04。分支：`main`。本记录仅描述本机代码与自动测试，不代表正式发布或 Windows 真机验收。

## 原因与修复

原先 `PluginManager.performUpgrade` 在替换 npm 包后调用 `start`，任意激活异常都会进入恢复旧包的分支。缺少 `ZCode.exe` 等外部运行条件也因此导致升级回滚。

现在候选包仍需通过名称、版本、清单、兼容性和入口依赖校验。ZCode、WorkBuddy、千问办公、豆包、ChatGPT、DSH 的程序缺失使用错误码 `DESKTOP_EXECUTABLE_NOT_FOUND`；核心只在新版启动阶段允许此错误保留新版包，日志记录“插件包已更新，桌面程序尚未安装”。插件运行状态和具体错误仍如实保留，普通激活失败、缺依赖及兼容性错误仍走已有回滚逻辑。

以后安装桌面程序，在 ABWeb 点击“启动”或重启后台即可重新检测，不需要再下载同一插件版本。自动升级策略、配置路径、会话文件和已有桌面保留机制未作调整。

## 回归验证

先增加测试再修复，修复前 8 项新增测试全部失败：2 项复现新版因程序缺失回滚，6 项复现桌面插件缺少稳定错误码。

修复后专项命令：

```sh
npm run build
node --test dist/tests-ts/plugin-manager.test.js dist/tests-ts/desktop-missing-executable.test.js dist/tests-ts/plugin-upgrade-deadline.test.js dist/tests-ts/desktop-single-instance.test.js dist/tests-ts/zcode-plugin.test.js
```

结果：127 项全部通过。覆盖内置及托管包升级、保留失败状态、新版重启发现、配置和会话不变、补装程序直接启动、普通失败回滚、缺运行依赖拒绝替换，以及原有升级等待期限和桌面进程保留逻辑。

完整测试在 `git archive HEAD` 加本次文件构成的隔离副本中执行，排除其他终端尚未提交的变更：

```sh
npm test
git diff --check
```

结果：1235 项，1230 通过，0 失败，5 跳过；`npm test` 内含 `npm run build:packages`，构建通过。`git diff --check` 无输出。

5 项跳过均因本机为 Linux：Windows 进程树保留、Windows 端口归属查询失败、Windows 安装向导识别自定义路径、Windows 安装向导隔离旧后台、Windows 卸载停止后台。

## 限制

本次未操作 .225、未执行 Windows 真机升级、未发布 npm 包，亦未变更版本号。正式发布前必须完成项目规定的版本对照、打包及隔离安装、Windows 真机升级和回滚验收。此修复同时需要新版核心的升级判断和新版插件的错误码，不能声称单独发布插件即可修复旧 daemon。
