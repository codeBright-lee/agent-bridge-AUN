# AUN 插件话题管理迁移调研与实施方案

日期：2026-11-12。状态：调研完成，本文描述待实现方案；本次只修改文档。

## 1. 结论与范围

本工程已经按 `threadId` 隔离 AUN 聊天会话，缺少的是话题元数据、管理操作和 Android 展示协议。建议在 AUN 插件内部增加统一的话题服务，再分别接入 Android Menu、本机 `mab aun thread` 和可选的聊天文本命令，复用现有通道会话路由。

Android 有两条必须同时兼容的链路：

1. 目录、详情、改名、状态与删除使用 `name=topic` 的 `menu.options/query/action`。
2. 摘要面板使用 `name=cli, action=exec`，携带 `thread summary log … --self … --format json` 的结构化 `argv`；响应是命令结果封装，内部 JSON 包含话题身份和摘要历史。

仅移植 `ec thread` 命令解析器，或仅增加 `/topic` 菜单，都不能完成 Android 话题展示闭环。

边界如下：

- `~/dev-lih/evolcore` 只读参考，不修改、不导入其源码，不依赖其 daemon、IPC、数据目录或 `ec` 可执行程序。
- `~/dev-lih/ACP-APP` 本阶段只读核对。基础目录与摘要读取优先兼容现有 App 协议；后文列出的客户端改进是后续建议。
- 本工程实现限制在 `src-ts/plugins/aun/` 和对应 `tests-ts/aun-*.test.ts`。共享核心、其他插件、包版本本阶段均不修改。
- 先完成私聊基础闭环。群话题、原生历史分叉、会话轮换和真正的原生会话删除不能视为已具备能力。
- 本文没有执行迁移、部署、npm 发布或 Android 真机验收。

## 2. 核查基线

| 仓库 | 本次核查提交 | 用途 |
| --- | --- | --- |
| `agent_bridge` | `6d1cb653af92ff34b28c38cdf9c86dbac1ad0bf8` | 独立 worktree 的代码基线，已含 AUN 能力审批菜单 |
| `evolcore` | `78ec345a8598600684f25b6be4f9a60456374433` | thread 语义、Menu 服务端与改名事件参考 |
| `ACP-APP` | `209bafb65b674e8c107e5b51bed00c506b23ef6e` | `evol/` Flutter Android 客户端与公共 Dart 协议 |

工作分支为 `docs/aun-thread-migration-20261112`，worktree 为 `.worktrees/aun-thread-migration-docs`。主工作区可能有并行修改，后续实施应先核对基线差异。

### 2.1 EvolCore 的实际调用链

```text
ec thread
  src/cli/thread-command.ts
  → thread.op IPC
  → src/core/thread/ipc-operation.ts（认证、argv 重建、current 定位）
  → thread-operation.ts（操作与通知）
  → ThreadService（会话、索引、历史、摘要）

Android Menu
  src/core/command/menu-handler.ts
  ├─ /topic：目录、详情、状态、标题、删除、历史分叉
  └─ /cli exec：受限 thread summary show/log
       → command-handler.ts 的 executeThreadSummaryCli()
       → ThreadService，直接生成命令封装
```

`/thread` 聊天斜杠命令另在 `src/core/command/topic-slash.ts`，其权限入口与托管 `ec thread` 不完全相同。迁移行为应依据实际入口和调用链，不直接照搬该文件头部的权限说明。

参考源文件：`src/core/thread/{types,topic-id,command-parser,thread-service,thread-operation,ipc-operation}.ts`、`src/core/command/{menu-handler,command-handler}.ts`、`src/core/ipc-registration.ts`。CLI 帮助中的 rename“仅本端”描述也不能代表实际行为：操作层会发送 `topic.renamed`。

### 2.2 Android 的实际调用链

```text
topic_page / chat_detail_page / P2PTopicWorkspacePanel
  → TopicListController / TopicMenuService
  → AunMenuTransport
  → ControlRequestCoordinator（身份、token、加密、请求响应关联）
  → AUN 私信 → Agent 的 menu.*

P2PTopicSummarySheet
  → RemoteCliExecService.fetchThreadSummaryHistory()
  → menu.action / cli.exec / argv
```

