# cc-tunnel：Claude Code 电脑会话通道设计

日期：2026-11-19（北京时间）
状态：研究与设计基线。只读适配器、AUN 只读话题及持久增量镜像已在功能分支实现并分阶段提交；完整包回归与 `.246` 真机闭环仍待完成，未部署或发布。实施进度见[计划](../plans/2026-11-19-cc-tunnel-session-channel.md)。

## 1. 目标与结论

让 ACP-APP 的 Android 端通过现有 AUN 聊天与话题入口，与电脑上由用户自行打开的 Claude Code 交互会话双向通信：AUN 来信进入该 Claude 进程，由 Claude 在原进程生成回复，再由 AUN 通道回传到同一话题；同时可查看明确授权的会话历史。

插件暂名 `cc-tunnel`，中文显示名为“Claude Code 通道”；npm 包建议名为 `agent-bridge-cc-tunnel`，正式发布前核对可用性。这里采用 `tunnel`（通道）的拼写，对应需求中 `cc-tonul` 的命名方向，不把暂定名称当作已发布包。

推荐方案是：**新插件读取原生会话并通过 Claude Code 当前运行时登记的本机 IPC 投递，现有 AUN 插件负责身份、话题映射与加密回传；历史读取使用 Claude Agent SDK，回复通过重新读取同一会话的已落盘转录关联。** 不启动第二个 Claude 推理进程，也不通过另一个模型 API 代答。

完成标准是“手机来信在原 Claude 交互进程中可见，AUN 收到的答复确实来自该进程”，不能只完成 AID 在线、目录展示、只读历史查询或手机新建一条 CLI 会话。

当前投递协议来自只读参考实现使用的 Claude Code 私有 IPC，属于未公开、可能随版本变化的实现细节。首期必须仅向配置白名单项目中的、明确识别为 `cli` 交互入口且进程实例仍存活的会话投递；无唯一目标时拒绝，不得猜测。每次投递重新核验 PID/进程创建时间、socket、会话 ID 和短期令牌；令牌不得进入日志、持久账本或 AUN。消息投递成功不等于 Claude 已回答，只有转录中出现本次唯一关联标记对应的用户输入及其后续助理文字才算完成。超时、分支变化或不完整转录均返回明确失败，不以其它模型补答。

## 2. 研究依据与验证范围

### 2.1 代码基线

| 对象 | 本次检查结果 | 用途 |
| --- | --- | --- |
| Agent Bridge | `main`，研究起点 `028767e17ef33059b55c24ac3a778cfbd326713e` | 插件、会话、AUN Menu 和发送链路 |
| EvolCore | `9334371801effd33828f3a5f66e804b3b9d6b609` | 只读参考 `cc-aun-bridge` 与 Claude 会话适配器 |
| ACP-APP | `fd38bd7d252ce4dddaf292c144535976bc6edacd` | 只读参考 `evol/` 下 Android 共用 Flutter 协议与展示代码 |
| 本机 Claude Code | `claude --version` 返回 `2.1.318` | 核对当前命令行为 |
| 参考工程已安装 Claude Agent SDK | `0.3.300`，包内 `claudeCodeVersion=2.1.300` | 核对公开类型并运行只读会话 API |
| Agent Bridge 的 AUN SDK | `@agentunion/fastaun=0.5.31` | 现有发送与身份能力基线 |
| 参考技能的 AUN SDK | `@agentunion/fastaun=0.5.38` | 说明两套 SDK 不能未经验证直接互换 |
| Codex CLI 与官方源码 | 本机 `codex-cli 0.169.0`；GitHub `openai/codex` 的 `rust-v0.169.0` 源码归档解压到 `~/github-src/codex`（归档不含 `.git` 元数据） | 核对 rollout 持久化、SQLite 历史索引和 app-server 线程协议；没有读取本机 Codex 会话正文 |

Git 提交用于定位研究基线；工作区实际文件可能含未提交修改。本轮不回退或提交已有的其他工作区改动。

### 2.2 已执行的最小探测

在当前 `$TMPDIR/cc-tunnel-research/` 创建独立合成项目和独立 `CLAUDE_CONFIG_DIR`，生成一问一答 JSONL，调用参考工程已安装 SDK 的公开 API。以下 **5 项断言通过**：

1. `listSessions({ dir, includeWorktrees: false, includeProgrammatic: false })` 找到合成会话。
2. `getSessionMessages(sessionId, { dir })` 返回 `user`、`assistant` 两种角色。
3. 返回消息 UUID 与合成源记录一致。
4. `limit=1, offset=1` 返回第二条消息。
5. 查询不存在的会话 UUID 返回空数组。

