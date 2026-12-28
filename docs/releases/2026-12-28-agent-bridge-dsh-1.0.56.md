# agent-bridge-dsh@1.0.56 发布记录

已发布到 npm，`latest` 已核对为 `1.0.56`。点246使用同一发布物完成真实闭环。

- 上一正式版本：`1.0.54`；新版本：`1.0.56`。
- 构建源码：`main / 908253eec409cf75ca970d236db6a1277cf079ee`（准备 AUN 链路日志与桌面插件发布）。正式标签：`agent-bridge-dsh@1.0.56`。
- npm 完整性：`sha512-7Hd4UlTh346Qc0HU5s3v6Ew43zp0DWjP89DcnFi5jNwSQdzXtzgVLbLLT+ByICRojI4RiKm6/31Tt28hwKz/aw==`；SHA256：`0b3b8ad7e1fdd45fcd9d45dca062fba6b98150ee4f06e7b628d2862544e342fd`；npm shasum：`2964e1aa1e5bd9f9c5f85c22bf7041ea391c40bd`。
- registry 的版本、标签、完整性、下载字节及隔离安装加载均通过。包内核对 30 个文件。
- 发布前专项 248/248；完整 `npm test` 4129 通过、0 失败、51 项按 Windows 平台条件跳过；构建、包预检、打包清单、隔离安装和 `git diff --check` 通过。

## 点246真机验收

- `dsh`：原请求 `task-abefa63d-45cd-45c5-8efc-9aa8070dfc7c`；确认一次发送、一次执行、一次完成回执，完整正文回到原会话。

验收通过 AUN 发送、目标身份收件、桌面原生任务、认证回包和原会话查询对照同一请求编号。WorkBuddy 的两段流式正文按现有巡检规则合并，确认只执行一次。未重跑周期巡检。

## 点225

后台健康 `ok`。AUN `1.0.109 / ready`，registry 来源、完整性和 62 个实际文件相符。DSH 升级清理旧目录时遇到 Windows `EPERM`：旧目录中的 `windows-host.exe` 被既有进程占用，回滚缺失文件且残留同名 HTTP 路由。已用升级前备份校验补齐文件并通过后台的重载接口恢复 `1.0.54 / ready`，CDP 已连接。千问维持 `1.0.52 / ready`；点225暂时禁止 DSH 和千问自动升级，原信任配置已有备份，其它插件仍按原策略。点225未完成全部新版真实对话验收。
