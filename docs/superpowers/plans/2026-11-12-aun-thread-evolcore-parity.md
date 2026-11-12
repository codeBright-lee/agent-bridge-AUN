# AUN 话题管理与 EvolCore 行为一致实施计划

日期：2026-11-12。状态：私聊基础实现、本地回归及 `.246` 隔离真实 AUN/Claude 验证已完成；Android UI 与整体一致性尚未验收。复选框只标完整验收项，部分实现见下表。

设计依据：[话题迁移调研](../../../src-ts/plugins/aun/THREAD-MIGRATION.md)。工作分支：`docs/aun-thread-migration-20261112`；调研提交：`e11abcc`。开始实现前重新核对本分支与主线的相关差异。

## 实施状态

| 任务 | 当前实现与证据 | 仍需完成 |
| --- | --- | --- |
| 1–3 协议、解析、存储 | 新增类型、受限 argv、原子快照、摘要 CAS/clear、持久幂等；service 与 contract 回归 | 扩充完整对照矩阵及写盘异常覆盖 |
| 4–5 绑定与消息 | 只读 `/api/sessions`、精确来源匹配、首条登记、可靠改名事件、运行租约、退役后内部来源轮换；真实 Claude 两话题隔离、切回及重载续聊通过 | 所有后端能力对照及原生执行物理停止证明 |
| 6–7 Menu 与删除 | Android DTO、Owner/token 复核、全量目录、归档分类、CLI 忙时拒绝、Menu 代次退役、删除重放隔离 | Android 实际显示、原生 ID 公共查询及所有后端行为对照 |
| 8–9 历史与命令 | 真实通信记录、摘要四操作、动态 CLI、Owner 聊天命令、索引检查/预览/重建 | 旧版本通信历史没有自动补造；损坏存储须恢复备份 |
| 10 后端、群与角色 | 已核查现有端口；无 fork 能力的空态/错误分支 | 真正 fork/锚点及历史、subtasks、renew、群及非 Owner 权限仍未实现 |
| 11 本地验证 | 最终完整 `npm test`：1845 通过、7 跳过、0 失败；构建、AUN 包预检、隔离安装/加载通过 | 扩展未实现能力后重新验证 |
| 12 真机 | `.246` 隔离候选六组真实 E2EE/Claude 断言通过，含摘要、重载、删除重建和重放；测试实例关闭，在线服务健康 | 现有 Android UI 对照；本机和远端 PATH 均无 adb |

实现提交 `8ba7c32` 提供基础服务，`c5a0ded` 接入菜单与命令，`2841806` 是候选实际构建源码。普通回归的 AUN 传输使用桩；独立脚本 `tests-ts/aun-thread-246.cjs` 在 `.246` 使用真实 SDK、宿主 `ChannelSessions` 和已安装 Claude CLI，最终脚本提交为 `c14e065`。两类证据分别保存在 [验收记录](../../verification/2026-11-12-aun-thread-246.md)，都不能代替 Android UI 观察。完整测试的 7 个跳过项为既有平台限制。

文件拆分按实际实现合并：历史与索引逻辑在 `thread-service.ts`，运行租约在 `thread-runtime.ts`，对应本地用例集中于 `aun-thread-service.test.ts` 与 `aun-thread-contract.test.ts`；下方各任务列出的其他文件名是原计划，不表示已新增同名空文件。

当前共享 `PluginContext` 没有原生 fork/renew/unbind 调用端口，宿主会话目录只读；现有历史 API 的归档删除不能代替活动绑定解绑。实现使用 AUN 自有代次映射完成输出和续聊隔离，不修改宿主私有文件。`fork-turns=[]`、`fork-history/subtasks=NOT_SUPPORTED` 仅说明当前缺少成功路径，不表示任务 10 已完成。

