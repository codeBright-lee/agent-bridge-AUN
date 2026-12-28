# 桌面后台、插件与进程管理现状

**结论：独立 npm 包不等于独立进程。** `agent-bridge-aun` 是常驻后台；AUN 通道、WorkBuddy 和千问办公都是这个 Node.js 后台加载的模块，不是各自的服务进程，也没有各自的专用工作线程。真正跨进程的是桌面维护入口、外部桌面客户端，以及按需运行的 CLI。

## 启动与调用关系

| 对象 | 实际运行方式 | 调用边界 |
| --- | --- | --- |
| Agent Bridge 桌面 | 独立的 `agent-bridge-desktop.exe` | 需要维护或查询时启动短时 Node.js CLI，使用标准输入输出传递 JSON；需要访问后台时，CLI 调用后台的 HTTP API。 |
| `agent-bridge-aun` | 常驻 Node.js daemon，拥有自己的 PID 和监听端口 | 同一个 daemon 提供控制 API，并用 `PluginManager` 加载和管理插件。Windows 安装版有计划任务用于后台启动。 |
| `agent-bridge-auncore`（插件 ID `aun`） | daemon 内的 AUN 通道模块 | 在进程内加载 AUN SDK、维护各身份的网络连接；收到消息后交给同进程的路由与目标插件。一个 AID 不对应一个进程。 |
| `agent-bridge-workbuddy` | daemon 内的 WorkBuddy 适配模块 | 桌面模式通过 CDP（Chromium DevTools 协议）的 WebSocket 调用独立的 WorkBuddy 客户端；CLI 模式按请求启动短时 Node.js 子进程并读取输出，不是常驻 RPC 服务。`auto` 检测到可用 CLI 时可选用 CLI。 |
| `agent-bridge-qwenwork` | daemon 内的千问办公适配模块 | 本机桌面模式通过 CDP WebSocket 调用独立的 `QwenWorkCN.exe`；若配置 `relayTarget: dsh`，先在 daemon 内调用 DSH 插件，不要求本机千问进程。 |

插件入口由 `PluginManager` 用 `createRequire` 加载；插件之间的 `callPlugin` 直接交给同一个管理器执行，不经过 HTTP、跨进程 RPC 或插件专属线程。插件可以单独重载模块，但重启 daemon 会影响它加载的所有插件。WorkBuddy 和千问客户端则可以有自己的主进程和多个辅助进程；这不代表有多个插件实例。

## `.246` 只读核对

2026 年 12 月 28 日（北京时间），比对了 Windows 进程、后台 `daemon-address.json` 和本机控制 API。以下 PID 只代表核对时刻，不应写死在界面里。

| 对象 | 核对结果 |
| --- | --- |
| Agent Bridge 桌面 | 交互会话 `2` 中运行 `1.0.177`，PID `26808`。 |
| 常驻后台 | `node.exe`，版本 `1.0.123`，PID `26872`，端口 `26107`；`/api/health` 返回 `ok`。 |
| AUN 通道插件 | `1.0.108`；插件列表为 `ready`，但单独的健康接口为 `degraded`，同时报告有已连接的身份。 |
| WorkBuddy | 插件 `1.1.61`，健康接口为 `ready`，传输为 `cdp`；另有 `WorkBuddy-app.exe` 主进程 PID `8492` 和多个客户端子进程。 |
| 千问办公 | 插件 `1.0.52`，健康接口为 `ready`，未报告 DSH 中继；另有 `QwenWorkCN.exe` 主进程 PID `1540` 和多个客户端子进程。 |

这里能看到三个不同的问题：**进程在不在、插件有没有加载、连接是否健康**。后台 `ok` 不能替代插件健康检查，插件列表的 `ready` 也不能替代单独的连接状态。

## 进程管理建议

如果后续要加界面，建议先在「诊断与设置」增加一张只读的「运行状态」表，不另造一个 Windows 任务管理器：

