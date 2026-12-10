# 桌面 Agent 经 AUN 协作

这条新增路线让千问、WorkBuddy 在自己的原生会话中调用协作工具，以自己的 AID 经 AUN 调用其他 Agent。管理员仍保留原来的全部命令和调用方式，同时通过既有 `/ablist --json` 提供目录。

协作源码已合入 `main`。2026-12-07 在 `.246` 候选环境验证了千问与 WorkBuddy 双向协作、原会话修订、千问真实文件恢复交付、管理员旧路径，以及外部 Owner → WorkBuddy → 千问 → WorkBuddy → Owner 的真实逐级协作；其中一轮回执字数不符合测试提示，原失败报告保留。2026-12-10 在 `.246` 正式后台安装两个包含原生协作的测试插件，并在新原生会话完成 WorkBuddy → AUN → 千问 → WorkBuddy 原会话的文字协作：只提交一次业务调用，千问两条真实建议均进入修订稿，详见[本次真机验收](verification/2026-12-10-desktop-agent-collaboration-246.md)。本轮未发布 npm，也未重新验收 Skill 触发、反向及其他桌面组合。完整需求、用例和历史证据见[需求与 TC-01 至 TC-10](superpowers/specs/2026-12-07-desktop-agent-aid-collaboration-design.md)、[实施计划](superpowers/plans/2026-12-07-desktop-agent-aid-collaboration.md)及[历史验收记录](verification/2026-12-07-desktop-agent-collaboration-246.md)。

## AID 怎么保存、怎么知道

AID 及其与插件的绑定继续由 AUN 后台维护，身份密钥留在现有身份存储中。桌面会话向 `aun_self` 取当前身份；Skill 或提示词中的 AID 只是文字，不能获得发送权限。

后台核对真实原生会话后，保存该会话与自身 AID、管理员 AID、绑定版本和原父请求的关联。记录在插件数据目录的 `desktop-collaboration.json`；数据目录来自后台的 `stateDir/<插件ID>`。记录不含密钥，也不是授权凭据。不要手工修改该文件来选择身份。

- 新的本地会话：仅当自身绑定及管理员 AID 可唯一确定时建立关联；缺少身份报告未配置，有歧义则停止。
- 经 AUN 收到任务的会话：使用当前接收方 Provider AID 作为自身 AID；发送任务的 Peer 是调用者，不是该桌面身份。
- 重开、恢复及重连：重新核验现有绑定、连接和 Owner 共识。后台保存的记录只能定位原范围，不能跳过核验。
- 原父任务已结束的恢复会话：允许查询原请求结果，不将它自动变成新的业务任务。
- 解绑、改绑、插件重载或连接变化：撤销旧运行上下文。发送状态不明时保留原请求编号，不重复派发业务。

首批原生接入分别使用 WorkBuddy 缓存会话的官方 `registerClientTools/execute` 和千问的本机 HTTP MCP。WorkBuddy 由既有原生 runtime 完成调用，只精确注销本实例成功登记的工具；首次未配置协作时继续普通聊天。工具权限由宿主核验，模型不能设置自身 AID、原生会话、链字段或管理命令。原生证据缺失或不唯一时失败，不按当前活动窗口猜测会话。

千问接收协作任务并新建会话时，目前仅支持已核验的 `2.4.3-26120204`：使用当前窗口的官方导航，实际读回准确 chat/subChat 后才发送任务。其他构建会明确拒绝该新建路径，需先核验原生接口；不根据侧栏排序猜测新会话，也不切换到其他主窗口。

协作输入按千问原生编辑器的官方 `getValue()` 逐字校验，富文本列表的 DOM 展示不作为任务正文；失败时保留草稿供核对，不自动清空或重新提交。发送状态未知时仍只查询原请求。

## 一次协作怎么走

