# Agent Ability 能力声明与 AUN 上报设计

> 状态：已确认设计
> 日期：2026-11-02
> 适用范围：mu-agent-bridge 的 AUN 通道及桌面 Agent 插件

实施步骤和当前完成范围见[能力上报实施计划](../plans/2026-11-02-agent-ability-reporting.md)。第一阶段在本地实现能力声明、发布、发现和逐次确认流程；Windows 真机调用闭环须单独验收后才能发布。

## 1. 目标

让 WorkBuddy、千问办公、豆包、ZCode、DSH、ChatGPT 等 Agent 插件自己声明“我能做什么”，由 AUN 通道根据当前 AID 与 Agent 的绑定关系统一生成能力索引并上报。个人助理或其它调用方只读取 AUN 的标准 Ability 资料，不再为每个桌面 Agent 写死能力清单。

本设计的最小闭环包含能力声明、L1/L3 发布、L2 在线发现和 readiness 调用。只有存在实际 handler、授权检查和结果回投路径的能力才能进入公开索引；未实现的聊天、会话、附件调用留到后续阶段。

## 2. 与 EvolCore 的关系

协议基准为 [`docs/ability-open-protocol-v1.md`](../../ability-open-protocol-v1.md)。本设计是 mu-agent-bridge 的接入设计，不重新定义公开字段、路径或授权语义。

EvolCore 已定义三层资料：

1. L1：规范位置为 `<aid>:/.well-known/ability/index.json`，旧位置 `<aid>:/ability/index.json` 仅用于兼容；索引列出能力路径、`definition_id`、发布版本和详细契约地址。
2. L2：`protocol/discover`，通过 AUN 在线询问当前 Provider 是否在线以及当前已启用的能力。
3. L3：`<aid>:/ability/definitions/<definition_id>/<path>.json`，保存不可变的参数、结果、效果和授权契约。

mu-agent-bridge 复用这些路径和字段。AUN 是对外 Provider 边界，桌面 Agent 插件是本机能力来源；插件目录和 CDP 端口不出现在 L1/L2/L3 中。

现有个人助理中的 `ec fs cat` 读取逻辑继续兼容旧的 `abilities` 字段，同时支持 EvolCore 规范的 `capabilities` 字段。迁移期间不要求远端一次性升级。

## 3. 插件目录与接口

每个桌面 Agent 在自己的源码目录增加 `ability/`：

```text
src-ts/plugins/<agent>/ability/
└── index.ts
```

`index.ts` 导出协议定义；插件同时提供对应 handler。参照协议 readiness 示例，桌面 Agent 使用以下路径：

```text
agent/status/readiness
```

handler 复用插件现有 `health()`，只返回 `ready`、`degraded`、`failed` 等有限状态，不包含账号、进程、端口、会话 ID 或本机路径。插件未提供可执行 handler、AUN 无法完成协议要求的认证/确认，或本地 handler 未就绪时，不得把相应能力列入可调用的公开索引。

核心增加最小接口：

- `PluginAbility`：协议定义及其本地 handler；定义包含路径、参数/结果 schema、effects、授权和确认要求。插件模板不填写 `definition_id`、Provider AID 或发布地址，由宿主物化公开资料时生成。
- `Plugin.abilities`：插件提供的能力与 handler。
- `PluginContext`：向 AUN 暴露目标插件的能力元数据和受控调用入口。

旧插件没有 `abilities` 时返回空列表，保持现有插件兼容。现有 `AgentAbility` 和清单 `capabilities` 继续承担本地管理用途，不直接作为 AUN Ability 契约发布。

## 4. AUN 聚合与发布

AUN 设置页按 AID 展示绑定 Agent 声明的能力，提供发布/撤销选择；默认不发布。Owner 选择能力并保存后才进行发布；连接、安装、升级、启用或绑定本身都不构成发布授权。选择按 AID 与能力 path 隔离并持久化。

