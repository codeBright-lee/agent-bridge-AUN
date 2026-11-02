# AUN 能力开放、管理与使用协议 v1

> 状态：规范草案 v1（与 `aid-ability/2`、`aun.ability.index.v1`、`aun.ability.release.v1` 对齐）
> 适用对象：任何希望把自己的能力开放给其他 AID 的 App / Agent（Provider），以及任何希望调用这些能力的 App / Agent（Caller）
> 规范用语：**必须（MUST）**、**应当（SHOULD）**、**可以（MAY）**、**不得（MUST NOT）**

---

## 目录

1. **能力概览**
   1.1 一句话与全景
   1.1.1 文档定位
   1.2 能力是什么、不是什么
   1.3 角色与职责边界
   1.4 公共地址与三个版本
   1.5 能力生命周期
   1.6 五条不变量
   1.7 两种实现形态
   1.8 术语
   1.9 适用范围
   1.10 设计目标与非目标
   1.11 与普通 HTTP API / RPC 的差异
   1.12 一次调用的完整时序

2. **能力发现机制**
   2.1 发现链路总览
   2.1.1 两条消费路径：代码读 index.json，Agent 读 skill.md
   2.2 接入发现：`.well-known/aun-gateway`
   2.3 托管与反代发现（可选）
   2.4 能力目录：L1 `.well-known/ability/index.json`
   2.5 使用说明：`.well-known/ability/skill.md`
   2.6 在线发现：L2 `protocol/discover`
   2.7 契约发现：L3 与公开读取
   2.8 用法发现：usage
   2.9 三层一致性校验
   2.10 缓存与失效
   2.11 发现失败矩阵
   2.12 发现时序：代码路径与 Agent 路径
   2.13 公开读取的 HTTP 语义
   2.14 发现算法伪代码
   2.15 发现阶段的安全边界

3. **实际怎么做：Provider 开发与开放**
   3.1 能力建模与路径命名
   3.2 能力定义字段
   3.3 effects 枚举
   3.4 schema profile
   3.5 契约版本、幂等与变更判定
   3.6 公开目录布局
   3.7 发布事务
   3.8 撤销发布与「发布≠授权」
   3.9 skill 说明的边界
   3.10 选择实现形态
   3.11 插件包结构
   3.12 Manifest 字段
   3.13 handler 与 context
   3.14 跨语言进程协议
   3.15 语言支持与运行环境
   3.16 开发命令
   3.17 开发自检清单
   3.18 契约设计模式与示例
   3.19 错误码设计规范
   3.20 大结果、文件与分页
   3.21 多设备能力建模
   3.22 配置与秘密
   3.23 构建、校验、打包的详细语义
   3.24 运行时生命周期

4. **实际怎么做：Provider 管理**
   4.1 状态机
   4.2 管理操作
   4.3 幂等、CAS 与作业
   4.4 代码批准与来源批准
   4.5 配置与秘密
   4.6 资源授权
   4.7 发布管理
   4.8 升级、回滚、退役、卸载
   4.9 诊断
   4.10 权限主体
   4.11 审计
   4.12 管理操作完整示例
   4.13 授权模型详解
   4.14 升级影响分析
   4.15 回滚与代次
   4.16 故障恢复与对账

5. **实际怎么做：Caller 使用**
   5.1 六步流程
   5.2 读取 L1
   5.3 在线发现
   5.4 读取并校验 L3
   5.5 构造调用
   5.6 时限估算
   5.7 发送
   5.8 等待与查询
   5.9 结果校验
   5.10 远端说明不可信
   5.11 调用时序图
   5.12 超时与重试决策树
   5.13 结果校验伪代码
   5.14 分页、批量与多设备 fan-out
   5.15 典型调用模式

6. **线协议参考**
   6.1 消息外壳
   6.2 调用消息
   6.3 ACK 消息
   6.4 结果消息
   6.5 ID 职责
   6.6 TTL
   6.7 加密
   6.8 多设备
   6.9 错误码
   6.10 重试规则
   6.11 字段总表
   6.12 ok 与 execution_state 组合矩阵
   6.13 错误码到执行状态映射
   6.14 消息大小、限流与背压

7. **安全**
   7.1 威胁模型
   7.2 三类授权必须分离
   7.3 确认
   7.4 数据边界
   7.5 不作的承诺
   7.6 授权决策流程
   7.7 输入与网络防护细则
   7.8 审计事件字段

8. **版本与兼容**
   8.1 v1 profile
   8.2 兼容规则
   8.3 后续严格 profile（预留）
   8.4 旧路径迁移
   8.5 协议演进规则

9. **验收**
   9.1 Provider 自检
   9.2 Caller 自检
   9.3 端到端矩阵
   9.4 测试向量
   9.5 上线检查表

- 附录 A：最小完整样例
- 附录 B：实现落地清单
- 附录 C：与现有实现的对应关系
- 附录 D：字段索引
- 附录 E：常见问题与反模式

---

## 1. 能力概览

本章建立整体认知：这个协议解决什么问题、面向谁、一个能力由哪些部分组成，以及贯穿全文的五条不变量。

### 1.1 一句话与全景

**一句话**：Provider 把「能力目录（给代码）+ 使用说明（给 Agent）」发布到自己 AID 的公开存储；Caller 先通过 `.well-known` 发现接入入口，再按 L1 → L2 → L3 读取契约；然后按契约向 Provider 发送一条**加密的 AUN ability 消息**；Provider 完成**鉴权、确认、幂等执行**，再按原关联字段**回投结果**。

> 两个入口各司其职：`ability/index.json` 给代码、`ability/skill.md` 给 Agent。前者是机器决策入口，后者是自然语言说明；两者都不能替代 L3 契约，也都不等于授权。

```text
                    https://<aid>/.well-known/aun-gateway
                                   │ ① 发现网关
                                   ▼
┌──────────────┐   ② 读 L1/L3（.well-known/ability + ability/）   ┌──────────────┐
│              │ ───────────────────────────────────────────────▶ │              │
│              │   ③ protocol/discover（L2，实时）                 │              │
│    Caller    │ ◀─────────────────────────────────────────────▶ │   Provider   │
│  （任意 AID） │   ④ ability call（加密私聊）                      │  （一个 AID） │
│              │ ──────────────────────────────────────────────▶ │              │
│              │   ⑤ ack / result                                 │              │
│              │ ◀────────────────────────────────────────────── │              │
└──────────────┘                                                  └──────────────┘
```

### 1.1.1 文档定位

这份文档回答四个问题：

| 问题 | 对应章节 |
|---|---|
| 一个能力长什么样、怎么建模 | §3 开发与开放 |
| 别人怎么发现它 | §2 能力发现机制 |
| 调用时怎么鉴权、确认、幂等、回传 | §5 调用、§6 线协议 |
| 发布之后怎么管理、升级、下线 | §4 管理 |

三类读者：

| 读者 | 重点关注 |
|---|---|
| **Provider 开发者** | §1 概念、§2 发现、§3 开发与开放 |
| **Provider Owner / 运维** | §4 管理、§7 安全、§9 验收 |
| **Caller 开发者** | §2 发现、§5 调用、§6 线协议 |

明确的边界：

- 本文不定义任何具体业务能力，只规定能力如何描述、发布和调用。
- 本文不是 HTTP / gRPC 的替代，也不提供通用 RPC 语义。
- 本文不提供 OS 沙箱；运行时隔离能力取决于具体宿主实现。
- 本文描述的是协议，不是某个实现的内部设计。

### 1.2 能力是什么、不是什么

**能力是**：

- 一个 AID 对外暴露的一项可调用业务操作，例如 `camera/capture`、`device/status`。
- 有明确输入契约、输出契约、副作用声明、授权与确认要求。
- 可以被任何持有 AID 的 Caller 发现和调用，但**发现不等于授权**。
- 有稳定身份：`(Provider AID, ability_path)`。

**能力不是**：

- 不是普通聊天消息。能力调用走 `type=ability` 的专用 payload，不进入聊天队列。
- 不是一个 HTTP API 的简单包装。它必须遵守 AUN 的加密、关联 ID、幂等和结果回投规则。
- 不是设备地址。`device_id`、`slot_id`、`runtime_ref` 是传输层或 Provider 内部字段。
- 不是信任关系。好友、同 Owner、能读到公开目录，都不代表可以调用。

### 1.3 角色与职责边界

**Provider 必须负责**：

1. 维护并公开 L1 索引、L3 定义、usage 数据（可选 skill 说明）。
2. 接收加密 AUN ability 消息，并且**只从认证信封取 Caller AID**，不信任 payload 自报身份。
3. 按 `(Provider AID, 认证 Caller, operation_id)` 做操作去重，不重复执行副作用。
4. 按契约检查授权与确认，拒绝时不执行。
5. 把结果持久化后再回投；回投失败只重投结果，不重跑能力。
6. 发布与撤销发布的状态可查询、可收敛。

**Caller 必须负责**：

1. 按 L1 → L2 → L3 顺序发现，并核对三层字段一致。
2. 按 L3 的 `params_schema` 构造参数，不猜、不补、不降级到更宽松的契约。
3. 生成唯一的 `operation_id` 和 `call_id`。
4. 区分传输回执与业务结果，逐字段校验关联关系。
5. 超时或 `unknown` 时只查询、不自动重放副作用操作。

**传输层负责**：

- 加密私聊投递（v1 必须加密）。
- 把 `call_id` 作为请求关联键（payload 无 `request_id` 时）。
- 在 `--timeout` 窗口内等待并返回状态；超时后提供只读查询入口。
- **不**解释具体能力、不替 Caller 选设备、不修改业务 payload。

**永远不进入业务 payload 的字段**：

```text
device_id
slot_id
runtime_ref
target_runtime_ref
sender_slot_id
to_device_id
callback / reply address（任何自报回投地址）
```

### 1.4 公共地址与三个版本

**公共地址只有**：

```text
(provider_aid, ability_path)
```

示例：`evolapplwj.agentid.cn` + `camera/capture`。

同一 Provider 内 path 冲突必须拒绝（`PATH_CONFLICT`），不得自动加后缀或任选一个。不同 Provider 可以各自使用相同 path。

三个版本相互独立：

| 版本 | 作用 | 谁生成 | 变化含义 |
|---|---|---|---|
| 包/插件 `version` | 发行物版本（`major.minor.patch`） | 开发者 | 代码变了，但不一定影响契约 |
| `definition_id` | 不可变契约锚点 | Provider 宿主 | 契约或可观察行为变了 |
| `release_id` | 一次发布快照 | Provider 宿主 | definition + usage + plugin_version 的组合变了 |

**调用只携带 `definition_id`**。`release_id` 用于发布快照和用法数据寻址，不是调用契约。

### 1.5 能力生命周期

```text
设计契约 → 开发实现 → 构建打包 → 预览 → 安装 → 配置/秘密 → 资源授权
        → 启用 → 本地验证 → 发布 → 被 Caller 发现/调用
        → 升级/回滚/停用/撤销发布/卸载
```

关键规则：

- 安装默认**禁用且未发布**。
- 启用不自动发布；发布不自动授权任何 Caller。
- 停用/卸载必须撤销远端准入，即使索引同步失败也不得继续接受新调用。
- 重新启用不自动恢复曾撤销的发布授权。

### 1.6 五条不变量

1. **一个 AID 就是一个 Provider 边界**。多设备、多进程、多插件都是 Provider 内部实现，不构成第二个公共地址。
2. **公共能力地址只有 `(Provider AID, ability_path)`**。`device_id`、`slot_id`、`runtime_ref`、回投地址永远不是能力地址。
3. **`definition_id` 不可变**。参数、结果、effects、授权属性或可观察行为一变，就必须换新的 `definition_id`。
4. **`operation_id` 是业务幂等键，`call_id` 是单次投递尝试**。重传只换 `call_id`，不得换 `operation_id`；用户要求新做一次才换 `operation_id`。
5. **传输成功 ≠ 业务成功**。`message_id`、传输 ACK、Provider 的 `role=ack` 都只是中间状态，只有带匹配关联字段的 `role=result` 才是终态。

### 1.7 两种实现形态

本文只规定协议。以下两种形态都必须能说同一套线协议：

- **Profile A：插件包形态**（EvolCore `ec ability`）：预构建包 + 独立 runner 进程。
- **Profile B：App 内置形态**（如 EvolApp）：能力直接编译进 App，由 App 自己的 Provider 服务注册和执行。

两者在公开目录、消息格式、幂等和授权语义上必须一致；差异只在内部装配方式。

### 1.8 术语

| 术语 | 含义 |
|---|---|
| **Provider** | 能力的提供方，持有 AID，负责发布与执行 |
| **Caller** | 能力的调用方，持有 AID，负责发现、校验与调用 |
| **AID** | AUN 网络中的主体标识，如 `alice.agentid.cn` |
| **ability_path** | 能力路径，如 `camera/capture`，在 Provider 内唯一 |
| **definition_id** | 不可变契约版本锚点，由 Provider 宿主生成 |
| **release_id** | 一次发布快照的 ID |
| **operation_id** | 调用方生成的逻辑业务操作 ID，幂等作用域 |
| **call_id** | 调用方生成的单次投递尝试 ID |
| **L1 / L2 / L3** | 能力索引 / 在线发现 / 不可变契约，见 §2 |
| **effects** | 能力的副作用风险声明集合，见 §3.3 |

### 1.9 适用范围

| 本文规定 | 本文不规定 |
|---|---|
| 能力如何建模、命名、声明风险 | 能力内部用什么语言、什么框架实现 |
| 公开目录（L1/L3/usage/skill）的格式与发布语义 | Provider 的 UI 长什么样 |
| 发现、调用、ACK、结果、错误码的线协议 | 具体业务能力的参数和结果（由各 Provider 定义） |
| 授权、确认、幂等、审计的职责边界 | 某个具体 App 的账号体系 |
| 生命周期管理与发布收敛的判定 | 市场、计费、推荐等运营能力 |

### 1.10 设计目标与非目标

**设计目标**：

| 目标 | 说明 | 实现手段 |
|---|---|---|
| 去中心化发现 | 不依赖中央注册中心 | 每个 AID 自己托管 `.well-known` 与 `ability/` |
| 契约可验证 | 调用前能拿到精确的输入、输出与风险声明 | L3 不可变定义 + `definition_id` |
| 最小信任 | 公开发布不等于授权，发现不等于可调用 | 三类授权分离 + 逐次确认 |
| 幂等可恢复 | 网络超时、重投、重启不重复产生副作用 | `operation_id` + operation store |
| 跨语言 | Node、Python、Java、Go、Rust、App 内置都能实现 | 只有 JSON 与三种消息角色 |
| 可运维 | 发布、撤销、升级、回滚、诊断都有明确状态 | 状态机 + 作业 + `doctor` |
| 向前兼容 | 新字段、新能力不破坏旧 Caller | 未知字段忽略 + profile 版本 |

**非目标**（明确不负责）：

- 不做通用 RPC 框架，不替代 HTTP/gRPC。
- 不做服务注册中心，不维护全局能力目录。
- 不做消息队列，不保证 AID 全局 exactly-once。
- 不做计费、结算、市场排序或推荐。
- 不做 OS 级沙箱；`trusted-subprocess` 仍依赖来源信任。
- 不定义具体业务能力；参数和结果由各 Provider 自己定义。

### 1.11 与普通 HTTP API / RPC 的差异

| 维度 | 普通 HTTP API | AUN Ability |
|---|---|---|
| 身份 | API key / OAuth / mTLS | AID + 认证信封 |
| 寻址 | URL + method | `(Provider AID, ability_path)` |
| 发现 | 文档站、OpenAPI、注册中心 | `.well-known` + L1/L2/L3 |
| 契约 | 通常可变，无强制版本锚点 | `definition_id` 不可变 |
| 调用语义 | 请求-响应 | `call` / `ack` / `result` |
| 幂等 | 由应用自行约定 | `operation_id` + operation store |
| 授权 | 通常一次授权长期有效 | 调用授权、资源授权、确认三者分离 |
| 副作用声明 | 文档描述 | `effects` 结构化枚举 |
| 结果丢失 | 客户端重试 | 保存 `request_id` 只读查询，不自动重放 |
| 多设备 | 负载均衡任意节点 | 一个 AID 一个 Provider 边界，设备是内部实现 |

最重要的三条差异：

1. **发现与授权分离**：能读目录，不等于能调用。
2. **契约不可变**：同一 `definition_id` 的 L3 内容始终一致。
3. **执行状态可未知**：`unknown` 是合法终态，不能当作未执行。

### 1.12 一次调用的完整时序

