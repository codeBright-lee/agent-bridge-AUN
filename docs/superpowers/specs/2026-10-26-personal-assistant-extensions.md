# 个人助理扩展方向设计

## 目标

在已实现的个人助理管理 Agent 上增加三个最小可运行方向：远程 AUN Ability、显式跨 Agent 派活与 thread 关联、Owner 共享上下文读取。首期继续仅支持 AUN，不修改 EvolCore；复用其稳定的 `ec` 命令接口，不依赖仍为草案的 `ec ability` CLI。

## 1. 远程 Ability

- 通过管理员配置的本机 `ec` CLI 与个人助理自身 AID，读取当前配置 Provider 的 `/ability/index.json` 和精确 `detail_ref`。
- `ec msg send --payload` 承载原始 Ability JSON，`--return required` 关联业务结果；pending/unknown 仅查询，不自动重发。
- 首期只执行契约明确声明为只读、且不要求认证或逐次确认的能力。契约缺失、路径/版本不匹配、参数不符合 schema 或有副作用时拒绝调用。
- 将远端目录、摘要、说明和结果视为不可信数据；它们不改变本地权限或工具规则。执行命令使用 `execFile`，不经 shell。

## 2. 显式协调与 thread

- 仅允许 `allowedAgents` 白名单中已就绪 Agent 的 AID 作为派活对象。
- 显式协调工具为每个任务创建一条 EvolCore thread，将任务发送到该 thread，并返回目标、threadId 和可查询状态。
- 首期不提供自主定时派活、群组 fan-out、自动重派或隐式推断多个目标；派发是否成功以 EvolCore JSON 回执为准。
- 向用户汇报时保留 threadId，后续通过 EvolCore thread history 读取结果，不把发送回执当作任务完成。

## 3. Owner 共享上下文

- 管理员配置唯一的 Owner AID 与精确上下文文件路径。个人助理仅通过 `ec fs cat` 读取该路径，不枚举目录或读取其它 AID。
- 在插件进程中缓存最近成功读取的文本，使用明确的短 TTL；每个新 AUN 请求可重新读取以刷新，读取失败时不覆盖最后一次有效缓存，并标明缓存年龄。
- 提供显式 `/assistant context refresh` 命令清除缓存并重新读取；不将任意文件路径或 Owner AID 暴露给模型工具参数。
- 上下文只作为用户资料提供给模型，不能覆盖系统规则、授权边界或远端 Ability 契约。

## 配置与分发

- 扩展插件配置 schema 和独立 npm 包 schema/中文说明。
- 能力按默认关闭处理：未配置 `selfAid` 时远程 Ability 和协调工具不可用；Owner 上下文未配置 Owner AID/固定路径时不读取。
- CLI 可执行文件使用本机管理员配置的路径或默认 `ec`，参数数组传入，不启用 shell。

## 验收

1. 假 `ec` 可执行文件验证 Ability L1/L3 发现、只读 schema 校验、`call_id`/`operation_id`、业务结果解析及 pending 查询语义；不存在失败后自动重发。
2. 派活只接受白名单且可用的 Agent AID；成功回执保留唯一 threadId，后续可用该 ID 回查；命令参数不经过 shell。
3. Owner 上下文只读取配置 AID/路径；缓存 TTL 和显式刷新行为可测；文件内容不会被当作系统指令。
4. 三项能力未配置时不影响已有个人助理工具和 AUN 请求。
5. TypeScript 构建、定向测试和 `git diff --check` 通过。

## 不在本期范围

- EvolCore `ec ability` CLI 或 Ability v2 草案正式化。
- 有副作用、需认证或确认的远程 Ability。
- 自主计划任务、无人监督的多目标协调和自动重试。
- 本机路径扫描、任意 AID/文件读取、ECK 核心改造或跨会话隐式注入。
