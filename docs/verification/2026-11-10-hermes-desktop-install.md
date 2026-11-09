# Hermes 桌面安装验收

验收主机：`molian@192.168.31.246`，`DESKTOP-HANKUMD`。时间：北京时间 2026-11-10。

## 故障与处理

原始日志位于 `C:\Users\molian\AppData\Local\hermes\logs\bootstrap-installer.log`。此前两次安装分别遇到 `cryptography` 下载和 `setuptools` 索引请求超时。使用缓存的官方 `install-main.ps1` 分阶段续装，提高下载超时；对下载域名使用临时 SSH 反向转发和 CONNECT 通道，仍执行官方 TLS 与文件完整性校验。Electron 下载额外设置 `ELECTRON_GET_USE_PROXY=true`。

未修改 Hermes 第三方源码，未关闭 TLS 或锁定文件校验，未写入持久系统代理。

## 安装结果

- 源码版本：官方稳定标签 `v0.23.0`，提交 `2bd378ed1b8d6bf2192cb26e0a55ff3091e6bd19`。
- Python 3.14.9、Node 26.12.1、Electron 44.9.3；Python 依赖、Chromium、TUI、Web 和桌面构建成功。
- 官方 `python-deps`、`products -IncludeDesktop`、`complete` 阶段均退出 0。
- 通过官方 `hermes pm install --extra anthropic --extra web` 安装运行依赖，退出 0。
- 桌面程序：`C:\Users\molian\AppData\Local\hermes\hermes-agent\apps\desktop\release\win-unpacked\Hermes.exe`。
- 命令入口：`C:\Users\molian\AppData\Local\hermes\bin\hermes.exe`。
- 桌面和开始菜单 `Hermes.lnk` 已生成，快捷方式指向上述桌面程序。
- 完成标记：`hermes-agent\.hermes-bootstrap-complete`，记录相同源码提交。
- 桌面程序 SHA-256：`3bd272160f0bb7a6cb6d5e30f3c2bdbabf73a216d1c583952db21b3a7216c131`。

CLI 查询版本遇到 GitHub API 限流，显示 `vunknown`；本地 Git 标签和提交已独立核对。桌面由官方安装器从稳定源码构建，构建日志说明未配置发布签名；没有制作或发布新的官方签名安装包。Windows computer-use 自动启动注册需 UAC，本次没有执行。

## 模型配置

读取本机 Windows 用户环境中的 Claude CLI 配置，仅在远端将同一组 BASE-URL 与认证信息写入 Hermes 的 `.env` 和 `config.yaml`，修改前保留备份。模型为 `claude-sonnet-4-6`、提供方 `anthropic`。文档与 Git 不记录端点值或密钥。

配置等值断言和独立真实模型请求成功。随后通过 Hermes 应用自身执行以下闭环，不能将独立 API 请求当作桌面验证。

## 真机闭环

通过临时交互计划任务启动桌面，进程运行在用户 `SessionId=2`。Windows UI Automation 确认名为 `Hermes` 的窗口可见，尺寸为 2219 × 1226，界面中存在 `Hermes installation verification` 会话。

`desktop.log` 记录 `Hermes gateway is ready`，默认配置连接成功。`hermes gateway ensure --json` 返回 `state=ready`，后台源码提交与安装源码一致，具备 `durable-admission-v1`、`event-replay-v1`、`session-authority-v1` 能力。

使用安装中附带的官方 `hermes_cli.gateway_client.connect_gateway`，经同用户私有控制管道获取短期票据，连接桌面同一 Gateway：

1. `session.create`，`source=gui`，标题为 `Hermes installation verification`，创建成功。
2. `prompt.submit` 请求仅回复 `HERMES_DESKTOP_CHECK_OK`；`prompt.receipt` 返回 `status=terminal`、`outcome=completed`，文本完全匹配。
3. 关闭连接后重新连接，`session.resume` 返回两条历史消息。
4. 第二轮询问上一轮回复内容，返回 `HERMES_DESKTOP_CHECK_OK`，上下文保留验证成功。

验证会话 ID：`local-d60f5d98fd858d73e850442946ddbab6e31b9ac032539f65c24849d4d918d58a`。保留该会话和桌面进程供用户检查。

远端验收记录保存于 `C:\Users\molian\AppData\Local\hermes\logs\agent-bridge-install-verification.json`。临时启动及窗口检查计划任务、下载代理与 SSH 反向转发已清理。原始 bootstrap 日志保留此前失败记录，不代表续装后的当前状态。

截图通道返回全黑画面，不能作为视觉渲染验收；上述窗口及界面会话依据为交互会话内 UI Automation 的实际结果。

## 工程状态

独立 worktree：`.worktrees/hermes-desktop`，分支：`feat/hermes-desktop`。已有构建成功，WorkBuddy、ZCode、插件目录基线回归共 138 项通过。插件设计已提交供审阅；尚未实现工程插件，因此没有宣称工程到 Hermes 的插件闭环已通过，也没有 npm 发布。
