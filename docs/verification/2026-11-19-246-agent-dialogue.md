# .246 关联 Agent 的实际通信检查

日期：2026-11-19，北京时间。测试 Peer 为真实 `devproj.agentid.cn`，目标从 `.246` 的 AUN 绑定配置读取；不以插件 `ready` 代替真实回复。

## 已取得的证据

| 目标 | AID | 实际结果 |
| --- | --- | --- |
| Hermes | hms246.agentid.cn | 14:10 收到加密回包 `MAB_HERMES_1795068595767`。 |
| 个人助理 | pa246.agentid.cn | 14:10 收到加密回包 `MAB_PERSONAL_ASSISTANT_1795068609335`。 |
| 桌面管理员 | bridge246-verify-1116-v2.agentid.cn | 14:37 收到加密 `/abstatus` 回复，包含“桌面 Agent 管理员：就绪”和后台版本 `1.0.100`。 |
| WorkBuddy | workbuddy246.agentid.cn | AUN 收到并开始执行，准备会话阶段 `Runtime.evaluate` 超时，端口 `64271`。 |
| 千问办公 | qw246.agentid.cn | 直接消息被现有联系人准入策略拒绝，未进入桌面执行；另外的管理员代调也未取得正确回复。 |
| ZCode | zcode246.agentid.cn | AUN 收到并执行，准备阶段报告输入框未就绪；桌面停在模型设置页。 |
| DSH Chrome | dsh-chrome-caef7ccf9864.agentid.cn | 本机 CDP `9232` 拒绝连接。该插件当前只实现 Linux 自动启动 Chrome。 |

豆包 `doubao246.agentid.cn` 和 DSH `dshfor246.agentid.cn` 按本轮范围不重新发送任务；没有把此前正常状态作为本轮验收通过。

## WorkBuddy

主进程 PID `9504` 创建于 2026-11-16 10:43:56，56 个线程均处于 `Wait/Suspended`；`64271` 的监听者也是此进程，HTTP `/json/list` 无法响应。子进程仍存在。上述证据说明主进程挂起，但不能证明由谁或何时触发挂起。

会话准备阶段的 CDP 恢复已在 `46fbc08` 提交：安全读取重新连接后重读；点击只取回原执行结果，不能证明执行状态时报告未知，不重复点击或提交。准备恢复及任务能力专项 31 项通过；完整测试 2260 项，2242 通过、18 项 Windows 专项在 Linux 跳过、0 失败。

对应包已在 `.246` 的临时目录隔离安装并成功加载，包、清单、运行时版本一致。候选 tarball 完整性为：

```text
sha512-M9aNNhbMj3Ye+lLAyWOk6pR6wslCOvUz6G8QB06K91ZgZJ6WbYPPTKGIkkQCeorK4HU4JjUvjV+ybU0ibeRCjw==
```

这是未发布的源码候选，只用于隔离核对，不替换正式目录中的同版本 `1.1.47`，不创建正式发布标签。挂起尚未解除，不能声称真实对话已经恢复；没有重启、结束或恢复该进程。

## 千问办公

发现两个独立问题：

1. 当前 Owner 为 `lihui7.agentid.cn`。已保存策略为只允许内部联系人，`allowAllContacts=false`、`allowExternalContacts=false`，`allowedAids=[]`。已有聊天申请 `742cafb5-aa5b-40dd-8358-57bc71135144` 已通知 Owner；批准后仍需 Peer 重发原消息。未清空或绕过此策略。
2. 14:40 的本机诊断返回 HTTP 422，错误为 `QWEN_TASK_FAILED：准备千问办公桌面任务失败：千问办公等待输入框就绪超时（任务尚未提交）`。真机只有一个可见编辑器，带 `data-voice-input-target="chat-input"`、`role="textbox"`、`contenteditable="true"`；旧的 `.chat-input-editor-text` 匹配数为零。原生 React 上下文仍包含 `chatId` 和 `subChatId`。