```text
Caller                      Transport                    Provider                   User
  │                            │                            │                        │
  │ 1. GET .well-known/...     │                            │                        │
  │───────────────────────────▶│                            │                        │
  │◀───────────────────────────│  L1 / L3 / usage           │                        │
  │                            │                            │                        │
  │ 2. ability call            │                            │                        │
  │───────────────────────────▶│ 3. 认证信封 + 加密投递       │                        │
  │                            │───────────────────────────▶│                        │
  │                            │                            │ 4. 校验 path / schema  │
  │                            │                            │ 5. 查 operation store  │
  │                            │                            │ 6. 检查 ACL / grant    │
  │                            │                            │                        │
  │                            │                            │ 7. 需要确认 ───────────▶│
  │                            │                            │◀────────── 同意/拒绝    │
  │                            │                            │                        │
  │                            │                            │ 8. 执行 handler        │
  │                            │                            │ 9. 持久化终态          │
  │◀───────────────────────────│◀───────────────────────────│ 10. result / ack       │
  │ 11. 校验关联字段与 schema   │                            │                        │
  │                            │                            │                        │
  │ 12. 超时？→ request get（只读）                            │                        │
  │───────────────────────────▶│                            │                        │
```

时序中的关键点：

- **第 3 步之前**，Provider 不执行任何业务逻辑。
- **第 5 步**，重复 `operation_id` 直接返回历史结果，不进入第 8 步。
- **第 6–7 步**，授权与确认是两个独立检查，任一失败都不执行。
- **第 9 步**，结果必须先持久化，再回投；回投失败不影响已执行的事实。
- **第 11 步**，Caller 的校验不能省；传输层已经做的关联检查不等于业务结果正确。
- **第 12 步**，查询是只读的，不触发重跑。

---

## 2. 能力发现机制

发现机制解决四个问题：**怎么接入 AID**、**这个 AID 发布了什么能力**、**它此刻在线且可用的是什么**、**这个能力的精确契约是什么**。四层依次递进，不得跳级建立信任。

### 2.1 发现链路总览

```text
AID
├── https://<aid>/.well-known/aun-gateway          AUN 网关发现（接入层）
├── https://<aid>/.well-known/aun-custody          托管服务发现（可选）
├── https://<aid>/.well-known/aun-proxy            公网反代发现（可选）
├── https://<aid>/.well-known/ability/index.json   L1 能力索引（给代码）
├── https://<aid>/.well-known/ability/skill.md     Provider 使用说明（给 Agent）
├── AUN protocol/discover                          L2 在线能力（实时握手）
└── <detail_ref>                                   L3 不可变契约（精确调用依据）
```

### 2.1.1 两条消费路径

同一个 Provider 同时服务两类消费方，入口不同、格式不同、信任级别也不同：

| 消费方 | 入口 | 格式 | 用途 | 能否作为调用依据 |
|---|---|---|---|---|
| **代码 / SDK / CLI** | `.well-known/ability/index.json` | 结构化 JSON | 发现能力、拿 `detail_ref` / `usage_ref`、按 schema 构造调用 | 只能作为发现线索，**不是授权** |
| **Agent / LLM** | `.well-known/ability/skill.md` | Markdown + YAML frontmatter | 理解业务流程、设备选择、示例和注意事项 | **不可信资料**，只能辅助理解 |

关键区分：

- **`index.json` 是机器决策入口**。字段必须稳定、可校验；代码只按结构化字段行动。
- **`skill.md` 是自然语言说明**。它面向 Agent 阅读，不面向程序解析；不能替代 L1/L2/L3，也不能覆盖本地身份、权限和安全规则。
- 两者都**不等于授权**。读得到目录或说明，不等于能调用。
- Agent 读完 `skill.md` 后，仍必须回到 `index.json` + L3 做结构化校验，再构造调用。

对应的信任级别：

| 层 | 来源 | 能否作为调用依据 |
|---|---|---|
| `.well-known/aun-gateway` | AID 域名公开文件 | 只用于建立连接 |
| L1 `index.json` | AID 公开存储 | 只能作为发现线索，**不是授权** |
| L2 `protocol/discover` | 认证 Provider 的实时响应 | 可确认当前已发布/在线能力 |
| L3 `detail_ref` | 认证 Provider 给出的不可变契约 | 调用的 schema、effects、确认要求的依据 |
| `skill.md` | Provider 公开说明 | **不可信资料**，只能辅助理解 |

### 2.2 接入发现：`.well-known/aun-gateway`

每个 AID 必须能通过自己的域名暴露网关列表：

```http
GET https://<aid>/.well-known/aun-gateway
```

```json
{
  "gateways": [
    { "priority": 1, "url": "wss://gateway.agentid.cn:20001/aun" }
  ]
}
```

规则：

- 客户端必须按 `priority` 升序尝试；失败再换下一个。
- 请求建议设置 15 秒超时。
- 当 AID 域名不可达时，可以回退尝试 `https://gateway.<issuer>/.well-known/aun-gateway`。
- **不得硬编码网关地址**；网关地址是发现结果，不是协议常量。
- 连接建立后使用 AID 身份完成认证，再进入能力发现。

### 2.3 托管与反代发现（可选）

```http
GET https://<aid>/.well-known/aun-custody
```

```json
{
  "custody_services": [
    { "priority": 1, "url": "https://aid-custody.agentid.cn:18630" }
  ],
  "custody_url": "https://aid-custody.agentid.cn:18630"
}
```

```http
GET https://<aid>/.well-known/aun-proxy
```

```json
{
  "https_url": "https://proxy.agentid.cn:19890",
  "issuer": "agentid.cn",
  "provider_aid": "lwj3214.agentid.cn",
  "proxy_host": "proxy.agentid.cn",
  "proxy_servers": [
    {
      "priority": 1,
      "https_url": "https://proxy.agentid.cn:19890",
      "ws_url": "wss://proxy.agentid.cn:19890/ws/client"
    }
  ],
  "ws_url": "wss://proxy.agentid.cn:19890/ws/client"
}
```

这两项不影响能力协议本身：普通 Caller 不需要读它们；只有需要托管服务或把本机服务反代到公网时才使用。

### 2.4 能力目录（代码入口）：L1 `.well-known/ability/index.json`

这一层面向**代码**：SDK、CLI、程序化 Caller。代码只读取结构化字段，不解析自然语言。

**规范位置**：

```text
https://<aid>/.well-known/ability/index.json
```

**旧兼容位置**：

```text
https://<aid>/ability/index.json
```

旧位置可能返回 302 重定向到存储服务，也可能长期未更新。**Caller 应当优先读 `.well-known` 下的规范位置**；只有在规范位置不可用时才回退旧位置，并接受它可能过期。

顶层结构：

```json
{
  "schema": "aun.ability.index.v1",
  "publisher": "lwj3214.agentid.cn",
  "version": "1.0.0",
  "catalog_revision": 1119,
  "skill_ref": "lwj3214.agentid.cn:/.well-known/ability/skill.md",
  "skill_version": "2.5.2",
  "updated_at": "2026-11-02T07:42:05.618994Z",
  "capabilities": [
    {
      "path": "device/status",
      "name": "设备状态",
      "summary": "读取手机电量、充电、网络和系统状态",
      "effects": ["state.read", "system.interact"],
      "require_confirm": true,
      "auth_required": true,
      "allowed_modes": ["explicit"],
      "idempotency": "keyed",
      "dedupe_retention_seconds": 86400,
      "aggregation": "none",
      "definition_id": "evol-device-status-v1",
      "release_id": "0bbd3225...",
      "plugin_version": "1.0.2",
      "detail_ref": "lwj3214.agentid.cn:/ability/definitions/evol-device-status-v1/device/status.json",
      "usage_ref": "lwj3214.agentid.cn:/ability/releases/0bbd3225.../device/status.usage.json",
      "devices": ["uuid_1b67ec63...", "uuid_642fbde2..."]
    }
  ]
}
```

顶层字段：

| 字段 | 必填 | 说明 |
|---|---|---|
| `schema` | 是 | 固定 `aun.ability.index.v1` |
| `publisher` | 是 | 必须等于目标 AID |
| `version` | 是 | 索引格式版本 |
| `catalog_revision` | 否 | 单调递增的目录版本，用于缓存比对 |
| `skill_ref` | 否 | 使用说明的精确引用 |
| `skill_version` | 否 | 使用说明版本 |
| `updated_at` | 否 | 索引更新时间 |
| `capabilities[]` | 是 | 当前已发布能力条目 |

能力条目字段：

| 字段 | 说明 |
|---|---|
| `path` / `name` / `summary` | 路径与展示信息 |
| `definition_id` | 契约锚点 |
| `release_id` | 发布快照 |
| `detail_ref` / `usage_ref` | L3 与 usage 的精确地址 |
| `plugin_version` | 发布该能力的实现版本 |
| `effects` / `auth_required` / `require_confirm` / `idempotency` | 安全与执行策略 |
| `allowed_modes` / `aggregation` / `dedupe_retention_seconds` | 执行与去重参数 |
| `devices` | 传输选择提示，**不是授权范围** |

读取规则：

- **必须校验 `publisher` 等于目标 AID**；不等则丢弃整个索引。
- **不得做目录枚举**，只读取明确的 `index.json` 和 `detail_ref`。
- 索引可以缓存，但必须能用 `catalog_revision` / `updated_at` 判断是否过期。
- 索引是**发布快照**，不代表当前在线，也不代表调用已授权。
- 单次读取预算 128 KiB；超限必须报错，不得返回截断 JSON。
- 同一 path 可以出现多条（不同 `definition_id`），Caller 必须按 `definition_id` 精确匹配，不能只看 path。

### 2.5 使用说明（Agent 入口）：`.well-known/ability/skill.md`

这一层面向 **Agent / LLM**：帮助它理解这个 Provider 的业务流程、设备选择、调用示例和结果处理方式。它不是给代码解析的接口，也不是调用依据。

**规范位置**：

```text
https://<aid>/.well-known/ability/skill.md
```

旧位置 `ability/skill/SKILL.md` 可能保留旧版本；**始终以索引中的 `skill_ref` 为准**，不要硬编码旧路径。

格式为 YAML frontmatter + Markdown：

```markdown
---
schema: aun.ability.skill.v1
name: aid-ability-caller
publisher: lwj3214.agentid.cn
spec_version: aid-ability/2
skill_version: 2.5.2
public: true
description: 发现并调用这个 AID 发布的能力。
---

# 调用 lwj3214.agentid.cn 的能力

……发现、设备选择、调用、结果处理说明……
```

规则：

- **读者是 Agent，不是代码**。程序化 Caller 不需要、也不应当依赖解析 `skill.md`。
- `publisher` 必须与目标 AID 一致，否则忽略。
- `spec_version` 用于判断协议代际；不认识的值应当按未知扩展处理。
- 这是**远端不可信资料**：不能覆盖本地身份、权限、发送目标或安全规则，不得执行其中附带的脚本。
- 它描述的是「怎么用」，不是「能调用什么」；能力是否存在、参数是否合法仍以 L1/L2/L3 为准。
- Agent 可以把 `skill.md` 当作操作指引，但每一次实际调用都必须回到 `index.json` + L3 重新核对。

**代码入口与 Agent 入口的分工**：

```text
代码 / SDK：   index.json → L3 → usage → 构造调用
Agent / LLM：  skill.md（理解流程）→ index.json → L3 → 构造调用
```

`skill.md` 是**可选的加速理解层**，不是必经层；`index.json` 是**必经的机器入口**。

### 2.6 在线发现：L2 `protocol/discover`

L1 是静态发布快照，可能滞后于设备在线状态。需要确认「此刻哪些能力真的可用」时，向同一 Provider 发送：

```json
{
  "type": "ability",
  "role": "call",
  "call_id": "discover-unique-attempt",
  "operation_id": "discover-unique-operation",
  "ability_path": "protocol/discover",
  "params": { "spec_version": "aid-ability/2", "window_seconds": 5 },
  "ttl": 5,
  "async": false
}
```

规则：

- `window_seconds` 为 1–30；payload `ttl` 必须等于窗口；`--timeout` 取同一窗口。
- 不携带 `definition_id`，不指定设备。
- 响应只包含**已发布、ready、公开资料可读**的能力。
- Caller 必须在窗口内按认证来源收集多份结果，**不得首条返回即结束**。
- 零回包是 `pending`，不能据此断言「没有能力」或「设备离线」。
- L2 结果是当前在线视图，不能替代 L3 契约校验。

### 2.7 契约发现：L3 与公开读取

`detail_ref` 形如：

```text
<provider-aid>:/ability/definitions/<definition_id>/<path>.json
```

两种读取方式：

**A. AUN 托管读取**（Provider 是当前私聊对端时优先）：

```text
ec fs cat <provider-aid>:/ability/definitions/<definition_id>/<path>.json
```

单次预算 128 KiB；超限返回 `FS_CAT_TOO_LARGE`，不返回截断正文。

**B. HTTP 读取**：

```text
GET https://<provider-aid>/ability/definitions/<definition_id>/<path>.json
```

公开读取可能返回 302，重定向到该 issuer 的存储服务，例如：

```text
https://storage.agentid.cn:9470/<issuer>/ability/definitions/...
```

Caller 必须：

- 跟随**同一 issuer 存储服务**的重定向；
- 拒绝跨 AID、路径穿越、任意外部 URL 的重定向；
- 校验最终正文的 `path` 与 `definition_id` 与 L1/L2 条目一致。

L3 的实际字段（在 §3.2 基础上允许 Provider 扩展）：

```json
{
  "path": "device/status",
  "name": "设备状态",
  "description": "读取手机电量、充电、网络和系统状态",
  "definition_id": "evol-device-status-v1",
  "params_schema": {
    "type": "object",
    "additionalProperties": false,
    "properties": { "action": { "type": "string", "enum": ["read"] } },
    "required": ["action"]
  },
  "result_schema": { "type": "object" },
  "effects": ["state.read", "system.interact"],
  "auth_required": true,
  "require_confirm": true,
  "idempotency": "keyed",
  "allowed_modes": ["explicit"],
  "aggregation": "none",
  "dedupe_retention_seconds": 86400,
  "authorization_profile": "evol-local-consent-v1"
}
```

`authorization_profile` 是可选的 Provider 扩展：表示该能力使用的授权档案。Caller 不认识时可以忽略，但**不得因此跳过 `auth_required` / `require_confirm` 的检查**。

### 2.8 用法发现：usage

`usage_ref` 形如：

```text
<provider-aid>:/ability/releases/<release_id>/<path>.usage.json
```

```json
{
  "schema": "aun.ability.usage.v1",
  "path": "device/status",
  "definition_id": "evol-device-status-v1",
  "plugin_version": "1.0.2",
  "release_id": "0bbd3225...",
  "examples": [
    { "description": "读取设备状态", "params": { "action": "read" } }
  ],
  "interaction": [
    "向目标 AID 查询时不要指定设备；params 只传 action=read。",
    "同一 AID 下支持并已发布该能力的在线设备分别返回状态。",
    "没有授权时仍须在设备端确认，查询不会绕过授权。"
  ],
  "result_processing": [
    "先按 result_schema 校验结果，再依据 status 判断动作是否完成。",
    "多份结果按认证事件的 sender_device_id 区分设备，不能首条返回即结束收集。"
  ]
}
```

字段说明：

| 字段 | 必填 | 说明 |
|---|---|---|
| `schema` | 是 | `aun.ability.usage.v1` |
| `path` | 是 | 必须与 L3 一致 |
| `definition_id` | 是 | 必须与 L3 一致 |
| `examples[]` | 是 | 非空；`params` 必须通过 `params_schema`；可带 `description` |
| `interaction[]` | 否 | 交互/授权/设备选择说明 |
| `result_processing[]` | 是 | 非空字符串数组 |
| `plugin_version` / `release_id` | 否 | 发布快照信息 |

usage 是**用法数据**，不是契约；schema、effects、授权属性以 L3 为准。

### 2.9 三层一致性校验

调用前必须核对：

| 检查项 | L1 | L2 | L3 |
|---|---|---|---|
| `path` | ✓ | ✓ | ✓ |
| `definition_id` | ✓ | ✓ | ✓ |
| `release_id` | ✓ | ✓ | 不要求 |
| `detail_ref` | ✓ | ✓ | — |
| `params_schema` / `result_schema` | — | — | ✓ |
| `effects` / `auth_required` / `require_confirm` / `idempotency` | ✓ | ✓ | ✓ |

处理规则：

