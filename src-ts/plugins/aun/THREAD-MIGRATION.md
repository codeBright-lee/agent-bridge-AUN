# AUN 插件话题管理迁移调研与实施方案

日期：2026-11-12。状态：私聊话题基础实现、本地回归及 `.246` 隔离真实 AUN/Claude 验证已通过，Android UI 与完整一致性尚未验收；外部两个仓库全程只读。以下协议调研保留为目标合同，实际进度及缺口以 [实施计划](../../../docs/superpowers/plans/2026-11-12-aun-thread-evolcore-parity.md) 的实施状态为准。

## 1. 结论与范围

本工程已经按 `threadId` 隔离 AUN 聊天会话，缺少的是话题元数据、管理操作和 Android 展示协议。建议在 AUN 插件内部增加统一的话题服务，再分别接入 Android Menu、本机 `mab aun thread` 和可选的聊天文本命令，复用现有通道会话路由。

Android 有两条必须同时兼容的链路：

1. 目录、详情、改名、状态与删除使用 `name=topic` 的 `menu.options/query/action`。
2. 摘要面板使用 `name=cli, action=exec`，携带 `thread summary log … --self … --format json` 的结构化 `argv`；响应是命令结果封装，内部 JSON 包含话题身份和摘要历史。

仅移植 `ec thread` 命令解析器，或仅增加 `/topic` 菜单，都不能完成 Android 话题展示闭环。

边界如下：

- `~/dev-lih/evolcore` 只读参考，不修改、不导入其源码，不依赖其 daemon、IPC、数据目录或 `ec` 可执行程序。
- `~/dev-lih/ACP-APP` 全程只读，不修改代码、文档、协议或 UI；实现后使用现有 Android 安装包进行联调。
- 本工程实现限制在 `src-ts/plugins/aun/` 和对应 AUN 回归测试；候选打包仅同步 AUN 自身版本清单。共享核心和其他插件不修改。
- 按阶段实现，以现有 App 协议及 EvolCore 在相同场景、权限和后端能力下的实际行为为最终验收标准。尚未完成的能力保留为差异项，不能以基础子集通过代替整体一致。
- 每轮代码或文档改动完成、验证后必须提交到 Git；只提交本轮相关文件，不遗留未提交文档。
- 已实现私聊元数据、Menu、CLI、摘要与通信历史；部署和 Android 真机证据单独记录，不以本地测试代替。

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
| `delete <ref>` | 对齐 ThreadService 的话题软删除、解绑与索引清理；忙时返回 `TOPIC_BUSY` | CLI 与 Menu 分别按参考入口验收；不能只隐藏 App 列表，见第 8 节 |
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
| `menu.action, name=topic, action=label` | `{target,label}`，兼容参考的 `lable` 字段 | `{action:"label",success:true,topic:{threadId,label,…}}` | 分类独立于标题，按参考入口保留参数与错误码 |
| `menu.action, name=topic, action=status` | `{target,topicStatus}` | `{action:"status",success:true,topic:{threadId,name,topicStatus,…}}` | App 校验返回 thread 和状态，不能只回 `{ok:true}` |
| `menu.action, name=topic, action=delete` | `{target}` | `{deleted:true}` | 对齐 Menu 的 `unbindSession` 软删除与可选 close 行为；运行中语义独立于 CLI 核对，不自行统一成 `CONFLICT` |
| `menu.action, name=cli, action=exec` | 仅白名单摘要 show/log `argv` | `{exitCode,stdout,stderr,durationMs}` | 见下方精确合同，禁止通用 shell 转发 |
| `menu.options, name=topic, mode=fork-turns` | 可选 `sourceThreadId` | 来源存在但无原生历史或后端不支持时返回 `[]`；来源不存在返回 `NOT_FOUND` | 对齐 EvolCore 的条件分支，不把空列表改成统一报错 |
| `menu.action, name=topic, action=fork` | 目标 ID、来源回合及消息锚点 | 按相同后端能力返回真实分叉结果或参考错误 | 完整能力需要原生分叉和持久历史，不能创建空会话后返回成功 |
| `menu.query, name=topic, view=fork-history/subtasks` | `target` 与视图参数 | 对齐对应参考分支；尚未实现时列入差异清单 | 无分叉来源时 fork-history 返回 `NOT_SUPPORTED`；不能将所有视图统一拒绝后宣称一致 |

标准目录项应至少包含 `value=threadId`、`label=标题`、`topicStatus`；可附带 `nameUpdatedAt`、`topicLabel`、`lastActive` 和真实 `agentSessionId`。`metadataOnly=true` 不遍历桌面历史计算 `turns/preview`，App 使用自身消息投影展示预览和未读。