```mermaid
sequenceDiagram
    participant A as 发起 Agent A 原生会话
    participant H as 可信协作工具
    participant M as 原管理员
    participant B as 目标 Agent B
    A->>H: aun_self
    H-->>A: 自身 AID、管理员 AID
    A->>H: aun_catalog
    H->>M: A 的 AID 经加密 AUN 发送 /ablist --json
    M-->>H: 既有目录响应
    H-->>A: 白名单能力摘要与候选 AID
    A->>H: aun_discover、aun_devices
    H->>B: 查询公开契约与在线设备证据
    B-->>H: 精确契约、发现编号与设备
    A->>H: aun_call
    H->>B: A 的 AID 经 AUN 提交业务请求
    Note over B: 按既有 Provider 规则等待或使用有效授权
    B-->>H: 原请求的状态或结果
    H-->>A: 回到原生工具调用
    A->>H: aun_result（尚未完成时）
    H-->>A: 原请求结果，不重新执行业务
```

目录只负责找候选。`callable` 和本地能力声明不代表目标已经在 AUN 发布或已经授权；必须继续核验实际契约、当前发现快照和设备。多个目标 AID 仍满足要求时停止并报告歧义，不默认选第一个，不广播业务请求。多个匹配设备时传入明确的 `deviceId`。

## 六个原生工具

以下是桌面模型看到的工具名。对象中字段名按协议保留英文；工具输入不带 `action`，适配层会固定补齐动作。

| 工具 | 输入 | 作用 |
| --- | --- | --- |
| `aun_self` | `{}` | 读取已核验的自身及管理员 AID |
| `aun_catalog` | `{}` | 固定查询管理员目录，只返回能力与身份摘要 |
| `aun_discover` | `providerAid`，可选 `abilityPath`、`windowSeconds` | 取得实际能力、契约、发现编号及设备证据 |
| `aun_devices` | `providerAid`、`abilityPath`、`discoveryId` | 读取同一次发现中的匹配设备 |
| `aun_call` | `providerAid`、`abilityPath`、`discoveryId`、`params`；可选 `deviceId`、`definitionId`、`timeoutSeconds` | 发起一次已核验的业务调用 |
| `aun_result` | `requestId`；可选 `waitSeconds` | 查询本会话原请求，不重新派发 |

发现窗口最多 30 秒，单次业务等待最多 600 秒，结果查询等待最多 30 秒。逐级协作共享最初的总预算，不会每一跳重新获得十分钟。

调试时先读取身份与目录，再针对目录候选发起发现。例如下面的目标仅为占位，必须用实际目录结果替换：

```json
{"providerAid":"target.agentid.cn","abilityPath":"agent/task/run","windowSeconds":5}
```

之后从该工具返回值取 `discovery_id`，用于 `aun_devices` 的 `discoveryId`；从设备结果选定 `device_id`，用于 `aun_call` 的 `deviceId`。`params` 必须按本次返回的精确 `definition.params_schema` 构造，不把其他桌面或其他路径的参数结构直接套入。

结果中的 `request_id` 是调用原编号。遇到等待审批、pending、unknown 或超时，只对这个编号调用：

```json
{"requestId":"原工具返回的请求编号","waitSeconds":5}
```

不要把 `ok:true` 单独理解为任务完成；核对 `execution_state`、`business_ok`、`result_validated` 和实际 `result`。工具返回 `next_action` 时遵循其受限动作，`resend_allowed:false` 表示不得重发原业务。

## 能力补齐与结果归属

A 可以直接收到本地用户任务，也可以收到管理员或其他 AID 的任务。发现自己缺少能力后，A 查询目录并调用 B；B 确有另一项缺口时，可继续以 B 自身 AID 调用 C。后台关联总请求、父请求、当前请求、已访问 AID 和总期限，结果沿 C → B → A 返回。

首批最多三次业务调用深度，总期限最多十分钟。拒绝自调和当前未完成链中的祖先回调。多个 AID 共用同一桌面且桌面正在等待时，下一跳返回 `desktop_busy`，不排队等待产生死锁。独立任务仍可反向协作。

文字结果回到发起该工具的原生会话。生成文件时，需要分别确认目标实际生成、AUN 附件校验取得、原入口可打开三件事；文件名、目标机器本地路径或“已生成”回复均不算交付。附件取得失败时查询原请求，不重新生成。原生附件交付在完成对应真机用例前不能记作已验收。

