# 两个 AID 使用同一目录的话题隔离核验

日期：2026-12-04，北京时间。用户重点确认 `.239` 的 `abcode.agentid.cn` 与 `codex-tunnel239.agentid.cn` 都使用 `/home/lihui/dev-lih/agent_bridge` 时，是否会错误共享话题。本轮只读检查运行数据和实现，使用临时数据验证隔离；未更改真实绑定、迁移会话、重载后台或发送验收消息。

## 结论

本工程当前 AUN 话题按 Provider AID、Peer AID、话题 ID 隔离；工作目录用于展示，不用于决定话题归属。已安装的 AUN 包也通过同目录专项断言。现存 abcode 与 Bridge 话题记录中没有找到重叠的原生线程 ID，尚未复现用户描述的客户端错位，不能将本次排查表述为已修复客户端问题。

`abcode` 确实更早登记，但当前原生线程不在它的现存会话记录中。当前线程最初由 Codex CLI/TUI 创建，后来由旧版插件投影到 `codex-tunnel239`。当前过滤通过不等于历史收录就有正确的初始归属；已有历史投影仍会保留。

## 身份与当前线程

| 项目 | 证据 |
| --- | --- |
| abcode 登记 | `~/.evolcore/agents/abcode.agentid.cn/create-status.json` 的 `registering_aid` 完成于北京时间 2026-10-14 20:40:06.158；项目默认目录为上述目录，原生 Agent 为 Codex |
| codex-tunnel239 绑定 | `codex-state/aun/config.json` 记录绑定时间 `2026-11-23T08:58:53.149Z`，即北京时间 11 月 23 日 16:58:53；该字段不是注册时间 |
| 当前原生线程 | `01a11449-2dab-79a1-90bf-b68ebac12a08`；原始会话头记录 `originator=codex-tui`、`source=vscode`，创建于北京时间 10 月 7 日 10:55:02.577，早于上述登记及绑定。`source` 标记不能单独证明由 VSCode 界面创建 |
| Bridge 精确绑定 | `codex-state/codex-tunnel/bindings.json` 的绑定键为 `["native-topic","codex-tunnel239.agentid.cn","lihui7.agentid.cn","01a11449-2dab-79a1-90bf-b68ebac12a08"]` |
| 当前 AUN 话题 | `codex-state/aun/threads.json` 中 `self=codex-tunnel239.agentid.cn`、`peer=lihui7.agentid.cn`、`threadId=thread-1795431717974-f263-42f2`，原生线程为上述 ID |
| abcode 当前主话题 | `selfAID=abcode.agentid.cn`、`threadId=main:abcode.agentid.cn:lihui7.agentid.cn`，原生线程为 `01a23b11-fcbf-7f82-b37c-7904d47ebc6e`，目录相同 |

只解析 abcode 会话及回收区文件的元数据字段 `agentSessionId`，得到 64 个唯一原生线程；与 Bridge 的 88 条话题记录中的原生线程比较，交集为 0，当前线程也不在 abcode 元数据中。没有用工具输出正文中出现的线程 ID 充当会话归属证据。统计为本轮读取时的快照。

当前话题中 12 月 4 日询问巡检的入站消息 `1796357783549-006e-d772`，原始收件人为 `codex-tunnel239.agentid.cn`。该线程的本地输出由原有持续同步机制返回这一绑定话题，不能单凭输出出现在 tunnel 下认定串线。

## 为何命令行已有会话会进入 Tunnel

本轮继续查历史代码，确认 11 月 23 日多会话功能接入时，插件从共享控制 socket 读取全部已加载原生线程，AUN `projectNative` 会为尚无本 AID 记录的原生线程直接创建话题投影。因此，即使原生线程由命令行独立创建，也可能被后来接入的 `codex-tunnel239` 收进话题菜单；该行为不要求 Tunnel 先创建原生线程，也不按 AID 登记先后分配归属。

当前记录明确为 `nativeProjection=true`，没有 `nativeTask` 新建映射，与上述历史投影路径吻合。abcode 的 EvolCore 会话索引与 Bridge 索引独立；当前未找到该原生线程先绑定 abcode、再从 abcode 转移到 Tunnel 的记录。同目录不能证明它曾属于 abcode。

