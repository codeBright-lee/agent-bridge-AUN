# 个人助理模型决策校验与一次纠正

## 故障证据

`.246` 的 `pa246.agentid.cn` 在北京时间 2026-11-14 12:25:14 处理请求 `f15cf4b8-92f5-4c97-ac20-39557ee2b421` 失败。最后一次 Claude CLI 正常退出，随后 PA 报 `PA_MODEL_INVALID`。当时运行 PA 1.0.30、Claude CLI 插件 1.0.8；CLI 默认模型配置为 `sonnet`。

实际代码已成功解析 JSON，失败可能来自外层决策 Schema 或字符串内工具参数校验；两者被同一个 catch 转成“模型响应不是有效的工具决策 JSON”。原始失败输出未持久化，不能断言具体失败字段，也不能将反复出现的同文错误全部归因于模型不稳定。

## 修改

- 区分空响应、决策结构错误、工具参数错误、纠正阶段重复派发，分别给出阶段和错误码。
- 诊断说明工具、调用序号、Schema 字段路径及中文规则，包括缺少必填字段、字段类型、额外字段、长度或数量限制。不记录参数正文、额外字段名或任意模型异常正文。
- CLI、通用插件和 HTTP 三种来源均在执行任何工具前完成整批校验，包括 UTF-8 64000 字节限制。校验失败最多纠正一次，保留此前工具结果与请求号，不重跑整个请求。此前已经开始业务操作时，纠正流程只允许既有五种查询工具或直接总结，阻止更换调用号后再次派发。
- 纠正事件与最终失败均记录脱敏诊断；网络等调用错误不走决策纠正。业务操作判定使用显式写操作列表，普通查询不会阻止纠正后的首次业务调用。
- 候选版本 `agent-bridge-pa@1.0.31-recovery.20261114.1` 高于当时 registry 的 1.0.21、主线和 `.246` 的 1.0.30。仅作测试部署，不发布 npm。此包没有受版本号影响的已跟踪锁文件。

## 本地验证

- 修改前新增回归用例，确认旧实现未纠正且只报告笼统错误；随后实现修复。
- PA 与 CLI 专项：241 项全部通过。
- 串行最终 `npm test`（含 `npm run build:packages`）：1884 项，1877 通过，0 失败，7 跳过，耗时 71034.49138 ms。跳过项为现有 Linux 不适用的 Windows 进程/端口保护、安装及卸载测试。
- `node scripts/publish-packages.mjs --only=agent-bridge-pa` 预检通过，未传 `--publish`；包清单、编译入口、Schema 和运行时版本一致。
- `npm pack` 仅包含预期的 23 个文件，隔离实际安装并加载成功；`node --check tests-ts/pa-model-validation-246.cjs`、`git diff --check` 通过。
- 候选 SHA256：`22d664e9129f626bac373f277396683c0fcb1196867d017d72a435986d0ace36`。
- 候选完整性：`sha512-a383tVdx1y64/xI0N/ZL4M96X5lsmfv63/qPFkovhzh4t/+KFMD2RYXZogFc/2AXksHvQyrkwV6PR9dfJ8bUPg==`。

独立审查发现并修复 HTTP 来源未预检、UTF-8 字节限制滞后及纯查询误判为业务操作三项问题，均补充回归。曾有一轮完整测试因预检并行重建内置包目录导致两项 ENOENT，随后改为串行重跑；没有修改产品代码来绕过这些失败。

## 真机验收

源码提交 `1b3ddaed01e7eb3acf564b44d8bda4eb605f9566` 后使用 `tests-ts/pa-model-validation-246.cjs` 在 `.246` 隔离安装候选，校验错误由测试注入，纠正响应必须来自真实已登录的 Claude CLI；不向其他 Agent 派发实际业务任务。该验收针对模型纠正路径，不替代原失败输出的追溯。通过后再通过既有宿主升级接口更新在线 PA，并检查健康状态和真实 CLI 回复。

### 真机结果与在线生效

- 北京时间 12:51 和 12:52 两轮隔离验收通过，后一轮保留原依赖布局。普通错误参数通过真实 Claude CLI 一次纠正返回 `PA_MODEL_RECOVERY_OK`；已有原任务结果的场景返回 `PA_EXISTING_RESULT_OK`，原操作仅执行一次，均记录工具 `agents_call`、字段 `task`、应为文本的详细中文诊断。
- 在线升级第一次因 daemon 缓存的嵌套 Ajv 路径与候选的上层依赖布局不同而失败，管理器自动回滚；当场核对 PA 1.0.30、health ready，证实回滚成功。
- 核对 Ajv 8.20.0、fast-deep-equal 3.1.3、fast-uri 3.1.9、json-schema-traverse 1.0.0、require-from-string 2.0.2、yaml 2.9.1 均与候选安装依赖版本一致，保留原嵌套依赖布局，重跑真实 CLI 隔离验收通过后，使用既有 `/api/plugins/personal-assistant/update` 接口升级成功。没有重启 daemon 或修改共享核心。
- 收尾在线版本 `1.0.31-recovery.20261114.1`、状态 `ready`、modelConfigured true。在线全部 23 个包文件 SHA256 与已验收 tarball 一致。
- 补充 HTTP 对话探测按权限设计返回“请通过已授权的 AUN 身份访问管理能力”，未进入模型调用；不将其计为通过的在线对话验收。没有绕过授权，也没有通过 AUN 重发原业务任务。原 12:25 失败的具体字段仍不可追溯，须由后续请求的细分诊断确定。
- 候选、依赖布局、验收输出及旧版完整备份保存在 `.246` 的 `C:\Users\molian\AppData\Local\Temp\pa-model-validation-1b3ddae`。真实 CLI 结果摘录见同目录归档的 `2026-11-14-pa-model-validation-246.json`。
- 未发布 npm、未升级其他主机、未修改 EvolCore 或 Android App。