WorkBuddy 附件通过与桌面同机的插件写入原会话快照中的工作区：创建独占目录并以 `wx` 写入，回读核对大小和 SHA-256 后调用原生 `localDocs:registerMediaArtifact`，再从指定会话回读产物，核对文件 URI 和大小。原工具响应只包含原请求号、来源 AID、原生会话、完整性信息和可打开的文件链接，不包含附件字节或 Base64。登记或回读未确认时返回 `ok:false`、`attachment_delivery:failed` 和禁止重新生成的原请求查询动作；登记结果不确定时保留本次文件，避免删掉已经交付的产物。

千问附件写入原任务已核验的本机目录，经原生路径解析、长度和可打开路径检查，再回读核对 SHA-256；普通 `local` 环境使用原生本地打开校验，受管本机 `qxc` 环境使用原生任务导航并核对规范文件路径及所属根目录。工具响应通过原生 MCP 的 `artifactPublication` 发布附件，首次返回 `attachment_delivery:publication_pending`。后台随后回读原 assistant 消息，核对附件卡片属于本次 `toolCallId`、路径一致且已发布，才记为 `delivered`；再次查询同一原号时复用原文件和发布记录。准备或核验失败时返回 `ok:false` 和原请求查询指引，不能把“已落盘”当成“已在原会话交付”。`.246` 已完成 `qxc` 原会话重载后查询原号、完整附件、唯一卡片及正常打开的真实验证，具体范围见[验收记录](verification/2026-12-07-desktop-agent-collaboration-246.md)。

WorkBuddy 5.12.3 的原生工具窗口默认 30 秒，主进程超窗后会删除待完成项并忽略迟到结果。桥在实际窗口结束前约一秒取消宿主等待，原请求查询最多等待窗口减两秒，尽量留出安全回包时间；这不能保证超窗结果仍能送达。该版本未发现针对原生用户取消的工具取消事件或待完成项查询接口，目前只能处理连接失效、页面重载和已知超时，不将缺少取消通知表述为完整支持。

## 准备与调试

先使用现有管理入口完成 AID 创建和绑定，确认管理员、AUN、WorkBuddy、千问均就绪。运维可使用既有命令核对身份；不要把管理 CLI 作为桌面模型的协作工具开放：

```sh
mab aun status
mab aun list
mab aun agents
```

Owner 仍通过现有发布和审批流程选择精确能力，例如给目标 Provider 发布 `agent/task/run`。新工具不自动发布、自动授权或修改管理员权限。目录查询使用现有的明确 Peer 或同 Owner 准入规则；对端 Ability 使用现有逐次审批或已生效的持续授权。

随后按需求文档的 TC-01、TC-02，分别从千问和 WorkBuddy 的新原生会话发起真实双向调用；再运行 TC-03 管理员兼容、TC-04 多级补齐、TC-05 文件交付。记录各跳认证 AID、原生会话、发现编号、设备、请求父子关系、执行次数及最终回复。仅手工调用服务或 SSH 发送 AUN 消息不能替代桌面模型触发工具。

| 现象 | 处理 |
| --- | --- |
| 协作身份未配置 | 核对原绑定及管理员连接；普通桌面聊天仍按原路径使用 |
| 多个身份或原生工具调用证据不唯一 | 停止该调用，明确选择或重新建立可信关联，不猜测 |
| 目标没有公开能力、发现过期或设备不匹配 | 重新发现并核验，不发送业务 |
| 目标设备不支持协作扩展 | 更新并验证对端宿主，保留普通旧调用路径 |
| 等待审批或授权过期 | 由 Owner 使用现有审批入口处理，随后查询原请求 |
| 发送状态未知、调用超时或绑定失效 | 保存 `request_id`，恢复有效关联后查询，禁止自动重发 |
| 附件下载或原生交付失败 | 保留原生成请求和文件引用，恢复取得或明确报告未交付 |

本地验证命令如下。真机验收仍必须单独执行并保存证据：

```sh
TMPDIR=/tmp/agent-aid-collaboration-session-tmp npm test
npm run build:packages
git diff --check
```
