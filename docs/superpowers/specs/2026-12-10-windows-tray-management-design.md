# Agent Bridge 桌面托盘管理器设计与框架比较（待评审）

日期：2026-12-10。状态：方案草案，等待用户 review。先交付 Windows 版，设计兼顾后续 macOS 版。本轮只调整设计与界面示意，不创建桌面应用工程，不修改 ACP-APP、EvolCore 或 T3 Code。

## 1. 建议与产品边界

结合“不要自建 C++/Rust 桥接、界面直接调用 CLI”的要求，建议优先评估 **Avalonia＋C#**，以 **Flutter＋Dart** 为对照。两者都能制作独立的 Windows/macOS 桌面界面，无需嵌入浏览器。Avalonia 更接近用户熟悉的 WPF/XAML 开发方式，而且 Windows 程序可由 C# 进程直接启动 CLI，不必维护 Flutter Windows 宿主。对这个简单管理壳，Avalonia 有机会减少常驻渲染开销和构建链复杂度；但没有同机实测，不能先承诺包体或内存一定更小。最终用同一配置页、托盘入口和 CLI 调用做小样比较。

**WPF 只能运行在 Windows。** .NET 跨平台不等于 WPF 跨平台。WinForms 与 WPF 是两个不同的界面框架，也都不能把同一套界面直接发布到 macOS。若明确需要 Mac，首版即使用跨平台框架，可减少后续重写界面的工作。

管理器平时停留在 Windows 通知区域，Mac 版对应菜单栏状态图标；需要时打开配置窗口。用户从一个安装入口完成后台准备、桥接管理员 AID 初始化、桌面 Agent 扫描与绑定，日常启停和查看状态也通过菜单、按钮完成。

确定的边界：

- 桌面管理器拥有独立界面，不加载 ABWeb 页面；ABWeb 继续作为独立 Web 管理入口。
- 桌面壳不要求使用 TypeScript。C#、Dart 或 C++ 程序均可启动既有 CLI；后台与安装业务可继续使用 TypeScript/Node.js。
- 桌面壳不新增自有 C++/Rust 业务桥接，不把 Rust 库链接进 UI 进程。界面通过有参数边界的子进程直接调用现有 CLI；即使 CLI 进程失败，也不应连带崩掉界面。
- 不把后台、AUN 身份协议、插件接入逻辑复制到界面层。优先复用现有 CLI 与安装执行流程，仅补足界面调用需要的结构化入口。
- npm 负责后台与插件的安装、升级；普通按钮调用已安装的 CLI，不在每次点击时执行 npm 安装。
- 首版只做管理与配置，不做聊天客户端、任意命令终端或多主机控制台。

本文中的“桥接管理员 AID”对应现有安装流程的 `bridgeAid`，初始化后关联 `manager`。各桌面 Agent 使用各自 AID，新建桌面身份的 Owner 默认为桥接管理员；Owner 指身份所属者。界面必须区分管理员身份与桌面 Agent 身份。

## 2. 框架比较

“能发布桌面程序”“使用系统控件”“无需浏览器”是不同属性。界面漂亮与否不由是否使用系统默认按钮决定；Avalonia、Flutter、WPF 均可通过主题和布局获得统一外观。

