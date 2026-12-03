# .246 WorkBuddy 回收站辅助进程终端报错修复

日期：2026-12-03（北京时间）。主机：`molian@192.168.31.246`，`DESKTOP-HANKUMD`。WorkBuddy：`5.11.3`。

## 故障定位

用户截图为 Windows Terminal 启动以下命令时报告 `2147942632 (0x800700e8)`：

```text
C:\Users\molian\AppData\Local\Programs\WorkBuddy\resources\vendor\genie-trash\win32-x64.exe C:\Users\molian\.evolcore\locks\identity\bridge246-verify-1116-v2.agentid.cn.lock
```

低位 Win32 错误 `232` 的系统说明为 `The pipe is being closed`（管道正在关闭）。这是 WorkBuddy 的回收站辅助程序启动异常。

WorkBuddy 的安装会话日志 `~/.workbuddy/logs/2026-12-03/2026-12-03-16-43-12__90e8476193fe954e83fdb5916e68fef9.log` 在 `17:42:15.014–17:42:15.024` 记录了上述锁文件的 12 条 `[safe-delete] moved to trash`。这能关联到之前的安装清理，不能单凭重复日志判定 SDK 存在循环删除故障。排查时该锁文件已不存在，也没有在运行的 `genie-trash` 辅助进程；没有再删除任何业务锁。

只读检查 WorkBuddy 的 `node-safe-delete-shim.cjs` 发现：`trashViaBinary()` 使用 `execFileSync()` 启动辅助程序，设置了标准流管道和 5 秒超时，却没有 `windowsHide: true`。同文件的批量删除确认辅助进程和 PowerShell 回收站备用实现均已设置该参数。该遗漏允许 Windows 为短命回收站程序创建控制台，由默认 Windows Terminal 接管，符合截图中的启动管道异常。

本工程没有 `genie-trash` 启动实现；未修改 EvolCore、ACP-APP 或本工程的插件、后台源码。

## 真机修复

在 WorkBuddy 安装目录的以下两份脚本中，仅给 `trashViaBinary()` 的 `execFileSync()` 增加一行：

- `resources/app.asar.unpacked/cli/vendor/sandbox-center-runtime-kit/shim/node-safe-delete-shim.cjs`
- `resources/app.asar.unpacked/node_modules/@genie/agent-harness/cli/vendor/sandbox-center-runtime-kit/shim/node-safe-delete-shim.cjs`

```diff
 execFileSync(resolveTrashBin(), [absPath], {
+    windowsHide: true,
     stdio: ['ignore', 'pipe', 'pipe'],
     timeout: 5_000,
 });
```

两份原文件 SHA-256 均为 `0d32d3240133e4769bc3d3d53efeadd4a9b4a759e941507e884626871dd3c60d`，修复后均为 `87963bd9d16526f38523e44c299c821a4abf0d37a59bdb3091c77b80cef0edf0`。按实际 CommonJS 包装检查语法通过；逐字节比较确认仅增加这一行。

备份与现场证据：`C:\Users\molian\AppData\Local\Temp\agent-bridge-workbuddy-trash-window-20261203`。原文件为 `node-safe-delete-shim-0.cjs`、`node-safe-delete-shim-1.cjs`；`patch-record.json` 保存原路径和摘要，需要回退时按记录复制原文件即可。

没有关闭或重启 WorkBuddy，没有禁用删除保护、改批量删除阈值或调整 Windows 默认终端。

## 验证结果

1. 修改前提取真实 `trashViaBinary()` 并捕获启动参数，断言 `windowsHide === true` 失败，实际为 `undefined`。修改后两份脚本均通过；原 `stdio` 和 `timeout` 保持。
2. 首轮 WorkBuddy 会话验证退出码为 0，但文件位于系统 Temp，会绕过回收站。因此该轮只作为脚本执行检查，不计为回收站验收。
3. 补充验收预先在 `C:\Users\molian\.mab\verification\workbuddy-trash-window-20261203` 创建两个专用测试文本文件，再由真实 WorkBuddy 会话执行 `smoke.cjs`。一个经原有 `fs.unlinkSync()` 删除保护，一个经修复后的真实 `trashViaBinary()` 调用实际 `genie-trash`；没有清理其它文件。
4. `2026-12-03T10:23:13.894Z` 回读结果为 `shimEnabled: true`、`protectedDeletePassed: true`、`nativeTrashPassed: true`、`windowsHide: true`。WorkBuddy 原始日志确认 Bash `exitCode=0`、`bypassed=false`、`sandboxDenied=false`、`sandboxRetried=false`，stderr 为空。
5. 独立通过 Windows 回收站接口确认 `protected.txt`、`native-trash.txt` 两项的原目录均为上述专用验证目录。验证没有把文件永久删除。
6. 验收后的进程检查没有发现本轮新建且仍残留的 `WindowsTerminal.exe`、`OpenConsole.exe` 或 `win32-x64.exe`。不把该快照解释为对整个运行期间每一帧窗口的监测。
7. 本地 `git diff --check` 通过。

## 范围与限制

这是 `.246` 的 WorkBuddy 安装文件修补，更新或重装 WorkBuddy 可能覆盖；新版仍应核对此处启动参数。没有重跑完整安装、发布 npm 或升级其它主机，没有执行攻击性测试。

之前安装记录中的后台常驻问题是另一项未完成验收：本轮检查时后台仍已停止。本次仅解决回收站辅助进程弹出终端的启动缺口，不把删除验证成功描述为后台已在线。

## 19:19 再次报图后的现场复核

两份脚本均保持上述修复哈希，WorkBuddy 仍为 5.11.3，没有被升级覆盖；截图中的锁文件已不存在，现场没有运行中的 genie-trash。未重复修改产品代码。

交互桌面的 UIAutomation 精确找到了两个同型错误标签：分别涉及 bridge246-verify-1116-v2 和 workbuddy246 的身份锁。它们都只有一个回收站启动失败标签，没有继续运行的回收站程序。核验内容与标签后只关闭这两个失败窗口；19:19:09 的独立复查为同型错误窗口 0，其它 54 个终端窗口保留，未关闭 WorkBuddy 或用户的 Codex/Claude 终端。

两份实际脚本各用一个本轮专用文本文件调用真实 genie-trash，均成功且 windowsHide 为 true；通过 Windows 回收站接口独立确认两项的原目录是本轮验证目录。没有删除业务锁文件。复测不等同于重启 WorkBuddy、重跑完整安装或长期监控，升级覆盖补丁的限制仍有效。

两项本轮交互计划任务已结束并清理。必要断言与文件哈希见 `2026-12-03-workbuddy-trash-window-246-recheck.json`，完整现场记录位于 `/tmp/workbuddy-trash-recheck-20261203`。
