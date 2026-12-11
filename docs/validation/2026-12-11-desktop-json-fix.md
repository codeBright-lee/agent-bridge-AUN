# 桌面 JSON 报错修复

## 根因

`.246` 桌面快捷方式指向只含 Avalonia 文件的扁平目录，没有配套的 `node/entry.js` 和 `runtime/node.exe`，程序回退调用旧安装中的维护 CLI。该 CLI 执行 `desktop status` 时退出码为 1，标准输出与标准错误均为空，导致界面把缺少桌面协议误报为 JSON 无效。

## 本次修改

- 同时识别标准 `desktop/` 布局和根目录旁的配套维护入口，显式安装路径优先。
- CLI 空输出明确报告配套不完整或旧 CLI 不支持桌面协议，并保留退出码和错误输出；非法 JSON 仍按协议错误处理。
- 便携交付包含桌面、全量编译维护模块、独立 Node 与系统辅助程序；构建前要求源码已提交，逐文件记录 SHA256，并实际加载全部维护模块以防缺配套。
- 本次只修复现有页面的调用链，不包含新增聊天、巡检或共享服务。后续 Windows 界面按用户最新要求保留为托盘管理器与共享服务，不增加聊天工作台。

## 本地验证

- .NET 实际子进程、路径与单实例验证：23 项通过。
- TypeScript 编译通过；桌面维护、便携载荷、桌面载荷与在线 MSI 相关测试：33 项通过。
- `git diff --check` 通过。

## .246 真机交付与验收

- 构建源码提交：`478d017c34eebf8341b01ff56ed1c20aec169523`。
- 归档 SHA256：`0577029a00655242bd5c3e41bea6856db1d902074d44ec7b039db28a8ac0ee2e`。
- 新程序目录：`C:\Users\molian\AgentBridge-Desktop-478d017c`，共核验 555 个配套文件的 SHA256。
- 实际桌面：`C:\Users\molian\Desktop`。原“Agent Bridge 桌面管理器”快捷方式已更新到新目录下的 `desktop\AgentBridge.Desktop.exe`。
- 旧窗口通过自身 `--close-for-update` 正常退出，没有按进程名结束其它程序。
- 新 CLI 的 `desktop status`、`desktop scan` 均返回退出码 0、`protocolVersion: 1`、`ok: true`；读取到原管理员与已有 Agent。
- 在用户交互会话 2 实际启动桌面快捷方式，使用 Windows UI Automation 验证三个页面：身份显示原管理员和 Owner；诊断中的 CLI 路径指向新配套；重新扫描完成并显示 WorkBuddy，未出现“JSON 无效”或空 CLI 错误。验证结束保留窗口供用户查看。
- 新界面进程 PID 为 11404；原后台 PID 11084 保持运行，没有升级或重启后台及桌面 Agent。
- 已有 `aba` 登录任务指向原安装目录，便携程序保守地将其识别为未核验的自启入口，因此自启开关暂不可修改；状态、身份和扫描正常。没有改写该任务。
- 本轮交付便携程序，不生成或交付新 MSI，不发布 npm。桌面已有 MSI 未更换。