主要证据位置（均相对 `ACP-APP/`）：

| 文件与符号 | 已核实行为 |
| --- | --- |
| `evol/lib/services/topic_menu_service.dart`：`_fetchTopicsUncached/queryTopic/setP2PTopicStatus/renameTopic/deleteTopic` | 目录、详情、状态和管理操作的请求与响应校验 |
| 同文件：`fetchForkTurns/forkTopic/fetchForkHistoryPage` | 原生分叉需要回合锚点及持久历史快照，不能用普通新建替代 |
| `evol/lib/services/remote_cli_exec_service.dart`：`fetchThreadSummaryHistory/buildExecPayload` | 摘要使用 CLI Menu，校验 `thread.peer/threadId/name` 与 `summaries` |
| `evol/lib/services/control_request_coordinator.dart`：`agentP2p` 与 token 请求分支 | 必需 token 的私聊最终强制加密；业务服务中的 `encrypt:false` 不代表明文发送 |
| `evol/lib/pages/chat_detail/chat_detail_page.dart`：`_pendingTopicPayload/_topicFeatureEnabled` | 新话题先作本地草稿，首条消息带 `thread_id/topicName/topicStatus`；无首条消息时不创建服务端会话 |
| `evol/lib/services/p2p_topic_store.dart`、`topic_list_controller.dart` | 服务端元数据与本地缓存合并；预览、活跃和未读来自消息投影 |
| `evol_aun_flutter/lib/src/topic_metadata.dart`：`AunTopicRename` | 识别可靠消息中的 `event/topic.renamed`，按名称版本更新 |
| `evol/lib/utils/{thread_id_gen,topic_title_policy}.dart` | 话题 ID 生成规则、按字形簇计算的标题上限 |

## 3. 本工程已有能力与缺口

| 位置 | 当前能力 | 迁移时的用法与限制 |
| --- | --- | --- |
| `messages.ts`：`normalizeAunMessage()` | 提取文本、附件、`thread_id` | 目前没有保留 `topicName/topicStatus`，也没有完整的话题事件分流 |
| `index.ts`：`onMessage()/processMessage()/sendText()` | Menu 优先处理、准入、按 AID/Peer/thread 排队、回复带原 thread | 增加元数据登记及事件处理；沿用原准入和发送路径 |
| `menu.ts`：`AunMenu.accept()` | Owner 共识、直接加密私信、设备绑定 token、响应关联 | 增加 topic 和受限 summary CLI 分支，复用现有认证 |
| 同文件：`execute()` 与响应缓存 | connect、运行信息、Ability 等菜单；更新和 Ability 动作去重 | 当前不支持 topic/cli；去重条件没有覆盖 topic 动作，必须补齐 |
| `../../channel-sessions.ts`：`channelSourceKey()` | 来源键为 `[channel, recipientId, chatId, peerId, threadId]`；逻辑会话与原生 ID 分开 | 已有话题隔离，不另建第二套聊天会话分配器；本次仅读取该代码 |
| `../../control-server.ts`：`GET /api/sessions` | 返回宿主通道会话目录，包含来源键及真实 sessionId | 可通过既有 `controlPayload()` 读取、严格过滤；没有话题生命周期写接口 |
| `../../plugin.ts`：`PluginContext` | 提供 `ingress`、`callPlugin` 等 | 没有通用会话控制、分叉或停止端口；不得把普通模型调用当作管理操作 |
| `index.ts`：`cliCommands/runCommand()/executeCommand()` | 动态 `mab aun` 命令目录与处理器 | 可以在插件内注册 `thread`，无需修改共享 CLI；新增命令须加入管理身份检查 |

目前存在的 `access-…`、Ability 审批等控制会话路由不是普通 `thread-…` 话题。新增目录时应排除这些路由，但不能使原审批回复失效。

`ChannelSessions` 内的 `/new` 在话题中被拒绝，`/renew` 尚未实现。`/session switch` 也不允许话题切换。不能通过拼接这些文本向核心发送命令，宣称完成新生命周期能力。