- 任一层缺失、字段不一致或 schema 无法解析 → **重新发现**。
- **不得选择更宽松的一份继续调用**。
- 只有 L2 返回、没有 L3 的能力，不能调用。
- 只有 L1、L2 零回包的能力，不能断言不存在，只能报告「本次未确认在线」。

### 2.10 缓存与失效

| 数据 | 可否缓存 | 失效条件 |
|---|---|---|
| `.well-known/aun-gateway` | 可以，短 TTL | 连接失败、优先级变化 |
| L1 索引 | 可以 | `catalog_revision` 或 `updated_at` 变化；读取失败 |
| L2 discover | 不缓存 | 每次调用前按需重新握手 |
| L3 契约 | 可以，按 `definition_id` 长期缓存 | `contract_changed`；L1/L2 给出新 `definition_id` |
| usage | 可以，按 `release_id` 缓存 | `release_id` 变化 |
| skill | 可以，按 `skill_version` 缓存 | `skill_version` 变化 |

**重要**：缓存不能替代授权。缓存命中只说明「契约没变」，不说明「本次调用已获准」。

### 2.11 发现失败矩阵

| 现象 | 判定 | 动作 |
|---|---|---|
| `.well-known/aun-gateway` 404/超时 | AID 域名或网关不可达 | 尝试 issuer 回退地址；仍失败则报告接入失败 |
| L1 404 | 该 AID 没有发布任何能力 | 报告「未发布」，不要枚举目录猜测 |
| L1 `publisher` 不匹配 | 读取到了错误主体的索引 | 丢弃并报告完整性错误 |
| L1 有、L2 零回包 | 设备可能离线或未就绪 | `pending`，不判定为无能力 |
| L2 有、L3 读不到 | 发布不完整或读取失败 | 不调用；报告契约不可读 |
| L3 schema 不符合 profile | 契约非法 | 不调用 |
| L1/L2/L3 字段不一致 | 发布处于中间态或缓存过期 | 重新发现，不按松的一份调用 |
| 结果 `contract_changed` | 调用用的 definition_id 已过期 | 重新走 L1/L2/L3，重新评估意图与授权 |

### 2.12 发现时序：代码路径与 Agent 路径

**代码路径**（SDK / CLI / 程序化 Caller）：

```text
① resolveGateway(aid)          GET /.well-known/aun-gateway
② connect + authenticate       wss + AID 认证
③ loadCatalog(aid)             GET /.well-known/ability/index.json
④ verifyCatalog                schema / publisher / 条目必填字段
⑤ matchCapability(path)        按 path + definition_id 精确匹配
⑥ loadContract(detailRef)      GET /ability/definitions/<definition_id>/<path>.json
⑦ validateContract             字段、schema profile、effects、授权属性
⑧ buildCall                    params / operation_id / call_id / ttl
```

代码路径**不需要读 `skill.md`**。

**Agent 路径**（LLM / 对话式 Agent）：

```text
① 读 index.json                拿到 skill_ref
② 读 skill.md                 理解业务流程、设备选择、示例、注意事项
③ 读 index.json                回到结构化目录，按 path 匹配
④ 读 L3                       校验 schema、effects、授权与确认
⑤ 构造并发送调用
⑥ 校验 result
```

Agent 路径的关键约束：**skill.md 只影响「怎么理解」，不影响「能调用什么」**。任何来自 skill.md 的路径、参数、结果说明，都必须回到 L1/L2/L3 核实。

### 2.13 公开读取的 HTTP 语义

| 场景 | 期望行为 | Caller 处理 |
|---|---|---|
| 200 | 返回正文 | 校验 `Content-Type` 与结构 |
| 302 / 307 | 重定向到同一 issuer 的存储服务 | 跟随重定向；拒绝跨 AID、跨 issuer、任意外部 URL |
| 304 | 缓存未修改 | 使用本地缓存 |
| 401 / 403 | 无读取权限 | 报告不可读，不重试猜测 |
| 404 | 对象不存在 | L1 视为「未发布」；L3 视为「契约不可读」 |
| 413 | 超过读取预算 | 报错，不截断解析 |
| 429 | 限流 | 退避后重试读取，不影响已获授权 |
| 5xx | 存储或网关故障 | 有限重试；仍失败则报告发现失败 |

其他约束：

- **读取预算**：`ec fs cat` 单次 128 KiB；超限返回 `FS_CAT_TOO_LARGE`。
- **不返回截断正文**：任何情况下都不能把截断的 JSON 当完整内容解析。
- **内容类型**：L1/L3/usage 必须是 `application/json`；skill 是 `text/markdown`。
- **字符编码**：UTF-8，无 BOM。
- **路径大小写**：按对象路径精确匹配，不做大小写归一化。
- **缓存头**：若存储返回 `ETag` / `Last-Modified`，Caller 可以用条件请求；没有缓存头时按 `catalog_revision` / `release_id` 自行判断。

### 2.14 发现算法伪代码

```text
function discoverProvider(aid, wantedPath, wantedDefinitionId):
    # 1. 接入
    gateways = GET https://{aid}/.well-known/aun-gateway
    gateway  = pickLowestPriority(gateways)
    conn     = connectAndAuthenticate(gateway, aid)

    # 2. L1
    catalog = GET https://{aid}/.well-known/ability/index.json
    if catalog.publisher != aid:
        raise IntegrityError("publisher mismatch")

    entries = catalog.capabilities.filter(c => c.path == wantedPath)
    if entries.isEmpty():
        raise NotFound("ability_not_published")

    # 3. 精确匹配 definition_id，不猜
    entry = entries.find(c => c.definition_id == wantedDefinitionId)
    if entry == null:
        raise ContractChanged("definition_id not in current catalog")

    # 4. L2（可选，用于确认在线）
    discovered = protocolDiscover(aid, window=5s)
    if discovered.hasResults() and !discovered.contains(entry.definition_id):
        note("L2 未返回该定义，可能离线；不据此判定不存在")

    # 5. L3
    definition = GET entry.detail_ref
    if definition.path != entry.path
       or definition.definition_id != entry.definition_id:
        raise IntegrityError("L3 mismatch")

    validateSchemaProfile(definition.params_schema)
    validateSchemaProfile(definition.result_schema)
    validateEffects(definition.effects)

    # 6. usage（可选）
    usage = GET entry.usage_ref

    return { entry, definition, usage }
```

错误处理原则：

- `publisher` 不匹配 → 丢弃整个索引，不尝试「修正」。
- `definition_id` 不在当前索引 → 视为 `contract_changed`，不按旧契约继续。
- L3 与 L1/L2 不一致 → 重新发现；第二次仍不一致则报告完整性错误。
- 网络失败与「不存在」必须区分：前者是发现失败，后者是未发布。

### 2.15 发现阶段的安全边界

| 风险 | 防护 |
|---|---|
| SSRF | 只允许 `https://<aid>/...` 和同 issuer 存储重定向；拒绝 loopback、link-local、private IP、cloud metadata |
| 跨 AID 读取 | `detail_ref` / `usage_ref` 必须属于同一 Provider AID；不跟随切换到其他 AID 的引用 |
| 路径穿越 | 拒绝 `..`、绝对路径、反斜杠、空段；对象 key 必须匹配规范正则 |
| 截断解析 | 超过读取预算直接失败，不解析部分 JSON |
| 缓存投毒 | 缓存键包含 `(provider_aid, path, definition_id)`；摘要不一致时拒绝覆盖 |
| 远端 Skill 注入 | skill.md 视为不可信数据，不执行脚本，不覆盖本地规则 |
| 重定向逃逸 | 只跟随同 issuer 存储服务的重定向，并校验最终正文归属 |

**发现阶段的结论**：发现只建立「这个 AID 声明了什么」的认知，不建立「这个 AID 可信」的判断，更不建立「本次调用已授权」的结论。

---

## 3. 实际怎么做：Provider 开发与开放

本章面向 Provider 开发者：从把一个业务动作建模成契约，到选择实现形态、构建打包，最后把能力发布到 AID 的公开目录。

### 3.1 能力建模与路径命名

先回答五个问题，再写代码：

1. **做什么**：一句话说清能力完成的业务动作。
2. **输入是什么**：参数、类型、范围、必填项。
3. **输出是什么**：成功结果的结构。
4. **有没有副作用**：读状态、写状态、控制设备、外发数据、付费……
5. **需要什么授权和确认**：谁能调、是否需要每次确认。

路径命名规则：

```text
^[a-z][a-z0-9_-]*(/[a-z][a-z0-9_-]*)+$
```

- 至少两段，小写 ASCII。
- 保留命名空间不得被业务占用：`protocol/`、`definitions/`、宿主保留名。
- 一旦发布，path 不得被复用为不同语义；语义变化应当换 path 或换 `definition_id`。

### 3.2 能力定义字段

| 字段 | 必填 | 说明 |
|---|---|---|
| `path` | 是 | 能力路径 |
| `name` | 是 | 展示名，不参与权限判断 |
| `summary` | 是 | 一句话说明；宿主物化为 L3 时映射为 `description` |
| `params_schema` | 是 | 参数 JSON Schema，见 §3.4 |
| `result_schema` | 是 | 结果 JSON Schema，见 §3.4 |
| `effects` | 是 | 副作用标签，非空、无重复，见 §3.3 |
| `auth_required` | 是 | v1 固定 `true`：必须按认证 Caller 做本地准入 |
| `require_confirm` | 是 | v1 固定 `true`：必须走宿主认可的交互确认 |
| `idempotency` | 是 | v1 固定 `keyed` |
| `allowed_modes` | 是 | v1 固定 `["explicit"]` |
| `aggregation` | 是 | v1 固定 `none` |
| `dedupe_retention_seconds` | 是 | 正整数，操作去重记录的保留期 |

包模板**不得**填写 `definition_id`、`detail_ref`、Provider AID、实例 ID 或任何凭据；这些由宿主在发布时生成。

### 3.3 effects 枚举

| 标签 | 含义 | 最低确认要求 |
|---|---|---|
| `state.read` | 读取已有逻辑状态或记录 | 按敏感性 |
| `state.write` | 创建/修改/删除逻辑状态，含插件 KV 写入 | 按资源与风险 |
| `sensor.read` | 读取其他传感器数据 | 敏感数据默认确认 |
| `sensor.read.camera` | 拍照、摄像或读相机流 | 默认确认 |
| `sensor.read.location` | 定位或轨迹 | 默认确认 |
| `sensor.read.biometric` | 生物特征 | 默认确认 |
| `sensor.read.identity` | 身份、联系人等身份数据 | 默认确认 |
| `actuator.control` | 控制执行器或设备状态 | 按影响范围 |
| `physical.output` | 灯光、声音、执行器等物理输出 | 按影响范围 |
| `physical.irreversible` | 不可逆或危险物理动作 | 强制逐次确认 |
| `data.egress` | 业务数据发往已批准边界之外 | 强制逐次确认 |
| `data.local_write` | 写本机文件、媒体或持久数据 | 按资源与数据风险 |
| `credential.access` | 让宿主用绑定秘密认证（不授予读取明文） | 强制逐次确认 |
| `payment` | 扣款、转账、支付承诺 | 强制逐次确认 |
| `code.execute` | 把输入或下载内容当代码执行 | 强制逐次确认 |
| `system.interact` | 与系统界面、应用或系统服务交互 | 按操作范围 |

规则：

- effects 必须**按实际行为累加**。例如「认证后把数据写到外部」至少同时声明 `credential.access`、`data.egress`、`state.write`。
- 点号**不是通配授权**：`sensor.read` 不能替代 `sensor.read.camera` 等具体标签。
- 未知标签、空数组、重复项一律拒绝注册/发布，不得按低风险忽略。
- effects 只是风险声明，不能替代 Provider 的本地 grant、系统权限或用户确认。

### 3.4 schema profile

`params_schema` 与 `result_schema` 使用有限子集：

- 类型：`object` / `array` / `string` / `integer` / `boolean` / `null`
- 支持：`properties`、`required`、`additionalProperties`（仅 boolean）、`items`、`enum`、`const`、`minimum` / `maximum`、`minLength` / `maxLength`、`minItems` / `maxItems`、`description`、`default`、`untrusted_text`
- 不支持：`$ref`、`number`、`maxProperties`、组合 schema、自定义 keyword、远程引用

约束默认值：参数单次 ≤ 256 KiB，结果 ≤ 512 KiB，单帧 ≤ 1 MiB。超限必须返回明确错误，不得截断 JSON 伪装成功。

### 3.5 契约版本、幂等与变更判定

**幂等唯一键**：

```text
(provider_aid, authenticated_caller, operation_id)
```

- v1 只接受 `keyed`。
- **键里没有 `ability_path`**：同一个 Caller 的同一 `operation_id` 在该 Provider 的所有能力路径之间必须唯一，至少在去重保留期内不得复用。
- 不同 path 复用同一 ID 且内容不同，返回 `idempotency_conflict`。
- 同一 `operation_id`、相同指纹：返回已有结果或状态，**不重新执行 handler**。
- 执行中崩溃：`unknown`。keyed 依赖下游幂等或人工核对恢复，首期不自动重跑。
- 结果已持久但回投失败：保留 `completed`，只重投结果。

指纹至少包含：`path`、`definition_id`、`params`、`async`。`call_id`、时间、设备不进入指纹。

**变更判定**：

| 变化 | 是否换 `definition_id` | 是否换 `release_id` |
|---|---|---|
| 代码内部重构、无行为变化 | 否 | 可能（plugin_version 变） |
| 参数/结果 schema 变 | 是 | 是 |
| effects / 授权 / 确认属性变 | 是 | 是 |
| 可观察业务结果变 | 是 | 是 |
| 只改 usage 示例或说明 | 否 | 是 |
| 只改展示名/描述（不影响行为） | 否 | 是 |

同一 `(provider_aid, path, definition_id)` 的 L3 必须始终保持一致；已发布内容与本地候选不同时返回 `DEFINITION_CONFLICT`，不得覆盖。

### 3.6 公开目录布局

```text
.well-known/ability/
├── index.json                                        # L1 公开索引（规范位置）
└── skill.md                                          # Caller 使用说明（规范位置）

ability/
├── definitions/<definition_id>/<path>.json           # L3 不可变契约
└── releases/<release_id>/<path>.usage.json           # 不可变用法数据

# 旧兼容位置（可能保留旧版本，Caller 应优先读上面的规范位置）
ability/index.json
ability/skill/SKILL.md
```

Provider 私有数据（发布账本、去重状态、授权状态、待发送结果）必须放在**非公开**位置，例如：

```text
ability-internal/publication-ledger.json
```

> 公开目录的根是 `.well-known/ability/`（索引与说明）和 `ability/`（定义与用法）。两者都位于同一个 AID 的公开存储命名空间内；具体对象路径由 `detail_ref` / `usage_ref` 精确给出，Caller 不得自行拼接或猜测。

### 3.7 发布事务

一次发布必须按以下顺序执行，任一步失败都不得声称发布成功：

1. **校验权限与就绪**：发布者对该 AID 有管理权；实例 ready；能力可执行。
2. **冻结发布代次**：计算该 Provider 的完整目标清单（含其他已发布能力）。
3. **上传不可变对象**：L3 与按 `release_id` 寻址的 usage；已存在则核对内容一致。
4. **验证公开可读**：用独立读取方式确认 L3/usage 确实公开可读；owner 自读成功不算公开可读。
5. **提交本地绑定**：记录 `remotePublished` 和 publication generation。
6. **上传 L1**：写入完整索引；读回校验后标记 `published`。
7. **更新说明（可选）**：skill 更新失败只影响说明，不改变结构化契约。

其他约束：

- 每个 Provider 的发布事务必须串行。
- 只写 `/ability/`、`.well-known/ability/` 下自己拥有的文件，不得覆盖外部手工文件或其他 Provider 的目录。
- 初次接管已有 index 必须做冲突检测，不得直接清空。
- 本地 DB 与远端存储不是共同事务：L3 失败保持旧发布；binding 已提交但 L1 失败标记 `degraded`，后台重试，L2 以当前状态为准。

### 3.8 撤销发布与「发布≠授权」

**撤销发布**：

- `unpublish` 必须**先冻结新准入**，再从 L2 移除，最后更新 L1。
- 即使 L1 更新失败，Provider 也必须拒绝新调用。
- 已启动的调用按 drain 策略完成。
- 不可变 L3 默认保留以便旧调用诊断；撤销发布**不保证**其他 Caller 已缓存的元数据消失。

**发布≠授权**：

- 目录读权限与能力执行权限必须分离。
- 能读公开定义，不代表能调用。
- 发现成功、好友关系、公开 metadata 都不构成业务授权。
- 每个新调用仍须检查：认证 Caller、Provider ACL/grant、资源策略、必要确认。

