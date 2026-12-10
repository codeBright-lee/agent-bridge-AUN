# Windows MSI 安装后桌面消息验证交付

本轮补上桌面 Agent 绑定后的真实连通性验证，并生成新版 MSI。绑定成功后，安装器以管理员 AID 向目标桌面 AID 发送加密测试消息；只有原请求、原话题下收到目标 Agent 返回的随机校验码，才标记“消息测试通过”。已有绑定会补测，已通过且关联时间未变的续装不重复发送；超时、错误回复或发送结果未知时保留绑定和原请求，续装只查询已知请求号。

## 交付物

- 文件：[1.0.119-Bridge安装维护.msi](../../../../tmp/aba-msi-message-20261210-fixed/1.0.119-Bridge安装维护.msi)（本地构建副本）
- 测试主机桌面：`C:\Users\molian\Desktop\1.0.119-Bridge安装维护.msi`
- 大小：30,492,697 字节
- SHA-256：`b8bfe0e6d883d204f08fbaea0e2c946eb7f783d8ae3ba97cfab6fc6d4cdac3fa`
- 来源提交：`e7ec2cfcd339b49ad8ad282a636b8a59ee5fe16f`
- MSI 内含官方 Node.js `22.16.0`、npm 和安装维护脚本；不内含后台或插件，首次安装联网下载。

## 验证

- `npm test`：3228 项，3194 通过，0 失败，34 跳过。
- `npm run build:packages`：通过。
- `git diff --check`：通过。
- 安装器相关本地回归：包含新建/已有绑定消息测试、正确回复、错误回复、超时、重复查询、绑定变化、身份/话题校验、HTTP 502 已知请求号恢复等场景；最终全量回归通过。
- `.193` 主机 `DESKTOP-56VQH0B`：真实 WorkBuddy/CDP 闭环通过，安装器发送测试消息并收到正确校验码；未重启桌面应用。
- MSI 解包核验：ProductVersion `1.0.119`、来源清单与源码提交一致、共 2457 个文件；桌面先校验哈希后删除旧 `1.0.118`，最终只保留新版本工程 MSI。

机器可读证据见[同名 JSON](2026-12-10-windows-msi-message-test.json)。

## 限制

只在 `.193` 和现有 WorkBuddy/CDP 环境验收，未覆盖其它 Windows 主机及全部 Windows 版本。首次安装需要 npm 与 AUN 网络服务；测试会话会留在桌面 Agent 中。