源码复核确认，CLI 与 WorkBuddy 的 `AgentResponse.sessionId` 可返回宿主逻辑绑定句柄，`/api/sessions.sessionId` 不能证明为真实原生 ID。因此当前详情返回 `agentSessionId=null`、目录省略此字段；原生 ID 展示保留未完成，不能用逻辑 UUID 冒充。真机脚本只读取自身创建的隔离 CLI 映射验证实际原生会话，不读取在线 daemon 私有文件。

## 目标与不可变约束

在 `agent_bridge` 的 AUN 插件中实现话题管理，使现有 Android App 能直接联调，并在相同身份、权限、会话状态和后端能力下，表现与 EvolCore 一致。

- Android App 仓库 `~/dev-lih/ACP-APP` 与 `~/dev-lih/evolcore` 全程只读，包括源码、文档和测试；不要求两者修改协议、UI 或运行代码。
- 实现仅修改 `src-ts/plugins/aun/` 与对应 AUN 回归测试。计划、设计、验收记录及项目规则保存在本工程；遵守 AGENTS.md，不顺带改共享核心或其它插件。
- 复用现有 AUN 身份、Owner 共识、token、加密控制通道、`ingress` 及通道会话隔离；不引入 EvolCore daemon 或 `ec` 可执行程序依赖。
- 每轮代码或文档改动完成并验证后，必须提交到 Git。代码、测试、计划进度和验收文档都纳入此要求；只提交本任务文件。
- `.246` 的真机候选必须由已提交源码构建。必要验证不通过时停止后续部署或发布，保留实际证据。
- 不把基础子集、模拟协议回归或 SDK 的投递 ACK 当作整体一致、Android UI 通过或模型执行完成。

## 一致性的判断方法

按“入口 + 身份角色 + 话题类型 + 后端能力 + 前置状态”建立对照用例。比较请求字段、成功 DTO、空态、错误码、持久化结果、后续消息行为及 Android 实际显示；签名、请求 ID、时间戳和随机原生 ID 只比较合法性、关联及先后关系，不比较随机字节。

参考基线为 EvolCore `78ec345a8598600684f25b6be4f9a60456374433`、ACP-APP `209bafb65b674e8c107e5b51bed00c506b23ef6e`。后续基线变化时先记录新增差异，不随意混用两个版本的行为。

| 能力 | 必须对齐的行为 | 不能替代它的实现 |
| --- | --- | --- |
| 新建与续聊 | App 草稿不注册；首条消息登记；主话题与独立话题各自续聊 | 只显示标题，实际仍使用同一模型会话 |
| 目录 | 完整 options、四种业务状态、归档过滤、标题版本 | 静默截断第一页或要求 App 新增分页 |
| 详情 | thread、名称、真实原生 ID、运行态与当前执行对应 | 把逻辑会话 ID 当原生 ID |
| 标题与分类 | 标题字形长度、同名约束、nameUpdatedAt、label/topicLabel 区分、可靠改名事件 | 只改本机内存或把分类覆盖到标题 |
| 摘要 | CLI Menu 封装、目标身份、版本历史、CAS、clear 墓碑、覆盖游标 | 只回字符串、只回数组、伪造旧摘要 |
| 删除 | 参考是软删除及解绑；CLI 与 Menu 各自的 busy 与错误分支 | 只删 App 缓存、误称必须销毁原生历史，或统一改成自定义错误 |
| fork | 无原生历史或无能力时的空目录；实际 action 按能力和前置状态返回 | 用新建空会话假冒保留历史的分叉 |
| 重启与并发 | 元数据持久化、请求重放、旧版本和迟到结果不能覆盖新代次 | 仅在单次进程运行期间有效 |
| 权限与群 | 按明确对照角色、关系和群作用域验收 | Owner 私聊通过后声称所有角色和群均一致 |

## 任务 1：冻结协议与差异矩阵

文件：新增 `tests-ts/aun-thread-contract.test.ts`；更新本计划的证据与未完成项。只读参考 `menu-handler.ts`、`thread-operation.ts`、`thread-service.ts` 及 App 的 `topic_menu_service.dart/remote_cli_exec_service.dart`。

