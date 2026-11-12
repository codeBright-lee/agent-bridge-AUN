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
