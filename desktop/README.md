# Agent Bridge 独立桌面管理器

使用 Avalonia 11.3.23 与 C#/.NET 10。界面不加载 ABWeb，也不内嵌浏览器。Windows 首版通过随安装包提供的 Node.js 调用既有安装维护业务；外部 ABWeb 入口始终在系统浏览器打开。

## 运行与验证

开发机需安装 .NET 10 SDK、Node.js，以及本工程 npm 依赖。先运行 `npm run build`，再运行：

```sh
dotnet run --project desktop/AgentBridge.Desktop.Tests -c Release
dotnet run --project desktop/AgentBridge.Desktop -- --install-root <安装目录>
```

开发期可额外传入 `--node <Node可执行文件>`、`--entry <编译后的installer/node/entry.js>`。优先使用显式安装目录，其次使用程序相邻的维护入口，再尝试本用户标准安装位置和 `~/.agent-bridge/paths.json`，避免解压版调用另一套旧 CLI。路径通过参数列表传递，不使用 shell 拼接。

窗口提供桥接身份、桌面 Agent、诊断与设置三个页面。扫描只查询客户端和既有关联；勾选客户端并点击确认后才进行安装或绑定。允许重启默认不勾选，接入任务包含现有安全测试消息。已有成功关联不能在此直接改绑。手选程序位置也需确认后才保存。

关闭窗口收起到托盘。托盘提供后台启停、扫描、复制 AID、日志和登录启动设置，以及“仅退出管理器”和“停止后台并退出”。长任务由维护 CLI 独立执行，管理器退出不会结束任务；重新打开后回读进度。取消会请求执行器在安全阶段停止，不强杀正在切换安装的进程。

## 自包含构建

先提交源码，再运行：

```sh
node scripts/build-desktop.mjs --dotnet <dotnet路径> --rid win-x64 --output <空输出目录>
node scripts/build-installer.mjs --source-commit <当前完整提交> --installer-version <新MSI版本> --native-helper <windows-host.exe> --desktop <桌面发布目录>
```

MSI 需要 Windows、WiX 和既有辅助程序。`--desktop` 为显式选项，不传时保留原在线安装向导路径。有桌面载荷时，开始菜单与安装配置入口打开此管理器；MSI 的修复与卸载仍保留。桌面发布目录含 .NET 运行时，无需用户额外安装 .NET。清单核对源码提交、桌面源码和全部发布文件哈希，拒绝混入旧文件。

`--tray` 表示登录后收起；`--close-for-update` 只向同用户、同安装/状态作用域的管理器请求退出并等待，供 MSI 释放文件。后台继续由原 CLI 管理。

## 维护协议

入口为 `node/entry.js desktop <操作>`，stdin 接收一个 JSON 对象，最多 1 MiB；stdout 返回一行 `{protocolVersion:1,ok,message,data}`。失败返回 `ok:false` 和非零退出码，诊断进入 stderr 与维护日志。C# 通过独立参数调用包内 Node.js，不解析日志或拼接 shell。

| 操作 | 输入 | 返回或行为 |
| --- | --- | --- |
| `status` | `{}` | `installed`、`running`、`bridgeAid`、`ownerAid`、`agents`、`task`、`autostart`、`autostartAvailable`、`logPath`、`webUrl`、`error`、`supported` |
| `scan` | `{}` | `agents` 数组，包含 `id`、`label`、`detected`，以及可选 `executablePath`、`aid`、`status`、`existingAids`、`error`；只读扫描 |
| `setup` | `{ "noAutostart": false }`，字段可省略 | 启动独立后台准备任务，返回 `task` |
| `onboard` | 管理员、Owner、显式客户端选择和重启许可 | 启动独立初始化/接入任务，返回 `task` |
| `task` | `{ "taskId": "任务凭证" }` | 回读 `task` |
| `cancel` | `{ "taskId": "任务凭证" }` | 请求执行器安全停止，返回最新 `task` |
| `start`、`stop`、`restart` | `{}` | 通过既有维护逻辑启停后台，返回状态 |
| `autostart` | `{ "enabled": true }` | 核验并修改本工程后台登录任务，返回回读值；管理器自身登录入口由 C# 同步设置 |

`onboard` 示例：

```json
{"bridgeAid":"bridge-demo.agentid.cn","ownerAid":"bridge-demo.agentid.cn","agents":{"qwenwork":{"mode":"create"}},"noDesktopRestart":true}
```

管理员和 Owner 可省略，沿用原配置或按既有规则创建。`agents` 与 `noDesktopRestart` 必须明确传入；空 `agents` 只初始化管理员。客户端 `mode` 支持 `create`、`bind`、`skip`；`bind` 必须给出本地已有 `aid`，手选程序可附 `executablePath`。未选客户端不参与安装、身份创建、重启和测试消息。

任务包含 `id`、`status`、`message`、`steps` 和可选 `error`。活动状态为 `running`，结束状态为 `completed`、`failed`、`cancelled`；等待执行和请求取消期间由 `message` 说明进度。任务记录保存在 `%LOCALAPPDATA%\mu-agent-bridge\desktop-runs\<作用域>`，作用域区分安装与状态目录；退出 UI 不结束执行器。取消后保留已完成阶段，后续接入复用既有安装进度。当前仅 Windows 支持修改操作。

## 兼容性与资源口径

首版交付 `win-x64`。Avalonia 的窗口代码可跨平台，但当前维护 CLI 的修改型操作、计划任务、登录启动及桌面客户端扫描仍是 Windows 适配；Mac 需要另行实现并真机验收。

本工程没有新增 C++/Rust UI 桥接层；Avalonia、Skia 及 .NET 自身仍有原生运行库。展开包体与空闲进程内存必须按真实发布物测量；不能以开发缓存大小代表安装大小，也不能以框架名称推断与 Flutter 的量化差距。验收记录放在 `docs/validation/`。