- [ ] 用本工程测试类型保存正常合成的 token → options/query → action → 回读请求，不保存真实 token、密码、私钥或完整用户消息。
- [ ] 覆盖 topic 的 options/query/rename/label/status/delete，以及 `cli.exec` 的 `thread summary show/log`；保留客户端真实 `args` 与外层 `thread_id` 位置。
- [ ] 分别记录 `ThreadService.deleteThread()` 的 `TOPIC_BUSY` 和 Menu delete 的 `unbindSession()` 行为，不将不同入口强行统一。
- [ ] 固定 fork 条件：来源不存在为 `NOT_FOUND`；存在但无原生历史或不支持 fork 时 options 返回 `[]`；实际 fork 按来源状态返回 `INVALID_STATE/NOT_SUPPORTED` 等参考错误。
- [ ] 固定主话题引用、首条元数据、同名约束、归档过滤、未知视图和错误结构；记录参考自身与 App 校验不完全一致的瞬时状态，单列核对。
- [ ] 建立“待实现/已本地验证/已 SDK 真机验证/已 Android 验证/未解决差异”五类状态，未观察的 UI 不标通过。

验证：运行新增测试，确认缺失的本工程处理器产生预期失败；不得提交被忽略或无断言的空用例作为验证。纯合同 fixture 可先独立通过，功能失败测试和对应实现放同一个后续提交。

建议提交：`补充 AUN 话题协议与行为对照用例`。

## 任务 2：统一类型、命令解析与入口上下文

文件：新增 `src-ts/plugins/aun/thread-types.ts`、`thread-commands.ts`、`tests-ts/aun-thread-commands.test.ts`。

- [ ] 定义协议话题 ID、主话题、业务状态、名称版本、摘要版本、历史项及结构化错误。
- [ ] 支持现有时间戳式 ID、UUID 式 ID、裸 thread、`peer/thread`、规范主话题及有可信上下文的 `current`；旧控制会话路由保持原处理器行为。
- [ ] 本机动态 CLI、远端 Menu 和可选聊天文本入口共用语义解析，分别验证本端、Peer、角色和会话上下文。没有可信会话时不能猜测 `current`。
- [ ] 覆盖 `peers/list/show/history/create/rename/label/status/delete/summary/check-index/rebuild-index` 的合法参数、过滤、分页、时间和 CAS。
- [ ] 远端 `cli.exec` 只开放现有摘要 show/log 白名单；`--self` 必须匹配接收 AID，目标关系必须经过授权。
- [ ] 保持本机 `--json` 的插件命令封装与 Android `--format json` 的命令结果封装独立，不执行外部 shell。

验证：`npm run build`，再运行 `node --test dist/tests-ts/aun-thread-commands.test.js`；执行 `git diff --check`。

建议提交：`新增 AUN 话题类型与受限命令解析`。

## 任务 3：元数据、摘要与可恢复持久化

文件：新增 `thread-store.ts`、`tests-ts/aun-thread-store.test.ts`，全部位于本工程 AUN 相关目录。

- [ ] 按 `(selfAid, peerAid, threadId)` 保存协议身份、标题/版本、分类、业务状态、创建/活跃时间、原生绑定映射和修订号。
- [ ] 在插件数据目录实现作用域写锁和原子提交；读损坏、提交失败及版本冲突明确报错，不以空目录覆盖原有数据。
- [ ] 实现摘要 set/show/log/clear：rev 含 clear 墓碑，`--if-rev` 冲突为 `SUMMARY_CAS_CONFLICT`，空当前摘要与仍保留的历史分开。
- [ ] 保存话题软删除及后端代次；旧快照回填不得复活退役记录。删除后新合法消息的重建行为依对照用例处理，不新增 App 不会发送的恢复命令。
- [ ] 明确元数据与业务幂等记录的提交顺序；同请求重投、进程重启和迟到结果不能重复改版本。

