# PA 聚合 Ability 实施计划

## 目标

让“桌面AI管理”（personal-assistant）对外提供统一的 Ability 入口，能够发现和调用本机已绑定的桌面 Agent 以及配置登记的跨机 Provider（例如 `dsh-linux.agentid.cn`）。调用保留真实 Provider AID、原 Ability 契约、Owner 审批和 AUN FS 附件引用。

## 变更范围

- PA 插件新增三个公开 Ability：
  - `agent/ability/list`：返回每个 Provider 的真实 AID、绑定插件、能力名称、路径、契约和发现错误。
  - `agent/ability/call`：按 Provider AID 和精确能力契约提交调用，返回 pending/completed/failed 状态。
  - `agent/ability/request`：查询既有调用，不重复发送。
- 宿主只增加 PA 专用的只读 AUN 绑定查询入口；不暴露 SDK、handler 或可写 AUN 状态。
- PA 自动收集 AUN 当前绑定到普通 Agent 插件的 AID；配置 `abilityProviderAids` 登记跨机 Provider。既有 `abilityProviders` 仍只表示调用白名单。
- 远端能力条目保留 `name`、`summary`，聚合结果不改写真实 Provider 的路径、definition_id、参数和结果 schema。
- 桌面任务产生的图片、视频、普通文件继续通过 Provider 侧现有 AUN FS 上传和附件引用回传；聚合层只传递结构化结果和引用，不把二进制塞进 Ability JSON。

## 实现顺序

1. 先新增失败回归测试，覆盖本机自动发现、跨机登记、Provider 去重、单个 Provider 失败隔离、三项契约和 pending 查询。
2. 在宿主上下文增加只读绑定查询；实现 PA Provider 合并和三个 Ability handler。
3. 扩展远端 Ability 条目名称和说明字段，补齐配置 schema 与 README。
4. 运行专项测试，随后完整 `npm test`、`npm run build:packages` 和 `git diff --check`。
5. 仅暂存本任务文件提交到 `main`；提交后在 `.246` 安装同一构建物，用真实 `devproj.agentid.cn` 完成发现、审批/调用、状态查询和附件闭环。任一真机门槛失败则停止发布。

## 边界

不修改 EvolCore，不新增本机二进制传输协议，不把普通聊天当作 Ability，不自动绕过 Provider Owner 授权，也不将未发现或未授权的 Provider 宣称为可用。

## 自然语言调用验收补充

完整公开目录包含 7 个 Provider 时约 8 万字符，模型工具原有 6.4 万字符限制会截断 JSON 并漏掉末尾 Provider。对外 list 继续保留完整契约；仅将模型内部 ability_list 改为返回全部 Provider 的能力名称、用途、路径、精确契约标识及权限。模型选定后复用 ability_discover 获取完整 schema，再执行调用。新增大目录回归，确认公开目录不受影响，并在 .246 使用真实 devproj 的自然语言消息核对工具执行和回包。

真机自然语言复测发现 Claude CLI 的编码助手系统提示仍将宿主工具声明误当作原生工具，直接调用 ability_discover 后返回 No such tool available；只在请求正文中说明边界不充分。Claude 模型模式改用专用系统提示，普通 CLI 聊天保留原行为，继续关闭原生工具、MCP、hooks 和 CLI 会话持久化。新增参数及普通聊天回归；最终须同时核对 PA 的真实工具历史、精确 Ability 请求和 Provider 完成结果，回复包含测试标记本身不能证明执行成功。