探测未读取真实用户聊天、未启动推理、未连接 AUN、未注入终端；也没有验证分支重建、压缩、文件截断或真实 App 显示。结果不能扩大为“插件已可用”或“Android 真机已通过”。临时探测结果为 `$TMPDIR/cc-tunnel-research/sdk-probe-result.json`，不作为永久附件依赖。

本次尝试读取 Claude 官方在线文档返回 HTTP 403，因此关于接口的结论以本机 CLI 帮助、已安装 SDK 类型和实际只读探测为依据。不同版本的兼容性仍需后续验收。

### 2.3 `.239` Linux 平台验证

2026-11-19 在本机 `192.168.31.239`（Ubuntu Linux x86_64，内核 `6.8.0-149-generic`，Node `v22.22.2`，Claude Code `2.1.318`）用独立 HOME、`CLAUDE_CONFIG_DIR` 和合成会话，对 SDK 与只读参考 `cc-aun-bridge` 做了 6 项 Linux 验证，全部通过。逐项结果和不能据此声称的范围见[Linux .239 验证说明](../../verification/2026-11-19-cc-tunnel-linux-239.md)。

结论：历史读取、AUN 消息所用的 Node.js 文件接口，以及参考实现的 AF_UNIX 投递分支不局限于 Windows，Linux `.239` 已通过合成数据验证。该结论证明平台机制可运行，不代表尚未实现的 `cc-tunnel` 插件、真实终端收件、AUN 网络或 Android 展示已经完成闭环。

## 3. Claude 会话机制

### 3.1 必须分开的三种标识

| 标识 | 意义 | 使用规则 |
| --- | --- | --- |
| 原生 `sessionId` | Claude 持久会话 UUID | 定位原生历史；不等于某个进程 |
| `pid`、进程创建时间、socket | 当前运行实例 | 同一历史会话恢复后可能对应新进程；注入前重新确认 |
| AUN `threadId` | 手机端当前关系中的话题 | 服务端分配稳定 `thread-*` 映射，不能直接塞入原生 UUID |

Bridge 自身还有逻辑 `sessionId`。它与以上三类标识分别保存，不能把任一字段混用为另一类续聊入口。

### 3.2 历史与运行登记是两套数据

- 历史一般位于 Claude 配置根下的 `projects/<项目编码>/<sessionId>.jsonl`。默认配置根通常是 `~/.claude`；实现须支持显式配置根及 `CLAUDE_CONFIG_DIR`，不把默认目录写死为唯一位置。
- JSONL 包含用户、助理、工具和系统等记录。读取对话须处理 `uuid`、`parentUuid`、分支及压缩，不能把每一行依次渲染为当前会话。
- SDK `getSessionMessages` 的接口说明明确按 `parentUuid` 重建对话链。其结果的 `message` 类型是 `unknown`，适配器仍须验证内容块；返回类型没有承诺顶层时间戳，不能假设必有 `timestamp`。
- `~/.claude/sessions/` 是参考技能使用的运行登记目录，其中的 `messagingSocketPath`、`procStart` 和令牌文件属于私有兼容接口。它用于发现和投递，不是历史正文来源。
- 历史存在不证明进程存活；进程存活也不证明有可读历史。例如禁止持久化或历史尚未落盘时，不能承诺可回放。

目录查找优先交给 SDK。项目目录必须使用核验后的真实路径，显式 `includeWorktrees: false`，首期排除后台程序会话；SDK 的 `includeProgrammatic` 默认是 `true`，不能依赖默认值实现“仅用户终端会话”。未知来源标记为未知，不能自动认定为用户终端。

`listSessions` 与 `getSessionMessages` 读取的是主机本地 Claude 配置和项目记录，概念上与操作系统无关；Linux `.239` 的合成 JSONL 枚举和正文读取已通过。项目需在目标 Linux 主机安装并固定兼容的 Claude Agent SDK 版本，不能从开发机跨目录引用依赖。自定义 `CLAUDE_CONFIG_DIR` 的读历史与 `~/.claude/sessions` 下找活动终端是两件不同的事，须分别配置和验证。

### 3.3 恢复历史不等于连接现有终端

本机 CLI 帮助说明：