验证：重启后读回、并发 CAS、写盘失败、clear 后历史、墓碑与代次测试；运行 `aun-thread-store.test.js` 和 `git diff --check`。

建议提交：`新增 AUN 话题与摘要持久化`。

## 任务 4：只读绑定适配与话题运行代次

文件：新增 `thread-runtime.ts`、`thread-service.ts`、`tests-ts/aun-thread-runtime.test.ts`；接入 `index.ts`。

- [ ] 通过现有本机控制 API 读取 `/api/sessions`，严格匹配完整来源键、接收 AID、Peer、thread 与当前关联插件；不直接写宿主私有绑定文件。
- [ ] 把历史上直接使用协议 thread 的绑定按原路由迁入兼容映射，保持已存在话题的续聊上下文。
- [ ] 评估并验证 AUN 自有“协议 thread → 内部来源/后端代次”映射：协议和回包始终保留原 thread；需要退役时分配新内部来源，宿主仍负责原生 ID 分配。
- [ ] 证明内部路由不超出既有来源约束，且不会进入 App 列表、历史、事件或 CLI 响应；未通过则作为待解决实现点，不能靠修改共享核心完成。
- [ ] 将任务、排队、回复及绑定回填附着到对应代次，复用 `ChannelMessage.signal`；退役后旧回调不能发送消息或修改新代次元数据。
- [ ] 目录读取处理大于现有 64 KiB 的情况；在 AUN 内实现有明确上限的读取与完整校验，不能静默截断或要求 App 改协议。
- [ ] 区分“执行已取消”“输出已隔离”和“原生后端已确认停止”，按真实能力保留证据。

验证：现有话题续聊、两条话题并行、关联变更、代次退役、晚到回复、目录超限和重启回填；运行 AUN runtime/receive-queue 专项。

建议提交：`接入 AUN 话题绑定与执行代次隔离`。

## 任务 5：首条消息、标题和双端同步

文件：修改 `messages.ts/index.ts/thread-service.ts`；扩展 `tests-ts/aun-messages.test.ts`，新增 `tests-ts/aun-thread-service.test.ts`。

- [ ] 从已通过聊天准入的首条消息登记 `thread_id/topicName/topicStatus`；草稿无消息时不创建，非法元数据按参考行为处理。
- [ ] 名称按字形簇处理，兼容 33 字形存储形态、30 字形加 `...` 的归一规则；同名和空名称按入口复现参考错误。
- [ ] 旧消息反复携带的元数据不能覆盖后续明确改名/改状态；重复消息不重复登记。
- [ ] 解析、核验并应用现有 `event/topic.renamed`；只更新较新名称版本，不产生模型任务或互相回复。
- [ ] 改名提交后经现有可靠加密发送发事件；重投复用相同名称版本，不制造气泡、未读或最后消息排序变化。
- [ ] 主话题的规范 ID 仅用于寻址和元数据事件，普通主聊天不发送 `thread_id=main:…`。

验证：正常消息、附件、审批专用路由、主话题、两个独立话题、新旧标题事件及多次刷新回归。

建议提交：`新增 AUN 话题登记与标题同步`。

## 任务 6：Android topic Menu 与运行态

文件：新增 `thread-menu.ts`、`tests-ts/aun-thread-menu.test.ts`；修改 `menu.ts/index.ts`。

- [ ] 接入 options 全量目录、详情、rename/label/status 的既有参数和准确响应，不发明需要 App 改动的新字段或调用顺序。
- [ ] options 支持 archived 三态、topicStatus、metadataOnly 及既有分类字段；完整快照只返回当前关系的普通话题。
- [ ] 详情中的 thread、标题、原生 ID 和运行态来自真实绑定/队列；业务状态独立于 processing/idle，未知原生 ID 维持 null/缺省语义。
- [ ] topic 动作加入现有请求去重、目标版本与提交前 Owner/实例/关联复核；目录只读查询不分配模型会话。
- [ ] 在 Menu 层聚合目录，保留 `aid.agentmd`、connect、Ability 等已有条目和认证流程。
- [ ] 校对外层 `menu.response` 的 id/name、processing_ms、错误封装、旧/新 SDK 设备定向及 token 行为。