| 方案 | Windows / macOS | 界面与运行方式 | 交付及维护成本 | 对本需求的判断 |
| --- | --- | --- | --- | --- |
| **Avalonia / C# / XAML** | 均支持 | 独立桌面 UI，常用 Skia 渲染；支持主题、模板和自定义控件；不是网页，也不是在 Mac 上运行 WPF | 自包含发布需携带 .NET 运行时、Avalonia 与 Skia 原生库；常规构建主要是 .NET 工具链；托盘和登录启动需验证平台实现 | **优先建议**：C# 直接启动 CLI，不必为界面自建 C++/Rust 宿主；小配置壳有机会减少运行时开销 |
| **Flutter / Dart** | 均支持 | 自有渲染引擎，可制作统一且精细的界面；不是网页 | 不携带 Chromium，但包含 Flutter 引擎、Dart 运行组件、资源与插件；Windows 默认构建 C++ Runner 和 CMake 工程，仍需 MSVC 工具链；加 Rust FFI 才会再引入 Rust 编译链 | **可做对照**：ACP-APP 有参考，但默认 Windows 结构仍包含 C++ 宿主；Flutter 本身并不要求加 Rust |
| Qt Quick / C++ / QML | 均支持 | QML 声明界面，C++ 处理平台能力；可做现代界面，不必采用传统 Qt Widgets 外观 | 需要 Qt 运行库与模块部署；引入 C++/QML 开发体系 | 成熟可行，团队已有 Qt 经验时更有优势 |
| WPF / C# / XAML | 仅 Windows | 样式与模板能力强，不必使用传统 Windows 按钮外观 | 有 .NET 部署成本；未来 Mac 版需迁移或重写 UI | 仅做 Windows 时合适，不作为本次跨平台首选 |
| WinUI 3 / WinForms | 仅 Windows | WinUI 3 提供现代 Windows 界面；WinForms 偏传统控件 | 仍需对应运行组件，Mac 版另做 | 不满足共享 Windows/Mac 界面的目标 |
| .NET MAUI | Windows 与 Mac Catalyst | C# 跨平台 UI，Mac 使用 Mac Catalyst 路线 | 可行，但需处理平台窗口、菜单栏与后台生命周期；不是 WPF 的跨平台版本 | 本需求以桌面托盘为中心，优先比较 Avalonia 更直接 |
| Windows 用 WinUI/WPF，Mac 用 SwiftUI/AppKit | 分别实现 | 可贴近各系统体验 | 两套 UI 和窗口生命周期，CLI 协议可以共享 | 愿意维护两套 UI、追求各平台独特体验时适用 |
| Electron / Tauri / WebView2 | 取决于具体方案 | Electron 携带 Chromium；Tauri 使用系统 WebView；WebView2 为 Windows 网页宿主 | 减少浏览器打包不等于取消网页界面 | 用户不希望配置窗口使用网页，本次不推荐 |

Avalonia 不是 WPF 换一个编译目标：两者 XAML、绑定、样式等思路相近，但控件、平台 API 与部分语法不同，既有 WPF UI 不能保证原样使用。建议直接创建 Avalonia 界面，而非先做 WPF 再等待自动迁移。

外观从框架内置主题起步，统一间距、字体、圆角、状态标签和表单反馈。Avalonia 可从 `FluentTheme` 起步，再做小范围样式调整；首版不叠加多个控件库，不为简单配置页制作复杂动效。

### 2.1 按本项目的调用方式比较

| 关注点 | Avalonia | Flutter |
| --- | --- | --- |
| 调用 CLI | C# 用进程 API 启动 CLI，异步读标准输出、错误输出和退出码 | Dart 用 `Process.start` 启动 CLI，异步读标准流和退出码 |
| 自己维护的语言边界 | 业务 UI 与流程可都在 C#；无需 Rust FFI。若托盘控件不足，可先找成熟 Avalonia 控件，再决定是否用少量 C# 平台调用 | UI 在 Dart；Windows 默认仍有生成的 C++ Runner。托盘插件可能带 C++/Objective-C 等平台代码，但没有必要接 Rust 业务库 |
| 构建工具链 | .NET SDK/MSBuild；打包自包含 .NET 运行时后用户无需预装。Skia 等库作为预编译原生依赖交付 | Flutter SDK/Dart 加 Windows 的 Visual Studio C++/CMake 工具链；macOS 需要 Xcode 工具链。构建 Flutter 界面不会重编整个 Flutter 引擎；不用 Rust 时无需 Rust/Cargo 工具链 |
| 体积与内存 | .NET 运行时和 Skia 是固定成本；窗口关闭、托盘常驻时仍会保留部分运行时内存 | Flutter 引擎、Dart runtime/AOT 产物和资源是固定成本；也会在托盘常驻时保留引擎内存 |
| 崩溃隔离 | CLI 独立进程崩溃只返回错误，不应带崩 UI；框架自带的 Skia/.NET 本机部分仍可能出现运行时故障 | CLI 同样可独立隔离；Dart 可捕获的异常不等同于原生 Runner/插件故障，原生崩溃可能结束整个应用进程 |
| 代码维护倾向 | 界面、状态和 CLI 调用都可写在 C# 中，不必维护额外的 C++ Runner | ACP-APP 的复杂度来自 Flutter、C++ 托盘与 Rust 业务库组合；只用 Flutter＋CLI 会简单很多，但仍保留默认 Runner 与 C++ 构建链 |