- `--resume <id>` 恢复指定历史；`--continue` 选择当前目录最近会话。
- `--fork-session` 恢复时创建新 ID。
- `--output-format stream-json`、`--input-format stream-json` 和 `--include-partial-messages` 用于 `--print` 进程。
- `--bg`、`attach`、`logs` 面向 Claude 自身后台会话机制；`--remote-control` 也有自己的产品链路，均不能直接当作 AUN 接口。

启动新的 `claude -p --resume` 会创建另一个执行进程，不能据此声称手机输入已进入原终端，也不能让两个进程同时写同一历史作为默认方案。`stream-json` 可服务于 Bridge 自行启动并持有的 CLI，不会自动订阅用户已经打开的任意终端。

### 3.4 读取与实时性的选择

历史和回复读取采用 `listSessions` 与 `getSessionMessages` 生成一致的文字快照；进程发现读取 Claude Code 当前的本机运行登记。向当前会话投递属于私有 IPC 兼容层，按版本做真机验收。投递后用受限轮询重读转录并查找本次关联标记后的助理回复，不把 socket 写成功当作任务成功。

首期“实时”定义为**本次 AUN 请求在原 Claude 进程中完成，并在该进程转录落盘后将完整可见回复回传**，不承诺逐 token 显示。轮询仅观察转录，不阻塞 Claude 自身主回合；AUN 请求等待设有上限并支持取消。

当前 SDK 类型还出现了 `MessageDisplay` 增量 Hook，但本轮没有验证其在目标 CLI 的行为，不能作为首期必需条件。后续只有完成版本、结束信号、去重和真机显示验证，才启用流式优化。

### 3.5 Linux `.239` 结果

`.239` 已使用独立配置根验证 SDK 目录与正文读取，并以隔离 AF_UNIX 服务端对真实参考 `deliver.ts` 执行本地投递；认证帧、消息帧、来源字段及外部消息包装均与预期一致。参考技能的 Unix 分支在 Linux 可执行，因此“从手机把文字写进本机 Claude 进程”的底层传输并非 Windows 专属。

此项测试中的 socket 接收端是合成服务，不是 Claude Code 进程；测试只证明参考 sender 成功写出协议帧，未证明 Claude Code 接受该私有协议或已处理文字。Android 也没有连接，因此不能将结果描述为完整端到端等效。

参考技能的 `sessionsDir()` 固定返回当前用户的 `~/.claude/sessions`。即使历史读取使用了自定义 `CLAUDE_CONFIG_DIR`，它也不会自动从自定义配置根发现运行会话；若首期要支持这个组合，需让配置根显式贯穿历史和运行登记适配，并用对应真实 Claude 实例验证。

### 3.6 Codex 会话对照（官方源码 `rust-v0.169.0`）

Codex 也把本地会话保存为可恢复的持久线程，但它的实现和 Claude Agent SDK 不同：默认配置根为 `~/.codex`，可用 `CODEX_HOME` 覆盖；rollout 正文位于 `sessions/YYYY/MM/DD/rollout-<时间>-<threadId>.jsonl`，归档另有 `archived_sessions/`。SQLite 保存线程索引与分页历史投影，源码中的数据库名包括 `state_5.sqlite` 和 `thread_history_1.sqlite`；rollout 仍是读取历史的来源，SQLite 文件布局属于实现细节，不应由插件直接写入。

Codex 的标识也要拆开：`thread.id` 是线程 UUIDv7，`session_id` 是同一会话树中多个线程共用的 ID，分叉线程另有 `forked_from_id`。跨端话题应稳定映射原生 `thread.id`，不使用 rollout 路径、SQLite 行号或会话树 `session_id` 代替具体线程 ID。

官方 app-server v2 协议提供更合适的只读候选接口：`thread/list` 枚举并分页本地持久线程，`thread/read` 可返回线程元数据；请求 `includeTurns=true` 时读取回放记录，分页历史优先使用 `thread/turns/list` 与 `thread/items/list`。`thread/loaded/list` 只表示当前 app-server 进程已加载的线程，不等于全部本地历史。源码同时支持 stdio、Unix socket 与 WebSocket 传输，因此未来的 Codex 适配可优先研究 app-server JSON-RPC，而不是自行解析内部数据库。

`thread/resume` 会把持久线程加载/恢复到发起请求的 app-server 运行时；协议只保证当目标线程已在该 server 中运行时重新加入它。另起一个 app-server 后调用 resume，不能据此认定接入了用户原终端的内存运行实例。只读桥接应先评估能否连接 Codex App 正在使用的 app-server；若只能启动独立 server，应把它视为“读取已落盘历史、可能建立另一运行实例”，并单独验证增量时效和写入行为。不要为了读取而调用 `thread/resume` 或启动新的 `codex --resume`。

