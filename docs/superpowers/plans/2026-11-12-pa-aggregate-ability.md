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

## 自然语言最终对话的附件补验

结构化聚合结果继续保留 Provider 的原始 AUN FS 引用。自然语言回复需要复用既有通道附件交付：复用 AUN 消息端口的 query，使用 attachmentOutput 按当前 selfAid、Provider、原请求号读取已认证完成结果附件，不增加核心端口，不接受模型提供的任意文件路径或引用；复用现有下载器的大小、摘要和类型检查，只读取该 Provider 的附件。

PA 在单次模型请求内收集这些附件，通过原有 AgentResponse.attachments 交给 AUN 通道，模型历史仅保存引用与交付状态。相同原请求的重复查询只收集一次，后续聊天不自动重发旧文件；附件读取失败保留原业务请求号和完成结果，明确附件阶段失败并允许查询原请求重试，不重复执行业务。

回归覆盖真实结果附件、重复查询、失败后查询重试、请求隔离与实例重载失效；先在 `.246` 核对故障，再提交本地修复，按对应提交安装并验证自然语言图片、普通文件的最终加密消息和实际下载。此处复用 AUN FS 及既有二进制附件接口，不另建传输协议或修改外部仓库。

## 模型工具路由故障修复

真实自然语言 Word 验收显示 Provider 已完成，Claude CLI 却误将宿主 `ability_request_get` 当作原生工具，并把该错误作为最终文字。PA 仅在已执行宿主工具后、模型明确误报已知宿主工具不存在时纠正一次；纠正只允许既有查询工具，不允许再次派发任务，重复误报返回 `PA_MODEL_TOOL_ROUTING_FAILED` 与“模型工具路由”阶段。提示仅用于本次模型请求，不写入持久会话历史。回归核对查询原请求完成文件交付、阻止换 ID 重复派发，以及会话历史仍保存原请求号。