## 4. `ec thread` 的迁移清单

下表是目标能力盘点，不代表所有项目都能在第一阶段完成。现有本机命令前缀仍是 `mab aun`；`ec` 归属外部工程。

| 参考命令 | 目标实现 | 阶段与前提 |
| --- | --- | --- |
| `peers` | 从本插件目录列出有话题记录的 Peer | 第二阶段；本机管理入口可查本 AID 全部 Peer，远端不得隐式跨关系 |
| `list <peer>` | 状态、标签、未分类过滤，排序和分页 | 第一阶段先完成 App 的全量 metadata options；第二阶段补 CLI 分页 |
| `show <ref>` | 读取元数据、绑定和运行状态 | 第一阶段提供 `topic.query` |
| `history <ref>` | 按 `--before/--after/--limit` 读取本插件保留的 AUN 消息记录 | 第二阶段；方向过滤属于服务类型可选能力，参考 CLI 没有暴露对应选项；不能冒充完整桌面模型上下文 |
| `create <peer> --name …` | 创建元数据、分配协议 thread ID；聊天会话仍走首条消息懒创建 | 第二阶段主动建目录；第一阶段支持 App 首条消息登记 |
| `rename <ref> <名称>` | 持久化标题和版本，发送既有改名事件 | 第一阶段；不承诺重命名桌面客户端原生会话 |
| `label <ref> <标签/--clear>` | 元数据分类 | 第二阶段；不要把 `label` 标题与 `topicLabel` 分类混淆 |
| `status <ref> <状态>` | `pending/in_progress/completed/archived` | 第一阶段；状态与任务是否正在执行分开 |
| `delete <ref>` | 停止该话题接收新任务、墓碑隐藏目录，保留可恢复记录 | 第一阶段可实现逻辑删除；不等价于原生会话物理删除，见第 8 节 |
| `summary show/log` | 读取当前摘要与历史 | 第一阶段增加版本存储及 Android 受限兼容入口；历史摘要不存在时返回空历史 |
| `summary set … --name … [--if-rev …]` | 写版本、CAS、覆盖游标；可同步改标题 | 第二阶段；第一阶段不自动调用模型生成摘要 |
| `summary clear` | 追加空内容墓碑，保留旧版本 | 第二阶段；CAS 版本必须包含墓碑 |
| `check-index / rebuild-index --check` | 比较插件目录与宿主绑定，输出损坏、缺失、未关联记录 | 第二阶段；不能把读取失败报告成空目录 |
| `rebuild-index` | 从可验证绑定和插件日志恢复索引 | 第二阶段；必须保留标题版本、状态、摘要和删除墓碑，不能照抄 EvolCore 路径算法 |

跨话题投递后的 inbox 注入、复查 Trigger、委托回流属于另外一条运行时链路，不包含在上述目录和命令迁移中。`/topic fork` 也不是 `ec thread create` 的同义词。

## 5. 第一阶段的 Android 协议合同

以下请求沿用当前 Owner token 与直接加密私信规则；`selfAid` 由接收 AID 确定，`peerAid` 由真实发送者确定。