因此，Codex 与 Claude 都有本机会话持久化，也都能恢复逻辑会话；Codex 的开源 app-server 提供正式的线程枚举/读取协议，Claude 此处采用公开 Agent SDK 读取历史并另行适配私有运行登记/投递。两者的历史读取不自动等于连接现有终端，也都不能仅凭本地保存文件承诺实时镜像。Codex 本轮仅做源码检查，未用合成 Codex rollout 验证协议调用，也未在 `.239` 做 Codex 真机测试。

## 4. 现有实现：可复用部分与缺口

### 4.1 `cc-aun-bridge` 技能

位置：只读参考 `~/dev-lih/evolcore/cc-aun-bridge/`。

它由常驻 bridge、每个 Claude 会话各自的 MCP server、AUN 绑定与本地 IPC 组成。MCP 提供 `whoami`、`send`、`pending`、`status`。AUN 入站只接收指定 Owner 的消息，发现活会话后向其私有 socket 投递。

可参考的机制：单一 AID 连接所有权、身份绑定、IPC 与 MCP 分工、Unix socket/Windows 命名管道适配、私有接口隔离。新插件使用 Agent Bridge 自身的 AUN 生命周期与绑定实现，不迁移参考技能的独立 daemon 或 keystore。

当前缺口和实现限制：

- 没有完整历史读取与自动电脑输出同步；MCP `send` 依赖模型调用，不能覆盖普通终端交互。
- 路由以粘性 PID 为主，首次选择排序后的最后一个会话，缺少手机话题到原生 UUID 的明确绑定；排序字段是启动时间，不宜表述为可靠的最近活动时间。
- `pending` 是内存队列且最多 500 条，不能承担重启恢复或可靠同步账本。
- Windows 存活检查比对创建时间；Unix 实现主要是 `kill(pid, 0)`，不能把注释中“防 PID 复用”的说明当作所有平台都已实现。
- socket 写入完成只是本地写入状态，当前实现没有证明原会话已处理、更没有证明 Claude 已完成回答。

### 4.2 Agent Bridge 的 `claude-cli`

现有 `src-ts/plugins/claude-cli/index.ts` 复用 `LocalCliAgent`，执行 `claude --print`，保存逻辑 ID 到自身原生 ID 的映射，并按该映射 `--resume`。它适合“从 Bridge 发起 CLI 任务”，本轮不把它改造成接管已有终端的实现。

现有 `SessionHistoryProvider` 可以表达分页文字历史；现有 `agent/task/recent`、`agent/task/read` 可以复用其契约。AUN 的原生话题投影目前同时要求 `recent`、`switch`、`run`，因此纯读取插件还不能直接进入目录投影，须在 AUN 插件内补上读取场景。

### 4.3 ACP-APP 的实际边界

只读检查 `evol/lib/services/topic_menu_service.dart` 可见，话题目录解析 `value`、`label`、`lastActive`、`agentSessionId`；详情解析原生 ID 和运行状态。这些字段可直接复用。

但是目录与详情不等于历史加载。现有 `view=fork-history` 是有来源锚点和摘要校验的**分叉历史**，不能把普通 Claude 会话伪装成分叉以借用显示组件。本工程 `thread-service.ts` 也尚未为普通原生话题提供历史正文视图。

因此首期通过 App 已支持的标准文字消息交付镜像正文。电脑端用户输入显示为带“电脑输入”标记的通道消息，Claude 正文显示为“Claude 回答”；AUN 发送身份始终是真实插件 AID，不伪造 Owner 发件人。原生时间存在时放入可见文字；App 的消息时间仍是实际 AUN 发送时间。

这能实现直接阅读和代码块展示，但不承诺完全复刻终端界面、原始左右气泡、工具交互界面或原始时间排序。Android 实际渲染仍须真机验证。

## 5. 插件形态与职责

### 5.1 “通道”的产品名称与注册类型

`cc-tunnel` 表达连接原终端的产品含义。当前宿主只允许 AUN 绑定 `type=agent` 的插件，`listPluginAbilities`/`callPluginAbility` 也围绕已绑定 Agent 工作。因此首期建议注册为 `type=agent`、使用现有 `chat` 入口接收状态查询和后续消息，实际内部不再运行模型。

