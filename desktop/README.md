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

## 兼容性与资源口径

首版交付 `win-x64`。Avalonia 的窗口代码可跨平台，但当前维护 CLI 的修改型操作、计划任务、登录启动及桌面客户端扫描仍是 Windows 适配；Mac 需要另行实现并真机验收。

本工程没有新增 C++/Rust UI 桥接层；Avalonia、Skia 及 .NET 自身仍有原生运行库。展开包体与空闲进程内存必须按真实发布物测量；不能以开发缓存大小代表安装大小，也不能以框架名称推断与 Flutter 的量化差距。验收记录放在 `docs/validation/`。