- **进程行**：展示当前安装实例的后台和已关联的本机客户端。显示名称、PID、版本、启动时间、可执行路径；详情只展示脱敏后的诊断参数。客户端默认一应用一行，不逐条展开渲染、GPU 等辅助进程。桌面自身版本可沿用「关于」。
- **插件状态**：在后台行下面列出 AUN、WorkBuddy、千问的版本、加载状态、健康状态和接入方式；不给插件分配不存在的 PID，也不提供「结束插件进程」操作。短时 CLI 不列为常驻进程，出错时到诊断日志查看。
- **数据来源**：复用 Windows 维护层的进程核对、`daemon-address.json`、`/api/health`、`/api/plugins` 和 `/api/plugins/{id}/health`。只能确认健康、不能确认进程归属时，显示「进程未核实」，不要按进程名随便关联。默认不显示完整命令行、环境变量、令牌或任务正文。
- **操作边界**：首版只读。后续需要重启时，后台用已有启停入口，插件用重载，客户端用已有的客户端恢复入口；对用户自行启动的程序只展示状态，不提供强制结束。

## npm 版本与本机试装

- **为何看到两个桌面版本**：`.246` 跑的是 `1.0.177`；本次查询 npm 的 `stable` 为 `1.0.179`，它来自 `f42f10f1`，当时源码里的桌面版本也确实是 `1.0.179`。包含新好友申请表的 `041b073e` 是之后的提交，不能以同一个正式版本覆盖已发布产物。发布渠道、当前运行版本和本地源码是三件事。
- **正式发布**：同一组件的 npm 版本与对应源码、构建清单和界面展示保持一致，不为本机试装反复递增正式号。后台和各独立插件可以各自维护版本，不要求所有包同号。
- **插件试装**：例如计划发 `1.0.180`，候选用 `1.0.180-test.1`、`1.0.180-test.2`。包清单与插件清单使用同一个候选号，在本地 `npm pack` 后用 `npm install --prefix <隔离安装目录> --no-save --ignore-scripts <本地包.tgz>` 试装，不发公共 registry。安装后要让测试 daemon 从该目录发现插件，再用插件接口核对实际加载的版本；仅看到 npm 安装成功不算验收。若使用托管目录布局，安装前缀为 `<测试状态目录>/npm/<包名>`。现有控制 API 的 npm 安装入口只接收包名和版本，不直接收 `.tgz` 路径。
- **隔离与升级**：使用隔离的测试状态、端口、身份和客户端配置，不覆盖正在运行的正式实例；不要指望 `1.0.179-test.1` 自动盖过 `1.0.179`。验收后才发无后缀的正式版本，同一基线的正式版高于其测试版。
- **桌面例外**：当前 Windows 桌面自更新器只接受三段数字，不能拿 `-test.1` 直接走正式更新通道。桌面试装先用隔离载荷、测试文件名和构建提交标识候选，或另行验证预发布通道后再启用；不改动 `stable` 来给一台机器演示。

## 源码入口

- [后台启动与 PID 写入](../src-ts/cli.ts#L338)、[插件调用](../src-ts/plugin-manager.ts#L602)、[插件模块加载](../src-ts/plugin-manager.ts#L1742)、[托管插件发现](../src-ts/plugin-manager.ts#L1786)。
- [桌面维护 CLI](../desktop/AgentBridge.Desktop/CliClient.cs#L10)、[Windows 后台进程核对](../installer/node/windows.ts#L59)、[控制 API](../src-ts/control-server.ts#L188)。
- [AUN SDK 加载](../src-ts/plugins/aun/index.ts#L149)、[WorkBuddy CDP](../src-ts/plugins/workbuddy/cdp-client.ts#L404)、[WorkBuddy CLI](../src-ts/plugins/workbuddy/cli-client.ts#L15)、[千问 CDP](../src-ts/plugins/qwenwork/cdp-client.ts#L809)、[千问进程内中继](../src-ts/plugins/qwenwork/index.ts#L529)。
- [桌面版本校验](../desktop/AgentBridge.Desktop/DesktopUpdates.cs#L34)、[插件版本比较](../src-ts/version-manager.ts#L12)、[npm 发布说明](npm-publishing.md)。