最小兼容修复只扩展输入框选择器，保留旧标记、唯一可见编辑器检查和原生任务身份校验。新增回归先在旧实现中因等待输入框超时失败；修复后相关专项 26 项通过。候选版本为 `1.0.40-test.20261119.1`，仅供 `.246` 验证，不发布 npm。

源码提交 `bf1ad98` 对应的候选已上传至 `.246` 临时目录，并在 `%TEMP%\mab-qwen-isolated-bf1ad98` 实际安装、加载；未替换在线 `1.0.39`。远程 SHA512 与下方记录相同，包、插件清单、运行时版本均为 `1.0.40-test.20261119.1`。

14:54 的候选只读验收确认：现有 `9228` CDP 连接正常，新输入框就绪；`auth.getLocalIdentityStatus` 返回 `active`，随后读取当前任务的 `chats.get` 返回 `IDENTITY_OWNER_MISMATCH`。这将故障进一步定位到原生任务所属身份与当前身份不符，而不是 CDP 断线或输入框仍未识别。测试消息尚未提交；没有绕过原生身份校验、改写任务归属或自动切换账号。需要用户在桌面确认当前账号及可访问任务后继续验收。

本轮完整 `npm test`（包含 `build:packages`）为 2261 项，2243 通过、18 项 Windows 专项在 Linux 跳过、0 失败。包内文件仅包含 `dist/`、包清单、插件清单、配置 schema 和 README；本机隔离安装、入口加载及包/清单/运行时版本一致性检查通过。候选 tarball 完整性为：

```text
sha512-kk1FI8+HPXEz/8v9pgXh747IfGaqYla3DxjTEO7dZvzSETklTc07O9q3g5HKF4DGt5HAzZFBP6a0ddQWPerhZQ==
```

## 其它现场与验收边界

- ZCode 的 v4 编辑器和发送按钮确实存在，但整个工作区被设置页置为 `inert`；页面明确显示“当前没有可用模型”“团队套餐未分配，请联系团队管理员”。旧草稿 `ZCODE_RELEASE_1112_1315` 保留，没有自动变更账号、模型、套餐或草稿。
- DSH Chrome `9232` 无监听；Windows 尚无自动启动 Chrome 实现，不能当作 AUN 路由中断。未为本次检查擅自扩展支持平台或关闭用户浏览器。
- 本轮未发布 npm，未升级其它主机，没有修改 EvolCore 或 ACP-APP。
- 当前不是全部验收通过；WorkBuddy 挂起、千问授权和 ZCode 模型配置需要分别处理后，再以真实加密校验码回包验收。

## 最后核对与后续条件

14:54 再次只读检查，WorkBuddy PID `9504` 仍为 56/56 线程挂起，`64271` HTTP 超时；ZCode `9231` 能响应，但工作区依然 `inert`，并显示没有可用模型及团队套餐未分配；DSH Chrome `9232` 仍为 `ECONNREFUSED`。没有将这些插件的 `ready` 记录计为通信成功。

后续顺序：

1. 确认 WorkBuddy 是否由用户主动挂起；恢复现有进程后，用会话准备恢复候选完成真实 Peer 往返。不默认关闭或重启桌面。
2. 千问确认原生任务访问权限，并由 Owner 批准已有 `devproj` 聊天申请；候选通过原生身份检查后，再进行在线测试升级和真实 Peer 往返。
3. ZCode 由用户配置可用模型、处理或保留草稿后，再进行隔离会话验收。
4. DSH Chrome 当前为 Linux 专用插件；此 Windows 绑定不能以反复重启桌面的方式修复，需使用受支持的 Linux Provider 或另行实现 Windows 适配。

WorkBuddy 与千问候选均已完成远程隔离包加载，但尚未完成对应的真实对话闭环；按发布门槛停止在线替换及 npm 发布。上述检查不影响此前已经收到正确回包的 Hermes、PA246 和管理 AID。