| 请求 | 参数 | 成功响应的 `data` | 注意点 |
| --- | --- | --- | --- |
| `menu.options, name=topic` | `archived=false/true/"all"`、可选 `topicStatus`、`metadataOnly=true` | 话题项数组 | 当前 App 不消费 topic 分页游标，不能只返回第一页却当作全量快照 |
| `menu.query, name=topic` | `target=threadId` | `{threadId,name,nameUpdatedAt,topicStatus,status,agentSessionId}` | App 详情严格接受 `status=idle/processing`；原生 ID 未知可为 null，不能填逻辑 ID |
| `menu.action, name=topic, action=rename` | `{target,name}` | `{action:"rename",success:true,topic:{threadId,name,nameUpdatedAt,…}}` | 更新后复用同一版本发事件；不存在返回 `NOT_FOUND`，App 对尚未发首条消息的草稿允许本地改名 |
| `menu.action, name=topic, action=status` | `{target,topicStatus}` | `{action:"status",success:true,topic:{threadId,name,topicStatus,…}}` | App 校验返回 thread 和状态，不能只回 `{ok:true}` |
| `menu.action, name=topic, action=delete` | `{target}` | `{deleted:true}` | 表示协议话题逻辑删除；正在执行时先返回 `CONFLICT`，不得留下继续执行的隐藏任务 |
| `menu.action, name=cli, action=exec` | 仅白名单摘要 show/log `argv` | `{exitCode,stdout,stderr,durationMs}` | 见下方精确合同，禁止通用 shell 转发 |
| `menu.options, name=topic, mode=fork-turns` | 可选 `sourceThreadId` | 第一阶段返回 `NOT_SUPPORTED` | 不伪造回合、消息锚点或支持标记 |
| `menu.action, name=topic, action=fork` | 目标 ID、来源回合及消息锚点 | 第一阶段返回 `NOT_SUPPORTED` | 完整能力需要原生分叉和持久历史，不能创建空会话后返回成功 |
| `menu.query, name=topic, view=fork-history/subtasks` | `target` 与视图参数 | 第一阶段返回 `NOT_SUPPORTED` | 未实现视图须显式拒绝，不能退回普通详情 |

标准目录项应至少包含 `value=threadId`、`label=标题`、`topicStatus`；可附带 `nameUpdatedAt`、`topicLabel`、`lastActive` 和真实 `agentSessionId`。`metadataOnly=true` 不遍历桌面历史计算 `turns/preview`，App 使用自身消息投影展示预览和未读。

当前 `menu.list` 的 catalog 分支会转交 `AgentMdMenu`，后者只返回 `aid.agentmd`。实现时应在 AUN 的 Menu 层聚合已验证的现有 catalog 与话题能力，保留名片条目；不能让新增 topic 目录覆盖或绕开名片处理器。旧式无 view 的菜单目录也只列出实际实现项。Android 当前基础话题入口没有依赖这个 catalog，因此目录聚合与 App 后续能力发现应分别验收。

删除还需注意现有客户端降级行为：`TopicMenuService` 在网络类错误时允许仅清理本地，`NOT_FOUND` 也会清理本地；`CONFLICT` 不在降级清单中。因此忙时明确返回 `CONFLICT`，不能用 `TIMEOUT` 表示“任务正在执行”，否则 App 可能隐藏仍运行的话题。

### 5.1 摘要兼容入口必须单独实现

当前 Android 发送的准确参数形态为：

```json
{
  "type": "menu.action",
  "id": "客户端请求ID",
  "name": "cli",
  "action": "exec",
  "args": {
    "argv": [
      "thread", "summary", "log", "owner.agentid.cn/thread-1794473502577-6332-0e1d",
      "--self", "bridge.agentid.cn", "--format", "json"
    ]
  }
}
```

外层通过共享传输添加 `menu_token`。插件只接受 `thread summary show/log` 的白名单语法，在内存中解析并调用话题服务；不执行外部 `ec`，不创建子进程，不开放其它 CLI 操作。

`--self` 必须等于当前接收 AID；`<peer>/<threadId>` 的 peer 第一阶段必须等于当前真实 Owner；话题记录还必须属于同一个 AID/Peer。错误 self、错配 peer、未知选项、重复选项和不支持的 ref 均明确拒绝。此入口不把缺省 ref 解析成当前活动会话。

返回 `menu.response` 时保留请求 `id/name`，`data.stdout` 为下列对象序列化后的 JSON 字符串：

```json
{
  "thread": {
    "peer": "owner.agentid.cn",
    "threadId": "thread-1794473502577-6332-0e1d",
    "name": "话题管理迁移",
    "nameUpdatedAt": 1794473700000,
    "topicStatus": "pending",
    "label": null
  },
  "currentSummary": null,
  "summaries": []
}
```

存在历史时，`summaries` 的每项至少为 `{rev,content,updatedAt}`；`currentSummary` 可以附加 `coveredThroughTs`。命令成功使用 `exitCode:0, stderr:""`。命令层失败返回 `exitCode:1`、`stdout` 中的 `{code,message}`；认证或 Menu 格式错误使用外层 `error:{code,message}`。不能直接把数组放入 stdout，否则 Android 校验失败。

