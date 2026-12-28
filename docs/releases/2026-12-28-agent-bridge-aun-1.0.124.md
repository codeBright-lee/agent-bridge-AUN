# 后台 1.0.124 与单文本安装 Skill 验收

## 发布来源

- 包：`agent-bridge-aun`，上一正式版本 `1.0.123`，本版 `1.0.124`，发布通道 `latest`。
- 构建源码：`main` 提交 `e8887c9f59fb3f6614a4a16e3606d091c9adae77`（准备后台 1.0.124 安装工具兼容修复版本）；修复提交为 `de6d385c`（修复 npm 安装工具误判现有后台启动任务）。正式附注标签为 `agent-bridge-aun@1.0.124`，指向构建提交。
- 包含 124 个文件，归档 SHA-256：`a0e4f5d397613aabbb1176b7bc2fb49eed99b1bc31f162f7403dd8a9f153ea73`；npm shasum：`56f21abfc7249bb66dc15bcb73cfc0138543fdf2`。
- npm 完整性：`sha512-hqqGinZfMXw8QFpSUKlFLMZTDS4+1VM8Y/3p17KAhY+14DrHA61okiKPZnfFDvTKh+fhUy1qHcbDmxRUOqO9Pw==`。
- 已从 npm 官方 registry 实际安装正式包，核对版本、完整性及包内源码提交；全部 124 个文件与验收包逐字节一致，CLI 帮助入口加载成功。发布后曾短暂出现元数据可见但归档尚未传播的情况，已等到公开下载安装成功。

## 修复范围

npm 缓存内的安装工具使用自身的 `windows-host.exe` 执行维护，原登录任务则登记安装目录的宿主。旧实现把临时工具路径当作任务必须匹配的路径，误报“aba 任务不属于已核验的 Bridge 启动入口”。本版区分执行工具与持久启动入口，继续按安装目录验证原任务，保留原来的归属边界。

对照上一正式标签及实际 tarball，本包也包含此前主线累计的在线升级目录占用处理、旧启动任务迁移、跨 Windows 会话恢复、临时启动任务清理、真实 npm 命令日志、`aba address --json` 和安装单项失败处理。后台仍独立下载插件。单文本入口为 [安装 Skill](../../skills/agent-bridge-install/SKILL.md)，用户只需复制该文件全文，无须另备脚本文件。

## 发布前验证

- 定向测试：161 项，157 通过、0 失败、4 跳过。
- 完整 `npm test`：4,183 项，4,132 通过、0 失败、51 项按现有平台或集成条件跳过；未把跳过项记为 Windows 验收通过。
- `npm run build:packages`、发布预检、`npm pack --dry-run`、隔离目录实际安装及 `git diff --check` 通过。
- `.246` 真机：只读核对正式安装的原 `aba` 任务，确认旧实现拒绝、修复后接受；在验收目录运行 `1.0.123 → 1.0.124`，验证健康失败回滚、再次升级、重启及健康检查。验收后台实际端口 `59056`，生产后台 PID 和任务未变。

## .193 两端安装验收

主机为 `DESKTOP-56VQH0B`。安装命令由 DSH、WorkBuddy 各自的真实桌面会话执行；SSH 只读取日志和核验结果，没有代替客户端执行安装。

| 阶段 | 结果 | 证据 |
| --- | --- | --- |
| DSH 预检及安装 | 通过，均退出 `0` | 原 MSI 在线安装升级至后台 `1.0.124`；独立任务 `AgentBridge-Install-e0680a24-e5fd-415c-8f29-7ccd371a10b8` 返回 `{"code":0}`，安装 JSON 为 `completed:true`、`failures:[]` |
| DSH 安装后核验 | 通过 | `aba address --json` 返回 `127.0.0.1:26107`、PID `24556`；6 个插件全部 `ready`，5 个 AID 在线；原 4 项关联及关联时间不变，基线 114 个数据文件存在，10 个私钥文件存在且大小不变 |
| DSH 默认卸载 | 通过，预览及实际卸载均退出 `0` | 入口调用 Windows Installer；程序、后台与 `aba` 任务移除，保留身份、配置和会话。基线中仅 SQLite 正常关闭后回收的 4 个 `-wal`/`-shm` 文件消失，全部持久文件和私钥仍在，关联及关联时间不变 |
| WorkBuddy 预检 | 通过，退出 `0` | 粘贴同一份完整 Skill；Node `22.23.4`、npm `10.9.9`，工具完整性通过 |
| WorkBuddy 正式安装 | 未通过，退出 `1` | 创建独立计划任务时，WorkBuddy 明确报告 `schtasks.exe` 被“安全中心 → 命令安全 → 程序黑名单”拦截；安装尚未启动后台，未绕过安全策略或反复重试 |

WorkBuddy 验收等待用户在该客户端允许 Windows 计划任务工具。DSH 的 npm 缓存授权不等于 WorkBuddy 的程序授权。此状态下 `.193` 的后台仍为已卸载状态，数据保留；不能将两端整体验收报告为通过。

客户端日志保存在 `.193` 的 `%LOCALAPPDATA%\Temp\ab-single-text193\`：`dsh-install.log`、`dsh-uninstall.log`、`workbuddy-install.log`，并有安装后、卸载后的核验结果。构建、发布、registry 对比和取回的真机证据保存在构建机 `/tmp/ab-skill193-validation/`。
