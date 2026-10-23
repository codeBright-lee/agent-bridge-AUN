# Windows 安装器全 GUI 配置设计

## 目标

Windows MSI 安装后的配置向导不再要求用户在命令行窗口输入内容。Node.js、npm、桥接后台和客户端检测仍由现有 PowerShell 脚本执行，用户通过 WinForms 向导完成选择和确认。

## 交互

- 主窗口左侧显示四个步骤：环境与桥接服务、办公客户端检测、AID 身份选择、关联与消息验证。
- 主窗口右侧显示当前状态；安装命令和服务端响应写入日志文件，并在可展开的“详细信息”文本框中显示。
- 客户端检测继续显示四类办公客户端和官方下载入口，窗口置顶；没有客户端时仍允许先创建 AID。
- AID 选择使用勾选列表。关联页以表格列出 AID，每行选择一个已检测到的办公客户端；“新建 AID”在同一页填写 AID 和 Owner AID。
- 点击“关联并验证”后批量执行每行的启动、绑定和消息验证；失败项记录后继续其它行，最后汇总结果。
- WorkBuddy 的 CDP 重启确认使用图形确认框。PowerShell 隐藏启动，不再显示 CLI 黑窗口。

## 实现边界

- 复用 `Invoke-AunCommand`、客户端发现、后台启动和日志函数，不改变 AUN HTTP 协议。
- 保留无 GUI 的函数级回归入口，Windows 测试可以继续模拟请求；真实 MSI 入口只走 GUI。
- WorkBuddy 同时识别 `WorkBuddy.exe` 和新版 `WorkBuddyAI.exe`。

## 验证

- TypeScript 构建和 Agent 可用性测试。
- 安装器资源测试检查 GUI 步骤、隐藏启动、AID 表格和详细日志标记。
- Windows PowerShell 回归检查新版 WorkBuddyAI 路径以及现有 AID/客户端流程。