11 月 25 日提交 `b94be5a20bc1fa3435bd58cb1e8e725923710035` 增加了“未绑定 Codex 全局线程不自动导入”的限制，并隐藏没有消息的旧空投影；有实际消息的旧投影保留。因此，本会话今天仍出现在 Tunnel 下，可以由旧投影及其后续使用解释，不能把当前绑定反推成原生会话的创建来源。此次没有迁移或删除这条正在使用的历史绑定。

## 过滤调用链

- `src-ts/plugins/aun/thread-service.ts`：记录键为 `[self, peer, threadId]`；列表按 `self`、`peer` 过滤，查询同时检查身份和原生绑定范围。投影全局原生目录时，只更新当前 AID、Peer 已有绑定；未绑定的 Codex 全局线程不自动导入。
- `src-ts/plugins/codex-tunnel/index.ts`：执行指定话题使用包含 `providerAid`、`callerAid` 和精确原生线程 ID 的绑定键。原生线程 ID 决定执行目标，不按相同目录挑选另一个线程。
- Codex 底层 `agent/task/recent` 返回共享控制 socket 的全局目录，本身不是 AID 专属目录；AUN 话题层才执行上述过滤。这两层不能混为一谈。
- AUN 持续同步使用话题的 `self`、`peer` 和精确原生线程 ID。工作目录不是同步目标键。

ACP-APP 按用户要求先执行 `git pull --ff-only`，从 `74880cb4f` 更新到 `0887ac78d86a2a4c56bdd2455d0c45108724be92`，仅查看代码：

- `ConversationKey` 的相等性、哈希及存储键包含 Owner、范围、Peer 和话题 ID。
- `topic_menu_service.dart` 的列表缓存、详情缓存和落库均包含身份及目标 Peer。
- `p2p_topic_store.dart` 按 Owner → Peer → 话题存储。
- `contact_topic_group.dart` 的联系人分组使用 `item.key.parentId`，即 Peer AID；未见按工作目录将两个 AID 合为同一联系人。
- 控制回包还核对请求及发送身份，话题打开入口校验目标 Peer。

以上是最新参考源码的行为，不代表用户正在使用的已安装客户端及其缓存已完成现场验收。没有修改 ACP-APP 或 EvolCore。

## .239 已安装包与验证

本轮从实际运行后台 `127.0.0.1:26107` 查询，健康为 `ok`，以下两插件均为 `ready`：

| 插件 | 实际运行版本 | 加载目录 |
| --- | --- | --- |
| AUN | `1.0.85-test.20261203.4` | `~/.local/share/agent-bridge/codex-state/npm/agent-bridge-aun/node_modules/agent-bridge-aun` |
| Codex Tunnel | `1.0.9-test.20261201.2` | `~/.local/share/agent-bridge/codex-state/npm/agent-bridge-codex-tunnel/node_modules/agent-bridge-codex-tunnel` |

已核对实际加载目录中的编译文件包含身份过滤及精确绑定键：AUN `thread-service.js` 的 SHA256 为 `44c5c433b425549af6344d642d1ee85818ca8ddc34ab56516713f3b9756f8ba1`；Codex Tunnel `index.js` 为 `89fab87d9cf481c3f67bc1eccd3f52248cfd24b4bade20f592a70363249a6dad`。这些是单文件哈希，不是 npm 整包完整性。

验证结果：

1. 现有专项 `Codex 新建话题同步工作目录`、`Codex 全局线程按 AID`：2 项通过，0 失败。
2. 临时断言刻意让两个 Provider AID 使用相同 Owner、目录、话题名称和 AUN 话题 ID，分别绑定不同原生线程；底层同时返回这两个线程及一个同目录的无归属线程。列表和详情各自只返回本 AID 的线程，无归属线程未导入。
3. 上述断言分别加载工程编译模块及 `.239` 已安装 AUN 包运行，均通过。只使用临时话题存储，发送接口设置为抛错，保证不对外发消息。
4. `git diff --check` 通过。本轮只有诊断文档变更，没有插件或运行配置变更，未发布 npm。

本机临时证据：`/tmp/aid-topic-scope-20261204/overlap.json`、`same-directory.cjs`、`same-directory-installed.cjs`。未取得用户客户端实际版本和缓存，也未重现其具体错位操作，因此不能排除旧版客户端或历史缓存造成显示问题。