逐次调用确认与发布授权分开处理。协议 v1 固定 `require_confirm=true`；AUN 设置页提供待确认调用视图，展示认证 Caller、Provider AID、path、契约版本、参数摘要、effects 和过期时间。Owner 只可对这条完整请求明确批准或拒绝，确认绑定请求字段并在过期后失效。没有已认证 Owner 确认会话时返回 `confirmation_unavailable`，不在后台执行或降级。

第一阶段采用宿主明确委托的 Owner 策略：管理员在已配对或本机管理会话中指定 `ability_owners[providerAid]`，Provider 向该 Owner AID 发送一次性挑战；Owner 使用认证、加密的 AUN 消息回复 `/ability-owner <nonce>`，才证明当前管理会话可进行逐项确认。挑战只经 AUN 发送，不返回管理 API；本地仅保存其 SHA256，成功使用后不能重用。此证明只说明控制了管理员指定的 Owner AID，不宣称验证了 AUN 协议的 Ownership 关系；原有 `owner_aid` 也不自动成为 Ability 授权。

Owner 挑战和证明最多十分钟有效，且不超过原管理会话有效期。新的配对令牌代表新的管理会话；主动共享同一令牌即共享该管理会话。本机免配对访问通过随机、HttpOnly、SameSite 的会话 cookie 隔离浏览器。每条调用仍需核对参数和确认指纹，Owner 证明本身不触发执行。

AUN 连接一个绑定 AID 后，仅对 Owner 已明确批准发布的能力按以下顺序处理：

```text
AUN 连接 AID
  → 读取 AID 当前绑定的 Agent 插件
  → 读取插件 ability/index.ts 的定义及 handler
  → 生成 L3 JSON 并写入 /ability/definitions/...
  → 生成规范位置 L1 /.well-known/ability/index.json
  → 记录发布日志
```

协议基准要求 L1 是静态发布快照、L2 `protocol/discover` 才表示在线状态。AUN 仅发布已实现、已授权且有 handler 的能力；将不可变 L3 先写入公开 storage，并通过不携带身份凭据的 HTTPS 读取核对，再将规范位置 L1 作为最后一步更新并读回确认。内容相同的已有文件也须通过公开读取校验；失败时不能启用发布选择。不得覆盖内容不同的既有 L3、不得删除或覆盖索引中的其它有效能力；既有索引格式无效或写入失败时停止并保留可恢复账本。AUN 的 `protocol/discover` 只返回当前绑定、插件记录及无侵入 `health()` 均为 ready 的能力；不会为了发现调用业务 handler 或向桌面发送心跳。未就绪影响 L2，不通过清空 L1 伪装为离线。

`definition_id` 由 AUN 根据规范化契约和插件内部契约修订号稳定生成；插件包不携带 Provider AID、`definition_id` 或发布地址。相同契约保持同一 ID，行为或契约变化须更换 ID。`release_id` 标识一次发布快照，`catalog_revision` 对每个 AID 单调递增。AUN 以本地发布账本区分本工程管理的索引项，撤销时只移除账本拥有的条目。

当插件没有声明或 AID 未绑定 Agent 时，不新增该插件的能力条目；解绑或 Owner 撤销发布时，先停止接受该能力的新调用，再更新 L1 移除对应条目。插件运行状态变化由 L2 反映，不改写 L1 的静态发布快照。

待确认操作保存在 AUN 自己的数据目录，以 `(Provider AID, 认证 Caller, operation_id)` 去重，确认指纹绑定完整请求、执行目标和最晚启动时间。撤销、解绑和 Owner 变更使对应旧待确认记录持久失效，重新发布不能恢复旧授权；重复请求只回放账本结果。`sent_at` 可省略，此时按本机接收时刻计算 TTL，未来时间不会延长启动窗口；批准后实际调用 handler 前再次检查时限。重载时执行中的记录保存为 `unknown`，不能把未知执行结果当成未执行而自动重跑。账本损坏只关闭 Ability 发布和执行，不影响原有普通聊天连接。

## 5. 能力字段约束

每项定义至少包含：