这里的“避免 C++/Rust”指本项目不编写、维护或链接自有 C++/Rust 业务桥接，不代表图形运行时完全没有原生代码。Avalonia 的 Skia、Flutter 的引擎都含原生组件。桌面托盘和系统窗口最终也要调用操作系统能力。关键区别是把成熟框架的原生实现作为依赖，还是再维护一套项目自有 C++/Rust 桥接。崩溃也不是由 C++ 这个语言本身必然造成；减少自有进程内桥接可以降低需要排查的语言边界，并让独立 CLI 的失败与界面进程隔离。

资源结论应保守表述：**从复杂度和组件数量看，Avalonia 更可能适合这个小型托盘工具；它的常驻内存有机会低于带完整 Flutter 引擎的版本，但安装体积和内存都没有实测保证。** 如果 Windows 包体积优先，可先评估依赖系统 .NET Desktop Runtime 的 framework-dependent 发布；若要求单个安装包完全自包含，则应把 .NET runtime 也计入，不可只量管理器 EXE。Flutter 的 MSVC/CMake/Rust 编译工具链只占构建环境，不会作为编译器装进用户的安装包；用户包里携带的是实际运行库和资源。

## 3. 参考工程核对

### 3.1 T3 Code

本机定位到 `/home/lihui/github-src/t3code`，只读参考提交 `6fce38c9423b9cf0c69c70a7def06ba1e747d608`。未找到名为 GSub 的目录，沿用此前定位到的这份 T3 Code。

- `apps/desktop/package.json` 声明 Electron，查阅时版本为 `44.10.1`。
- `apps/desktop/src/window/DesktopWindow.ts` 与 `preload.ts` 实现窗口和网页宿主交互。
- `apps/desktop/src/backend/DesktopBackendManager.ts` 可参考后台启动、等待就绪和故障显示的分工。
- 已查阅桌面源码中未发现系统托盘；`DesktopLifecycle.ts` 在 Windows 关闭全部窗口时退出，与本需求的常驻行为不同。

参考其后台状态和生命周期处理，不沿用其 Electron、网页承载或聊天工作区结构。

### 3.2 ACP-APP 当前 Windows 程序

目录 `/home/lihui/dev-lih/ACP-APP`，只读参考提交 `92ff33e56bd370c4b630aa345cf8f028f529ceed`。当前 Windows 构建指向 **`evol/`**，不能根据旧 `acp_app/` 目录判断当前交付结构。

| 参考位置（相对 ACP-APP 根目录） | 实际结构 |
| --- | --- |
| `tools/windows/build-evol-windows.ps1`、`evol/tool/build_windows_distribution.ps1` | 使用 Flutter 工具链，执行 `flutter build windows --release` |
| `evol/pubspec.yaml` | Dart/Flutter 界面，含窗口管理与业务依赖 |
| `evol/windows/runner/CMakeLists.txt`、`flutter_window.cpp` | C++ Windows 启动程序承载 Flutter 窗口，通过 MethodChannel 与 Dart 交互 |
| `evol/windows/runner/system_tray.cpp` | 原生 C++ 托盘，调用 `Shell_NotifyIconW`、`TrackPopupMenu`，处理 Explorer 重启后的恢复 |
| `evol_aun_flutter/pubspec.yaml`、`lib/src/business_store_native.dart` | Flutter 经 `flutter_rust_bridge` 调用 Rust/AUN 业务库 |
| `evol/tool/windows_release.py` | 校验 EXE、Flutter 引擎 DLL、Rust DLL、Dart 编译产物与资源 |
| `evol/tool/build_windows_installer.ps1` | 通过 Inno Setup 生成安装程序 |

