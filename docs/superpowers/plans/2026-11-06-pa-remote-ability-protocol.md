# 个人助理按 Ability 协议访问远端 Agent

目标：按照用户确认的方向，远端 Agent 不要求绑定到 PA 本机；能力发现和执行复用已有 `aid-ability/2` 协议，尊重 Provider 的权限声明与 Owner 确认，不另建审批协议。

实现边界：本地 `agents_call` 和协调派活的白名单保持原语义。远端任务先用 `ability_discover` 发现真实能力，再调用精确路径和契约；没有对应能力时明确说明，不把普通聊天冒充 Ability。

## 步骤

- [x] 在 `tests-ts/personal-assistant-protocol-discovery.test.ts` 增加最小回归：空 Provider 名单允许发现、显式名单仍限制、无需本机绑定、认证确认契约可以提交但不能冒充完成、查询保留待确认状态、远端拒绝不被吞掉。
- [x] 增加在线发现回归：公开 L1 和兼容目录均不存在时使用已有 `protocol/discover`；错误索引或网络错误仍然拒绝，不掩盖契约不一致。兼容 EvolCore 在线摘要通过 `detail_ref` 补读 L3。
- [x] 运行新增测试，确认旧实现失败；在线摘要回归先出现 `0 !== 1`，修复后通过；不以实现错误或导入错误作为有效失败。
- [x] 修改 `src-ts/plugins/personal-assistant/index.ts`、`tools.ts`、`remote-ability.ts`、`model-client.ts`：复用原生文件与消息端口；空 Provider 名单遵循不额外限制的语义，显式名单继续限制；保留 schema、来源、设备和完整关联字段校验。
- [x] 修改原有“拒绝需确认契约”的测试，验证请求提交给 Provider 后返回真实待确认状态；AUN 账本接收关联字段及设备匹配的待处理 `ack`，完成必须由最终认证结果证明。
- [x] 同步配置 schema、插件 README 和模型工具说明；远端目标的协调工具提示引导到 Ability 发现，不再要求创建或绑定远端身份。
- [x] 运行专项测试、完整 `npm test`（含 `build:packages`）和 `git diff --check`，通过后先提交当前分支。最终全量 1448 项，1442 通过、6 项既有 Windows 专项跳过、0 失败；PA、AUN 打包预检通过。
- [x] 按项目门槛制作并核对隔离候选包，再在 `.246` 验证 PA 发现 WorkBuddy 的真实契约；需要 Owner 批准的请求只报告真实申请状态，不代替用户批准。最终仅部署 PA 候选，21 个运行包文件匹配；真实 `devproj → pa246 → WorkBuddy/DSH` 的调用与查询均为待确认，Provider 账本交叉核对通过。最终新现场基线的回滚与恢复检查通过，历史失败及并行版本变化见验收记录。

验证限制：`dsh-linux.agentid.cn` 的公开规范索引和旧索引本次 HTTPS 读取均返回 404，不能据此认定其没有在线声明能力。必须以在线发现回复为准；发现无响应与发现结果为空分别报告。真实远端没有发布聊天或任务能力时，不扩展为未经请求的新 Provider 功能。

实现与验收进展见 [验收记录](../../verification/2026-11-06-pa-remote-ability-protocol.md)。

真机补充：首轮候选发现 `.246` 读取 WorkBuddy/DSH 索引返回 `UNKNOWN_BACKEND`，在线协议仍可独立工作。增加该明确错误的在线发现回归，保留网络错误与权限拒绝不回退；修复后重新运行全量验证并提交，再制作新的唯一候选版本。首轮 `.239` 在线回包为有效空列表，需与其 Provider 发布状态分别核对。