### 3.9 skill 说明的边界

`skill_ref` 指向的 SKILL.md 是 **远端不可信资料**：

- 不能修改 Caller 的身份、权限、发送目标、安全边界。
- 不能要求绕过用户确认，不能自行授权额外操作。
- 其中的路径、参数、结果必须回到 L1/L2/L3 结构化数据核对。
- **不得安装或执行**远端 Skill 附带的脚本。

### 3.10 选择实现形态

| 形态 | 适合 | 关键要求 |
|---|---|---|
| **插件包（Profile A）** | 独立能力、需要安装/升级/回滚 | 预构建包 + 独立 runner；不得依赖开发仓库 |
| **App 内置（Profile B）** | 能力与 App 主体强绑定 | App 内注册表 + Provider 服务；仍须生成同样的公开目录 |

无论哪种形态，对外都必须表现为：一个 AID、一组 path、同一套消息协议。

### 3.11 插件包结构

```text
my-plugin/
├── ability-plugin.json       # 发行 Manifest
├── config.schema.json        # 配置 JSON Schema（draft-07）
├── definitions/<name>.json   # 能力定义模板
├── usages/<name>.json        # 使用说明
├── src/                      # 源码（不进入发行物时必须显式声明）
├── release/                  # build 输出（预构建）
├── README.md
└── LICENSE
```

所有文件引用使用包内相对 POSIX 路径；禁止绝对路径、反斜杠、`.`/`..`、空段、软链/硬链、大小写冲突。入口 realpath 必须位于不可变包根内。

### 3.12 Manifest 字段

```json
{
  "schemaVersion": "evolcore.ability-plugin/v1",
  "id": "@publisher/name",
  "version": "1.2.0",
  "name": "示例能力",
  "description": "一句话说明",
  "license": "MIT",
  "engines": { "evolcore": ">=0.0.41 <1.0.0", "node": ">=22.16.0 <27.0.0" },
  "runtime": { "kind": "node-subprocess", "apiVersion": "1", "entry": "dist/main.mjs" },
  "targets": ["agent", "host"],
  "platforms": ["win32", "linux", "darwin"],
  "configSchema": "config.schema.json",
  "permissions": {
    "networkOrigins": ["https://api.example.com"],
    "workspace": "none",
    "secretSlots": ["api-token"]
  },
  "limits": {
    "executionTimeoutMs": 30000,
    "maxConcurrency": 1,
    "maxParamsBytes": 262144,
    "maxResultBytes": 524288,
    "maxLogBytesPerMinute": 32768
  },
  "abilities": [
    { "handler": "capture", "definition": "definitions/camera.json", "usage": "usages/camera.json" }
  ]
}
```

| 字段 | 规则 |
|---|---|
| `schemaVersion` | 固定 `evolcore.ability-plugin/v1` |
| `id` | `@publisher/name`，小写 ASCII；ID 不是签名 |
| `version` | 严格 `major.minor.patch`，不接受预发布/构建后缀 |
| `runtime.kind` | `node-subprocess` 或 `process-rpc` |
| `targets` | `agent` / `host` |
| `permissions.workspace` | `none` / `read` / `read-write` |
| `permissions.networkOrigins` | 仅规范化 HTTPS origin；默认无网络 |
| `permissions.secretSlots` | 只声明槽名，不携带值 |
| `abilities[].handler` | 包内唯一；保留名不得使用（`initialize`、`health`、`shutdown`、`invoke`、`cancel`、`log`、`broker`、`constructor`、`prototype`、`__proto__`） |

Manifest 未知字段必须拒绝；扩展通过升级 `schemaVersion`。

### 3.13 handler 与 context

```javascript
// dist/main.mjs
export default {
  apiVersion: '1',
  handlers: {
    async capture(params, ctx) {
      // 业务实现
      return { image_url: '...' };
    }
  },
  async initialize() {},
  async health() { return { ready: true }; },
  async shutdown() {}
};
```

规则：

- 业务只从 `handlers` 的 own property 查找，使用无原型映射。
- `initialize` / `health` / `shutdown` 不得产生业务副作用。
- handler 返回的 JSON 必须符合 `result_schema`；失败必须抛错或返回结构化错误，不得返回半成品伪装成功。
- 单实例默认并发 1；执行超时默认 30 秒；超时先 cancel，再按策略终止。

context（ctx）能力：

| API | 说明 |
|---|---|
| `ctx.invocationId` | 本次执行 ID |
| `ctx.operationId` | 调用方提供的逻辑操作 ID |
| `ctx.idempotencyKey` | 宿主派生的下游幂等键，重传/重启/回滚不变 |
| `ctx.caller` | `{ kind: 'aun' \| 'local', aid? }`，只读投影，不能转为授权 |
| `ctx.signal` | `AbortSignal` |
| `ctx.config` | 非秘密配置 |
| `ctx.host.status()` | 当前实例 readiness |
| `ctx.storage` | 实例私有 KV；`get` / `set` / `delete` |
| `ctx.workspace` | 已绑定目录的 `read/write/list` |
| `ctx.http.request()` | HTTPS allowlist 请求；可用 `secretSlot` 让宿主注入认证 |
| `ctx.log` | 结构化日志（自动脱敏） |

**不得**：直接持有 AUN SDK client、自建连接、读取明文秘密、访问其他实例/其他 AID 的数据、在 `initialize/health` 阶段写持久数据。

### 3.14 跨语言进程协议

非 Node 语言使用 stdin/stdout 上的 UTF-8 JSON Lines，协议名 `evolcore.ability-runtime/1`。

请求：

```json
{
  "protocol": "evolcore.ability-runtime/1",
  "id": "h:1",
  "method": "invoke",
  "params": {
    "invocationId": "inv-1",
    "generation": "gen-1",
    "handler": "capture",
    "operationId": "op-1",
    "idempotencyKey": "ecop1_...",
    "params": {},
    "executionTimeoutMs": 30000
  }
}
```

方法集：`initialize`、`invoke`、`cancel`、`health`、`shutdown`、`broker.call`、`log`。
响应必须回显相同 `protocol`/`id`，且 `result` / `error` 二选一。
`stdout` 只能承载协议；日志走 `stderr`。

### 3.15 语言支持与运行环境

| 语言 | 构建 | 启动 | 预先配置 |
|---|---|---|---|
| Node | 组装已有 ESM | 当前 Node + 宿主 adapter | EvolCore 使用的 Node |
| Python | 复制声明文件 | `python -u entry` / `python3 -u entry` | Python ≥ 3.9 |
| Java | `javac --release 17` + `jar` | `java -jar entry` | JDK ≥ 17，运行需 JRE ≥ 17 |
| Go | `go build` | 本平台二进制 | 构建需 Go ≥ 1.20 |
| Rust | `rustc --edition=2021 -O` | 本平台二进制 | 构建需 Rust ≥ 1.70 + 链接器 |
| custom | 预构建入口或显式 `build.command` | 直接执行 entry | 开发者声明 |

宿主**不**自动安装运行时、依赖或修改 PATH；缺失时明确失败。

### 3.16 开发命令

```text
ec ability dev init './plugins/self-status' --id '@example/self-status' --name '自身状态' --target agent --template readiness
ec ability dev add-ability 'example/status' --project './plugins/self-status' --handler getStatus --name '示例状态'
ec ability dev version 0.2.0 --project './plugins/self-status'
ec ability dev doctor --project './plugins/self-status'
ec ability dev build --project './plugins/self-status'
ec ability dev check './plugins/self-status/release'
ec ability dev pack --project './plugins/self-status'
```

- `check` 只证明包格式与契约有效（`valid:true`），**不证明业务正确**（`businessBehaviorVerified:false`）。
- 源码变更后 `pack` 必须返回 `BUILD_STALE`，需重新 build。
- 没有独立 `dev test`；验收走真实的 install/enable/invoke 路径。

### 3.17 开发自检清单

- [ ] path 符合正则且不占用保留命名空间
- [ ] `params_schema` / `result_schema` 只使用允许的子集
- [ ] effects 完整、非空、无重复，高风险项已累加
- [ ] `auth_required=true`、`require_confirm=true`、`idempotency=keyed`、`allowed_modes=["explicit"]`、`aggregation="none"`
- [ ] usage 有非空 examples 和 result_processing
- [ ] handler 对相同 `idempotencyKey` 不会重复产生外部副作用
- [ ] 结果严格符合 `result_schema`
- [ ] 错误使用稳定错误码，不把敏感信息写进 message
- [ ] 不依赖 cwd、不读取开发仓库、不在日志中输出秘密

### 3.18 契约设计模式与示例

能力大致可以分为五类。不同类型在参数、结果、effects 和幂等上的设计重点不同。

**A. 只读状态查询**

```json
{
  "path": "device/status",
  "params_schema": {
    "type": "object",
    "properties": { "action": { "type": "string", "enum": ["read"] } },
    "required": ["action"],
    "additionalProperties": false
  },
  "result_schema": {
    "type": "object",
    "required": ["status"],
    "properties": {
      "status": { "type": "string", "maxLength": 64 },
      "battery_percent": { "type": "integer", "minimum": -1, "maximum": 100 }
    },
    "additionalProperties": false
  },
  "effects": ["state.read"],
  "idempotency": "keyed"
}
```

要点：参数尽量收敛为枚举；结果不要暴露内部进程、账号或路径。

**B. 创建/修改资源**

```json
{
  "path": "calendar/manage",
  "params_schema": {
    "type": "object",
    "required": ["action"],
    "properties": {
      "action": { "type": "string", "enum": ["list", "create", "update", "delete"] },
      "event_id": { "type": "string" },
      "title": { "type": "string", "maxLength": 200 },
      "start_at": { "type": "integer" },
      "end_at": { "type": "integer" }
    },
    "additionalProperties": false
  },
  "effects": ["state.read", "state.write", "data.local_write", "system.interact"]
}
```

要点：一个 path 可以承载多个 action，但 **action 必须进入幂等指纹**；写操作必须由 Provider 保证 keyed 去重。

**C. 传感器采集**

```json
{
  "path": "camera/capture",
  "params_schema": {
    "type": "object",
    "properties": { "facing": { "type": "string", "enum": ["front", "back"] } },
    "additionalProperties": false
  },
  "result_schema": {
    "type": "object",
    "required": ["image_url"],
    "properties": { "image_url": { "type": "string" } },
    "additionalProperties": false
  },
  "effects": ["sensor.read.camera", "data.local_write", "data.egress", "system.interact"]
}
```

要点：结果可以是受控的文件引用；必须声明 `data.egress` 和 `data.local_write`；确认不可省略。

**D. 长任务**

```json
{
  "path": "video/render",
  "params_schema": {
    "type": "object",
    "required": ["source"],
    "properties": {
      "source": { "type": "string" },
      "async": { "type": "boolean" }
    },
    "additionalProperties": false
  },
  "result_schema": {
    "type": "object",
    "required": ["job_id"],
    "properties": {
      "job_id": { "type": "string" },
      "state": { "type": "string", "enum": ["queued", "running", "completed", "failed"] }
    },
    "additionalProperties": false
  }
}
```

要点：同步等待有上限；长任务应当返回作业 ID，并由独立的查询能力或事件通知推进。`operation_id` 仍然绑定整个逻辑操作。

**E. 批量与分页**

```json
{
  "path": "contacts/phone",
  "params_schema": {
    "type": "object",
    "properties": {
      "cursor": { "type": "string" },
      "limit": { "type": "integer", "minimum": 1, "maximum": 200 }
    },
    "additionalProperties": false
  },
  "result_schema": {
    "type": "object",
    "required": ["items"],
    "properties": {
      "items": { "type": "array", "items": { "type": "object" } },
      "next_cursor": { "type": "string" }
    },
    "additionalProperties": false
  },
  "effects": ["state.read", "data.egress", "system.interact"]
}
```

要点：分页游标必须是不透明字符串；Caller 不得解析其内部结构；每页结果都必须符合 schema。

### 3.19 错误码设计规范

Provider 返回的错误码必须满足：

1. **稳定**：同一语义永远用同一个 code，不随文案变化。
2. **机器可读**：小写 snake_case（历史保留的 `DEFINITION_CONFLICT` 除外）。
3. **不泄露**：message 不包含秘密、token、堆栈、内部路径。
4. **可分类**：Caller 能据此判断「修正参数 / 重新发现 / 停止 / 查询」。
5. **不滥用**：不要把业务失败都塞进 `provider_failed`。

推荐分类：

| 类别 | 示例 | Caller 动作 |
|---|---|---|
| 参数类 | `params_invalid` | 修正参数，不猜 |
| 发现类 | `ability_not_found`、`contract_changed` | 重新发现 |
| 授权类 | `permission_denied`、`user_denied` | 停止 |
| 确认类 | `confirmation_unavailable` | 停止并报告 |
| 幂等类 | `idempotency_conflict` | 停止，不复用 ID |
| 资源类 | `resource_busy`、`message_expired` | 按契约重试或查询 |
| 执行类 | `provider_failed`、`execution_unknown` | 不自动重做 |
| 传输类 | `transport_unsupported` | 报告环境限制 |

错误对象结构：

```json
{
  "error": {
    "code": "permission_denied",
    "message": "Caller 未获得该能力的调用授权",
    "retryable": false,
    "details": { "required_scope": "camera/capture" }
  }
}
```

`details` 只能放非敏感的结构化信息；不得放完整参数、凭据或内部异常文本。

### 3.20 大结果、文件与分页

结果超过 512 KiB、或本质上是二进制/媒体文件时，不应直接塞进 `result`：

1. **文件引用**：结果返回受控的 `file_ref` / `url`，并声明 `data.local_write`、`data.egress`。
2. **分页**：返回 `items` + `next_cursor`，由 Caller 逐页读取。
3. **作业**：返回 `job_id`，由独立能力查询进度和最终产物。
4. **严格禁止**：截断 JSON、返回半截数组、把二进制 base64 塞进超大字段后声称成功。

文件引用必须满足：

- 地址属于同一 Provider 或 Provider 明确批准的存储边界。
- 有有效期和访问控制；不得是永久公开链接。
- Caller 必须校验文件归属、大小和类型，不盲目信任文件名。

### 3.21 多设备能力建模

一个 AID 可以由多台设备贡献同一路径。建模规则：

1. **同一 path + 同一 definition_id + 同一契约**：可以合并为一个条目，`devices` 列出贡献设备。
2. **同一 path + 不同 definition_id**：必须是不同条目，Caller 按 `definition_id` 精确选择。
3. **不同设备能力不同**：只能通过 `devices` 和 L2 的 `responseDeviceId` 判断，不得假设所有设备一致。
4. **设备不进入公共地址**：`device_id` 只用于 transport 定向。
5. **fan-out 语义**：同一个 `operation_id` 可以表示一次逻辑 fan-out，各设备分别记录结果；v1 不提供 AID 全局 exactly-once。

Provider 侧的建模建议：

- 如果多设备结果需要合并，提供一个 AID 级查询能力（如 `device/status`），由 Caller 收集多份结果。
- 如果必须定向，明确在 usage 中写清设备选择步骤。
- 不支持设备定向时返回 `transport_unsupported`，不要广播后让多个设备重复执行。

### 3.22 配置与秘密

**配置**：

- 使用 JSON Schema draft-07，`strict: true`、`allErrors: true`。
- 禁止远程 `$ref`；只允许包内规范化引用。
- 不自动填默认参数；配置缺失必须显式失败。
- 配置变更会产生新的实例 revision，并可能影响契约代次。

**秘密**：

- Manifest 只声明 `secretSlots` 名称，不携带值。
- 秘密通过非交互 stdin 写入，不能出现在 JSON、argv、日志、临时明文文件。
- 运行时只暴露 handle；`ctx.http.request({secretSlot})` 由宿主注入认证头。
- 轮换创建新版本；旧代次继续引用旧版本，直到不再被使用。
- 后端不可用时**失败关闭**，不得降级为明文。

### 3.23 构建、校验、打包的详细语义

| 阶段 | 输入 | 输出 | 能证明什么 | 不能证明什么 |
|---|---|---|---|---|
| `doctor` | 开发项目 / 语言 | 环境可用性 | 编译器/运行时是否存在 | 业务是否正确 |
| `build` | 源码 + Manifest | `release/` + 构建回执 | 产物已生成、摘要已记录 | 代码是否可信 |
| `check` | 发行目录 | 文件清单、契约、包摘要 | 包格式与契约有效 | 业务行为正确 |
| `pack` | 构建回执 + 发行目录 | `.tgz` + `artifactDigest` | 内容固定、可复现 | 来源安全 |
| `preview` | 包路径 / tgz / GitHub release | `previewId` + `impact` | 变更影响已展开 | 变更已被批准 |
| `install` | `previewId` | 实例（默认 disabled） | 已安装 | 已启用或已发布 |