`handle()` 在只读阶段对普通任务明确回复“当前为查看模式，尚未开启向电脑会话发送”，不启动 `claude -p`，也不把状态回复误当作会话正文。不能为了让目录出现而声明没有实现的 `switch`、`run`。

如果要求它必须出现在后台“通道”分类且注册为 `type=channel`，需要另行设计与当前 AUN 绑定机制的关系；那会扩大宿主改动，本稿不假设现有端口已经支持。

### 5.2 数据流

```mermaid
flowchart LR
    C[用户的 Claude Code 终端] --> J[原生会话记录]
    J --> T[cc-tunnel 插件\n枚举、读取、变更快照]
    H[可选 Hooks\n登记与刷新通知] --> T
    T --> A[AUN 插件\n话题映射、发送账本、加密]
    A <--> G[AUN 网络]
    G <--> P[ACP-APP Android\n话题目录与文字消息]
    P -. 后续：发送到精确会话 .-> A
    A -. 后续：按版本验证的注入 .-> C
```

`cc-tunnel` 不持有 AUN SDK 连接、不创建第二套 AID、不复制参考技能的独立 daemon。AUN 插件沿用当前已验证的 Owner、绑定和加密发送链路；MCP 如后续需要，只做本地接口，不自行上线同一 AID。

### 5.3 模块规划

| 位置（拟新增或修改） | 职责 |
| --- | --- |
| `src-ts/plugins/cc-tunnel/index.ts` | 生命周期、健康状态、只读模式行为与能力声明 |
| `src-ts/plugins/cc-tunnel/session-reader.ts` | 固定版本 SDK、项目范围、会话快照与分页 |
| `src-ts/plugins/cc-tunnel/transcript.ts` | 文字块转换、版本变化、分支及完整性标记 |
| `src-ts/plugins/cc-tunnel/session-discovery.ts` | 运行登记发现、原生 UUID 与进程实例核验 |
| `src-ts/plugins/cc-tunnel/changes.ts` | 变更游标、快照修订与已落盘文字增量 |
| `src-ts/plugins/cc-tunnel/inject/` | 后续私有投递兼容层；按 CLI 版本和平台隔离 |
| `src-ts/plugins/aun/` 内会话镜像适配模块 | 读取模式投影、同步范围、任务调度、加密发送与重启恢复 |
| `packages/cc-tunnel/`、`plugins/cc-tunnel/` | npm 清单、配置 schema、中文说明和运行时清单 |
| `scripts/build-packages.mjs` | 仅登记新包及打包其实际运行依赖 |
| `tests-ts/cc-tunnel-*.test.ts`、AUN 对应测试 | 原生读取、镜像、生命周期与路由回归 |

这是本工程新插件开发，不是修改 EvolCore。与远端 App/协议有关的适配放在 AUN 插件及其回归测试内；不修改 ACP-APP、EvolCore、共享 `ChannelSessions` 或现有 `claude-cli` 行为。

## 6. 会话读取与映射契约

### 6.1 复用与新增

- `agent/task/recent`：只读会话目录，复用现有结果结构；明确 `scope`、`complete`、`missingReasons`、`readAt`。
- `agent/task/read`：按服务端核验的原生 ID 读取文字历史，复用现有分页、角色及大小限制。
- `agent/session/changes`：已实现的本机读取契约；输入会话 ID、可选游标和条数上限，输出精确会话 ID、不透明游标、变更项、完整性与读取时间。变更项包含稳定源消息 UUID、内容块序号、角色、文字及可选时间。游标锚定已投影前缀的 SHA-256 指纹，允许追加；锚点消失或前缀变化时返回 `resetRequired`，不会自动从头重发。
- `sessionHistory`：为宿主已有只读工具提供同一数据源，避免再实现一套扫描。

首期不声明原生写入能力。AUN 只读话题投影允许具备 `recent`、`read` 的 `cc-tunnel` 建立只读映射；增量镜像额外检查 `agent/session/changes`。其他插件原有 `switch`、`run` 路径继续按现有条件工作。新增契约已有 JSON Schema、大小上限和专项回归。

SDK 是 ESM，当前工程为 CommonJS，实施时须验证动态导入和发布包的加载方式。SDK 的版本及依赖应在本工程包清单和锁文件中固定；不能运行时跨目录依赖 `~/dev-lih/evolcore/node_modules`。

### 6.2 关系与实例范围