当前 `menu.list` 的 catalog 分支会转交 `AgentMdMenu`，后者只返回 `aid.agentmd`。实现时应在 AUN 的 Menu 层聚合已验证的现有 catalog 与话题能力，保留名片条目；不能让新增 topic 目录覆盖或绕开名片处理器。旧式无 view 的菜单目录也只列出实际实现项。Android 当前基础话题入口没有依赖这个 catalog，不能要求 App 增加能力发现才能使用本工程的话题功能。

删除还需注意现有客户端降级行为：`TopicMenuService` 在网络类错误时允许仅清理本地，`NOT_FOUND` 也会清理本地。不能用 `TIMEOUT` 代替业务错误。只读复核确认 `ThreadService.deleteThread()` 会返回 `TOPIC_BUSY`，而 Menu delete 直接调用 `unbindSession()`，没有同一 busy 前置判断；两条入口必须分别建测试，不能凭设计偏好统一错误码。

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
5. 带删除墓碑的旧绑定不能因重启、回填或迟到消息重新出现在全量目录；删除后新的合法首条消息是否重新建立话题，须与 EvolCore 同形流程对照，不能额外引入 App 不会发送的恢复命令。运行失败时保留与真实消息相符的记录并展示状态，不能将登记成功等同于模型执行成功。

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
- 未知 view/action/args 按对应参考入口返回 `NOT_SUPPORTED/INVALID_ARGS/INVALID_ARGUMENT` 等准确错误，不统一改写。日志沿用现有 type、id、name、耗时和错误码，不记录 token 或摘要全文。
- 保持现有控制回复的加密、设备定向及 SDK 版本兼容；不能为目录查询失败降级成普通聊天任务。
- 当前 App 把 options 当完整快照；本工程负责完整目录和受限读取，不能要求 App 升级分页协议。达到明确容量边界时显式报错，不静默截断或用部分结果覆盖完整快照。

## 8. 本工程内待解决的兼容差异

| 能力 | 缺少的接口或语义 | 本阶段处理 |
| --- | --- | --- |
| 话题软删除与解绑 | `PluginContext` 未向 AUN 暴露通用解绑端口；EvolCore 实际为软删除，不要求销毁原生历史 | 在 AUN 内评估绑定代次与退役路由，隔离旧执行及回填；验证重新创建话题不会续到已退役上下文，不改核心绑定文件 |
| 话题 `/renew` | 核心没有可供 AUN 使用的话题绑定轮换端口；参考实现还包含上下文 capsule 语义 | 在 AUN 内评估代次切换与上下文续接；此项是相邻会话能力，不能因入口不在 ec thread 子命令中就声称已完成 |
| 原生历史分叉 | 共享控制请求只有 new/history/delete/status，没有 fork 和精确消息锚点端口 | 按真实后端能力对照：无能力分支准确返回空目录/不支持；参考支持的后端仍需实现真实分叉，未完成时标为差异 |
| 取消桌面话题任务 | 个人助理有专用取消链路，没有面向全部桌面插件的统一停止端口 | 复用已有 `ChannelMessage.signal` 并核对各后端取消效果；任务输出和绑定提交必须有代次保护；不能把屏蔽回复等同于确认原生进程停止 |
| 跨话题委托与复查 | EvolCore 的 ECK、inbox、Trigger 注入属于外部运行时 | 单独设计，不并入目录兼容承诺 |
| AUN 群话题 | 当前菜单仅接受 Owner 的直接加密私信，普通归一消息也未建立群来源模型 | 在本工程内核对并接入群身份、成员权限与发送协议；接入前保持差异未完成 |

最终目标是现有 Android App 中的表现及对应命令行为与 EvolCore 一致。以上缺口应继续在本工程 AUN 插件允许范围内寻找实现，不转交 App 或 EvolCore 修改；无法复现的路径在差异矩阵中保持未完成，不能宣告全量一致。范围仍遵守本工程 AGENTS.md，不擅自改共享核心或其它插件。

## 9. Android 只读联调约束

Android App 全程不能修改。本工程须消费现有请求、返回现有 DTO 和事件，以现有安装包完成联调。验收使用当前真实 AID、名片类型和 Owner，不把桌面插件伪装成 Claude/Codex。

相应兼容责任全部由本工程承担：

1. App 的既有入口不等同于后端能力；在相同后端能力下，准确复现 EvolCore 的成功、空态和错误分支，不依赖 App 新增开关或隐藏入口。
2. 删除按 EvolCore 实际软删除、解绑及后续消息行为实现，继续返回现有 `deleted` 合同；不要求 App 新增“物理删除”字段或修改提示。
3. App 将 options 视为完整快照，本工程应提供完整结果并处理自身目录读取上限，不引入 App 无法消费的分页协议。
4. 摘要继续兼容 `cli.exec` 的现有受限 argv 和输出封装，不要求 App 改成新的 summary Menu。
5. 群话题通过现有群协议核对和联调；接入前保留明确差异，不能要求 Android 调整群传输来适配本工程。