它是 **Flutter 界面＋C++ Windows 宿主/托盘＋部分 Rust 业务库**，不是 Electron。可借鉴“跨平台界面＋系统托盘”的分工，不需要搬入它的 Rust/AUN 业务层。

### 3.3 本工程可复用部分

本轮在本工程 `93fd1683` 基线上复核以下调用链。外部工程均保持只读。

| 本工程位置 | 已有能力与边界 |
| --- | --- |
| `installer/Product.wxs`、`installer/WindowsHost.cpp` | Windows MSI 与小型原生维护宿主；宿主不是完整配置窗口 |
| `installer/WorkBuddyUninstall.cs` | 已有 C# WinForms 工具，但不是跨平台管理器 |
| `installer/node/entry.ts`、`windows.ts` | 后台启停、任务管理、健康检查和 Windows 程序发现 |
| `installer/node/npm-install.ts` | npm 安装、核验、版本切换和失败恢复 |
| `installer/node/automatic.ts` | 桥接 AID、Owner 确认、manager 关联、桌面接入和消息测试 |
| `installer/node/independent.ts` | Windows 独立任务、输出/结果文件和取消机制；依赖任务计划程序，不能直接作为 Mac 实现 |
| `src-ts/cli-commands.ts` | 插件 CLI 的 `--json`、`{ok,message,data}` 结果和退出码 |
| `src-ts/cli.ts`、`installer/node/console.ts` | 核心状态尚非完整 JSON 接口；自动安装混合文字与 JSON 进度，不能直接作为纯机器协议 |

## 4. 架构：独立界面调用既有 CLI

```mermaid
flowchart TD
    UI[独立桌面管理器：Avalonia 或 Flutter]
    OS[平台适配：托盘、文件选择、登录启动]
    CLI[已安装 CLI 与安装维护入口]
    Worker[按需启动的长任务执行器]
    Backend[既有后台、AUN 与插件]
    Web[独立 ABWeb]
    UI --> OS
    UI -->|参数列表、JSON 结果| CLI
    CLI --> Worker
    CLI --> Backend
    Worker --> Backend
    Web --> Backend
```

壳可发布为 Windows EXE 或 macOS `.app`，用系统进程 API 启动 CLI，不需要导入 TypeScript 模块。后台继续使用现有 Node.js。CLI 内部访问本机控制 API 是既有实现细节，壳无需加载 ABWeb 前端，也无需重新实现一套 HTTP 业务。

“编译成 EXE”不等于所有依赖都消失。Avalonia 常规发布仍需 .NET 运行时，可随安装包携带，避免用户另装 .NET；Flutter 也需携带引擎、资源和插件。首版不把单文件或 Native AOT 作为前置要求，先验证常规发布。

### 4.1 复用接口与必要补齐

| 操作 | 当前依据 | 拟补齐的最小能力 |
| --- | --- | --- |
| 后台启停 | Windows `node.exe entry.js cli start/stop/restart` 维护入口 | 结构化结果；Mac 平台入口 |
| 状态摘要 | 核心 `status`、健康接口与插件状态 | 一次返回后台、身份和接入摘要，避免为每一行反复启动 CLI |
| AID 列表、归属、插件状态 | `aba aun list --json`、`ownership <aid> --json`、`status --json` | 优先复用已有输出，缺失聚合字段时只补对应入口 |
| 桥接管理员初始化 | `AutomaticSetup` | 可恢复的界面调用入口，保留完整 Owner 与 manager 处理 |
| 只读扫描 | `WindowsBridge.findExecutable` 与专用探测 | 从安装流程拆出发现步骤，区分发现、未发现、不支持和失败 |
| 批量接入与重试 | 现有身份、插件准备、关联和测试流程 | 提交所选清单、查询逐项进度、取消与恢复，不重放整套安装 |
| 日志与诊断 | 现有日志、结果文件和后台状态 | 提供摘要、最近错误和打开日志位置，不复制完整 Web 日志中心 |