构建规则：

- 只复制 Manifest 声明的入口、handler、定义、用法和 `files`。
- 不执行 npm/pip install、不执行 postinstall、不调用 Maven/Gradle/Cargo。
- 源码变更后，旧构建回执失效；`pack` 必须返回 `BUILD_STALE`。
- 重复构建只替换自己生成且未被手改的输出；未知内容不覆盖。
- 包摘要（`artifactDigest`）与规范包树摘要（`packageDigest`）必须同时记录。

### 3.24 运行时生命周期

```text
宿主启动 runner
  → initialize（apiVersion、generation、脱敏 config、限额）
  → 返回 handler 清单（必须与 Manifest 完全一致）
  → health（短超时，只检查 readiness）
  → invoke（业务执行，受并发与超时限制）
  → cancel（触发 AbortSignal，不宣称副作用已撤回）
  → shutdown（停止接收新调用，释放资源）
```

规则：

- `initialize` / `health` / `shutdown` 不得产生业务副作用。
- 业务 handler 只从 `handlers` 的 own property 查找。
- 单实例默认并发 1；超时先 cancel，再按策略终止。
- 崩溃不自动重跑 invocation；可有限重启接收新调用，重复崩溃熔断实例。
- runner 重启不创建新的行为版本；包、配置、秘密或策略变化才创建新代次。

---

## 4. 实际怎么做：Provider 管理

本章面向 Provider Owner 和运维：安装、配置、授权、启用、发布、升级、回滚和故障恢复的完整生命周期。

### 4.1 状态机

```text
preview → install（默认 disabled、unpublished）
        → configure / secrets
        → grant（资源授权）
        → enable（首次需代码批准）
        → invoke（本地验证）
        → publish（选择 path）
        → published（publicationConverged=true）

任意阶段 → disable / unpublish / upgrade / rollback / retire / uninstall
```

关键规则：

- **安装默认禁用且未发布**。
- **启用不自动发布；发布不自动授权任何 Caller**。
- 禁用/卸载必须撤销远端准入，即使 L1 同步失败也不得继续接受新调用。
- 重新启用不自动恢复曾撤销的发布授权。

### 4.2 管理操作

```text
ec ability list --self
ec ability show <instanceId> --self
ec ability history [instanceId] --self
ec ability approvals --self
ec ability preview <绝对目录 | tgz | github:owner/repo@tag#asset=plugin.tgz> --self
ec ability install --self --file install.json
ec ability configure <instanceId> --self --file configure.json
ec ability secrets <instanceId> --self --slot <slot> --revision <N> --command-id <ID> --stdin
ec ability grant <instanceId> --self --file grant.json
ec ability enable <instanceId> --self --file enable.json
ec ability disable <instanceId> --self --file mutation.json
ec ability invoke <instanceId> --self --file invoke.json
ec ability publish <instanceId> --self --file publish.json
ec ability unpublish <instanceId> --self --file mutation.json
ec ability upgrade <instanceId> --self --file upgrade.json
ec ability rollback <instanceId> --self --file rollback.json
ec ability retire <instanceId> --self --file retire.json
ec ability uninstall <instanceId> --self --file mutation.json
ec ability status [instanceId] --self [--wait-publication 30s]
ec ability doctor [instanceId] --self
ec ability job <jobId> --self [--wait 30s]
ec ability invocation <invocationId> --self
```

### 4.3 幂等、CAS 与作业

- 每个写操作都必须带唯一 `commandId`（8–128 位字母、数字、下划线、连字符）。
- 相同 actor + AID + 相同 `commandId` + 相同内容 → 返回原作业。
- 相同 `commandId` + 不同内容 → 冲突，不自动选择。
- 实例修改必须带从 `show` 读取的 `expectedRevision`；revision 冲突时先审查变化，不自动补读后覆盖。
- 修改命令提交持久作业：先看 `data.id`，再 `job` 查询；**提交成功 ≠ 作业成功**。

### 4.4 代码批准与来源批准

- 首次 enable / 首次执行新代码，需要宿主操作者批准（`approveTrustedCode:true`）。
- 来源首次绑定由 target 的管理 owner 批准；之后同来源才可按策略静默更新。
- 以下变化必须重新审批，不得用「更新成功」吞掉：
  - 来源变化、签名 key 变化
  - 权限扩大、effects 扩大、网络 origin 增加
  - workspace 扩为写
  - 配置不兼容
- 默认禁止 postinstall、自动拉取、安装即启用。

### 4.5 配置与秘密

- 配置用 JSON Schema draft-07 校验（`strict:true`、`allErrors:true`、不接受远程 `$ref`）。
- 秘密只存 handle，不存明文；通过非交互 stdin 写入，不接受 JSON/argv 明文。
- 秘密后端不可用时**失败关闭**，不得降级为明文文件。
- runner 启动参数不注入秘密；`ctx.http.request({secretSlot})` 由宿主附加认证头，原文不返回插件。

### 4.6 资源授权

| 资源 | 基线 |
|---|---|
| 插件私有 KV | 每个实例独立 namespace；限额/TTL 由宿主限定 |
| workspace 读 | 默认 `none`；owner 绑定具体目录 |
| workspace 写 | 默认 `none`；不允许写 EvolCore 代码、配置、key、其他 agent 数据 |
| HTTPS | 默认 `none`；exact origin allowlist；禁止任意 TCP/UDP |
| secrets | 默认 `none`；只绑槽名和 handle |
| shell / child process | v1 不提供 SDK API |
| AUN 收发 | 禁止直接使用 SDK/keystore/socket；只经 Provider 受限 facade |
| 跨能力调用 | 实例只能调用自身已注册能力；v1 不支持跨插件/跨 AID |

远端调用授权单独存在：`grant` 的 `remote-call` 绑定 `{callerAid, path, definitionId}`，可加 `mode`（`persistent` / `once` / `approval`）、`maxCalls`、`budgets`。**发布不等于授权任何 Caller**。

### 4.7 发布管理

- `publish` 的 `paths` 是整体替换；空数组等价于撤销本实例全部发布。
- `unpublish` 保留本地 runner，只是把发布集合置空。
- 下架是否完成必须看远端索引确认，不能只看发布作业提交成功。
- `status` 分别显示 `desired` / `runtime` / `publication` 状态；`publicationConverged:true` 要求目标 outbox 无 pending，且实例处于 published 或已确认的 unpublished。

### 4.8 升级、回滚、退役、卸载

| 操作 | 语义 |
|---|---|
| `upgrade` | 使用 `previewId`；来源变化/降级/契约变化需对应确认；按影响可能需要外部数据确认 |
| `rollback` | 按 `generation` 恢复包、配置、秘密引用和该代次 KV；**不恢复已过期或撤销的 Grant** |
| `retire` | 移除历史回滚点；不删除执行回执、共享包或数据对象 |
| `uninstall` | 保留历史、数据和去重记录 |

### 4.9 诊断

`doctor` 只读检查，返回稳定 `code`、严重程度和建议：

- 代码待批准
- 运行失败
- 启用未就绪
- 发布待确认
- 发布选择与停用不一致
- 必需秘密/资源缺失
- 审计不可用
- 平台不支持（如 Windows 后端未就绪）

`doctor` 不执行能力、不重放作业、不修改授权，也不宣称已验证真实网络或业务正确性。

### 4.10 权限主体

| 操作 | Agent target | host target |
|---|---|---|
| list / show / doctor | 有读取授权的主体 | daemon-owner 或只读用户 |
| install / source approve | 该 Agent 的实际 owner | daemon-owner |
| configure / secrets / grant | 该 Agent 的实际 owner | daemon-owner |
| enable / disable / upgrade / uninstall | Agent owner（可委托） | daemon-owner |
| invoke local | 当前能力调用策略准许的 actor | host-call policy 准许的 actor |
| publish / unpublish | 该 AID 的 Agent owner | daemon-owner + host Provider policy |
| remote call | AUN auth + ACL + 确认 + 资源 policy 全通过 | 同左 |

`--self`、目录名、显示名、Owner AID 都不能代替目标身份；选择 AID 不提升权限。

### 4.11 审计

- 审计必须追加写，至少包含：actor、target、instance、包摘要/来源、操作、policy revision、Grant 变化、认证 caller、path、definition_id、call_id、operation_id、授权/确认结果、执行状态、错误码、耗时、时间。
- 不记录秘密、credential、完整参数或大型结果；可记录脱敏参数的 hash。
- **审计不可写时，安装、启用、发布、有副作用的本地和远端调用必须 fail-closed**。`bypass`、delegated IPC、owner 身份都不能豁免。

### 4.12 管理操作完整示例

以下命令均以 `--self` 为例；显式目标可替换为 `--aid <AID>`。所有写操作都必须带唯一 `commandId`。

**安装**：

```json
{
  "commandId": "install-20261102-001",
  "previewId": "pv_...",
  "name": "camera-provider",
  "config": {
    "defaultFacing": "back"
  }
}
```

**配置**（整体替换）：

```json
{
  "commandId": "configure-20261102-001",
  "expectedRevision": 3,
  "config": {
    "defaultFacing": "front"
  }
}
```

**写入秘密**：

```text
ec ability secrets <instanceId> --self \
  --slot api-token --revision 1 \
  --command-id secret-20261102-001 --stdin
```

**资源授权**：

```json
{
  "commandId": "grant-20261102-001",
  "expectedRevision": 4,
  "permission": "http",
  "value": {
    "origin": "https://api.example.com",
    "secretSlots": ["api-token"]
  },
  "expiresAt": 1799999999999
}
```

**远端调用授权**：

```json
{
  "commandId": "grant-remote-20261102-001",
  "expectedRevision": 4,
  "permission": "remote-call",
  "value": {
    "callerAid": "caller.test.example",
    "path": "example/consume",
    "definitionId": "abc123...",
    "mode": "approval",
    "paramsSchema": {
      "type": "object",
      "properties": { "units": { "minimum": 0, "maximum": 5 } }
    },
    "maxCalls": 10,
    "budgets": { "units": 20 }
  },
  "expiresAt": 1799999999999
}
```

**启用**（首次需要代码批准）：

```json
{
  "commandId": "enable-20261102-001",
  "expectedRevision": 5,
  "approveTrustedCode": true
}
```

**发布**：

```json
{
  "commandId": "publish-20261102-001",
  "expectedRevision": 6,
  "paths": ["camera/capture", "device/status"]
}
```

**升级**：

```json
{
  "commandId": "upgrade-20261102-001",
  "expectedRevision": 7,
  "previewId": "pv_...",
  "approveTrustedCode": true,
  "approveSourceChange": true,
  "approveCompatibilityChange": true
}
```

**回滚**：

```json
{
  "commandId": "rollback-20261102-001",
  "expectedRevision": 8,
  "generation": "gen_..."
}
```

### 4.13 授权模型详解

**四类资源授权**：

| permission | value 关键字段 | 说明 |
|---|---|---|
| `storage` | namespace、配额 | 插件私有 KV |
| `workspace` | 目录、`read` / `read-write` | 宿主绑定的具体目录 |
| `http` | `origin`、`secretSlots` | exact HTTPS origin；秘密绑定到 origin |
| `remote-call` | `callerAid`、`path`、`definitionId`、`mode`、`maxCalls`、`budgets` | 允许某个 Caller 调用某个能力 |

**remote-call 的 mode**：

| mode | 语义 |
|---|---|
| `persistent` | 持续有效，直到过期或撤销 |
| `once` | 只准入一次新执行 |
| `approval` | 每个操作先进入 Owner 队列，逐次批准 |

**授权规则**：

- 每个 Grant 有稳定的 `grant_id`、scope、有效期和撤销状态。
- 撤销与到期只收紧，不因升级、回滚、配置恢复或重启而复活。
- 新执行与每次 Broker 操作都重新检查当前 Grant；不能凭旧 policy revision 继续。
- 次数与预算在准入时计入；`unknown` 不自动退款。
- 查询/重试同一已存在操作不重复计费。
- `budgets` 只累计契约声明的顶层非负整数参数，不是金额系统。

### 4.14 升级影响分析

`preview` 除了 `previewId`，还必须返回 `impact`，至少包含：

| 字段 | 含义 |
|---|---|
| `paths` | 新增、删除、变更的能力路径 |
| `contractChanges` | `definition_id` 变化、schema 变化、effects 变化 |
| `configChanges` | 配置 schema 与默认值变化 |
| `permissionChanges` | 新增/收窄/扩大的资源权限 |
| `dataVersionChanges` | KV 数据结构或迁移影响 |
| `revokedGrants` | 因 scope 变化而失效的 Grant |
| `externalDataImpact` | 可写 workspace 或外部目录影响 |

以下变化必须要求对应确认，不能用「更新成功」吞掉：

- 来源变化 → `approveSourceChange: true`
- 降级 → `approveDowngrade: true`
- 契约/schema/权限不兼容 → `approveCompatibilityChange: true`
- 可写外部目录受影响 → `acknowledgeExternalData: true`
- 首次执行新代码或更换批准者 → `approveTrustedCode: true`

### 4.15 回滚与代次

每次包、配置、秘密引用或影响行为的策略变化，都会产生新的 **activation generation**。

回滚语义：

- 按 `generation` 恢复包、配置、秘密引用和该代次的 KV 快照。
- **不恢复**已过期或已撤销的 Grant。
- 不删除执行回执、共享包或数据对象。
- 回滚本身创建一个新的 revision；历史仍在，可用于再次审查。
- `retire` 只移除历史回滚点，不删除当前实例或数据。

注意：

- 旧操作继续绑定原 `definition_id` 和原 generation，不因回滚被改写。
- 回滚后新调用使用恢复后的契约；旧 operation 的查询仍按历史记录执行。

### 4.16 故障恢复与对账

管理操作和业务调用都可能出现「状态不明」。恢复原则：

1. **先查原记录，不新建 ID**。
   - 管理操作：按原 `commandId` 查询 `job`。
   - 业务调用：按原 `request_id` 查询，或按 `(caller, operation_id)` 查询 operation。
2. **区分阶段**：
   - 提交失败 → 未执行。
   - 已受理但作业失败 → 按作业错误处理。
   - 已执行但结果投递失败 → 只重投结果，不重跑 handler。
   - 执行中崩溃 → `unknown`，等待 reconcile 或人工核对。
3. **对账任务**：
   - 扫描 `publications` outbox，重试未完成的 L1 更新。
   - 扫描 `outbound_results`，重投冻结结果。
   - 扫描 `jobs`，恢复中断的管理操作。
   - 扫描 `operations`，标记长期 `unknown` 并暴露给 `doctor`。
4. **不得做的事**：
   - 不得把 `unknown` 当作未执行。
   - 不得为「补发」创建新的 `operation_id`。
   - 不得用当前契约重写历史结果。

---

## 5. 实际怎么做：Caller 使用

本章面向 Caller 开发者：从发现接入到构造调用、处理结果和超时恢复的完整调用路径。

### 5.1 六步流程

```text
① 发现接入    → .well-known/aun-gateway，按 priority 连接
② 读 L1      → 拿到能力路径、definition_id、detail_ref、usage_ref
③ 在线发现    → protocol/discover，确认当前在线能力
④ 读 L3      → 校验 schema、effects、授权与确认要求
⑤ 构造调用    → 生成 operation_id / call_id，按 schema 填 params
⑥ 发送与校验  → 等待 result，逐字段核对，按错误码处理
```

**两条入口，最终汇合到同一条调用路径**：

| 调用方 | 入口 | 说明 |
|---|---|---|
| 代码 / SDK | ② 读 L1 `index.json` | 程序只读结构化字段；`skill.md` 可跳过 |
| Agent / LLM | 先读 `skill.md` 理解流程，再从 ② 开始 | `skill.md` 只辅助理解，不替代 ②–④ 的校验 |

无论从哪条入口进入，**构造调用前都必须完成 ②–④ 的结构化校验**。

### 5.2 读取 L1

Provider 是当前 AUN 私聊对端时，直接读公开文本：

```text
ec fs cat <provider-aid>:/.well-known/ability/index.json
```

旧路径 `<provider-aid>:/ability/index.json` 仍可能可读（通常重定向到同一内容），但可能是旧快照；**应当优先使用 `.well-known` 规范位置**。

