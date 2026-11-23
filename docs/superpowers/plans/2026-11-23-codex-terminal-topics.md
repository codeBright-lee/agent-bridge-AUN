# Codex 多终端与 AUN 话题实施计划

用户已确认：多个 Codex 终端会话映射为多个话题；新建 AUN 话题的首条消息创建真实 Codex 线程并打开终端窗口，不以 WorkBuddy 验收替代。

1. 为 `thread/start`、终端启动参数、两个新话题的独立路由与重载续聊增加失败回归。
2. 在 codex-tunnel 内复用现有 app-server 连接创建线程，使用 `codex --remote unix://… resume …` 打开该线程；继承用户默认模型和权限。Windows 使用新 PowerShell 窗口，Linux 使用现有桌面终端。终端启动失败返回具体原因和已创建线程 ID，不自动重复创建。
3. 更新插件说明和测试版本，运行专项、完整测试、包构建和隔离安装，提交到 main。
4. 先在 .246 使用提交后的测试包验证两个终端、两个话题、精确收发、`/cd` 和重载续聊；再更新本机并完成已授权的新 AID 关联，提供人工测试入口。未通过不得宣称完成或发布正式 npm。

接口依据：<https://developers.openai.com/codex/app-server/> 中的 `thread/start`、`thread/resume` 及远程终端连接。现有 AUN 原生话题机制继续复用，本轮不改 WorkBuddy。

真实接口补充：空线程在第一条用户消息入队后才保存历史。终端先等待该历史文件出现，再附着；首条 `/cd` 使用 `thread/read` 查询空线程，不提前恢复不存在的历史，也不生成占位聊天。Linux 独立启动终端，只等待进程启动确认，不等待窗口关闭。