App 参考测试：`evol/test/services/{topic_menu_service,remote_cli_exec_service}_test.dart`、`evol/test/widgets/p2p_topic_summary_status_test.dart`、`evol/test/pages/topic_management_test.dart`、`evol_aun_flutter/test/topic_metadata_test.dart`。这些只读用于提取正常请求和校验规则，回归测试新增在本工程；本次未运行或修改 App 测试。

## 10. 文件级实施清单

以下为设计时的文件拆分；当前实现将历史、CLI 与回填语义集中到 `thread-service.ts`，将解析/持久化/运行代次/Menu 独立为对应模块，测试集中到 `aun-thread-service.test.ts` 和 `aun-thread-contract.test.ts`。未完成的后端和群能力仍为建议项。

| 文件 | 改动 |
| --- | --- |
| `src-ts/plugins/aun/thread-types.ts` | 协议话题、目录、摘要版本、主话题引用和错误类型 |
| `src-ts/plugins/aun/thread-commands.ts` | 受限 argv 解析、引用解析、状态/参数校验；区分本机与远端命令集合 |
| `src-ts/plugins/aun/thread-store.ts` | 版本化存储、作用域锁、原子提交、墓碑、恢复和摘要 CAS |
| `src-ts/plugins/aun/thread-service.ts` | 列表、回填、登记、改名、状态、软删除、摘要；与宿主绑定只读对接 |
| `src-ts/plugins/aun/thread-runtime.ts` | 本工程内评估并实现协议话题与宿主来源的代次映射、执行取消、退役隔离及能力探测 |
| `src-ts/plugins/aun/thread-menu.ts` | Android topic DTO 和受限摘要 CLI 的命令结果封装 |
| `src-ts/plugins/aun/thread-history.ts` | 第二阶段增加通信历史、分页、覆盖范围 |
| `src-ts/plugins/aun/menu.ts` | 注入 thread port、路由 topic/cli，扩展去重和错误映射、菜单发现 |
| `src-ts/plugins/aun/index.ts` | 生命周期装配、旧绑定只读回填、接收登记/事件、回复元数据、动态 thread CLI 及管理鉴权 |
| `src-ts/plugins/aun/messages.ts` | 保留经校验的话题首条元数据，控制事件与普通文本分流 |
| `src-ts/plugins/aun/README.md` | 实际支持的命令、App 兼容范围、逻辑删除语义与不支持项 |
| `tests-ts/aun-thread-{commands,store,menu,history}.test.ts` | 分阶段新增功能回归；history 随第二阶段增加 |
| `tests-ts/aun-{messages,menu,receive-queue,plugin}.test.ts` | 扩展已有调用链和原功能回归 |

命令形态建议为 `aba aun thread <子命令> … --self <aid>`，外层 `--json` 沿用动态 CLI 的 `{ok,message,data}` 封装。Android 的 `--format json` 是受限远端 argv 合同，两者不能直接混用输出层。若增加聊天 `/thread` 或字面文本 `ec thread …`，应在 AUN 插件内按已认证信封解析并明确返回结果；这不等于在桌面 Agent 的 shell 安装了 `ec`。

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
| 一致性 | 同请求重放、重复入站、跨重启恢复、标题旧版本不覆盖、CLI/Menu 各自忙时删除行为、墓碑不会被旧快照回填复活 |
| 历史与摘要 | 历史来源和保留边界明确、时间分页和去重、CAS、clear 后历史仍在、未读增量不越过摘要游标 |
| 回归 | 现有 Menu、聊天准入、Ability、FS、Owner 和接收队列专项测试 |

本次文档只做源码核对、文档链接检查和 `git diff --check`，不运行不受本次变更影响的构建、测试、SSH 部署或发布流程。

实现后按项目规则执行：专项测试及相关测试、`git diff --check` → 提交对应代码 → 将该提交部署到 `molian@192.168.31.246` → 完成 AUN 请求响应与 Android 实际界面闭环。远端必须显式使用 `~/.ssh/id_ed25519_19216831_246_restore_20261023` 和 `IdentitiesOnly=yes`；连接先仅执行 `hostname`。

真机验收至少包括：新话题首条消息后可发现、切换后独立续聊、已有绑定回填、改名多端刷新、四种状态及归档恢复、软删除后的刷新/重启/新消息行为、CLI 与 Menu 各自的忙时删除结果、同能力下 fork 的成功或空态/错误，以及普通聊天/Ability/FS 的正常回归。第一阶段验收摘要读取与空态，第二阶段补充至少一个经正式写入口保存的真实版本及清空后的历史。SDK 脚本验证记录与 Android UI 观察记录分别留证，不能互相替代。

需要 npm 发布时，另行执行完整 `npm test`、`npm run build:packages`、包预检、隔离安装、版本高水位检查、registry 完整性复核、真机验证及正式源码标签流程；必要验证不通过则不发布。