验证：按任务 1 的 App DTO 断言；执行 contract/menu/menu 原有专项，确认控制请求不调用模型。

建议提交：`兼容 Android 话题目录与管理菜单`。

## 任务 7：软删除、解绑和删除后续行为

文件：修改 `thread-runtime.ts/thread-store.ts/thread-service.ts/thread-menu.ts/index.ts`；扩展 runtime/menu 测试。

- [ ] 以参考 `unbindSession()` 为软删除依据：移出可见索引，退役活动绑定，保留可恢复历史；不要求物理清空桌面客户端原生记录。
- [ ] CLI delete 按参考忙时返回 `TOPIC_BUSY`，主话题拒绝；Menu delete 按自身参考流程单独实现，不能额外统一成 `CONFLICT`。
- [ ] 对 Menu 删除进行执行代次隔离、队列处理和可选 close 的可行性验证；确认成功回包后的实际后续行为与参考一致。
- [ ] 覆盖“删除 → 刷新 → 重启 → 旧快照回填”和“删除 → 新合法消息”的不同流程；新上下文不能恢复已退役的旧原生绑定。
- [ ] 不用 TIMEOUT 表示业务拒绝，避免触发 App 仅清理本地的网络降级；同请求重试不能误删后来建立的新代次。

验证：按 CLI/Menu 分开的空闲、运行中、已删除、主话题、重复请求与重建矩阵验收。任务 4 尚未解决的解绑/close 差异会阻止本任务标完成。

建议提交：`对齐 AUN 话题软删除与解绑行为`。

## 任务 8：通信历史与摘要写读闭环

文件：新增 `thread-history.ts`、`tests-ts/aun-thread-history.test.ts`；接入 service/menu/index。

- [ ] 保存本插件真实接收与确认成功回传的 AUN 通信记录，稳定记录消息 ID、方向和时间；附件不持久保存临时授权令牌。
- [ ] 实现时间范围和 limit，按参考顺序、边界及统计返回；历史保留范围明确，不混入其它 Peer、thread、工具思考或全局有限日志。
- [ ] summary set 在真实话题日志范围内记录 coveredThroughTs；测试增量读取与提交间有新消息的情况，不能伪造覆盖时间。
- [ ] `--name` 连带改名与仅摘要成功/改名失败的部分结果按参考返回，不把已写摘要自动重放。
- [ ] Android `cli.exec` 直接调用 service，准确输出 `{exitCode,stdout,stderr,durationMs}`；stdout 内必须为 `{thread,currentSummary,summaries}`。
- [ ] 使用正式写入口产生至少两版真实摘要，验证当前版、历史版、CAS、clear 后历史仍可读，并由现有 Android 摘要面板观察。

验证：parser/store/history/menu 合并专项、摘要目标错配的普通参数校验及正常增量用例。

建议提交：`完成 AUN 话题历史与摘要兼容闭环`。

## 任务 9：本机 CLI、聊天命令与索引维护

文件：修改 AUN 内的 `cliCommands/runCommand/executeCommand`，复用 thread-commands/service；新增 `tests-ts/aun-thread-cli.test.ts`。

- [ ] 在动态插件命令目录增加 `mab aun thread`，将 thread 纳入既有本机/已认证管理身份检查，无需修改共享 CLI。
- [ ] 完成 ec thread 对应全部子命令：peers、list/show/history/create/rename/label/status/delete、summary 四操作、check/rebuild-index；输出与具体入口合同分开。
- [ ] 对接 `/thread` 和字面文本 `ec thread …` 时，按已认证信封和角色执行，命令失败不落入模型；不声称给桌面 Agent 的 shell 安装了 ec。
- [ ] 索引检查与重建区分不存在、损坏、缺失绑定和状态不一致；重建保留标题版本、分类、状态、摘要与墓碑，不恢复退役来源。
- [ ] 完整 help、README 与命令返回使用中文，列出准确支持范围及仍未解决的对照项。