第一阶段只读摘要接口可以完整接入，而已有话题没有摘要时界面显示空历史。实际生成摘要和写入摘要是后续独立工作，不能把“读接口可用”描述为“自动总结已完成”。

## 6. 数据、身份和同步设计

### 6.1 插件自有元数据

建议新增 `thread-store.ts`、`thread-service.ts`，数据位于 `PluginContext.dataDir` 下的 `threads/`。记录包含：

- `schemaVersion/selfAid/peerAid/threadId/peerKind`；当前阶段 `peerKind=private`。
- `name/nameUpdatedAt/label/topicStatus/createdAt/lastMessageAt/revision`。
- 当前 `agentPlugin`、绑定代次、可验证的 `logicalSessionId/agentSessionId`；未建立绑定时允许缺省。
- 逻辑删除墓碑和摘要版本记录；摘要按协议话题保存，避免原生 ID 变化导致历史丢失。

主键为 `(selfAid, peerAid, threadId)`，不得仅用 threadId 或全局当前会话。持久化按作用域串行并使用原子提交；日志重复入站、发送重试和控制请求重复到达都不能重复创建记录。

先以独立元数据补齐目录；宿主 `ChannelSessions` 继续分配和维护聊天绑定，不直接写 `channel-sessions.json`，也不通过构造核心私有路径更改它。

`GET /api/sessions` 返回全局绑定，必须完整解析来源数组并匹配 `channel=aun`、接收 AID、Peer、chatId 和 thread；仅匹配当前关联的插件。旧插件绑定、未关联身份及其它通道的数据不能进入响应。现有 `controlPayload()` 有 64 KiB 读取上限，超限必须显式报读取失败；后续可在 AUN 内增加受限的大目录读取，不能把截断数据当全量快照。

绑定或 Owner 变更后，旧 token 与未提交管理操作失效；不得把旧原生会话 ID 交给新的 Agent 插件。基础元数据保留协议身份，绑定映射需重新核验；重新绑定的迁移策略需要在实现测试中单列。

### 6.2 ID 和主话题

- 支持 EvolCore/Android 时间戳形式 `thread-<毫秒>-<四位十六进制>-<四位十六进制>` 和参考代码已允许的 `thread-UUID`。Android 的四位十进制序号属于前者的合法子集。
- 主话题的本地规范引用为字典序排列两端 AID 的 `main:<aidA>:<aidB>`。普通聊天线上省略 `thread_id`，不能把 `main:…` 当成独立 thread 创建。
- 改名元数据事件可以使用规范主话题 ID；不能据此把主话题加入普通 options。主话题没有业务状态，不支持 topic 的 status/delete 动作。
- 裸 `threadId` 必须在当前身份允许的记录中唯一定位；`current` 仅在具有真实会话上下文的入口可用，本机 CLI 缺少可信上下文时直接拒绝。
- 旧格式路由按已有绑定保留，单独作兼容记录；审批专用路由继续走原处理器，目录只纳入普通话题。不能上线严格 ID 校验后静默破坏旧聊天或审批流程。

### 6.3 新建与旧数据回填

1. App 新建未发送的草稿保持本地。首次已通过现有白名单和聊天准入的消息到达后，登记 `thread_id/topicName/topicStatus`，再发布到 `ingress`。
2. 标题缺失时使用规范化的首条文本或“新话题”；首条消息的状态合法则采用，否则拒绝无效元数据，不能把非法状态静默标成成功。
3. 后续普通消息不以反复携带的旧 `topicName/topicStatus` 覆盖用户已经修改的元数据。仅首次登记或明确的有版本改名事件可更新。
4. 从 `/api/sessions` 只读回填已有 thread 来源的最小记录；没有标题时可用既有会话名称或“未命名话题”。没有日志时不伪造旧摘要、消息数和覆盖游标。
5. 带删除墓碑的旧绑定不能因重启、回填或迟到消息重新出现在全量目录；是否恢复需明确动作。运行失败时保留与真实消息相符的记录并展示状态，不能将登记成功等同于模型执行成功。

