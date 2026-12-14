# Avalonia 桌面管理器首版验收

2026-12-10 至 2026-12-11，按“小样、计划、代码实现”的顺序完成首版。使用 Avalonia 11.3.23、C#/.NET 10 和 FluentTheme，独立窗口与系统托盘调用本工程维护 CLI。ABWeb 继续由外部浏览器打开；没有新增 C++/Rust UI 桥接层，既有 Windows 系统辅助程序仍复用。

## 源码与交付物

- 分支：`feat/desktop-avalonia`，工作树：`.worktrees/desktop-avalonia`。
- 构建源码：`e7dac3d420cf07e335bb6df317ce26298438e0aa`。本记录、协议说明和计划勾选在后续文档提交保存，不改变已构建程序。
- 安装器版本：`1.0.126`。本轮未发布 npm，未创建正式发布标签，未修改 npm 包版本。
- 本地 MSI：`desktop/artifacts/msi-1.0.126/AgentBridge-1.0.126-Desktop.msi`。
- `.246` 实际桌面：`C:\Users\molian\Desktop\1.0.126-Bridge桌面管理器.msi`。
- MSI 大小：69,190,724 字节，约 66.0 MiB；SHA-256：`af92535bad167f345cbb416a775a2277a810ec11825adce8287ed02e6908af7e`。
- 自包含桌面目录：`desktop/artifacts/win-x64-e7dac3d4/`；218 个载荷文件，共 105,186,786 字节，约 100.3 MiB，不包含另外写入的构建清单。此处仅统计桌面组件，不包含后台、插件和安装器 Node.js 运行时。

已先复制并核验桌面 MSI，再列举桌面安装包。交付前桌面没有本工程旧 MSI；交付后仅有上述一份本工程 MSI，没有删除其它软件。此包属于功能试用版；MSI 实际安装、修复及升级尚未验收。

## 已实现行为

- 桥接身份、桌面 Agent、诊断与设置三个页面；支持后台准备与启停、管理员初始化、显式选择新建/已有 AID 接入、任务进度与取消。
- 扫描仅发现程序并读取身份；重启许可默认关闭，接入前显示固定短语测试消息说明。
- 窗口关闭收起到托盘；重复启动唤回已有窗口；支持仅退出管理器，以及停止后台并退出。
- C# 通过参数列表和 JSON stdin 调用包内 Node.js；查询有超时与输出上限。安装及接入任务由独立执行器持久化，管理器退出不结束任务。
- MSI 可选带入完整桌面运行时；开始菜单和安装后配置入口指向管理器。维护退出按当前用户和安装/状态作用域通信，不按进程名终止程序。

## 本地验证

```sh
TMPDIR=/tmp/agent-bridge-desktop-tests npm test -- --test-concurrency=2
```

退出码 0：3,308 项，其中 3,273 通过、35 跳过、0 失败。命令包含完整 `build:packages`。跳过项是 Windows 平台或需显式开启的真机/工具测试；Linux 全量测试不代替这些验收。日志：`/tmp/agent-bridge-avalonia-full-test.log`。

```sh
TMPDIR=/tmp/agent-bridge-desktop-tests node --test dist/tests-ts/installer-desktop.test.js dist/tests-ts/desktop-package.test.js dist/tests-ts/installer-online-msi.test.js
```

27 项通过，0 失败。覆盖选择范围、只读扫描、输入与路径校验、独立任务、取消、互斥与失效锁恢复、载荷完整性，以及升级时保留登录入口的规则。日志：`/tmp/agent-bridge-avalonia-final-special.log`。

```sh
/home/lihui/.local/share/agent-bridge-dotnet/dotnet run --project desktop/AgentBridge.Desktop.Tests -c Release --no-restore
/home/lihui/.local/share/agent-bridge-dotnet/dotnet build desktop/AgentBridge.Desktop -c Release --no-restore
git diff --check
```

17 项子进程、路径和单实例验证通过；Release 编译 0 警告、0 错误；差异检查通过。真实 Node 子进程覆盖中文/空格参数、stdin、JSON 失败、非零退出、超时、取消和任一输出流超限后的及时释放。

小样及回归的初次失败记录保存在 `/tmp/agent-bridge-desktop-tests/`，包括 `cli-red.log`、`ui-red.log`、`package-red.log` 和 `output-order-red.log`。此前任务锁竞态与登录入口规则的复核结论已纳入最终源码。