映射键至少包含：`self AID`、认证 Owner/Peer、AUN 绑定代次、目标插件、主机与配置根标识、真实项目路径、原生 `sessionId`。

保存值包含服务端生成的 `threadId`、原生标题、用户自定义话题标题、只读状态、历史边界、同步游标与快照修订。`pid`、创建时间与 socket 是可更新的运行快照，不作为持久话题主键。

相同原生 UUID 在不同关系或不同主机中分别隔离；一个关系内同一会话只产生一个映射。项目编码不能充当项目身份。Owner 变更、解绑、目录范围变化和插件重载须使旧授权/调度代次失效。

### 6.3 文本投影规则

按 SDK 重建的当前会话链读取，遍历全部 `text` 内容块，不只取第一个。主线程的用户文字和助理文字进入镜像；`tool_result`、工具参数、思考内容、系统提示词和内部记录默认不发送。子代理记录不混入主会话。

SDK 只暴露未知 `message` 结构的地方先验证再转换；未知结构记录 `missingReasons`，不强行转为字符串。区分真实用户文字、已识别的脚手架提示与工具结果；无法可靠分类时报告不完整，不能用“过滤后为空”证明会话没有内容。

历史分页游标关联源会话及快照修订，不能仅保存数字行号或 SDK `offset`。增量游标锚定源消息及其可见前缀指纹。压缩、可见分支变化、文件替换或截断导致锚点失效时返回 `resetRequired`，AUN 停止同步；`/cc mirror reset` 由 Owner 明确确认后将游标移至当前末尾，并保持暂停。已经发送到手机的历史不能被读取端撤回。

## 7. 手机展示与增量同步

### 7.1 首次使用流程

1. 在本工程安装并配置 `cc-tunnel`，指定 Claude 配置根与可读取项目。通过现有 AUN 设置把一个专用 AID 绑定到它，不复用正在由其他程序持有连接的 AID。
2. 用户在本机对应的 AUN 话题执行 `/cc mirror on`。镜像默认关闭；首次开启同步最近 20 条可见源消息，更早内容按 `/cc history` 明确请求读取。
3. 手机进入该 AID 的话题菜单，目录列出允许范围内的电脑会话；目录查询本身不启动推理或注入，也不代表开启历史全量外发。
4. 镜像调度读取最近历史；后续电脑新增记录继续进入同一话题。历史较长时，历史命令仍可读取镜像初始边界之前的内容。
5. Owner 可发送 `/cc history 20` 请求历史页，或 `/cc status` 查看只读状态；`/cc mirror on|off|status|reset` 管理增量镜像。这些命令由 AUN 插件确定性解析，不经过模型解释。

App 当前没有专用的“订阅 Claude 原会话”按钮，本方案不依赖新增按钮。后续若增加按话题的订阅命令，也由 AUN 本地解析并复用现有话题路由。仅安装插件不会自动把整台电脑所有项目的历史发到手机。

### 7.2 标准文字消息

示例为同一话题中的两条通道消息：

```text
电脑输入 · 历史同步 · 2026-11-19 19:00:00
请解释这个函数的用途。

Claude 回答 · 历史同步 · 2026-11-19 19:00:03
这个函数负责……
```

使用现有 `type=text`、`text`、`thread_id` 和可选 `format=markdown`。代码块保留 Markdown；超长内容按内容块和字节上限分页或分片，注明片号。新增元数据只能用于本工程追踪，不能要求未修改的 App 自动理解新字段。

电脑输入仍是插件真实发出的消息，正文中的角色标记解释其来源。手机输入在后续写入阶段已经有本地发送记录时，用注入操作与源记录的关联去重，不能按文字相等去重，否则连续重复提问会丢失。

### 7.3 调度与恢复

- 仅对已授权范围、已开启镜像的会话调度；单一 AUN 身份连接负责发送，按话题顺序串行。
- 当前实现以 2 秒周期检查已落盘历史；尚未实现空闲退避，也未测量记录落盘到手机前台可见的延迟分位数。
- 使用源消息 UUID、内容块序号、分片序号和同步代次建立本地唯一键。源快照提交、发送队列和成功游标须持久化，不能沿用参考技能的内存 `pending`。
- 历史回填与实时追踪共享源消息键，排队期间不得因为“已扫描”就推进“已发送”游标。优先限制历史积压，防止长会话拖住后续消息。
- 每次读取前后与发送前检查当前 Owner、绑定、范围和取消代次；失败后停止该代次，不把内容改投其他会话。
- 同步使用强制加密；复用 AUN 发送时必须禁止降级到明文。失败显示具体阶段并保留恢复位置。
- 电脑或手机离线后先对账再继续；AUN 接受回执不等于手机已显示。超过实际离线队列有效期时不能直接声称追平，须提供受控重同步。