### 6.4 标题与跨端同步

标题与现有 App 一致按 Unicode 字形簇计算：存储形态允许 33 个字形簇，超长归一为前 30 个加 `...`；空白折叠、空标题拒绝。可使用 Node 的 `Intl.Segmenter`，不新增共享核心依赖。

改名事务写入标题和严格递增的 `nameUpdatedAt`，同一次重投复用持久化版本。可靠 AUN 消息采用已有合同：

```json
{
  "type": "event",
  "event": "topic.renamed",
  "thread_id": "thread-1794473502577-6332-0e1d",
  "occurred_at": 1794473700000,
  "data": {
    "schema_version": 1,
    "name": "话题管理迁移",
    "name_updated_at": 1794473700000
  }
}
```

入站改名事件在普通文本任务之前识别，验证真实发送方、接收方和归属；只接受更新版本，更新元数据后结束处理，不调用模型、不回复事件。出站事件复用现有 SDK 可靠发送，不使用短时 `notify`，不产生聊天气泡、未读或最后消息排序变化。事件发送失败须留痕并允许重新同步，不能回滚已保存的标题后把旧标题覆盖回来。

### 6.5 历史和摘要

第二阶段增加 `thread-history.ts`，只记录本插件实际接受的 AUN 入站及成功回传内容；失败发送不能当作已投递消息。记录要能按消息 ID 去重、按时间分页，附件保留可读元信息而不把临时令牌写进摘要。

这是 AUN 通信历史，不包含桌面客户端所有原生工具调用、思考和历史消息。应返回历史来源、保留范围及不完整标记，不能从 `recentMessages()` 的有限全局日志拼出“完整历史”。

摘要存储保留单调 `rev`、`content`、`updatedAt` 及可验证的 `coveredThroughTs`；`clear` 追加墓碑且不重置 revision。写入支持 `--if-rev`，冲突返回 `SUMMARY_CAS_CONFLICT`。游标只能依据当前保留日志计算，不能在导入旧记录时用当前时间假造覆盖范围。总结时读取的范围与提交时新增消息之间需明确处理，避免把未总结的消息越过游标。

## 7. 鉴权、幂等和性能

- 继续复用 `AunMenu` 的实时 Owner 共识、直接加密私信、发送端设备/slot 和 token 绑定；不为支持 topic 放宽全局菜单认证。普通聊天获准不代表获准浏览话题管理数据。
- 第一阶段远端只管理当前 Owner 与接收 AID 的关系。未来让 Owner 浏览其它 Peer，须显式设计代理查询参数和权限，不从 `args.peer` 自动扩大范围。
- topic 动作纳入现有请求 ID 去重，并绑定规范化请求内容；重复成功请求返回同一结果。删除墓碑、标题版本和后续 fork 的创建记录还必须提供重启后的业务幂等，不能仅依赖十分钟内存缓存。
- 每次提交前复核 Owner、当前插件实例、关联目标、token 和对象版本。菜单写操作不能越过正在执行任务的队列边界。
- 运行态来自该 thread 的真实排队和执行计数；业务状态不随 processing/idle 自动改动。目录查询不创建原生会话、不进入模型任务队列。
- 未知 view/action/args 明确返回 `NOT_SUPPORTED/INVALID_ARGUMENT`。日志沿用现有 type、id、name、耗时和错误码，不记录 token 或摘要全文。
- 保持现有控制回复的加密、设备定向及 SDK 版本兼容；不能为目录查询失败降级成普通聊天任务。
- 当前 App 把 options 当完整快照；服务端若达到响应上限，应报错并让 App 使用旧缓存。需要分页时必须同时制定 App 协议升级，不能静默截断。

## 8. 当前边界内不能直接完成的能力

