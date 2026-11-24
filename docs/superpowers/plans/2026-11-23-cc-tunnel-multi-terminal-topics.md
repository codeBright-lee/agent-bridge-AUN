# Claude 多终端与 App 话题实施计划

日期：2026-11-23（北京时间）。工作分支：`feature/cc-tunnel-session-channel`；Worktree：`.worktrees/cc-tunnel-session-channel`。

## 目标与用户入口

用户在电脑打开多个 Claude Code 交互终端后，在 ACP-APP 的对应 AID 聊天中刷新话题目录，每个原生会话有稳定话题。选择甲、乙、再回到甲时，消息只进入各自原进程，并保留该会话上下文。App 点击新建话题后，首条文字创建一个新的可见 Claude 交互终端，后续沿该终端继续。

ACP-APP 与 EvolCore 均只读。产品实现限定于本工程的 `cc-tunnel`、AUN 插件及对应测试、包配置和文档。代码验证提交后先在 `.246` 测试能力；真机和发布门槛满足前不发布 npm。

## 参考实现与现有缺口

- `codex-tunnel` 分支 `01e874d` 的 `thread-router.ts`、`index.ts`、`app-server-client.ts`：精确绑定已加载线程，持久化来源会话与线程/进程身份；`thread/resume` 订阅既有线程后使用 `thread/queue/add` 投递。其首期不创建线程或新终端，不能据此宣称已有新建能力。参考该分支中的 `docs/superpowers/plans/2026-11-20-codex-tunnel.md` 与 `docs/verification/2026-11-20-codex-tunnel-246.md`，可用 `git show 01e874d:<路径>` 查阅。
- 本工程 `AunThreadService.projectNative()` 已把 `agent/task/recent` 投影为稳定 `thread-*`；`AunNativeTopics.run()` 以 `switch/run` 按原生 ID 续聊。Claude 同样复用该入口，不另造 App 协议。
- 只读核对 ACP-APP：`evol/lib/pages/chat_detail/chat_detail_page.dart` 的 `_startEmptyTopic()` 只打开待发送话题，首条消息携带新 `thread_id`；`p2p_topic_workspace_panel.dart` 提供目录与切换。不能要求 App 增加专用 Claude 界面。
- 现有 Claude 普通 `handle()` 在 `newSession=true` 时只尝试选择唯一既有终端，无法为新 App 话题创建新终端；多个终端时会拒绝猜选。
- 普通话题成功后，宿主保存的 Claude 原生 ID 尚未提升到同一 AUN 话题记录；下次原生目录可能生成第二个对应话题，需要复用原记录。

## 分工与实施步骤

1. 原终端生命周期：新增可注入的交互终端启动器；Windows 使用 Windows Terminal 可见页签，Linux 使用桌面终端。新建使用新的原生 UUID，正常运行交互 Claude；不使用 `-p`、模型 API 或另起 resume 进程。
2. 新话题来源映射：AUN 内部输入增加稳定来源元数据，包含接收 AID、Peer、话题 ID、AUN 关联代次和话题执行代次。Claude 持久化该来源到新原生会话的分配；首条失败重试查询同一分配，不重复开窗。主话题保持既有唯一终端行为。
3. 话题复用：AUN 刷新宿主绑定时核对插件、完整来源、成功绑定与当前关联代次，把同一普通话题提升为原生映射，保留标题、历史和 thread ID。排除尚未成功的 `newSession=true` 占位 ID、改绑前数据及其它插件。
4. 回归与集成：覆盖多个活终端、甲乙甲切换、未落盘空会话、新建/重载/失败重试、平台启动参数、项目歧义、取消、目录去重与原话题继续。保留原有 end_turn 关联和加密回传测试。
5. `.246` 能力实测：部署已提交候选，记录包完整性；保留原测试 Claude；创建两个获准项目内的交互终端，检查目录、详情、新建、甲乙甲、插件重载后的续聊以及原进程/原话题对应。Android UI 展示单列结果，不能用协议测试代替。
6. 收尾：保存真实验证记录和未完成项，更新旧计划/设计。完整测试、构建、预检、隔离安装及全部必要真机验收通过后，再按用户已有授权推进 npm 发布、registry 核验与 main 发布标签。

## 状态与验收边界

2026-11-23 开始实施，已分配 Claude 启动/来源映射、AUN 话题复用两个独立代码任务，主任务负责来源传递、集成、文档和 `.246` 验收。候选包已安装并通过原终端续聊；Android 指定测试收到的两条新建话题请求实际都进入原 PID `18452` / 原 Session `8f399a29-0416-4f27-91f0-7f5812b6093c`，没有启动两个新终端，故多终端隔离验收未通过。开发端托管环境也拒绝 `ec thread create`，不能代替 Android 创建新话题。为继续验收，已在 `.246` 本地目录预建「Claude 终端甲验收」(`thread-1795423187828-e4ce-a5c6`) 和「Claude 终端乙验收」(`thread-1795423188801-6457-eb8e`)；两者当前均无消息、无原生会话绑定。等待 Owner 在 ACP-APP 刷新后分别发送首条消息，再核实各自独立进程及切换续聊。尚未将多终端新建标记为完成。

11 月 20 日 R4 的普通 AUN 来信、同原 Claude 回复及对端确认已通过；11 月 23 日复核 PID `18452` 仍为原实例，AUN `1.0.77` 的 52 个包文件、cc-tunnel `1.0.2` 的 10 个包文件均与冻结候选匹配。详见[验收与恢复记录](../../verification/2026-11-23-cc-tunnel-246.md)。该证据只证明既有单终端闭环，不证明新建、多终端或 Android UI 已通过。

终端需要桌面会话、已安装的 Claude 和可用启动器。信任目录、登录或权限提示按 Claude 正常流程保留；插件不代用户点击确认。多项目必须显式配置新会话项目，单项目可使用唯一白名单项目。原终端退出时返回离线，不能自动恢复到另一个进程。