现有 `sendText` 没有镜像专用的稳定发送标识和持久 outbox。当前代码也未证明服务端支持哪种去重或结果查询字段，因此实施不能臆造 `client_message_id` 后承诺“恰好一次”。遇到“已发出但回执未知”或进程在回执落账前崩溃，先标记未知并暂停该项自动重发，保留用户可见的恢复入口；待真实协议证明可对账或去重后再自动恢复。该故障窗口必须纳入验收。

## 8. 后续：从手机写入原电脑会话

该阶段沿用参考技能的思路，但必须按原生 UUID 选择精确运行实例，不能采用“最近启动”或“上次 PID”作为唯一目标。

投递前确认：已认证 Owner、当前话题映射、项目范围、原生 UUID、存活进程与创建时间、受支持的 CLI 版本及平台，以及当前有效 socket。令牌仅在本地按需读取，不写进日志、话题、能力结果或手机消息。发现多个无法区分的实例时要求用户在本机明确选择。

私有投递的帧格式和令牌规则仅封装在兼容层；本设计不把它当作稳定公开 API。其状态至少区分“收到手机消息”“本地写入完成”“源记录已出现”“关联回答已落盘并同步”。socket 写入成功不能报告为业务完成。关联不明或超时后不自动向另一个实例重发。

Claude 正在工作时遵从其已验证的入队行为，不通过终端按键模拟打断任务。原会话退出时返回“原会话已离线”；不会默认再起一个 `--resume` 进程替代。支持后台恢复或官方其他机制，需要后续独立范围与真实测试。

## 9. 配置与生命周期

建议配置包括：Claude 配置根、允许项目列表、会话来源过滤、镜像开关、是否自动追踪新会话、初始历史数量、消息/字节预算、轮询周期、保留期限，以及默认关闭的私有注入开关。

临时探测和隔离安装全部使用当次会话 `$TMPDIR`；运行状态保存在宿主注入的 `context.dataDir`。不能把进程临时目录当作持久游标库，也不能把其他 EvolCore 会话目录当作本插件状态目录。

`activate` 只读取配置、准备索引并启动可取消调度；`health` 区分“可读取”“原会话在线”“注入可用”，不为健康检查启动推理。没有在线终端但能读历史时仍可提供查看能力。`deactivate` 停止 watcher/轮询，等待账本写入并释放插件自己的资源；不停止用户原终端。卸载保留或移除本插件状态时也不删除 Claude 原生历史。

## 10. 实施顺序与验收门槛

### 阶段 A：只读会话适配

实现新包、项目范围、SDK 读取、角色转换和分页。以合成数据覆盖多文本块、工具结果、重复文字、分支、压缩、截断、未完成尾行、配置根与 worktree 差异，以及无持久记录。目录/正文错误与真正空会话分开报告。

### 阶段 B：现有 Android 直接可见

在 AUN 插件增加只读投影与同步账本，完成近期历史、持续镜像、读取更早记录、重载恢复及未知发送状态处理。增加专项回归：稳定话题 ID、两个项目互不串线、Owner/绑定变化、范围撤销、重复事件、回填与增量交错、Unicode 分片和加密失败不降级。

只读阶段 AUN 原生投影不允许手机普通文本落入 `switch/run`；必须返回查看模式说明，直至写入阶段具备经过验证的路由。

### 阶段 C：原会话双向通信

隔离 Claude 私有投递层，完成原生 UUID 到运行实例的精确映射、状态关联、PID 复用防护，以及手机输入的镜像去重。缺版本/平台证据时保持查看模式。Codex 可复用镜像架构，但需另建基于 rollout/app-server 的适配与真机验收，不属于本次 Claude 插件范围。

### 真机与发布

代码完成后先通过专项测试、相关构建及 `git diff --check` 并提交，再把对应提交的包部署到 `.246` 做真实验收。先确认该主机有可运行的目标 Claude 版本与用户授权的测试工程；条件不足时报告缺项，不用模拟代替。

必须完成的真实闭环：

