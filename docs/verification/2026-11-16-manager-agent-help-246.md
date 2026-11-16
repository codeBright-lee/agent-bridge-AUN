# 管理员结构化帮助与图片中继真机验收

2026-11-16 在 `molian@192.168.31.246` 部署管理插件 `1.0.1-test.20261116.1`，源码提交为 `59ee4737bb850343efd4aac49767e70b55516757`。真实 devproj Peer 已完成帮助读取、桌面查询、正文中继及图片生成回传，9 个用例全部通过。

验收范围：上述回传指 bridge246 → devproj 的测试话题，不包含 devproj → 用户原对话。AUN 原生消息与附件闭环、原对话交付及验收边界见[用户对话验收](2026-11-16-devproj-image-dialogue.md)。

## 截图问题与改动

devproj 使用的 Ability 发现和管理员 CLI 消息是不同入口。真机 `protocol/discover` 正常加密回复 `ok: true`，但 `capabilities` 为空；新旧公开索引均为 404。本机查询确认 manager 没有 Ability 定义、没有发布索引。原 bridge246 名片仅有名称，也未解释应使用 CLI。因此这次没有伪造图片 Ability，也没有修改 EvolCore 或 Android。

`/abhelp` 继续返回兼容的 JSON 命令清单，增加 `instructions` 和 `examples`，明确向管理 AID 发送文本消息、先查桌面 ID 及 `callable`、再显式派发任务。普通自然语言、未知命令、缺参、纯空白任务及附件格式错误均返回完整帮助并附 `error`，不会猜测目标或执行任务。执行未确认的错误仍提醒先查询，避免重复写操作。

完整示例包括：

```text
/ablist
/abcall workbuddy 请生成一张夕阳下海边灯塔的图片
/abcall doubao 请用三句话解释什么是流式消息
/absessions today workbuddy
/absessions last 4h doubao
```

调用者每次只发送一条命令。桌面 ID 及可调用状态以实际 `/ablist` 为准，不把示例视为所有主机都可调用的承诺。

通过本工程已有 AUN 名片接口补充了 bridge246 的一句话介绍和详细调用步骤，说明未发布 Ability 时应使用 CLI 消息入口，并指导接入方用 AUN `replyAttachments`、文件接口及 `message.send` 交付媒体，不依赖 EvolCore 命令。原名片已在主机测试目录备份，身份及归属保护字段保持一致，读回验签为 `verified`。公开 `https://bridge246.agentid.cn/agent.md` 返回 200，SHA256 为 `8846f9355c12e2a4490188bb4f92a96469de83c374d0234650a4fb95f583ea30`，没有 `ec msg` 或 `ecmsg` 指引。

## 真机结果

| 场景 | 结果 |
| --- | --- |
| `/abhelp` | 返回含规则、完整例子和 13 条命令的 JSON，耗时 2.015 秒 |
| 两条截图自然语言 | 均返回与帮助相同的 JSON，另附错误原因 |
| `/abcall workbuddy`、纯空白正文、无效时间范围 | 均返回完整帮助 |
| `/ablist` | 找到 `workbuddy`，`callable: true`，绑定 `workbuddy246.agentid.cn` |
| 按帮助和查询结果透传连通性任务 | WorkBuddy 返回唯一标记，耗时 15.402 秒 |
| 按返回的 WorkBuddy 图片例子派发任务 | 30.652 秒收到附件，来源为 bridge246，收件人为 devproj，话题与请求一致 |

图片为 1536 × 1024 的 PNG，大小 1,748,462 字节。通过 AUN FS 附件引用下载，检查格式、尺寸和 SHA256，并实际查看确认是夕阳下的海边灯塔。摘要：`4d7d9a50220a372cb48064daca3e15417b26c0cfe8d653169caffc8fd3e410ee`。调用者只需给 bridge246 桌面 ID，桌面绑定从本机查询取得，不需要调用者手工配置桌面 AID。

所有已记录回包均加密，来源为 `bridge246.agentid.cn`，收件人为 `devproj.agentid.cn`，匹配各自原话题。测试脚本先读实际帮助和桌面清单，再使用返回的图片命令例子，未把副作用任务作为未知状态请求重放。

## 构建与部署核对

管理员专项 6 项通过。完整 `npm test` 共 1941 项：1933 通过、0 失败、8 项 Windows 专用检查在 Linux 跳过。两次回归先确认旧实现失败，覆盖缺少结构化例子和空白正文误调用。构建、包发布预检、打包文件清单、隔离实际安装加载及 `git diff --check` 均通过。

提交源码后，使用现有插件升级入口将已校验的测试包部署到 `.246`。包内 9 个文件与本地安装摘要逐一匹配，版本及状态为 `1.0.1-test.20261116.1`、`ready`。daemon 保持 `1.0.90`，AUN、WorkBuddy、豆包及管理员均就绪，最终健康状态为 `ok`。管理员原有 `lihui7.agentid.cn` 和永久授权的 `devproj.agentid.cn` 均保留。

包完整性：`sha512-tArBOsDQ+4ZGKlMQTBqyDUwqi5aeKQFaUN2/f+tnHhu/r50tvfbdqqus6WgiYRDt8nuvlZqd8WaY12cIW4DY/Q==`。结构化证据见[验收 JSON](2026-11-16-manager-agent-help-246.json)，不包含附件分享令牌或私钥。

本轮通过 SDK 使用 devproj 身份验证真实协议链路，没有重放截图中由 EvolCore 模型自行规划的会话。未发布 npm、未升级其它主机，本轮真机未覆盖取消及断网。SDK 的恢复和大文件内联限制警告已通过后续实际回包及下载校验确认不影响本轮结果。
