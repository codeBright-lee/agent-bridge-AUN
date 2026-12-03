---
name: agent-bridge-install
description: 在 Windows 的 WorkBuddy 中安装或更新 Agent Bridge、创建 Bridge 管理员并自动关联本机办公 AI 时使用。
---

# 安装 Agent Bridge

本技能的执行工具在 `scripts/` 内。后台、插件和生产依赖从 npm 获取，不使用旧版后台 ZIP。需要 Windows x64、Node.js 22.16 或更高版本及 npm；优先使用 WorkBuddy 已有 Node.js。缺少 npm 时先提示安装官方 Node.js LTS。

先确认用户指定的 Owner AID。缺少时询问，不从示例、SDK 默认值或其他身份推断。安装会停止并重新启动 Bridge，保留配置、会话、AID 和已有关联，不自动关闭 WorkBuddy。

在技能目录运行：

```text
node scripts/install.cjs --preview
node scripts/install.cjs --owner <用户指定的Owner-AID>
```

先检查预检结果，再执行正式安装。等待脚本完成，持续查看输出。脚本会先下载并校验 npm 后台，然后切换安装、更新插件、创建或恢复 Bridge。将输出的 Bridge AID 告诉用户；首次等待 Owner 在自己的客户端批准，不能代替用户伪造批准。批准后自动发现并关联 WorkBuddy、千问等本机办公客户端，下级身份以 Bridge 为 Owner。

不要擅自添加 `--allow-workbuddy-restart`；只有用户已明确允许重启 WorkBuddy 才使用。任务计划被策略拦截时，确认没有遗留 `mab` 任务并告知用户重启电脑后需手动 `mab start`，才可使用 `--no-autostart`。

退出码 `0` 表示完成；`2` 表示后台已安装但部分办公 AI 未完成，须如实列出失败项；`1` 表示安装中断。失败后保留日志，原命令可续装，不重复注册身份。完成后核对 `mab status`，汇报后台及插件实际版本、Bridge AID、各办公 AI 关联、失败项和日志路径。日志在 `%LOCALAPPDATA%\mu-agent-bridge\maintenance.log`。

尚未就绪或已停止的插件保留现状，本次不更新或启动它们。它们不阻断其它可用插件及办公关联；汇报时说明跳过项，不把它们记为已就绪。