1. 在电脑端创建两条有不同上下文的 Claude 原生会话；在其中一条先完成几轮，再启动镜像。
2. Android 打开话题，直接看到启动镜像之前的允许范围历史；切换两条会话，原生 ID 与文字内容对应。
3. 在电脑原终端继续输入，Android 在同一话题收到完整用户文字与 Claude 回答；长代码块可读。
4. 重启插件、断网恢复、手机后台恢复，核对重复、缺失与未知状态的实际行为。
5. 写入阶段从 Android 按甲、乙、甲发送，在电脑原终端看到输入，回答仍回到各自话题；不能由新开的无关 CLI 代答。
6. 原终端退出、绑定变化、项目移出范围时，按设计停止读取/发送或报告离线。

Linux、Windows 私有注入分别验收；`.246` 的 Windows 成功不代替 Linux 验证。真实 AUN SDK 的协议闭环也不代替 Android UI 验收。

正式发布还须完成仓库规定的完整 `npm test`、`npm run build:packages`、发布预检、`npm pack --dry-run`、隔离安装加载与发布物核验，按 registry、主线和测试机最高版本定新版本，并保存发布记录与附注标签。本轮仅文档，不执行部署、发版或接管现有会话。

## 11. 关键源码索引

本工程：

- [插件端口与生命周期](../../../src-ts/plugin.ts)、[插件类型规则](../../../src-ts/plugin-manifest.ts)。
- [已有 Claude CLI 插件](../../../src-ts/plugins/claude-cli/index.ts)、[CLI 执行与恢复](../../../src-ts/plugins/local-cli/agent.ts)。
- [只读历史接口](../../../src-ts/session-history.ts)、[已有任务能力契约](../../../src-ts/plugins/agent-task-abilities.ts)。
- [AUN 原生话题适配](../../../src-ts/plugins/aun/native-topics.ts)、[话题目录与详情](../../../src-ts/plugins/aun/thread-service.ts)、[Menu 路由](../../../src-ts/plugins/aun/thread-menu.ts)。
- [AUN 入站与加密发送](../../../src-ts/plugins/aun/index.ts)、[受限对端请求端口](../../../src-ts/plugins/aun/peer-messaging.ts)。现有请求端口不能未经验证就当作可靠的无应答镜像广播端口。
- [已有桌面原生话题设计](2026-11-18-desktop-agent-recent-topics-design.md)、[包构建](../../../scripts/build-packages.mjs)。

外部只读参考（相对各仓库根）：

| 仓库 | 路径 | 关注内容 |
| --- | --- | --- |
| EvolCore | `cc-aun-bridge/README.md`、`SKILL.md` | 技能形态与使用边界 |
| EvolCore | `cc-aun-bridge/src/daemon/server.ts` | Owner 过滤、PID 路由、内存 pending |
| EvolCore | `cc-aun-bridge/src/inject/sessions.ts`、`deliver.ts` | 私有运行登记与 socket 投递 |
| EvolCore | `cc-aun-bridge/src/mcp/server.ts` | MCP 只提供工具，不自动镜像历史 |
| EvolCore | `src/core/session/adapters/claude-session-file-adapter.ts` | 历史位置、来源过滤与 SDK 枚举 |
| EvolCore | `node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts` | `listSessions`、`getSessionMessages`、Hooks 的本机版本契约 |
| ACP-APP | `evol/lib/services/topic_menu_service.dart` | 话题目录、详情与专用分叉历史请求 |
| ACP-APP | `evol/lib/services/p2p_fork_history_store.dart` | 分叉来源与历史快照约束 |
| ACP-APP | `evol/lib/services/session_probe_service.dart` | Session 菜单探测与关系范围缓存 |
| Codex | [GitHub `rust-v0.169.0`](https://github.com/openai/codex/tree/rust-v0.169.0/codex-rs) 中 `utils/home-dir/src/lib.rs`、`rollout/src/recorder.rs`、`state/src/sqlite.rs` | 配置根、rollout 路径和 SQLite 数据库名称 |
| Codex | `app-server-protocol/src/protocol/common.rs`、`app-server-protocol/src/protocol/v2/thread.rs`、`thread_data.rs` | `thread/list`、`thread/read`、`thread/resume` 契约和线程标识 |
| Codex | `app-server/src/request_processors/thread_processor.rs`、`thread-store/src/local/read_thread.rs` | app-server 历史读取与运行时线程状态合并 |

实施按阶段先稳定历史读取与只读镜像，再完成原进程双向通信。只读镜像本身不代表本目标已完成；最后必须在测试主机验证原终端收件、原进程答复和同一 AUN 话题回传。
