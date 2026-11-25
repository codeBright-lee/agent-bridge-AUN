# 飞书桌面后台输入核验（仍阻断发布）

用户要求：调用插件时，用户可以继续使用其他窗口；不能把飞书“豆包工作”置于前台或维持键盘焦点作为使用条件。只有后台首轮、续聊、回复增量与最终结果均经真机验收，才可发布 npm。

本轮源码基线为 `main` 的 `9a10198`。没有修改或部署插件实现，没有执行 npm 发布，没有创建正式发布标签。临时针对 `ValuePattern.SetValue` 候选方案编写的测试在确认控件不支持该接口后已撤回，不能把该测试当作已实现功能。

## 当前实现的限制

`src-ts/plugins/feishu-desktop/ui-driver.ps1` 的提交路径依次调用 `RequireForeground`、`SetFocus` 和全局 `SendInput`。前台检查用于阻止键盘事件落到其他程序；它也说明现有驱动不满足后台调用要求。直接删除检查不能把全局输入变成后台输入。

## `.246` 真机证据

2026-11-25 08:04:59 UTC，后台管理接口报告安装版本 `0.1.3`、飞书版本 `8.6.0.35`、健康 `ready`、`busy=false`、`draftPresent=false`。这里的 `ready` 说明可读取页面且没有草稿或正在执行的任务，不代表已验证后台提交。

- 通过显式 SSH 密钥登录成功。SSH 进程无法读取交互桌面的 UIA 根窗口，因此改在当前用户的交互会话中启动临时隐藏计划任务。
- 只读能力探测找到唯一飞书主窗口、唯一豆包工作页面和唯一 `tiptap ProseMirror ProseMirror-focused` 编辑框。编辑框仅报告 `TextPatternIdentifiers.Pattern` 与 `ScrollItemPatternIdentifiers.Pattern`，`hasValuePattern=false`。不能使用 `ValuePattern.SetValue` 写入。
- 主进程虽包含 `--remote-debugging-port=9237`，但该端口未开放 CDP；主进程监听的 `127.0.0.1:62002` 也未返回可用的 `/json/version`。本轮没有重启飞书或改动其设置。
- 定向字符探测前确认输入框为空、无正在执行的任务，并校验接收句柄属于当前飞书主窗口下的 `Chrome_RenderWidgetHostHWND`。未调用聚焦、全局键盘输入或提交键。探测先向空框投递字符回车，确认消息节点数量和原生会话未变化，再投递已知诊断文字。结果为前台窗口未变化，但编辑器仍返回占位文字、正文为空；因此该路径未验证成功，不能据此实现或发布后台输入。
- 本轮没有发起真实任务。核验结束后 `draftPresent=false`、`busy=false`；两项临时探测计划任务及对应远端脚本和结果文件均已删除。

## 发布结论

本轮 `npm view agent-bridge-feishu-desktop versions --json --registry=https://registry.npmjs.org` 返回 `E404`。没有执行正式发布，也没有升级其他主机。

后台提交能力尚未实现和验收。当前 `0.1.3` 的前台依赖仍然存在，不能作为符合本次要求的版本发布。后续需先找到并验证能保留完整文本、明确定位目标输入框且不影响其他窗口的输入通道；不能用模拟测试、前台对话成功或只读健康检查代替后台真实闭环。

撤回候选测试后重新运行 `npm run build` 和飞书桌面专项测试：15 项中 14 项通过、0 失败、1 项 Windows 条件测试在本机 Linux 上跳过。`git diff --check` 通过。这只确认原有实现的专项回归，不能证明后台提交能力。

本轮没有重跑完整 `npm test`、单包发布预检或 registry 包安装验收：后台真机提交这一必要门槛尚未通过，已停止发布流程。未执行攻击性测试、客户端补丁或进程注入。