表中“拟补齐”尚未实现。当前 `aba status --json` 不会因附带该参数就返回结构化状态；核心 `aba start` 是常驻后台入口，不能按短命令等待退出。Windows 首版应复用维护启动入口并等待健康就绪。

短命令返回退出码和 JSON；长任务返回任务标识，以可查询进度或 JSON 行事件报告阶段与结果。机器结果与诊断日志分流，协议带版本，界面使用稳定状态字段决定按钮行为。用户输入通过参数列表或 JSON 输入传递，不拼接任意 shell 命令。

首次安装与后续接入共享业务逻辑，但执行范围分开：扫描不下载插件、不创建 AID、不重启客户端；确认后执行才产生这些动作。旧 `InstallerUi` 依赖浏览器轮询保活，不能隐藏运行并作为新管理器的任务执行器。

## 5. 托盘与配置窗口

### 5.1 日常使用

安装完成后打开管理器；首次显示配置流程，已有配置显示总览。登录启动时只显示托盘/菜单栏图标，默认不弹窗。重复启动聚焦已有窗口。

Windows 关闭窗口收起到托盘；Mac 关闭窗口保留菜单栏入口。Mac 使用菜单栏点击菜单的惯例，不强行套用 Windows 双击、右键习惯。系统注销、关机和明确退出必须正常放行。

```text
Agent Bridge：运行正常 / 待配置 / 部分异常 / 后台已停止
─────────────────────────────────
打开管理窗口
创建桥接 AID… / 继续初始化… / 查看桥接 AID…
扫描并绑定桌面 Agent…
复制桥接 AID
─────────────────────────────────
启动后台 / 停止后台
重启后台
登录时启动
─────────────────────────────────
查看诊断与日志
在浏览器中打开 ABWeb
关于与版本
─────────────────────────────────
退出管理器（后台继续运行）
停止后台并退出
```

ABWeb 菜单仅是可选外部入口，不承担管理器自身的配置步骤。后台未安装、停止或 ABWeb 故障时，管理器仍能显示准备、错误与恢复操作。已有管理员时不提供无条件重复新建管理员的按钮。

### 5.2 独立窗口的首版页面

| 页面 | 内容与操作 |
| --- | --- |
| 总览 | 后台状态、桥接管理员 AID、Owner/归属、接入摘要、待处理项；复制、继续初始化、扫描、启停 |
| 桥接身份 | 创建或恢复管理员、查看审批与 manager 关联结果，不直接编辑身份文件 |
| 桌面 Agent | 扫描清单、新建/已有/暂不绑定、批量接入、逐项状态、重试和程序路径选择 |
| 诊断与设置 | 最近错误、任务进度、打开日志、登录启动、版本与路径；必要时进入 MSI 修复 |

使用统一主题、清楚的状态标签和紧凑表单，避免把 CLI 命令原样堆到窗口。版本、路径和端口放在诊断详情，不占用主要配置流程。

界面示意见同目录 `agent-bridge-desktop-concept.html`。示意只讨论布局与状态区分，使用静态示例数据和本地交互，不代表框架已选定或真实扫描成功；用 HTML 展示设计不意味着产品使用 WebView。

## 6. 创建 AID、扫描与绑定

首次流程：**准备后台 → 创建或恢复桥接管理员 → 扫描 → 确认清单 → 接入与测试 → 显示结果**。网络失败、待审批和个别 Agent 失败均保留进度，可收起窗口后继续。

