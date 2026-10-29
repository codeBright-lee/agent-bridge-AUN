# agent-bridge-zcode

ZCode 桌面端 CDP Agent 插件，支持文本收发和健康检查。适配 ZCode v4 的 Lexical 输入框与时间线，复用 WorkBuddy 插件的请求队列和逻辑会话绑定。

先退出 ZCode，再在已登录的 Windows 桌面会话中启动：

```powershell
& "$env:LOCALAPPDATA\Programs\ZCode\ZCode.exe" --remote-debugging-port=9231
```

仅在 ZCode 已完全退出时，新启动参数才会生效；直接从 Windows SSH 会话启动可能落入会话 0，应从交互桌面启动。插件本身不启动、重启或关闭 ZCode。

配置示例：

```json
{"cdpPort":9231,"timeoutMs":60000}
```

默认端口为 `9231`，也可以设置 `ZCODE_CDP_PORT`；配置优先级沿用平台端口解析规则。发送消息时，插件保护桌面草稿和正在运行的任务，只读取本轮用户消息之后新增的助手回复，等待生成结束且内容稳定后返回。回复中的 PNG、JPEG 或 WebP 图片会作为附件回传；超时或断线后不会自动重发任务，请先检查桌面状态。

通过通道发送时，逻辑会话绑定 ZCode 原生任务；可使用 `/new` 创建新任务。恢复历史绑定要求该任务仍在桌面的任务列表中。当前只支持文本输入，不支持 WorkBuddy 专家选择或历史目录读取。

远程验收可通过 SSH 将远端回环端口转发到本地，再让插件连接本地端口；日常使用可在 ZCode 所在主机运行 daemon。CDP 只需监听回环地址。

安装并启动插件和 AUN 通道后，可在管理页面关联本地 AID，也可使用命令：

```sh
mab aun create zcode-lih.agentid.cn --owner lihui7.agentid.cn --agent zcode
# 已有本地身份时使用关联命令
mab aun bind zcode-lih.agentid.cn zcode
```

peer AID 向该身份发送文本后，AUN 通道将消息交给 ZCode，并将本轮回复发回原 peer 和话题。同一话题延续原生任务，无话题会话可使用 `/new` 新建任务；身份私钥由 AUN 本地密钥库管理。

权限面板会返回原 peer AID 和话题，包含操作说明、完整选项及编号。回复编号（例如 `1`）或选项名称（例如 `拒绝`）后，插件只确认原任务的对应选项，再等待最终回复；无效选择会再次显示选项。插件不会自动批准权限，其他 peer 或话题不能代为选择。

等待期间请勿切换任务。桌面人工处理权限后，同一 peer 可发送 `继续` 获取原轮结果。权限面板被替换时会拒绝旧选择，需要在桌面核对；插件重载或 daemon 重启不会恢复未完成的权限等待，请先在桌面处理原任务。当前支持权限面板的按钮选项，自由文本审批反馈和普通问卷交互不在本次范围内。