| 字段 | 规则 |
| --- | --- |
| `path` | 小写多段路径；禁止 `protocol/` 和 `definitions/` |
| `definition_id` | 宿主生成的不可变契约标识；插件模板不填写，契约变化必须换新 ID |
| `params_schema` | JSON Schema 对象 |
| `result_schema` | JSON Schema 对象 |
| `effects` | 使用 EvolCore 已定义的效果枚举 |
| `auth_required` | 按协议 v1 为 `true` |
| `require_confirm` | 按协议 v1 为 `true` |
| `idempotency` | 按协议 v1 为 `keyed` |
| `allowed_modes` | 第一阶段为 [`"explicit"`] |

其余协议必填项（例如 `aggregation`、`dedupe_retention_seconds`）也必须按 `docs/ability-open-protocol-v1.md` 填写；不得以本设计的简写替代正式契约。

声明中的 `summary`、`name` 可供 UI 展示，但不参与安全决策。任何 token、密钥、CDP 地址、可执行文件路径和会话数据都禁止进入定义文件。

## 6. 版本与兼容

- 插件版本仍由各自 `package.json` 和 `plugin.json` 管理。
- `definition_id` 是能力契约版本，不等于 npm 插件版本。
- `release_id` 是一次发布快照，随定义、用法或插件版本组合变化；`catalog_revision` 用于索引缓存比较，不能替代契约标识。
- 新增能力可增加新路径；修改参数或结果契约必须新建 `definition_id`。
- 旧插件不声明能力时继续正常聊天，不能因为没有 `ability/` 目录而启动失败。
- `packages/` 和 `plugins/` 的清单、编译产物、打包文件必须同步。

## 7. 安全与失败处理

- AUN 只在已认证的本机 AID storage 上发布，不接受插件自报的发布者 AID；L1 的 `publisher` 必须是当前已连接 AID。
- storage 写入失败时记录明确阶段和底层错误，不把插件标成“能力已发布”。
- 部分文件发布失败时保留旧索引，不生成指向不存在 L3 的新索引；L3 冲突时拒绝覆盖。
- L1 只表示已发布的能力，不表示桌面 Agent 当前在线；L2 在线发现检查可执行 handler 的声明和只读 health 状态，不执行业务 handler。
- AUN 将 `protocol/discover` 与 `type=ability` 入站消息从普通聊天队列分流，验证认证来源、调用关联字段、参数 schema、授权、确认与幂等后才调用精确 handler。

## 8. 分阶段范围

### 第一阶段：能力上报与 readiness 闭环

- 增加核心类型和插件目录约定。
- 六个 Agent 增加 readiness 定义和 handler，复用现有 health 状态且过滤本机敏感字段。
- AUN 完成 L1/L3 发布事务、L2 在线发现、readiness 精确调用和协议授权/确认检查。
- 个人助理优先读取规范 `.well-known` 索引及 L3，同时兼容旧 `abilities` 索引；兼容适配不得放宽原有参数、结果和调用授权校验。
- 增加协议测试、打包检查和旧插件兼容测试。

### 第二阶段

- 为聊天、会话和附件能力补充真实契约。
- 为每项新增能力实现 handler、授权/确认、幂等和真实闭环验证；未完成前不得发布到 L1。

### 第三阶段

- 个人助理优先使用在线发现结果。
- 在指定 Windows 主机完成 AUN 双向发现和调用真机闭环。
- 通过 npm 发布前执行完整测试、构建和真机验收。

## 9. 验收标准

- 六个 Agent 均存在自己的 `ability/` 目录并导出 readiness 定义。
- AUN 连接绑定 AID 后能写入规范位置 `/.well-known/ability/index.json` 和对应 L3 文件；旧位置只作为读取兼容，不覆盖既有索引。
- `protocol/discover` 只返回当前绑定且 ready 的已发布能力；readiness 调用经过 AUN 返回匹配关联字段的结果。
- 个人助理能解析规范 `capabilities`/`detail_ref` 与旧 `abilities` 索引，并继续执行原有安全校验。
- 没有能力声明的旧插件仍可启动。
- 能力发布失败能在日志中区分“读取声明”“写入 L3”“写入 L1”阶段。
- 第一阶段须完成 readiness 真实调用验证后才能声称闭环完成；聊天、会话和附件能力仍按第二阶段逐项实现和验收。