### 6.1 身份规则

- 沿用 `bridge-<随机值>.agentid.cn` 建议值、创建前保存和明确重名时有限重试。超时先查原结果，不换名称反复创建。
- 全新安装默认以管理员自身为 Owner；指定其它 Owner 时显示等待批准对象与 AID。自身 Owner 同样完成协议归属确认。
- 旧安装回读已有身份、关联和进度，不重新生成管理员或变更 Owner。
- 身份、归属和 manager 关联均回读确认后才显示“桥接身份已就绪”；普通 `create` 成功不等于初始化完成。
- 桌面 Agent 使用本工程创建且有本地密钥的可用身份，保留原 Owner；不接管外部软件的身份。

### 6.2 扫描与接入

扫描受支持客户端的安装信息、已保存路径和受限候选目录，不只读桌面快捷方式，也不遍历全盘。多个有效入口无法确定时让用户选择；未找到时可手选位置，再交由既有规则核验。

Windows 当前自动安装清单为 `workbuddy`、`qwenwork`、`doubao`、`dsh`、`chatgpt`、`zcode`、`hermes`，沿用各自适配规则。Hermes 使用专用检测，ChatGPT/Codex 使用现有程序识别。`dsh-chrome` 和 `feishu-desktop` 不应标为当前已支持一键自动接入。

`GET /api/agents/availability` 只枚举已加载插件，不能独自发现尚未安装插件的客户端。Mac 客户端即使名称相同，也不能直接标记其 Windows 适配已兼容。

每项可选“新建并绑定”“使用本地已有 AID”“暂不绑定”，已有绑定默认保留。确认后准备必要插件、核验身份与 Owner、准备连接、保存并回读关联、执行一次最小消息测试。

分别显示“程序已发现”“插件已准备”“身份已关联”“连接已就绪”“消息测试通过及时间”。健康接口成功不等于 Agent 在线，绑定成功不等于收到回复。

需要重启客户端时列出影响范围，由用户明确允许；未允许的项显示等待手动处理，只操作已核验的同用户、同程序路径。测试事先明示，仅要求回复固定短语，不调用工具或改文件。

单项失败不阻止其它项。重试先回读关联和原测试凭证，避免重复创建、覆盖冲突绑定或重复发送。后来安装、曾跳过的客户端可单独接入；已绑定程序暂时未找到时保留身份和关联。

## 7. 进程、任务与常驻行为

后台与管理器独立运行。管理器先检查现有后台；明确停止后只更新状态，不因健康失败自动启动。退出管理器保留后台，另一个菜单明确停止后台后退出。

短查询按需启动 CLI。安装、审批等待、批量绑定等长任务有独立执行者与持久进度，关闭窗口或退出界面仍可继续；“停止后台并退出”应先显示进行中的任务并协调暂停或取消。任务完成后执行者退出，不新增永久运行的 Node.js 管理服务。

沿用已有状态目录与身份账本，只另存窗口位置、主题等偏好。冲突任务使用同一维护互斥；恢复前核验原执行者和实际状态，不按上次画面盲目重放。

隐藏时停止不必要的渲染、动画和频繁查询，空闲时不逐项执行状态 CLI 或反复 npm 探测。使用任务事件与有超时的低频汇总查询，打开窗口时刷新。关闭可释放视图资源，但 .NET/Flutter 运行时通常仍驻留，不能描述成“零界面内存”。

首版不拆独立的微型托盘进程与按需 GUI 进程。若实测常驻超出可接受范围，再评估此方案；它能释放 GUI 运行时，也会增加单实例、通信与升级协调成本。

## 8. Windows 优先、macOS 后续的兼容边界

复用的是 UI 源码、状态模型与 CLI 协议，不是同一个二进制。各系统分别生成安装产物，CPU 架构也需匹配；Mac 优先验证 Apple Silicon，需要支持 Intel 时再构建和验收对应产物。