## Windows 真机结果

使用已登记密钥连接 `.246`，核对主机为 `DESKTOP-HANKUMD`。测试目录为 `C:\Users\molian\agent-bridge-desktop-20261210`，GUI 通过当前用户交互会话的临时计划任务执行。

| 项目 | 实际结果 |
| --- | --- |
| 独立窗口与扫描 | UI Automation 读取实际窗口，扫描页面显示 WorkBuddy、千问、豆包、DeepSeek Harness、ZCode 及程序位置 |
| 收起与恢复 | 关闭窗口后进程存活；重复启动退出码 0，已有窗口恢复 |
| 维护退出 | 从 SSH 会话调用相同目录及状态作用域的 `--close-for-update`，交互桌面进程退出；GUI 验证任务返回 0 |
| 隔离状态扫描 | `running:false`、无桥接身份；仍能发现上述五个客户端，未安装插件、创建 AID 或重启客户端 |
| 现有后台只读查询 | 读到现有桥接身份及 7 个已绑定 Agent；这只证明 API 读取兼容，不代表候选目录已安装后台 |
| 配置保护 | 扫描前后核对现有 AUN 配置、插件清单和 `paths.json` 哈希，相同；不声称所有应用数据文件均保持不变 |
| 独立任务生命周期 | 在测试目录替换工作函数为无业务等待器，父进程结束后任务继续；第二进程被互斥拒绝，取消后解锁。该项不代表实际 npm 安装或 AID 创建通过 |
| MSI 载荷 | Windows 上 WiX 构建成功；Windows Installer 管理员展开后 218 个桌面文件哈希逐一相同，清单源码提交为 `e7dac3d4` |
| MSI 数据库 | 版本 `1.0.126`；开始菜单指向独立管理器；登录入口清理条件为真正卸载且不处于大版本升级 |

GUI 首次扫描失败来自旧 CLI 路径优先级，新版改为优先使用相邻维护入口；跨会话单实例改为 Windows 全局命名互斥、保留用户作用域和当前用户管道限制。修复后完整窗口流程通过。

另一轮脚本在截图步骤收到 Windows“句柄无效”，原因是当前桌面锁屏无法抓屏。去掉抓屏后，通过 UI Automation 验证控件、扫描、窗口隐藏恢复与跨会话退出；未把失败截图当成视觉验收。未强制解锁或干扰用户会话。

测试目录与正式安装目录不同，现有 `aba` 登录任务未通过候选目录的入口核验。程序保留任务、返回诊断并禁用登录设置；未为完成测试修改现有启动任务。正式后台仍为原目录进程 PID 11084，新桌面程序没有安装到正式目录。

## 资源读数

在 Windows 交互会话启动并扫描后，GUI PID 21192 的一次测量为：

| 状态 | 工作集 | 私有字节 |
| --- | --- | --- |
| 扫描窗口显示 | 185,495,552 字节，约 176.9 MiB | 107,339,776 字节，约 102.4 MiB |
| 收起约 5 秒 | 180,494,336 字节，约 172.1 MiB | 99,667,968 字节，约 95.1 MiB |

仅统计管理器进程，不包含既有后台或临时 CLI。工作集与私有字节口径不同；这些数据不是长期空闲、峰值或 Flutter 同功能对照实验，也不证明后续 Mac 内存表现。

## 未验收边界

- 未执行首版 UI 创建新桥接 AID、真实新绑定和 Agent 消息往返。相关业务复用既有实现，本轮有回归覆盖，仍需隔离真实闭环。
- 未在现有办公测试机执行 MSI 安装、修复、跨版本升级或卸载，也未验证升级后实际保留登录设置。只完成打包、数据库规则及完整展开核验。
- 未进行 Mac 平台维护逻辑适配或真机验收。Avalonia 窗口可以跨平台，不代表 Windows 扫描、登录任务和安装业务已经支持 Mac。
- 未发布 npm、合并主分支或升级其它主机；ACP-APP、EvolCore 与 T3 Code 均未修改。

结构化证据索引见同目录 `2026-12-11-desktop-avalonia.json`。原始测试 JSON 保留在本地 `/tmp/agent-bridge-desktop-evidence-e7dac3d4` 和 `.246` 测试目录中。
