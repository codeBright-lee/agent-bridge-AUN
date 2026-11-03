# 跨会话读取与总结

本功能支持两种来源：启用后经 bridge 处理的 AUN、飞书会话归档，以及插件明确提供的受限原生历史。查询来源白名单 `allowFrom` 默认 `[]`（白名单留空），任意 Peer 均可读取本机其他 Peer 的归档和已配置插件的原生历史，无需逐个会话授权。归档采集默认关闭，不会补读旧日志；原生读取不会切换桌面会话。

## 启用归档

本机管理员向 `PATCH /api/session-history/config` 提交完整配置：

```json
{
  "enabled": true,
  "allowFrom": [],
  "grants": [],
  "summarizer": {
    "endpoint": "http://127.0.0.1:8000/v1/chat/completions",
    "model": "summary-model"
  }
}
```

`endpoint` 必须是独立的无工具模型端点，不能填写 WorkBuddy、千问等桌面 Agent 的任务执行接口。需要认证时，在本机请求中添加 `summarizer.apiKey`；勿将真实密钥写入仓库或会话消息。配置只允许本机或通过后台管理令牌、配对令牌认证的调用方修改。

`GET /api/session-history/config` 返回配置，密钥仅显示 `hasApiKey`。同一端点更新配置时省略 `apiKey` 会保留原密钥，传入空字符串可清除；更换端点需重新配置密钥。去掉 `summarizer` 可禁用总结，`enabled: false` 停止新增归档，已有归档仍可删除。

## 查询来源白名单

`allowFrom` 适用于 `/sessions` 的各项只读查询、今日和最近小结，以及个人助理的会话工具：

- `[]`：默认值，留空接受所有来源，可读取全部本机归档和插件提供的原生历史。旧配置缺少该字段时也采用此默认值。
- `["peer.agentid.cn"]`：名单中的 Peer 可读取全部历史，其余来源沿用精确授权规则。按完整来源键中的对端身份匹配，不支持局部通配符。
- 旧 `["*"]` 配置仍兼容为接受所有来源；新配置无需填写它。

默认开放时，管理会话 `/new` 后重新执行清单查询即可，不必重新授权。已保存的明确名单保持限制；原来把空数组当作限制模式的配置，在本次规则下改为接受所有来源。

## 可选的精确授权

需要限制模式时，在完整配置中设置非空的具体 Peer 名单，例如 `allowFrom: ["admin.agentid.cn"]`，名单外来源使用精确授权。归档跨来源授权使用 `grants`：

```json
{
  "managerSource": "[\"aun\",\"manager.agentid.cn\",\"\",\"peer.agentid.cn\",\"\"]",
  "managerSessionId": "当前管理会话的逻辑会话ID",
  "sources": [
    "[\"aun\",\"workbuddy.agentid.cn\",\"\",\"peer.agentid.cn\",\"\"]",
    "[\"feishu\",\"机器人AppID\",\"群聊ID\",\"用户ID\",\"话题ID\"]"
  ]
}
```

将该条目放入完整配置的 `grants` 数组。来源键按 `[通道, 本端身份, 聊天ID, 对端身份, 话题ID]` 规范化；空字段保留为空字符串，不支持通配符。`GET /api/sessions` 可查看会话绑定目录，选择当前来源最新的 `logicalSessionId`，不要填桌面后端 `sessionId`。首次在管理来源执行 `/sessions list` 可以建立逻辑身份。

在限制模式下，同一个 AID、Owner、Agent 插件不会自动共享读取权限。管理会话 `/new` 后逻辑会话身份变化，精确授权需要重新配置；默认留空不受此限制。

## 在管理会话中使用

```text
/sessions list
/sessions list workbuddy
/sessions list --page 2 --snapshot 首次清单给出的快照编号
/sessions show 清单中的编号
/sessions summary --from 编号1,编号2 项目进展和待办
```

编号与当前管理来源、逻辑会话和列表快照绑定，五分钟有效；全部允许也不能复用其他来源或 `/new` 前的编号，应重新列举。重新执行 `list` 会建立独立快照，旧快照在有效期内仍可读取。续页须复制清单给出的完整命令，携带原快照编号并保持相同插件过滤条件。总结必须明确选择会话，一次最多 10 个会话和合计 60,000 字符；超过范围会提示缩小范围。总结附来源和完整性说明，只回复当前管理会话，不会向来源会话发送任务。

归档只记录完成的文本及附件的名称、类型、大小，不保存附件字节。默认保留 30 天，读取或写入时检查并清理过期正文；进程停止或完全无访问时不会定时删除磁盘文件。单条文本最多 64 KiB、单会话最多 8 MiB、总归档最多 256 MiB。截断、清理或损坏会显示不完整状态。