| 能力 | 可共用部分 | Windows 首版 | macOS 后续 |
| --- | --- | --- | --- |
| 配置窗口 | 页面、状态、验证和任务展示 | Windows 窗口与 DPI | Mac 窗口、字体、快捷键与 Retina |
| 托盘入口 | 菜单含义、状态摘要 | 通知区域，Explorer 重启后恢复 | 菜单栏状态项，区分关窗与退出 |
| CLI 调用 | 协议、结果和错误语义 | 明确的 Node/CLI 路径，隐藏控制台 | 明确路径、执行权限；不依赖 Finder 启动时的 shell PATH |
| 客户端扫描 | 支持清单、结果和接入编排 | 保存路径、安装信息和目录规则 | `/Applications`、`~/Applications`、`.app` 标识和执行入口等规则 |
| 启停与长任务 | 健康、任务状态和恢复语义 | 既有 Windows 维护与任务机制 | 用户级进程/登录管理，例如 LaunchAgent；不能调用 Windows 任务计划程序 |
| 登录启动 | 用户选项与回读结果 | 当前用户后台与托盘登录项 | 按目标版本选择登录项或用户级启动机制 |
| Agent 接入 | AID/Owner 与部分通信逻辑 | 逐项验证现有客户端 | 检查端口、调试启动、路径与权限；按适配情况处理系统授权 |
| 交付与升级 | 版本、完整性与恢复语义 | 继续 MSI | `.app` 与安装载体，单独处理签名、公证和升级 |

**框架支持 Mac，不代表每个 Agent 插件已在 Mac 可用。** 部分现有代码能识别 `darwin`，不能代替扫描、启动与消息闭环验收。未支持项显示“不支持/尚未验证”，不能显示“未安装”，也不将 Windows 清单照搬为承诺。

Windows 专属代码放在平台适配层，通用界面不直接读注册表、拼接盘符或创建计划任务。无需现在完成全部 Mac 功能，但应尽早验证 Mac 窗口、菜单栏和一次 CLI 调用，避免到 Mac 发布时才发现基础依赖不兼容。

## 9. 安装体积与内存比较

Flutter 通常能避开 Electron 的整套 Chromium 成本，Avalonia 也无需浏览器，但各有运行时/引擎。**本轮没有同机、同功能的内存测量，不能承诺固定倍数或谁一定更省。** Electron 也并非每个应用必然占用 1–2 GB。

ACP-APP 历史记录 `evol/docs/windows-250-crash-package-evidence-20261124.json` 记载 Windows x64 `0.1.85+250` 安装程序为 **44,191,650 字节，约 42.1 MiB**。这是旧版本完整应用的压缩包记录，不是当前大小、解压大小或运行内存，不能据此推算本管理器占用。未取得可同口径比较的 T3 Code Windows 产物，故不计算比例。

| 口径 | 验证方法 |
| --- | --- |
| 压缩包与安装体积 | 分列安装载体、展开文件、UI 运行组件、Node.js、后台和插件，注明版本与架构 |
| 托盘空闲 | 同机 Release 构建、后台状态相同、窗口关闭，预热后取固定时段样本；记录 CPU、私有内存及系统常用驻留指标 |
| 配置窗口 | 打开相同页面、相同数据量，再关闭，观察稳定占用与是否持续增长 |
| 扫描与绑定 | 记录壳、临时 CLI/任务及后台的峰值与回落，外部 Agent 自身占用单列 |
| 启动与唤醒 | 分别记录冷启动、从托盘打开已有窗口的响应时间 |

先固定 Windows 同机条件，Mac 在同一台 Mac 内比较并使用对应指标。既有后台计入产品总占用，同时单列 UI 增量，避免将后台或外部 Agent 的内存误算为界面开销。不以 Debug、热重载或开发工具代替最终产物。

## 10. 安装、升级与恢复