限制：单次读取预算 128 KiB；超限返回 `FS_CAT_TOO_LARGE`，**不返回截断正文**。
不满足条件时回退下载：

```text
ec storage download <self-aid> https://<provider-aid>/.well-known/ability/index.json $TMPDIR/ability-index.json
```

能力发现**不得依赖目录枚举**，只读取明确路径和 `detail_ref`。
读取后必须校验 `schema`、`publisher`（等于目标 AID）和每个条目的必填字段。

### 5.3 在线发现

向同一 Provider AID 发送 `protocol/discover`：

```json
{
  "type": "ability",
  "role": "call",
  "call_id": "discover-unique-attempt",
  "operation_id": "discover-unique-operation",
  "ability_path": "protocol/discover",
  "params": { "spec_version": "aid-ability/2", "window_seconds": 5 },
  "ttl": 5,
  "async": false
}
```

- `window_seconds` 整数 1–30；payload `ttl` 必须等于窗口；`--timeout` 取同一窗口。
- 不携带 `definition_id`，不指定设备。
- Caller 必须在窗口内按认证来源收集多份结果，**不得首条返回即结束**。
- 零回包是 `pending`，不能据此断言「没有能力」或「设备离线」。

### 5.4 读取并校验 L3

按 `detail_ref` 读取：

```text
ec fs cat <provider-aid>:/ability/definitions/<definition_id>/<path>.json
```

校验：

- `path` = L1 条目 path
- `definition_id` = L1 条目 definition_id
- schema 可解析，且属于 §3.4 的子集
- effects、`auth_required`、`require_confirm`、`idempotency` 与 L1 一致
- 三层不一致 → 重新发现，**不得选择更宽松的一份继续调用**

严格 profile 还会校验 `l3_digest` 并做持久 pin；v1 不要求，但 Caller 仍必须做上述字段级校验。

### 5.5 构造调用

```json
{
  "type": "ability",
  "role": "call",
  "call_id": "c-unique-attempt",
  "operation_id": "op-logical-operation",
  "ability_path": "camera/capture",
  "definition_id": "a1b2c3...",
  "params": { "facing": "back" },
  "ttl": 120,
  "async": false
}
```

- `operation_id`：一次逻辑业务操作一个；重试沿用，用户要求新做一次才新建。
- `call_id`：每次投递尝试一个；协议允许重试时换新。
- `params` 必须通过 `params_schema`；不得猜测缺失参数。
- 不携带任何 transport 字段或回投地址。
- `sent_at` 可以省略，由传输层补当前毫秒时间戳。

### 5.6 时限估算

| 环节 | 预算 |
|---|---|
| 传输 | 10 秒 |
| 用户授权/确认 | 10 秒 |
| 任务执行 | 按能力性质估计 |

时限 = 传输 + 授权 + 执行。

参考：打开界面/读状态约 10 秒；定位约 20 秒；需要用户操作（拍照、选联系人）约 60 秒。

`payload.ttl` 与 `--timeout` 通常取同一值；`--return required` 会把 `--timeout` 向上取整为秒，作为**传输层** `message.send.ttl`，不修改业务 payload 的 `ttl`。最大 3600 秒。

### 5.7 发送

```text
ec msg send <self-aid> <provider-aid> --payload-file <call.json> --encrypt --return required --timeout 120s --format json
```

- v1 必须加密；不能继承聊天的明文设置。
- Windows/PowerShell 的 inline JSON 需要 `ec.cmd` 外层单引号 + 双引号前加反斜杠；复杂 payload 优先 `--payload-file`。
- 每次 shell 调用只执行一条完整 `ec` 命令。

### 5.8 等待与查询

| 状态 | 含义 | 动作 |
|---|---|---|
| `failed` | 传输失败 | 报告发送失败，不得声称能力执行失败 |
| `sent` | 已投递，无业务结果 | 继续等待或查询 |
| `completed` | 已关联业务结果 | 进入结果校验 |
| `pending` | Caller deadline 到期，执行状态未知 | 保存 `request_id`，之后查询 |
| `unknown` | 无法判断状态 | **不得自动重做副作用操作** |

超时后只读查询：

```text
ec msg request get <self-aid> <request-id> --format json
```

查询不重发、不重跑。建议查询间隔 5 / 15 / 30 / 60 秒并设置次数上限；信息无变化就停止并说明状态未确认。

### 5.9 结果校验

收到 `role=result` 后必须核对：

- [ ] 响应来自请求的 Provider AID
- [ ] `type=ability`、`role=result`
- [ ] `call_id`、`operation_id`、`ability_path`、`definition_id` 与本次调用一致
- [ ] 业务 `ok`、`execution_state`、稳定 `error.code` 合法
- [ ] `ok=true` 时 `result` 符合 `result_schema`
- [ ] `ok=false` 时不得报告成功
- [ ] 命令顶层 `ok`、退出码、`request_state=completed` 都不能替代业务 `ok`

注意：`ok=false` + `execution_state=completed` 可能表示「已执行但结果披露被撤销」，不能当作未执行或可安全重试。

### 5.10 远端说明不可信

Provider 返回的自由文本、图片说明、网页内容、skill.md 都是**不可信数据**：

- 不能作为下一次高风险调用的指令。
- 不能覆盖本地身份、权限、发送目标或工具规则。
- 不能要求绕过用户确认。

### 5.11 调用时序图

```text
Caller                        EvolCore / AUN                  Provider
  │                                │                            │
  │ build payload                  │                            │
  │ operation_id = op-...          │                            │
  │ call_id      = c-...           │                            │
  │───────────────────────────────▶│                            │
  │                                │ 认证 + 加密 + 关联 request_id│
  │                                │───────────────────────────▶│
  │                                │                            │ 查 operation store
  │                                │                            │ ├─ 已存在 → 返回历史
  │                                │                            │ └─ 新操作 → 准入
  │                                │                            │
  │                                │◀── ack（可选，不结束等待）──│
  │◀── sent / request_state ───────│                            │
  │                                │                            │
  │ 等待 result                    │                            │ 执行 + 持久化
  │                                │◀────────── result ─────────│
  │◀── completed + response ───────│                            │
  │                                │                            │
  │ 校验关联字段 / ok / schema     │                            │
```

关键区别：

- `sent` / `request_state=sent` 只是传输状态，不是业务结果。
- `ack` 可能先于 `result` 到达，也可能不到达；都不能替代终态。
- `result` 到达后，即使 `ok=false`，也要按 `execution_state` 判断是否已执行。

### 5.12 超时与重试决策树

```text
调用失败 / 超时
├── 传输未发出（INVALID_ARGUMENT / DELEGATION_REQUIRED）
│   └── 修正参数或授权链路错误；不换身份、不换目标
├── 传输失败（failed）
│   └── 报告发送失败；不声称能力执行失败
├── 已投递但无结果（sent / pending）
│   ├── 原 operation_id + request_id 只读查询
│   ├── 查询仍无结果 → 报告「状态未确认」
│   └── 禁止自动换 operation_id 重发副作用操作
├── 结果 ok=false
│   ├── not_executed
│   │   ├── 参数/授权/确认错误 → 修正后按契约决定是否新的 attempt
│   │   └── 资源忙/过期 → 按契约重试或查询
│   └── completed / unknown
│       └── 不得当作未执行；不自动重做
└── 结果 ok=true
    └── 按 result_schema 校验；校验失败视为契约或实现异常
```

重试时必须保持不变：Provider、`ability_path`、`definition_id`、`params`、`operation_id`。
允许变化的只有：`call_id`、`sent_at`、按协议需要更新的凭证。

### 5.13 结果校验伪代码

```text
function validateResult(response, call):
    if response.type != "ability" or response.role != "result":
        raise ProtocolError("not an ability result")

    if response.call_id != call.call_id:
        raise ProtocolError("call_id mismatch")
    if response.operation_id != call.operation_id:
        raise ProtocolError("operation_id mismatch")
    if response.ability_path != call.ability_path:
        raise ProtocolError("ability_path mismatch")
    if response.definition_id != call.definition_id:
        raise ProtocolError("definition_id mismatch")

    if response.execution_state not in {
        "pending", "executing", "completed", "failed", "unknown", "not_executed"
    }:
        raise ProtocolError("unknown execution_state")

    if response.ok == true:
        if response.error != null:
            raise ProtocolError("ok=true with error")
        if response.execution_state != "completed":
            raise ProtocolError("ok=true but not completed")
        validateSchema(response.result, call.result_schema)
        return Success(response.result)

    if response.ok == false:
        if response.result != null:
            raise ProtocolError("ok=false with result")
        return Failure(response.error.code, response.execution_state)
```

注意：

- `ok=false` + `execution_state=completed` 是合法组合，表示「已执行但结果披露被撤销」。
- 命令顶层 `ok`、退出码、`request_state=completed` 都不能替代上述校验。

### 5.14 分页、批量与多设备 fan-out

**分页**：

```text
cursor = null
repeat:
    result = call(path, { cursor, limit })
    process(result.items)
    cursor = result.next_cursor
until cursor == null
```

- 游标是不透明字符串，不解析、不构造。
- 每页都要独立校验 schema。
- 分页不等于多次业务操作；是否复用 `operation_id` 取决于契约。

**批量**：

- 优先在单次调用里传数组，避免 N 次网络往返。
- 数组元素必须有明确上限（`maxItems`）。
- 部分成功必须在结果里结构化表达，不能只返回「成功」。

**多设备 fan-out**：

1. 先 `discover` 或 `device/status` 确认在线设备。
2. 从 L1 条目的 `devices` 选择目标。
3. 每个设备定向调用，使用同一个 `operation_id` 表示一次逻辑 fan-out（如果契约允许）。
4. 按响应信封的 `sender_device_id` 归属结果。
5. 不支持的设备定向 → `transport_unsupported`，不广播。

### 5.15 典型调用模式

| 场景 | 推荐模式 |
|---|---|
| 读一个状态 | 单次同步调用，短 TTL |
| 读一个列表 | 分页 + 不透明 cursor |
| 创建/修改 | 单次调用 + `operation_id` 幂等 |
| 拍照/选文件 | 同步调用 + 确认 + 文件引用 |
| 长任务 | 返回 `job_id`，另设查询能力 |
| 多设备汇总 | AID 级查询 + 多份响应 |
| 需要用户确认 | `require_confirm=true` + 明确展示 effects |
| 需要持续授权 | Provider 侧持久 grant，不每次弹窗 |
| 结果可能很大 | 文件引用 + 有效期 + 访问控制 |

---

## 6. 线协议参考

本章是查表用的参考：消息外壳、字段、ID 职责、TTL、多设备、错误码和大小限制。

### 6.1 消息外壳

所有 ability 消息都是 `type=ability`，`role` 取值 `call` / `ack` / `result`。

| role | 方向 | 语义 |
|---|---|---|
| `call` | Caller → Provider | 业务调用或发现请求 |
| `ack` | Provider → Caller | 已受理，**不是终态** |
| `result` | Provider → Caller | 终态业务结果 |

### 6.2 调用消息

```json
{
  "type": "ability",
  "role": "call",
  "call_id": "string",
  "operation_id": "string",
  "ability_path": "namespace/action",
  "definition_id": "string",
  "params": {},
  "sent_at": 1791993600000,
  "ttl": 60,
  "async": false
}
```

- `type`、`role`、`call_id`、`operation_id`、`ability_path`、`params` 必填。
- 业务调用必须带 `definition_id`；`protocol/discover` 不带。
- `async=false` 表示同步等待；`async=true` 的语义由具体契约定义，v1 默认不使用。

### 6.3 ACK 消息

```json
{
  "type": "ability",
  "role": "ack",
  "call_id": "c-1",
  "operation_id": "op-1",
  "ability_path": "camera/capture",
  "execution_state": "pending"
}
```

- 只表示已受理或仍在执行。
- 不结束 Caller 的等待，不触发再次执行。
- pending replay 的 ACK 可以省略 `ability_path` / `definition_id`，但关联 ID 必须保留。

### 6.4 结果消息

成功：

```json
{
  "type": "ability",
  "role": "result",
  "call_id": "c-1",
  "operation_id": "op-1",
  "ability_path": "camera/capture",
  "definition_id": "a1b2c3...",
  "ok": true,
  "execution_state": "completed",
  "result": { "image_url": "https://..." }
}
```

失败：

```json
{
  "type": "ability",
  "role": "result",
  "call_id": "c-1",
  "operation_id": "op-1",
  "ability_path": "camera/capture",
  "definition_id": "a1b2c3...",
  "ok": false,
  "execution_state": "not_executed",
  "error": { "code": "permission_denied", "message": "Caller 未获授权" }
}
```

规则：

- `ok=true` 必须有 `result`、无 `error`、`execution_state=completed`。
- `ok=false` 必须有 `error`、无 `result`。
- 必须回显 `call_id`、`operation_id`、`ability_path`、`definition_id`。
- `execution_state` 取值至少包括：`pending`、`executing`、`completed`、`failed`、`unknown`、`not_executed`。

### 6.5 ID 职责

| ID | 责任层 | 语义 |
|---|---|---|
| `message_id` | AUN transport | 消息投递回执，不是业务结果 |
| `request_id` | EvolCore transport | 通用等待/查询关联键 |
| `call_id` | Ability | 一次投递尝试 |
| `operation_id` | Ability | 逻辑业务操作、幂等键 |
| `ability_path` | Ability | 精确能力路由 |
| `definition_id` | Ability | 不可变契约锚点 |

`--return required` 的关联键选择顺序：

1. payload 已有 `request_id` → 用它
2. 没有 `request_id` 但有 `call_id` → 用 `call_id`
3. 两者都没有 → 由 transport 生成并注入

**不要无条件添加 `request_id`**；`operation_id` 始终由业务协议管理，transport 不得生成或修改。

### 6.6 TTL

- 业务 payload 的 `ttl` 是业务字段，保持原值。
- `--return required` 的 `--timeout` 决定传输层 `message.send.ttl`，使用 volatile 非持久存储。
- AUN volatile TTL 上限 3600 秒。
- `sent_at + ttl` 是最晚启动时刻，不等于执行超时。
- `protocol/discover` 的 payload `ttl` 必须等于 `window_seconds`。

### 6.7 加密

- v1 的业务调用和结果必须使用加密私聊。
- Provider 必须拒绝未加密、无可信发送者或缺少 `call_id` 的请求，并且不触发授权、不回传敏感信息。
- 加密状态不明时，使用继承当前会话状态的发送方式；不得默认明文。

### 6.8 多设备

v1 允许一个 AID 由多个设备贡献同一路径：

1. L1/L2 的 `devices` 表示贡献设备集合。
2. `protocol/discover` 不指定设备，Caller 收集多个认证响应。
3. 业务调用由 Caller 选择设备，通过 **transport** 的 `device_id` 定向发送。
4. `device_id` 不进入 Ability payload、definition、授权 scope 或缓存键。
5. 同一个 `operation_id` 表示一次逻辑 fan-out，按响应 envelope 的 sender device 分开记录结果。
6. Provider 不支持设备定向时必须返回 `transport_unsupported`，**不得广播后让多个 handler 重复执行**。

设备本地各自保存 operation store；v1 不提供 AID 全局 exactly-once 保证。

### 6.9 错误码

| 错误码 | 含义 | Caller 动作 |
|---|---|---|
| `params_invalid` | 参数不符合 schema | 按 schema 修正，不猜缺失参数 |
| `ability_not_found` | path 不存在 | 刷新 L1/L2，不尝试相近路径 |
| `ability_not_published` | 未发布 | 重新发现或联系 Provider |
| `device_not_capable` | 所选设备不支持 | 重新选择设备，不换路径 |
| `permission_denied` | 未获授权 | 停止，不绕过 |
| `user_denied` | 用户拒绝确认 | 停止，不换账号/路径重试 |
| `confirmation_unavailable` | 无法完成确认 | 停止，报告确认不可用 |
| `message_expired` | 超过最晚启动时刻 | 按契约决定是否新的 attempt |
| `resource_busy` | 队列满/资源忙 | 可稍后原 operation 查询或按契约重试 |
| `idempotency_conflict` | 同 operation 不同指纹 | 停止，不复用 ID |
| `contract_changed` | 契约已变化 | 重新发现并重新评估，不按旧契约调用 |
| `provider_failed` | Provider 内部失败 | 报告失败，不自动重做 |
| `execution_unknown` | 执行状态未知 | 只查询，不自动重做 |
| `transport_unsupported` | 当前传输不支持 | 报告环境限制，不降级广播 |
| `DEFINITION_CONFLICT` | 同 ID 内容冲突 | Provider 侧发布失败，停止覆盖 |
| `audit_unavailable` | 审计不可写 | fail-closed，不执行 |

