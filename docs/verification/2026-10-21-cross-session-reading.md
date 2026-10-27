# 跨会话读取实机验证

## 环境与版本

- 时间：2026-10-21，约 15:00—15:10（北京时间）。
- 主机：`m2lih@100.98.44.120`，Windows。
- 后台：`mu-agent-bridge@1.0.36`。
- 插件：ChatGPT `1.0.10`、WorkBuddy `1.1.13`、千问办公 `1.0.17`、豆包 `1.0.17`、DSH `1.0.6`。
- 后台及前三个更新插件通过本地构建的 npm tarball 安装；本次不代表完成 npm registry 发布。
- 测试结束时 8 个插件均为 `ready`，上述 5 个 Agent 的健康接口均为 `ready`。

## 真实通信路径

使用已有测试身份 `devproj.agentid.cn`，向 `dshlihui.agentid.cn` 的独立 `cross-session-read-*` 话题发送管理命令。这些命令由后台会话管理层处理，不调用 DSH 模型生成回复。

先执行 `/sessions list` 建立管理来源的逻辑会话身份，通过本机控制 API 临时授权该逻辑会话读取现有来源及精确的原生 provider scope，再执行以下命令，接收并检查同话题 AUN 回复：

```text
/sessions list doubao
/sessions list qwenwork
/sessions list dsh
/sessions list chatgpt
/sessions list workbuddy
/sessions show <清单编号>
/sessions native-list chatgpt
/sessions native-list workbuddy
/sessions native-list qwenwork
/sessions native-list doubao
/sessions native-list dsh
/sessions native-show <原生清单编号>
```

## 实测结果

| 插件 | 归档旧会话 | 原生历史读取 |
| --- | --- | --- |
| ChatGPT | 能列举绑定，所抽查会话没有归档正文 | 列出已加载侧栏；选取当前活动会话后，经 AUN 返回 3 条用户消息和 3 条助手消息 |
| WorkBuddy | 能列举绑定，所抽查会话没有归档正文 | 列出当前任务并经 AUN 返回已完成的助手正文；未识别到用户正文，明确标为不完整 |
| 千问办公 | 能列举绑定，所抽查会话没有归档正文 | provider 为 `unsupported`；返回“原生历史不可用：千问办公客户端没有经过验证的只读历史接口” |
| 豆包 | 能列举绑定，所抽查会话没有归档正文 | providers 接口未登记豆包；原生命令返回“无权读取该原生插件历史，请由本机管理员精确授权”，不能据此声称已经具备读取能力 |
| DSH | 能列举绑定，所抽查会话没有归档正文 | providers 接口未登记 DSH；原生命令同样返回权限提示，不能据此声称已经具备读取能力 |

ChatGPT 返回的已有正文节选：

```text
未知时间 user: 回一句：你很帅
未知时间 assistant: 你很帅
```

同一会话还返回已有普通文件测试的用户请求与助手结果。WorkBuddy 返回已有普通文件读写测试的助手结果，其中包含附件第一行校验串及“写入校验=完成”。未重新发送文件、图片或视频生成任务。

所有抽查旧会话的归档读取都返回“该会话仅有绑定元数据，暂无可读取的归档正文”。实际配置为 `enabled: false`，旧消息未被归档；本功能不会从日志补录消息。因此，本次并未验证五个插件均可读取任意旧会话。

## ChatGPT 空正文修复

首次用插件 `1.0.9` 读取当前活动会话，侧栏列举成功，但没有正文。只读检查发现页面存在 3 个用户消息节点和 3 个助手消息节点；旧轮次标记 `data-chatgpt-conversation-turn` 数量为 0，新版页面使用 `data-content-search-turn-key`。

历史读取在旧轮次节点不存在时兼容新标记，同时保持当前会话身份、用户专用正文、助手回复身份和非生成中状态的校验。新增回归测试在修复前返回空数组并失败，修复后通过。只重载 ChatGPT 插件至 `1.0.10` 后，真实 AUN 读取返回 6 条正文。

验证命令：`npm test`，结果为 476 通过、0 失败、1 跳过；`git diff --check` 通过。

## 读取边界与清理

- 原生读取不切换桌面会话，不新建桌面任务，不发送模型任务；也没有重启桌面应用。
- ChatGPT 只能读取当前活动会话的已加载正文，WorkBuddy 只能读取当前任务的已加载正文，两者均明确标注不完整。
- 测试临时授权已撤销，最终配置恢复为 `{"enabled":false,"grants":[]}`。
- 归档关闭时，此前的消息仍没有归档正文；千问办公、豆包、DSH 的原生读取尚不可用。