| 能力 | 缺少的接口或语义 | 本阶段处理 |
| --- | --- | --- |
| 原生会话物理删除、解绑 | `PluginContext` 未向 AUN 暴露通用 `controlSession/delete`；归档删除接口也不代表删除活动原生绑定 | 仅实现协议话题逻辑删除；App 原有“不可撤销”的提示需要在后续产品验收时核对 |
| 话题 `/renew` | 核心没有可供 AUN 使用的话题绑定轮换端口 | 返回不支持，不发送假 `/new` 或私改宿主绑定文件 |
| 原生历史分叉 | 共享控制请求只有 new/history/delete/status，没有 fork 和精确消息锚点端口 | `NOT_SUPPORTED`；不能用新建话题替代原生分叉 |
| 取消桌面话题任务 | 个人助理有专用取消链路，但不存在面向全部桌面插件的统一停止端口 | 第一阶段忙时拒绝删除；普通停止能力不宣告可用 |
| 跨话题委托与复查 | EvolCore 的 ECK、inbox、Trigger 注入属于外部运行时 | 单独设计，不并入目录兼容承诺 |
| AUN 群话题 | 当前菜单仅接受 Owner 的直接加密私信，普通归一消息也未建立群来源模型 | 群场景保持不支持；需单独核对群身份、成员权限与发送协议 |

若目标变成与 EvolCore 完全一致，需要另行明确扩大共享核心或对应 Agent 插件的修改范围。当前可以先交付“话题隔离聊天 + 元数据管理 + 摘要读取”的闭环。

## 9. Android 是否需要修改

基础目录、详情、改名、状态和摘要读取可直接兼容现有协议，本阶段不要求修改 App。验收必须使用当前真实 AID、名片类型和 Owner，不把桌面插件伪装成 Claude/Codex。

以下建议单独列为 App 后续任务：

1. 用能力发现决定是否显示原生 fork、轮换、停止等入口；当前 `_topicFeatureEnabled` 主要依据是否为 Agent，不能证明后端具有全部话题能力。
2. 区分话题逻辑删除、本地隐藏和原生数据物理删除。当前 `TopicDeleteResult.remoteConfirmed/localOnly` 仅区分远端确认与本地清理，不能表达物理删除范围。
3. 大目录如需分页，扩展 `TopicMenuService` 的全量快照/分页合同，再修改缓存合并策略；不能先改服务端为分页后让 App 缺页。
4. 若未来推出原生 `thread.summary` Menu，可让摘要面板优先使用该接口；保留现有受限 CLI 合同以兼容旧 App。本阶段不增加这一非必需接口。
5. 群话题使用 `group_topic_api_service.dart/group_topic_store.dart` 等独立链路，不能套用本私聊方案直接开放。

App 参考测试：`evol/test/services/{topic_menu_service,remote_cli_exec_service}_test.dart`、`evol/test/widgets/p2p_topic_summary_status_test.dart`、`evol/test/pages/topic_management_test.dart`、`evol_aun_flutter/test/topic_metadata_test.dart`。这些是后续客户端修改的验证位置，本次未运行或修改。

## 10. 文件级实施清单

以下均为建议新增或修改，尚未实施。

| 文件 | 改动 |
| --- | --- |
| `src-ts/plugins/aun/thread-types.ts` | 协议话题、目录、摘要版本、主话题引用和错误类型 |
| `src-ts/plugins/aun/thread-commands.ts` | 受限 argv 解析、引用解析、状态/参数校验；区分本机与远端命令集合 |
| `src-ts/plugins/aun/thread-store.ts` | 版本化存储、作用域锁、原子提交、墓碑、恢复和摘要 CAS |
| `src-ts/plugins/aun/thread-service.ts` | 列表、回填、登记、改名、状态、逻辑删除、摘要；与宿主绑定只读对接 |
| `src-ts/plugins/aun/thread-menu.ts` | Android topic DTO 和受限摘要 CLI 的命令结果封装 |
| `src-ts/plugins/aun/thread-history.ts` | 第二阶段增加通信历史、分页、覆盖范围 |
| `src-ts/plugins/aun/menu.ts` | 注入 thread port、路由 topic/cli，扩展去重和错误映射、菜单发现 |
| `src-ts/plugins/aun/index.ts` | 生命周期装配、旧绑定只读回填、接收登记/事件、回复元数据、动态 thread CLI 及管理鉴权 |
| `src-ts/plugins/aun/messages.ts` | 保留经校验的话题首条元数据，控制事件与普通文本分流 |
| `src-ts/plugins/aun/README.md` | 实际支持的命令、App 兼容范围、逻辑删除语义与不支持项 |
| `tests-ts/aun-thread-{commands,store,menu,history}.test.ts` | 分阶段新增功能回归；history 随第二阶段增加 |
| `tests-ts/aun-{messages,menu,receive-queue,plugin}.test.ts` | 扩展已有调用链和原功能回归 |