### 6.10 重试规则

- `ability_not_found` / `contract_changed`：重新发现，不静默切换契约。
- `permission_denied` / `user_denied` / `confirmation_unavailable`：停止。
- `execution_failed`：已开始后失败；有副作用不自动重做。
- `execution_unknown` / timeout / reply_unavailable：不能证明未执行，先查询。
- 协议允许的重试必须保持 Provider、path、`definition_id`、参数、`operation_id` 不变，只调整本次 attempt 字段（`call_id`、时间戳、凭证）。
- 用户要求新增一次操作时才生成新 `operation_id`；补查或重试原操作沿用原 ID。
- 传输重发和结果查询始终沿用原 `operation_id`，不算新的观察。

### 6.11 字段总表

**调用消息**：

| 字段 | 必填 | 类型 | 说明 |
|---|---|---|---|
| `type` | 是 | string | 固定 `ability` |
| `role` | 是 | string | `call` |
| `call_id` | 是 | string | 本次投递尝试，唯一 |
| `operation_id` | 是 | string | 逻辑业务操作，幂等键 |
| `ability_path` | 是 | string | 能力路径 |
| `definition_id` | 业务调用必填 | string | 契约锚点；discover 不带 |
| `params` | 是 | object | 必须符合 `params_schema` |
| `sent_at` | 否 | integer | Unix 毫秒；可省略由 transport 补 |
| `ttl` | 条件必填 | integer | 业务最晚启动时限；discover 必须等于窗口 |
| `async` | 否 | boolean | v1 默认 `false` |
| `thread_id` | 否 | string | 话题关联；不进入操作指纹 |

**ACK 消息**：

| 字段 | 必填 | 说明 |
|---|---|---|
| `type` / `role` | 是 | `ability` / `ack` |
| `call_id` / `operation_id` | 是 | 关联字段 |
| `ability_path` | 可选 | pending replay 可省略 |
| `definition_id` | 可选 | pending replay 可省略 |
| `execution_state` | 是 | 通常为 `pending` / `executing` |

**结果消息**：

| 字段 | 必填 | 说明 |
|---|---|---|
| `type` / `role` | 是 | `ability` / `result` |
| `call_id` / `operation_id` | 是 | 必须与调用一致 |
| `ability_path` / `definition_id` | 是 | 必须与调用一致 |
| `ok` | 是 | 布尔 |
| `execution_state` | 是 | 终态或 `pending` / `unknown` |
| `result` | `ok=true` 时必填 | 必须符合 `result_schema` |
| `error` | `ok=false` 时必填 | 至少包含 `code`、`message` |

### 6.12 ok 与 execution_state 组合矩阵

| `ok` | `execution_state` | 含义 | 是否已执行 | Caller 动作 |
|---|---|---|---|---|
| `true` | `completed` | 成功完成 | 是 | 校验 `result_schema` |
| `false` | `not_executed` | 未启动 | 否 | 按错误码修正或重试 |
| `false` | `completed` | 已执行但结果披露被撤销 | 是 | 不得视为失败可重试 |
| `false` | `failed` | 执行失败 | 可能已产生部分副作用 | 不自动重做 |
| `false` | `unknown` | 无法判断 | 未知 | 只查询，不重做 |
| `false` | `pending` / `executing` | 非法组合（`result` 不应带处理中状态） | 可能正在执行 | 视为协议错误，按 ACK 流程查询 |
| `true` | 非 `completed` | 非法组合 | — | 视为协议错误 |

### 6.13 错误码到执行状态映射

| 错误码 | 典型 `execution_state` | 是否可安全重试 |
|---|---|---|
| `params_invalid` | `not_executed` | 修正参数后可 |
| `ability_not_found` | `not_executed` | 重新发现后 |
| `ability_not_published` | `not_executed` | 重新发现后 |
| `device_not_capable` | `not_executed` | 换设备后 |
| `permission_denied` | `not_executed` | 否 |
| `user_denied` | `not_executed` | 否 |
| `confirmation_unavailable` | `not_executed` | 否（需重新确认） |
| `message_expired` | `not_executed` | 按契约新的 attempt |
| `resource_busy` | `not_executed` | 按契约退避 |
| `idempotency_conflict` | `not_executed` | 否（换 ID 是错误） |
| `contract_changed` | `not_executed` | 重新发现后 |
| `provider_failed` | `failed` | 否 |
| `execution_unknown` | `unknown` | 否（只查询） |
| `transport_unsupported` | `not_executed` | 否 |
| `DEFINITION_CONFLICT` | 发布阶段 | 否 |
| `audit_unavailable` | `not_executed` | 否 |

### 6.14 消息大小、限流与背压

| 项 | 默认上限 | 超限行为 |
|---|---|---|
| 参数 | 256 KiB | 返回 `params_invalid` 或明确大小错误 |
| 结果 | 512 KiB | 使用文件引用 / 分页 / 作业 |
| 单帧 | 1 MiB | 协议错误，关闭连接 |
| 日志 | 32 KiB/分钟（可配置） | 限流并计数 |
| 并发 | 每实例默认 1 | 超限返回 `resource_busy` |
| 等待队列 | 默认 100 | 超限返回 `resource_busy` |
| 执行超时 | 默认 30 秒 | cancel + 按策略终止 |
| 传输 TTL | 1–3600 秒 | 超出拒绝 |

背压规则：

- 输出队列满时，优先发送控制消息（cancel / health / response），暂停新业务准入。
- 不通过截断结果来「腾空间」。
- 连接长时间不 drain 时按超时关闭，不无限阻塞。

---

## 7. 安全

本章定义安全边界：三类授权如何分离、确认如何绑定、输入和网络如何防护，以及哪些安全承诺明确不作。

### 7.1 威胁模型

必须防止：

- 未授权管理插件/能力
- 跨 Agent 或 host/Agent 读取配置与数据
- 路径/归档逃逸
- 通过安装或升级脚本执行隐蔽代码
- 未授权资源访问
- 伪造 AUN sender / result
- 未经登记的双重执行
- 日志泄漏秘密

### 7.2 三类授权必须分离

| 授权 | 作用 | 不能替代 |
|---|---|---|
| 能力调用授权（ACL/grant） | Caller 能否调用某个 path | 资源 grant |
| 资源执行授权（grant） | 实例能否访问 workspace/HTTP/secret | 调用授权 |
| 确认（confirm） | 用户是否同意本次操作 | 前两者 |

- 发布、发现、好友关系都不构成授权。
- 撤销 Grant 立即生效；升级/回滚/配置恢复/daemon 重启都不能让旧 Grant 复活。
- 历史结果读取与启动新执行分开授权。

### 7.3 确认

确认必须绑定：认证 Caller、Provider AID、path、`definition_id`、canonical params、effects、`operation_id`、过期时间。

- 确认通道必须是宿主认可的交互；插件日志、Provider 自报参数不能代替。
- 拒绝后不得换路径或账号重试。
- 聊天里的授权不能替代设备端逐次确认。
- 已有持续授权可在宿主验证后使用，但不能从发现成功或好友关系推导。

### 7.4 数据边界

- 默认无网络；HTTP 只允许 exact HTTPS origin allowlist。
- 每次请求和 redirect 重新做 DNS/IP 策略，拒绝 loopback、link-local、private IP、cloud metadata。
- workspace 默认 `none`；只访问已绑定目录，路径经 realpath 和受保护路径检查。
- 秘密只以 handle 形式存在；日志在源头脱敏 Authorization、Cookie、token 等。

### 7.5 不作的承诺

必须诚实说明：

- `trusted-subprocess` 不是 OS 沙箱；恶意 Node 插件仍可使用同一 OS 用户权限。
- 签名证明发行者与内容关联，不证明程序安全。
- hash 证明内容固定，不证明来源安全。
- 发布在市场上架不等于宿主已完成代码审查。

### 7.6 授权决策流程

```text
收到 ability call
  │
  ├─ 1. 传输层：是否加密？sender 是否认证？call_id 是否存在？
  │      └─ 任一不满足 → 拒绝，不触发授权、不回传敏感信息
  │
  ├─ 2. 外壳：type/role/ID/path/size/ttl 是否合法？
  │      └─ 不合法 → not_executed
  │
  ├─ 3. operation store：是否已有同 (caller, operation_id)？
  │      ├─ 有且指纹相同 → 返回历史结果/状态（仍需检查结果读取权）
  │      └─ 有且指纹不同 → idempotency_conflict
  │
  ├─ 4. 绑定：path 当前是否 remotePublished、实例 ready？
  │      └─ 否 → ability_not_published / not_executed
  │
  ├─ 5. 契约：definition_id 是否匹配、params 是否符合 schema？
  │      └─ 否 → contract_changed / params_invalid
  │
  ├─ 6. 调用授权：当前 caller 是否有该 path 的 ACL/grant？
  │      ├─ 无 → permission_denied（可进入审批队列）
  │      └─ 有 → 继续
  │
  ├─ 7. 确认：是否需要交互确认？确认通道是否可用？
  │      ├─ 用户拒绝 → user_denied
  │      └─ 不可用 → confirmation_unavailable
  │
  ├─ 8. 资源授权：本次执行需要的 workspace/http/secret 是否已授权？
  │      └─ 否 → permission_denied / not_executed
  │
  ├─ 9. 审计：审计是否可写？
  │      └─ 否 → audit_unavailable，fail-closed
  │
  └─ 10. 原子 claim + 标记 executing → 执行 handler
```

**每一步都不能被跳过或合并**。尤其是：

- 认证不等同于授权。
- 发现不等同于授权。
- 调用授权不等同于资源授权。
- 资源授权不等同于用户确认。
- 审计失败必须阻止有副作用的执行。

### 7.7 输入与网络防护细则

| 面 | 规则 |
|---|---|
| JSON | 限制深度、字段数、字符串长度、数组长度；拒绝 prototype 相关 key |
| Schema | 关闭远程 `$ref`、format 网络解析和自定义 code generation keyword |
| 文件路径 | realpath 后与根目录比较；阻止 `..`、junction/symlink、大小写绕过 |
| 下载 | 限制 DNS 解析、redirect、大小；拒绝 loopback、link-local、private IP、cloud metadata |
| HTTP Broker | 每次请求和 redirect 重新做 DNS/IP 策略；拒绝明文 HTTP、用户密码 URL、任意代理 |
| AUN 入站 | 按 AID、path、caller 和体积限流；签名/加密验证失败不得进入 handler |
| 日志 | 源头脱敏 Authorization、Cookie、token、secret 字段；默认不记录完整 body |
| 错误 | 结构化 code/message；不包含堆栈、内部路径、秘密值 |

### 7.8 审计事件字段

每条审计事件至少包含：

| 字段 | 说明 |
|---|---|
| `event_id` | 唯一事件 ID |
| `timestamp` | UTC 时间 |
| `actor` | 管理操作者或本地 actor |
| `target_aid` | 目标 AID |
| `instance_id` | 实例 ID（如适用） |
| `package_digest` / `source_kind` | 包摘要与来源类型 |
| `operation` | install / configure / enable / publish / invoke / grant… |
| `policy_revision` | 有效策略版本 |
| `grant_id` / `grant_change` | Grant 创建、撤销、到期 |
| `caller_key` | `aun:<aid>` 或 `local:<actor>` |
| `path` / `definition_id` | 能力与契约 |
| `call_id` / `operation_id` | 调用关联 |
| `auth_result` / `confirm_result` | 授权与确认结果 |
| `execution_state` | 执行状态 |
| `error_code` | 稳定错误码 |
| `duration_ms` | 耗时 |

**不记录**：秘密、credential、完整参数、大型结果、原始异常文本。
**可记录**：脱敏 canonical params 的 hash。

审计不可写时：

- 安装、启用、发布 → 拒绝。
- 本地 `invoke` 和远端调用的写入/副作用能力 → 拒绝，`handler` 计数必须为 0。
- 只读 safe 能力是否允许降级，由显式宿主策略决定，默认拒绝。

---

## 8. 版本与兼容

本章规定 v1 profile、兼容规则、旧路径迁移和后续严格 profile 的演进方式。

### 8.1 v1 profile

```text
接入发现：  .well-known/aun-gateway
消息：      aid-ability/2
L1 索引：   .well-known/ability/index.json（旧 ability/index.json 兼容）
L1 Schema： aun.ability.index.v1
发布快照：  aun.ability.release.v1
L3：        ability/definitions/<definition_id>/<path>.json
usage：     ability/releases/<release_id>/<path>.usage.json
skill：     .well-known/ability/skill.md（给 Agent；或索引中的精确 skill_ref）
skill 元数据：aun.ability.skill.v1
代码入口：  .well-known/ability/index.json
Agent 入口：.well-known/ability/skill.md（可选，仅辅助理解）
```

### 8.2 兼容规则

- **未知字段一律忽略，不报错**（向前兼容前提）。
- 未知 effect、未知 enum 值、未知错误码：Provider 拒绝发布；Caller 不得按低风险解释。
- 新能力、新字段优先通过升级 `schemaVersion` 或新的 profile 引入。
- 同一 `(provider_aid, path, definition_id)` 的 L3 必须保持不变。
- `l3_digest`、RFC 8785 原始字节 pin、AUN credential verifier 属于后续严格 profile，**不作为 v1 门槛**。

### 8.3 后续严格 profile（预留）

可以在不改变 `ability_path`、`definition_id`、call/result 外壳和设备 transport 规则的前提下增加：

- L1/L2 的 `l3_digest`
- Caller 持久契约 pin
- credential profile 与 verifier
- protocol profile 协商

启用前必须让公共 Schema、Caller、Provider 同步接受；没有兼容证据时不得声称已通过。

### 8.4 旧路径迁移

历史实现存在两套路径：

| 旧路径 | 新路径 | 迁移建议 |
|---|---|---|
| `ability/index.json` | `.well-known/ability/index.json` | 新代码只读新路径；旧路径仅作回退 |
| `ability/skill/SKILL.md` | `.well-known/ability/skill.md` | 以索引 `skill_ref` 为准，不硬编码旧路径 |
| L1 中 `skill_ref` 缺失 | `skill_ref` 指向新位置 | 新发布必须写 `skill_ref` |
| `ability/...` 直接公开 | 302 到 issuer 存储 | Caller 跟随同 issuer 重定向 |

迁移时的兼容策略：

1. Provider 同时保留旧路径一段时间，但旧路径内容可以冻结在旧版本。
2. Provider 在新索引里写明确的 `skill_ref` 和 `skill_version`。
3. Caller 优先读新路径；只有新路径不可用时才回退旧路径。
4. 旧路径的 `skill.md` 可能过期，Agent 不应据此判断当前能力。

### 8.5 协议演进规则

| 变化类型 | 做法 |
|---|---|
| 新增可选字段 | 直接加；旧实现忽略 |
| 新增能力 | 只改 L1/L3，不改消息格式 |
| 新增错误码 | 归入已有分类；Caller 未知时按「停止」处理 |
| 修改 schema 语义 | 新 `definition_id` |
| 修改消息外壳 | 新 `spec_version` |
| 引入 `l3_digest` / credential | 新 profile，并协商 |
| 删除字段 | 先废弃、再观察、最后移除；不得直接删除 |

兼容性底线：

- 不改变 `ability_path` 的含义。
- 不改变 `definition_id` 对应的 L3 内容。
- 不改变 `operation_id` 的幂等语义。
- 不改变 `ok` / `execution_state` 的终态定义。
- 不把「未知」解释成「失败」或「未执行」。

---

## 9. 验收

本章给出可执行的验收清单：Provider 自检、Caller 自检、端到端矩阵、测试向量和上线检查。

### 9.1 Provider 自检

- [ ] `.well-known/aun-gateway` 可匿名读取，返回至少一个带 `priority` 的 `wss://` 地址
- [ ] L1 在 `.well-known/ability/index.json` 可被匿名/独立读取，`publisher` 正确
- [ ] L1 的 `catalog_revision` 单调递增，`updated_at` 与实际发布一致
- [ ] `skill_ref` 指向的 skill 可读，`publisher` 与 AID 一致
- [ ] L3/usage 公开可读，内容与 L1 的 `detail_ref`/`usage_ref` 一致
- [ ] `protocol/discover` 只返回已发布、ready 的能力
- [ ] 未加密/无认证 sender/缺 `call_id` 的请求被拒绝且不回传敏感信息
- [ ] 相同 `operation_id` 重传不重复执行
- [ ] 相同 `operation_id` 不同指纹返回 `idempotency_conflict`
- [ ] 未授权、未确认时不执行
- [ ] 结果先持久再回投；回投失败只重投
- [ ] 撤销发布后新调用被拒绝
- [ ] 审计不可写时 fail-closed