验证：通过实际动态 CLI 发现/请求入口最小运行；检查外层 --json、远端 --format json、退出码、身份与当前话题定位。

建议提交：`新增 AUN 话题命令与索引维护`。

## 任务 10：后端能力与群话题差异收口

文件：在 AUN 内按实际需要增加 `thread-backend.ts/group-thread-menu.ts` 和对应 AUN 测试；只读使用现有 SDK 与本工程已提供端口。

- [ ] 为实际联调后端建立能力表，不根据插件名冒充 Claude/Codex，也不因为当前端口缺失就把参考已支持的能力标为通过。
- [ ] 无 fork 能力的后端对齐空目录/错误分支；有能力的后端必须保存真实消息锚点和持久分叉历史，支持同请求及目标 ID 幂等。
- [ ] fork-history 验证内容、版本、digest、分页和重启后读回；subtasks 按参考 retained-history 合同单独处理，不能当成普通详情返回。
- [ ] `/renew` 作为相邻能力单列：验证代次轮换及必要的上下文续接，不以普通 /new 代替参考行为。
- [ ] 只读核对现有群入口和 SDK 群消息契约，在 AUN 内建立群身份/成员角色/话题作用域；不把 Owner 私聊 token 直接套到群控制消息，不要求 App 调整群路由。
- [ ] 单独对照 Owner/admin/member/visitor 的 topic 读写规则；第一批 Owner 私聊通过不代表其它角色完成。任何权限适配只作用于已明确的 topic 入口，保留 connect、Ability、名片等已有菜单的权限边界。
- [ ] 每个实际参考成功路径都有本工程成功证据；缺少可用后端接口时记录精确缺口，继续在允许范围内寻找实现，该项保持未完成。

验证：使用相同后端能力与角色的参考结果对照。此任务可分多个中文提交，但每批代码与文档均须提交；不能因为私聊基础闭环通过而省略差异收口。

## 任务 11：本地完整验证、审查与提交

- [x] 审查修改路径，确认 App/EvolCore 无本任务新增或修改文件，共享核心和其它插件无本任务变更。
- [x] 先运行本轮新增的专项测试，修复真实失败；再运行全部 AUN 回归。
- [x] 运行完整 `npm test`、`npm run build:packages`、相关包发布预检与 `git diff --check`；最终为 1852 项、1845 通过、0 失败、7 跳过，原因见验收记录。
- [x] 对 pkg 入口、清单、schema、依赖及包内文件检查一致性；`npm pack --dry-run` 后在 `$TMPDIR` 下隔离安装、实际加载。
- [x] 临时日志、打包产物及隔离安装使用当前会话 `$TMPDIR`；远端沿用对应会话目录。常规构建使用工程既有 dist 输出，不新增其他临时工作区。
- [x] 按功能批次完成中文 Git 提交；已提交后才构建并向 `.246` 传送候选，测试脚本每次修复也先提交再执行。

专项命令随实际新增文件更新；已有编译入口可使用：

```sh
npm run build
node --test dist/tests-ts/aun-thread-*.test.js
node --test dist/tests-ts/aun-*.test.js
npm test
npm run build:packages
git diff --check
```

不生成攻击性测试载荷。只使用正常功能、普通无效参数、权限和一致性回归；遇到不安全测试则跳过并记录原因。

## 任务 12：.246 候选部署与现有 Android 联调

证据文件：`docs/verification/2026-11-12-aun-thread-246.md` 与相应正常协议结果记录，后续实际执行日期不同则使用执行当天日期。