同一个 `stateDir` 应只运行一个 bridge 进程；本期的写入队列在单进程内生效，不支持多个 daemon 共用该目录。

## 删除记录

- `DELETE /api/session-history/sessions/<逻辑会话ID>`：删除一份会话归档。
- `POST /api/session-history/delete-source`，正文 `{"source":"完整来源键"}`：删除该来源的归档。
- `DELETE /api/session-history`：清空全部归档。

删除同步失效本地清单编号，不改变桌面软件中的历史，也无法撤回已提交给总结端点的内容。

清空或按来源删除后，删除前已启动的对应请求仍正常回复，但不会把旧轮次重新写回归档。单会话删除采用保守处理：当时所有在途请求均跳过本轮归档，后续新请求继续按配置归档。

## 插件原生历史

原生能力固定在已配置的插件实例；聊天命令不能指定主机、端口、账号或文件路径。默认 `allowFrom: []` 无需 `nativeGrants`。在限制模式下，管理员可通过 `GET /api/session-history/providers` 查看插件状态、实际 `scope`、`mode` 和限制，再将授权加入完整配置的 `nativeGrants`：

```json
{
  "managerSource": "[\"aun\",\"manager.agentid.cn\",\"\",\"peer.agentid.cn\",\"\"]",
  "managerSessionId": "当前管理会话的逻辑会话ID",
  "providers": [
    { "pluginId": "workbuddy", "scope": "从 providers 接口复制的精确 scope" }
  ]
}
```

精确授权中的 `grants` 不授予原生读取权限；`nativeGrants` 也不授予归档跨来源权限。这两种授权条目不支持通配符，在限制模式下管理会话 `/new` 后需要重新授权；默认开放时无需配置这些条目。

| 插件 | 列举范围 | 正文读取范围 | 完整性限制 |
| --- | --- | --- | --- |
| ChatGPT | 当前实例已加载的侧栏条目 | 身份可验证的当前活动会话 | 侧栏、DOM 可能只加载部分记录，不声明全量历史 |
| WorkBuddy | 身份可验证的当前任务 | 当前任务中可识别的已完成消息 | 不枚举其他任务；缺失用户消息或虚拟化内容会注明 |
| 千问办公 | 内置只读 tRPC 任务目录 | 各任务可读取的 sub-chat 正文 | 以客户端仍可读取的数据为准 |
| 豆包 | 原生分页会话目录 | 分页读取用户与助手正文 | 缺失时间或未知格式注明不完整 |
| DSH | 本机 `.dsh/sessions` 目录 | 已落盘日志中的用户与助手文本 | 未落盘事件无法补读，排除推理 |

旧版或缺少只读接口的客户端明确返回不支持。不会通过点击历史项、切换任务、新建会话或发送消息取得正文。插件正在执行任务、等待用户选择或恢复时会拒绝本次读取，不插队。读取只包含可识别的用户与助手正文，不包含推理、工具输出、草稿和附件字节；未知时间显示为未知，不用读取时间冒充消息时间。

```text
/sessions native-list workbuddy
/sessions native-list chatgpt
/sessions native-list chatgpt --page 2
/sessions native-show 清单中的编号
/sessions summary --from 原生编号,归档编号 项目进展和待办
```

原生编号同样绑定管理来源、逻辑会话、配置版本和五分钟快照；插件重载、实例或 scope 变化后失效。列表每页最多 50 项，核心最多遍历 20 页、1000 项；单会话正文最多读取 100 条，仍有下一页时 `native-show` 明确显示不完整，`summary` 拒绝总结。合计正文超过 60,000 字符也会拒绝，不静默截断。原生列表不完整与正文不完整均保留原因；总结不会自动补读其他会话，也不能保证模型生成的结论正确。

2026-10-21 已在 `m2lih@100.98.44.120` 通过独立管理话题验证真实 AUN 往返：ChatGPT `1.0.10` 返回当前活动会话的用户及助手正文，WorkBuddy `1.1.13` 返回当前任务的助手正文。两者仍只读取当前页面已加载内容；不代表能够读取任意旧会话或完整历史。最初的实测范围与限制见[跨会话读取实机验证](verification/2026-10-21-cross-session-reading.md)。随后新增千问办公、豆包、DSH 原生分页历史读取及统一 `/sessions today`，实机返回 56 条今日消息；说明见[今日对话小结](今日对话小结.md)，最新范围与验证见[今日历史读取实机验证](verification/2026-10-21-daily-history.md)。