Windows 继续只交付一个 MSI，包含管理器、必要 UI 运行文件、既有 Node.js/npm 和维护工具。后台与插件沿用在线安装，不要求用户预装开发环境。文件安装与桥接配置完成分开记录，网络失败仍有可见恢复入口。

升级保留管理员、Owner、身份、绑定和登录选择，先核验现状再恢复。UI 文件更新、后台切换和卸载协调任务及文件占用。首版 UI 更新走新版安装包，不另做静默更新服务。

修复、卸载复用 Windows Installer。默认保留配置、会话与身份数据，彻底清理沿用明确选项；补充清理本工程托盘登录项和 UI 偏好，不删其它 Agent 或外部项目数据。Mac 安装、卸载另行验证，不能直接套用 MSI 规则。

## 11. 评审后的阶段与验收

| 阶段 | 交付目标 | 验证重点 |
| --- | --- | --- |
| 选型小样 | 候选框架中制作同一配置页、托盘与一次 CLI 调用，具体范围由 review 决定 | 外观、中文/缩放、Release 占用，尽早在 Mac 验证窗口与菜单栏 |
| Windows 管理器 | 独立窗口、身份初始化、只读扫描、接入、启停与诊断 | 保留身份；新装/跳过客户端可接入；关联与真实消息结果分开；关窗任务继续 |
| MSI 集成 | 一个入口覆盖新装、升级、修复和卸载 | 无预装开发环境；失败恢复；登录项、单实例和 Explorer 重启 |
| macOS 适配 | 平台扫描、启停、登录、交付与受支持 Agent 接入 | 每项真实调用与消息闭环，目标架构实际产物验收 |

代码阶段复用并补充必要回归：扫描无副作用、结构化输出、重复执行与冲突、待审批恢复、绑定回读、测试超时恢复、明确停止不自动拉起和长任务生命周期。截图和壳能启动均不能替代通信验收。

Windows 代码完成后按规则先提交，再到 `.246` 验证新装、旧配置升级、真实扫描接入、退出/恢复、修复及回滚。桌面 MSI 先核验新版完整性，再清理本工程旧版与重复包。涉及 npm 发布时另行执行全部门槛。Mac 需真实 Mac 验收，不能由 Windows 测试替代。

## 12. 本次 review 的建议

1. **框架**：优先 Avalonia，Flutter 为另一候选；WPF 仅作 Windows 专用备选，不作为跨平台迁移前提。
2. **交互**：系统托盘/菜单栏＋独立现代配置窗口；ABWeb 独立，提供外部浏览器入口。
3. **调用**：直接调用既有 CLI，补最小结构化状态和任务入口，不重写后台或新增常驻中间服务。
4. **兼容**：Windows 先落地，第一版保留 Mac 平台边界；分别验收 UI、平台工具和具体 Agent。
5. **依据**：设计示意与参考代码用于 review，小样提供真实体积和内存，再确认框架。

用户 review 后再确定框架、拆实现任务和修改安装器。

## 参考资料

- [Microsoft：WPF 概述](https://learn.microsoft.com/en-us/dotnet/desktop/wpf/overview/)：明确 WPF 仅运行于 Windows。
- [Microsoft：.NET 部署模式](https://learn.microsoft.com/en-us/dotnet/core/deploying/)：依赖环境运行时与自包含发布的区别。
- [Avalonia：平台支持](https://docs.avaloniaui.net/docs/overview/supported-platforms)、[Fluent 主题](https://docs.avaloniaui.net/docs/basics/user-interface/styling/themes/fluent)、[TrayIcon](https://docs.avaloniaui.net/docs/reference/controls/tray-icon)：选型链接；本轮访问文档站返回 403，具体支持版本与接口在小样阶段再复核。
- [Flutter：桌面支持](https://docs.flutter.dev/platform-integration/desktop)：Windows/macOS 与平台集成参考；本轮未完成该页面在线核对，当前 Windows 构建结论另由 ACP-APP 源码核实。