- [x] 先按 AGENTS.md 用指定密钥只读连接，确认目标实例、当前版本、插件路径和测试 AID 绑定；在线 daemon 与目标后端为 ready。
- [x] 采用新隔离安装目录及既有测试 AID，关闭测试实例即可撤销候选；未替换在线包、配置或生产身份。
- [x] 候选版本高于 registry、主线和测试主机已安装版本；同步必要包清单与锁文件后先提交，再构建和安装该提交。
- [ ] 通过本工程既有升级方式仅更新对应 AUN 候选，核对实际运行版本、构建来源及包完整性；健康失败按已验证路径恢复。
- [x] 在隔离实例用真实 AUN 请求验证 token、目录、详情、状态、标题事件、摘要、删除及无 fork 能力的空态；同时验证实际 Claude 的独立续聊、重载和删除后新上下文。不将该空态等同于 fork 成功。
- [ ] 使用现有 Android 安装包观察新建、切换独立续聊、列表刷新、归档恢复、改名、多版本摘要、软删除、重启和能力空态/错误；不修改或重编 App。
- [ ] 现有 App 指向只读参考 EvolCore 与本工程的测试身份分别走同形流程，记录相同后端能力和角色；联调发现问题只回本工程修复。
- [ ] 设备可用时用 `adb devices -l` 确认可达设备，再保存 UI 观察证据；无设备或未实际观察时如实记录，不标 Android 通过。
- [x] 每次修复重新完成相关验证与 Git 提交，再执行新脚本；不直接在测试主机改源码后补记提交。
- [x] 测试连接及实例关闭，确认测试 Node 进程为 0、原在线 AUN 版本未替换且健康；未改生产策略和绑定。隔离结果与数据保留在当前会话临时目录，验收记录及 JSON 入库提交。

```sh
ssh -o BatchMode=yes -o IdentitiesOnly=yes -o ConnectTimeout=7 -o StrictHostKeyChecking=yes \
  -i ~/.ssh/id_ed25519_19216831_246_restore_20261023 molian@192.168.31.246 hostname
```

本轮实现不停止、重启或替换承载当前会话的 EvolCore 实例；参考实例运行状态保持既有管理边界。候选与真实测试的最终结果写入独立验收文档。

## 发布与最终完成条件

- [ ] 范围内对照矩阵全部关闭；同输入条件下成功、空态、错误码、持久化与后续消息行为一致，未解决项不藏进“不支持”的统一回复。
- [ ] 本地验证、真实 AUN 验收、Android 实际显示分别有证据；代码和所有文档改动已提交。
- [ ] 必要验证全部通过后，按本工程发布门槛发布；核对 registry 版本/完整性、隔离安装复测和主机实际运行物。
- [ ] 正式发布后在实际构建的 main 提交创建 `<npm包名>@<版本>` 附注标签，推送提交与标签；发布记录保存源码、版本、完整性和真机结果。
- [ ] 只有达成上述对应阶段条件才更新为完成；本计划、调研文档和话题摘要按实际结果同步。

## 本次文档进度

- 2026-11-12：将 Android App 与 EvolCore 固定为全程只读；所有适配在本工程完成，现有 App 联调与参考行为一致作为最终标准。
- 2026-11-12：修正调研中 fork 空态、CLI/Menu 删除差异和“需要修改 App”的建议；新增本计划，功能实现、部署、App 联调均尚未开始。
- 2026-11-12：每轮代码或文档变更必须 Git 提交的规则写入本工程 AGENTS.md；本轮文档完成校验后统一提交。
- 2026-11-12：完成私聊话题基础、Menu、CLI、摘要、通信历史与代次隔离；完整回归 1845 通过、7 跳过、0 失败，候选 `1.0.62-thread.20261112.1` 隔离打包加载通过；合并 `main` 时因 `main` 已占用 `1.0.63` 提升为 `1.0.64-thread.20261112.1`。
- 2026-11-12：`.246` 真实 AUN/Claude 六组验证通过，产品构建 `2841806`、脚本 `c14e065`；在线实例未升级。Android UI、公开原生 ID、真实 fork/subtasks/renew、群和非 Owner 对照仍未完成。
