# Windows npm 版本检测弹窗修复

## 原因

`.141` 截图中的 `npm view mu-agent-bridge version` 和 `npm view agent-bridge-qwenwork version dist-tags` 来自核心及插件版本查询。后台默认每 5 分钟检测更新，间隔由 `AGENT_BRIDGE_PLUGIN_UPDATE_INTERVAL_MS` 控制。

Windows 下这些调用使用 `npm.cmd` 和 `shell: true`，但没有设置 `windowsHide`，允许子进程显示控制台窗口。检测版本本身不代表已经开始安装更新。

## 修改

在现有 npm 子进程调用上添加 `windowsHide: true`，覆盖插件版本查询、核心版本查询及安装、插件下载及安装、全局 npm 目录查询，以及 `mab update` 安装命令。保留现有更新策略和检测间隔。

## 验证

- 本地完成 `npm run build:packages`，版本管理、核心更新、插件管理、控制接口共 72 项测试通过，`git diff --check` 通过。
- 对核心及插件实际查询入口检查子进程参数：修改前缺少 `windowsHide`，修改后均为 `true`。
- 将四个编译模块部署到 `m2lih@192.168.31.141` 的实际运行目录，原模块以 `.before-npm-window-20261027` 后缀备份，并重启 daemon 加载修复。
- 在用户交互桌面会话中触发 `/api/versions/check`，返回 HTTP 200，核心和 10 个插件均查询成功；检测期间未发现新增可见控制台窗口。
- 独立调用核心更新器的版本查询入口成功，测试使用高版本临时包避免执行真实安装。全部 10 个插件为 `ready`，原豆包、ChatGPT 和 WorkBuddy 进程仍在。

本次验证覆盖即时触发的查询路径，未等待完整的 5 分钟周期，也未执行有新版本时的真实 npm 安装。核心包 `mu-agent-bridge@1.0.70` 已发布到 npmjs；独立插件包没有修改，因此未重新发布。