命令形态建议为 `mab aun thread <子命令> … --self <aid>`，外层 `--json` 沿用动态 CLI 的 `{ok,message,data}` 封装。Android 的 `--format json` 是受限远端 argv 合同，两者不能直接混用输出层。若增加聊天 `/thread` 或字面文本 `ec thread …`，应在 AUN 插件内按已认证信封解析并明确返回结果；这不等于在桌面 Agent 的 shell 安装了 `ec`。

## 11. 实施顺序与验收

### 第一阶段：手机可见的基础闭环

1. 先补 App 真实参数形态的正常回归：topic options/query、rename/status/delete、cli summary log，以及未知视图拒绝。
2. 建立插件自有元数据、摘要版本存储和只读绑定适配；测试旧绑定回填、重启及删除墓碑保留。
3. 接入首条消息登记、明确改名事件和实时排队状态；确认主话题、两个独立话题及审批路由互不干扰。
4. 接入 Menu 的鉴权和幂等；确认所有控制请求不会调用模型，读取不会创建会话。
5. 已实现的基础菜单通过真实 Android 验收后再宣告可用；摘要历史为空应展示空态，不能报伪数据。

### 第二阶段：命令与历史补齐

增加本机动态 `mab aun thread`、通信历史、summary set/clear、分类、主动建目录、索引健康和可恢复重建。聊天文本入口按需求增加。原生分叉、轮换、群协作待边界和接口补齐后单列实施。

### 测试要求

| 范围 | 最小验证 |
| --- | --- |
| 协议与显示 | 按当前 Android DTO 校验目录、详情和摘要 stdout；区分 label/topicLabel，归档过滤、空摘要、名称版本一致 |
| 身份隔离 | 两个接收 AID、两个 Peer、多个 thread 的正常隔离；Owner/关联变更后的旧请求失效；使用正常合成数据，不生成攻击性载荷 |
| 路由 | 主话题普通消息省略 thread、两个话题独立续聊、附件回复保留 thread、改名事件不触发任务、审批路由保持可用 |
| 一致性 | 同请求重放、重复入站、跨重启恢复、标题旧版本不覆盖、忙时删除拒绝、墓碑不会被回填复活 |
| 历史与摘要 | 历史来源和保留边界明确、时间分页和去重、CAS、clear 后历史仍在、未读增量不越过摘要游标 |
| 回归 | 现有 Menu、聊天准入、Ability、FS、Owner 和接收队列专项测试 |

本次文档只做源码核对、文档链接检查和 `git diff --check`，不运行不受本次变更影响的构建、测试、SSH 部署或发布流程。

实现后按项目规则执行：专项测试及相关测试、`git diff --check` → 提交对应代码 → 将该提交部署到 `molian@192.168.31.246` → 完成 AUN 请求响应与 Android 实际界面闭环。远端必须显式使用 `~/.ssh/id_ed25519_19216831_246_restore_20261023` 和 `IdentitiesOnly=yes`；连接先仅执行 `hostname`。

真机验收至少包括：新话题首条消息后可发现、切换后独立续聊、已有绑定回填、改名多端刷新、四种状态及归档恢复、删除后重启不复活、忙时删除被拒绝、未支持 fork 的明确反馈，以及普通聊天/Ability/FS 的正常回归。第一阶段验收摘要读取与空态，第二阶段补充至少一个经正式写入口保存的真实版本及清空后的历史。SDK 脚本验证记录与 Android UI 观察记录分别留证，不能互相替代。

需要 npm 发布时，另行执行完整 `npm test`、`npm run build:packages`、包预检、隔离安装、版本高水位检查、registry 完整性复核、真机验证及正式源码标签流程；必要验证不通过则不发布。
