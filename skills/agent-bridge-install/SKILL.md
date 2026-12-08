---
name: agent-bridge-install
description: 在 Windows 安装或更新 Agent Bridge，并只为本机已安装的桌面 Agent 下载对应插件时使用。
---

# 安装 Agent Bridge

需要 Windows x64、Node.js 22.16 或更高版本及 npm。后台和基础插件通过 npm 获取；离线安装器内含主包、`agent-bridge-auncore`、ABWeb 与 `agent-bridge-manager`。WorkBuddy、千问、豆包等桌面插件只在检测到对应客户端后下载。AID、后台状态和安装配置统一位于 `%USERPROFILE%\.agent-bridge`；程序文件仍位于 `%LOCALAPPDATA%\mu-agent-bridge`。

安装、升级及首次启动时自动迁移旧目录，无需再让用户挑选身份或逐项确认：旧默认 AUN 目录仅在本次配置使用默认 AUN 路径时迁入新位置；旧配置若把 `aun_path` 指向 `.evolcore`，只移动 Agent Bridge 自己的 `created_aids` 和旧版 `created-aids.json` 账本记录的 `AIDs/<AID>` 子目录，迁移后恢复其绑定。绝不搬动 EvolCore 根目录、未登记 AID 或共享文件，也不顺带搬迁另一份旧默认 AUN 库。冲突时停止并保留源身份和目标数据；迁移成功后只删除已移动的源身份子目录。

开始前一次性向用户收集三项信息：Owner AID、是否允许安装时重启 WorkBuddy、是否启用登录自启动。把三项写入完整命令后执行；检查并复用同一组参数重试，不在后续步骤重复询问。Owner AID 必须由用户提供，不能从示例或 SDK 默认值推断。没有重启许可时保留 WorkBuddy 当前状态，继续处理其它 Agent。选择关闭自启动时使用 `--no-autostart`。

先运行一次预检，再运行一次正式安装：

```text
node scripts/install.cjs --preview --owner <用户指定的Owner-AID>
node scripts/install.cjs --owner <用户指定的Owner-AID> [--allow-workbuddy-restart] [--no-autostart]
```

命令方括号部分按用户刚才确认的选择添加；不询问相同许可。检查预检结果后运行正式安装并持续读取输出。安装器会下载并校验后台、切换载荷、保留旧版本供失败回滚、更新已就绪插件，再检测本机桌面程序并下载缺少的对应插件。单个客户端失败时继续处理其它客户端，并列明失败项。

首次运行会创建或恢复 Bridge 身份。真实 Owner 批准仍需在 AUN 客户端完成；安装器不代替批准。只在 Windows 任务计划程序确实要求提升权限时响应一次系统授权提示，不要求用户重复填写参数。WorkBuddy 自身的工具授权和系统策略由对应环境处理，不能绕过。

退出码 `0` 表示完成，`2` 表示部分 Agent 未完成，`1` 表示安装中断。失败后保留日志和身份进度；用相同完整命令重试，不重复创建已保存的身份。完成后运行 `aba status` 并汇报后台与插件版本、Bridge AID、桌面 Agent 关联、失败项及日志路径。日志位于 `%LOCALAPPDATA%\mu-agent-bridge\maintenance.log`。