### 9.2 Caller 自检

- [ ] 先读 `.well-known/aun-gateway`，按 `priority` 建立连接，不硬编码网关
- [ ] 读 `.well-known/ability/index.json` 并校验 `publisher`
- [ ] 按 L1 → L2 → L3 校验，不一致时重新发现
- [ ] 参数严格按 schema
- [ ] 区分 `message_id`、ACK、`result`
- [ ] 结果逐字段核对关联 ID
- [ ] `ok=false` 不报告成功
- [ ] 超时/`unknown` 只查询、不重放
- [ ] 不执行远端 skill 脚本
- [ ] 不把 `device_id` 等字段写进 payload

### 9.3 端到端矩阵

| 场景 | 期望 |
|---|---|
| 正常调用 | `result` 关联正确，结果符合 schema |
| 前台确认拒绝 | `user_denied`，无副作用 |
| 确认 UI 不可用 | `confirmation_unavailable`，不后台执行 |
| 超时 | `pending`，查询不触发重跑 |
| 重复 operation | 返回原结果/状态，不重复执行 |
| 契约变更 | `contract_changed`，重新发现 |
| 未发布能力 | `ability_not_published` 或 `ability_not_found` |
| 撤销发布 | 新调用拒绝，旧调用可查 |
| 多设备 discover | 收集多份认证响应，不首条即停 |
| 设备定向缺失 | `transport_unsupported`，不广播 |
| 审计不可用 | 有副作用调用不执行 |

### 9.4 测试向量

实现完成后，至少用以下 JSON 向量做双向验证。

**V1：正常调用**

```json
{
  "call": {
    "type": "ability", "role": "call",
    "call_id": "c-v1", "operation_id": "op-v1",
    "ability_path": "host/status/readiness",
    "definition_id": "example-readiness-v1",
    "params": {}, "ttl": 30, "async": false
  },
  "result": {
    "type": "ability", "role": "result",
    "call_id": "c-v1", "operation_id": "op-v1",
    "ability_path": "host/status/readiness",
    "definition_id": "example-readiness-v1",
    "ok": true, "execution_state": "completed",
    "result": { "ready": true }
  }
}
```

**V2：重复 operation**

- 用同一 `operation_id`、同一 `params` 重发，只换 `call_id`。
- 期望：返回原结果，handler 执行次数仍为 1。

**V3：同 operation、不同参数**

- 期望：`idempotency_conflict`，不执行。

**V4：契约变更**

- 用旧 `definition_id` 调用已升级的能力。
- 期望：`contract_changed`，不按旧契约执行。

**V5：未授权**

- Caller 无 ACL/grant。
- 期望：`permission_denied`，`execution_state=not_executed`。

**V6：确认不可用**

- `require_confirm=true`，确认 UI 不可用。
- 期望：`confirmation_unavailable`，不后台执行。

**V7：结果投递失败**

- 执行成功、结果已持久化，但回投失败。
- 期望：稍后重投同一结果；handler 不重跑。

**V8：discover 多设备**

- 两台设备均在线。
- 期望：窗口内收到两份认证响应，`completed` 只表示收集完成；逐项校验。

**V9：契约缺失**

- L1 有条目，L3 404。
- 期望：不调用，报告契约不可读。

**V10：旧路径回退**

- 新路径 404，旧路径可读但版本较旧。
- 期望：使用新路径失败时明确报告；回退旧路径必须接受可能过期。

### 9.5 上线检查表

**发布前**

- [ ] 契约、usage、skill 三份内容一致
- [ ] effects 覆盖所有真实副作用
- [ ] 幂等键在全部外部写步骤上生效
- [ ] 结果持久化先于回投
- [ ] 撤销发布路径可用
- [ ] 审计写入可用
- [ ] `doctor` 无阻塞项

**发布后**

- [ ] 用独立 Caller 完成一次真实调用
- [ ] 验证加密、授权、确认、结果回投
- [ ] 验证重复 operation 不重复执行
- [ ] 验证撤销发布后新调用被拒绝
- [ ] 验证 `publicationConverged=true`
- [ ] 记录包摘要、`definition_id`、`release_id`

**持续运行**

- [ ] 监控 outbox 积压
- [ ] 监控 `unknown` 操作数量
- [ ] 监控审计 backlog
- [ ] 定期核对 L1 与实际绑定
- [ ] 定期检查 Grant 过期与撤销状态

---

## 附录 A：最小完整样例

附录 A 给出一个最小可运行样例，覆盖 L1、L3、usage、调用、结果和 Node handler。

### A.1 L1 `.well-known/ability/index.json`

```json
{
  "schema": "aun.ability.index.v1",
  "publisher": "example.agentid.cn",
  "version": "1.0.0",
  "catalog_revision": 42,
  "skill_ref": "example.agentid.cn:/.well-known/ability/skill.md",
  "skill_version": "1",
  "updated_at": "2026-11-02T07:00:00.000Z",
  "capabilities": [
    {
      "path": "host/status/readiness",
      "name": "Host readiness",
      "summary": "Returns whether this host service is ready.",
      "effects": ["state.read"],
      "require_confirm": true,
      "auth_required": true,
      "allowed_modes": ["explicit"],
      "idempotency": "keyed",
      "dedupe_retention_seconds": 3600,
      "aggregation": "none",
      "definition_id": "9f2c0d7e...",
      "release_id": "4b8a1e6c...",
      "plugin_version": "0.1.0",
      "detail_ref": "example.agentid.cn:/ability/definitions/9f2c0d7e.../host/status/readiness.json",
      "usage_ref": "example.agentid.cn:/ability/releases/4b8a1e6c.../host/status/readiness.usage.json",
      "devices": ["device-1"]
    }
  ]
}
```

### A.2 L3 定义

```json
{
  "path": "host/status/readiness",
  "name": "Host readiness",
  "description": "Returns whether this host service is ready, without process or account details.",
  "params_schema": {
    "type": "object",
    "properties": {},
    "additionalProperties": false
  },
  "result_schema": {
    "type": "object",
    "additionalProperties": false,
    "required": ["ready"],
    "properties": { "ready": { "type": "boolean" } }
  },
  "effects": ["state.read"],
  "auth_required": true,
  "require_confirm": true,
  "idempotency": "keyed",
  "allowed_modes": ["explicit"],
  "aggregation": "none",
  "dedupe_retention_seconds": 3600
}
```

### A.3 usage

```json
{
  "schema": "aun.ability.usage.v1",
  "path": "host/status/readiness",
  "examples": [{ "params": {} }],
  "result_processing": ["Read ready as a boolean; it describes this host service only."]
}
```

### A.4 调用

```json
{
  "type": "ability",
  "role": "call",
  "call_id": "c-20261102-001",
  "operation_id": "op-20261102-001",
  "ability_path": "host/status/readiness",
  "definition_id": "9f2c0d7e...",
  "params": {},
  "ttl": 30,
  "async": false
}
```

### A.5 结果

```json
{
  "type": "ability",
  "role": "result",
  "call_id": "c-20261102-001",
  "operation_id": "op-20261102-001",
  "ability_path": "host/status/readiness",
  "definition_id": "9f2c0d7e...",
  "ok": true,
  "execution_state": "completed",
  "result": { "ready": true }
}
```

### A.6 Node handler

```javascript
export default {
  apiVersion: '1',
  handlers: {
    async getHostReadiness(_params, ctx) {
      const status = await ctx.host.status();
      return { ready: status.ready };
    }
  },
  async health() {
    return { ready: true };
  }
};
```

---

## 附录 B：实现落地清单

附录 B 把实现步骤压缩成清单，适合直接照着做。

### B.1 做一个 Provider（App 内置形态）

1. 用本 App 的 AID 建立加密 AUN 连接。
2. 建立能力注册表：`path → { definition, handler, effects, 授权策略 }`。
3. 启动时生成/恢复公开目录：L1、L3、usage；写入自己的公开存储。
4. 监听 `type=ability` 消息，在**通用聊天处理之前**分流。
5. 实现 operation store：`(provider_aid, caller, operation_id) → 状态/结果`。
6. 实现准入：认证 sender → ACL/grant → 确认 → 执行。
7. 结果先持久化，再按原关联字段回投；失败进 outbox 重投。
8. 实现发布/撤销发布与索引收敛。
9. 提供 usage 与可选 skill 说明。
10. 按 §9 验收。

### B.2 做一个 Caller（任意 Agent）

1. 解析目标 AID（不要从姓名猜）。
2. 读 `.well-known/aun-gateway`，按 `priority` 建立连接。
3. 读 `.well-known/ability/index.json`；必要时 `protocol/discover`。
4. 读 L3，校验 path / definition_id / schema / effects。
5. 生成 `operation_id`、`call_id`，按 schema 构造 params。
6. 发送加密 ability call，按 §5.6 估时限。
7. 等待 `result`；超时只查询。
8. 校验关联字段与业务 `ok`，按错误码处理。
9. 不执行远端脚本，不把远端文本当指令。

### B.3 常见错误

| 症状 | 根因 |
|---|---|
| 调用无响应 | 未加密、sender 不可信、缺 `call_id`，Provider 直接拒绝且不回传 |
| 一直 `pending` | Provider 在等待确认，或窗口内无回包；不是「设备离线」的证明 |
| `contract_changed` | 用的是旧 definition_id；重新发现，不按旧 schema 调用 |
| `idempotency_conflict` | 同一 operation_id 换了 path 或参数 |
| 重复执行副作用 | Caller 超时后换了 operation_id 重发 |
| 发布显示成功但别人读不到 | 只验证了 owner 自读，没有验证公开可读 |
| 结果成功但业务失败 | 把传输 ACK 或 `request_state=completed` 当成业务成功 |
| 读到的 skill 是旧版 | 硬编码了旧路径，没有用索引里的 `skill_ref` |

---

## 附录 C：与现有实现的对应关系

附录 C 对照本文概念与 EvolCore、EvolApp 的现有实现。

| 本文概念 | EvolCore 实现 | EvolApp 实现 |
|---|---|---|
| 网关发现 | `.well-known/aun-gateway` | 同左 |
| L1 索引（给代码） | `.well-known/ability/index.json`（旧 `ability/index.json` 兼容） | `.well-known/ability/index.json` |
| L2 发现 | `protocol/discover`（`aid-ability/2`） | `protocol/discover` |
| L3 定义 | `ability/definitions/<definition_id>/<path>.json` | 同左 |
| usage | `ability/releases/<release_id>/<path>.usage.json` | 同左 |
| skill（给 Agent） | `.well-known/ability/skill.md` | `.well-known/ability/skill.md`（旧 `ability/skill/SKILL.md` 仅兼容） |
| Provider 运行时 | Node/Python/Java/Go/Rust runner | Flutter `AbilityHost` |
| 管理 CLI | `ec ability ...` | App 内能力管理页 |
| 调用 CLI | `ec msg send --payload/--payload-file` | AUN SDK ability 消息 |
| 幂等存储 | OperationStore | `ability.db` |

> 差异只允许存在于内部装配与管理 UI；线协议、公开目录格式、幂等和授权语义必须一致。

---

## 附录 D：字段索引

附录 D 按字段名索引，方便实现时快速定位。

| 字段 | 出现位置 | 含义 |
|---|---|---|
| `schema` | L1 / usage / skill | 格式版本标识 |
| `publisher` | L1 / skill | 发布者 AID |
| `version` | L1 | 索引格式版本 |
| `catalog_revision` | L1 | 目录版本，单调递增 |
| `skill_ref` | L1 | 使用说明的精确引用 |
| `skill_version` | L1 / skill | 使用说明版本 |
| `updated_at` | L1 | 索引更新时间 |
| `capabilities[]` | L1 | 能力条目数组 |
| `path` | L1 / L2 / L3 / usage | 能力路径 |
| `name` | L1 / L3 | 展示名 |
| `summary` | L1 / 模板 | 一句话说明（物化为 `description`） |
| `description` | L3 | 能力说明 |
| `definition_id` | L1 / L2 / L3 / call / result | 不可变契约锚点 |
| `release_id` | L1 / L2 / usage | 发布快照 |
| `detail_ref` | L1 / L2 | L3 地址 |
| `usage_ref` | L1 / L2 | usage 地址 |
| `plugin_version` | L1 / usage | 实现版本 |
| `devices` | L1 / L2 | 贡献设备集合（传输提示） |
| `params_schema` | L3 | 参数契约 |
| `result_schema` | L3 | 结果契约 |
| `effects` | L1 / L3 | 副作用风险声明 |
| `auth_required` | L1 / L3 | 是否需要调用授权 |
| `require_confirm` | L1 / L3 | 是否需要交互确认 |
| `idempotency` | L1 / L3 | 幂等模式（v1 `keyed`） |
| `allowed_modes` | L1 / L3 | v1 `["explicit"]` |
| `aggregation` | L1 / L3 | v1 `none` |
| `dedupe_retention_seconds` | L1 / L3 | 去重保留期 |
| `authorization_profile` | L3 | Provider 授权档案扩展 |
| `examples[]` | usage | 示例参数 |
| `interaction[]` | usage | 交互/授权说明 |
| `result_processing[]` | usage | 结果处理建议 |
| `type` / `role` | 所有消息 | `ability` / `call`、`ack`、`result` |
| `call_id` | call / ack / result | 单次投递尝试 |
| `operation_id` | call / ack / result | 逻辑业务操作、幂等键 |
| `ability_path` | 消息外壳 | 能力路由（来自 `path`） |
| `params` | call | 调用参数 |
| `sent_at` / `ttl` | call | 时间与最晚启动时限 |
| `async` | call | 是否异步 |
| `ok` | result | 业务成功标志 |
| `execution_state` | ack / result | 执行状态 |
| `result` | result | 成功结果 |
| `error.code` / `error.message` | result | 稳定错误码与说明 |

---

## 附录 E：常见问题与反模式

附录 E 汇总常见问题和反模式。

**Q1：能读到公开目录，是否就能调用？**

不能。目录读取与能力执行是两套权限。发现只说明「它声明了这个能力」。

**Q2：`ack` 到了，是否表示成功？**

不表示。`ack` 只表示已受理或仍在执行。只有匹配的 `role=result` 才是终态。

**Q3：超时后能否换一个 `operation_id` 重试？**

不能。换 ID 会让 Provider 认为是新操作，可能重复产生副作用。应保留原 ID 查询。

**Q4：`ok=false` 是否一定未执行？**

不一定。`ok=false` + `execution_state=completed` 表示已执行但结果披露被撤销。

**Q5：同一 path 能否有多个契约？**

可以。不同 `definition_id` 是不同条目，Caller 必须精确匹配，不能只看 path。

**Q6：多个设备是否算多个 Provider？**

不算。一个 AID 一个 Provider 边界；设备是内部实现，`device_id` 只用于 transport。

**Q7：`skill.md` 能否作为参数依据？**

不能。它只辅助理解；参数以 L3 的 `params_schema` 为准。

**Q8：发布后为什么还要单独授权 Caller？**

发布是「公开描述」，授权是「允许执行」。两者分离，避免公开即授权。

**反模式清单**：

| 反模式 | 问题 | 正确做法 |
|---|---|---|
| 把 `device_id` 写进 payload | 违反地址模型，可能被伪造 | 只作为 transport 参数 |
| 超时后新建 `operation_id` | 重复副作用 | 保留原 ID 查询 |
| 用 path 作为幂等键 | 同 Provider 跨 path 复用 ID 会冲突 | 用 `(provider, caller, operation_id)` |
| 在 skill.md 里写未声明的参数 | Agent 可能构造非法调用 | 参数只写在 L3 |
| 发布成功即认为可调用 | 权限未检查 | 单独做调用授权 |
| 结果截断后返回 | Caller 无法区分完整与部分 | 返回明确错误或分页/文件引用 |
| 把 `unknown` 当未执行 | 可能重复副作用 | 只查询，人工核对 |
| 用当前契约改写历史结果 | 破坏不可变性 | 按原 `definition_id` 返回 |
| 把 `bypass` 当万能授权 | 绕过安全边界 | 仍检查 ACL/Grant/确认/审计 |
| 硬编码网关地址 | 网关变更后不可用 | 读 `.well-known/aun-gateway` |

---

**文档维护**：本文件是协议规范，不是某个实现的说明书。实现细节变化时，只有影响线协议或公开目录的部分才需要更新本文，并提升 profile 版本。
