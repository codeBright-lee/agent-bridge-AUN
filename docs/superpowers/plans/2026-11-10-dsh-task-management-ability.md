# DSH 远程任务管理能力实施计划

> 执行方式：在当前 worktree 使用 subagent-driven-development 和 test-driven-development，逐项验证、提交；用户已确认设计并授权直接实现，无须再次询问执行方式。

**目标：** 为 DSH 和 DSH Chrome 提供 recent/read/switch/new，且相同 Provider 与 Peer 切换后的 run 继续该任务。

**架构：** AUN 透传账本中的认证调用者，DSH 在既有队列内管理内存任务选择。查询复用 CDP 或本机历史；任务执行复用共享文字结果处理，其他插件的独立会话行为不变。

**技术：** TypeScript、Node.js test、既有 CDP/AUN SDK 和 JSON Schema；不增加依赖。

设计依据：[已确认设计](../specs/2026-11-10-dsh-task-management-ability-design.md)。

## 一、认证调用者透传

文件：`src-ts/plugin.ts`、`src-ts/plugin-manager.ts`、`src-ts/plugins/aun/index.ts`、`tests-ts/plugin-manager.test.ts`、`tests-ts/aun-ability-confirmation.test.ts`。

- [x] 在宿主测试中发送不同 callerAid，断言 handler 收到对应身份；在 AUN 测试中断言调用者取自信封及操作账本。先运行测试确认失败。
- [x] 新增可选 `callerAid?: string` 至 `PluginAbilityInvocation` 和 `PluginContext.callPluginAbility` 的上下文；由 AUN 调用 `context.callPluginAbility` 时填写 `entry.authenticatedCaller`。
- [x] `PluginManager` 将该字段透传给真实 handler；不从 params 或用户正文提取身份，保留现有绑定、取消、过期与 beforeStart 校验。
- [x] 运行 `npm run build && node --test dist/tests-ts/plugin-manager.test.js dist/tests-ts/aun-ability-confirmation.test.js`，通过后只提交本项文件。

## 二、DSH 页面任务查询

文件：`src-ts/plugins/dsh/cdp-client.ts`、`tests-ts/dsh-cdp.test.ts`。

- [x] 使用可执行 DOM fixture 覆盖侧栏 ID、标题、相对时间、去重及当前选择；覆盖正文排除 reasoning/tool、读取前后 ID 改变、生成中拒绝。先运行新增测试确认失败。
- [x] 为 `DshDesktopClient` 增加可选 `listSessions` 和 `readSessionHistory`。`DshCdpClient` 从 `[data-row-key^="session:"]` 读取，不点击、不展开；从指定当前会话读取用户/助理正文，不读取推理或工具记录。
- [x] 输出并校验真实 ID、标题、时间说明；读取必须在前后都确认当前 ID 和空闲状态。无可验证数据时明确报错，不伪装成空历史成功。
- [x] 运行 `npm run build && node --test dist/tests-ts/dsh-cdp.test.js`，通过后提交本项文件。

## 三、能力注册与任务上下文

文件：新增 `src-ts/plugins/dsh/task-abilities.ts`、`tests-ts/dsh-task-abilities.test.ts`；修改 `src-ts/plugins/dsh/index.ts`、`src-ts/plugins/dsh/desktop-selection.ts`、`src-ts/plugins/dsh-chrome/index.ts`、`tests-ts/agent-ability.test.ts`。

- [x] 通过插件真实 `abilities` 调用，覆盖注册、recent/read 只读、新建/切换不发送、切换后 run 续聊、不同 Peer/Provider 隔离、目标消失拒绝、取消排队、重载清除和普通聊天绑定不变；另覆盖空白任务跨 Peer 不复用。
- [x] 能力定义固定为 `agent/task/recent`、`agent/task/read`、`agent/task/switch`、`agent/task/new`；DSH 的 run 使用修订 2，返回 `text` 和 `sessionId`，继续复用 `createTaskAbility` 的任务参数、文字结果和附件说明校验。
- [x] 所有参数只接受设计列明的字段；默认 recent.limit=20、read.limit=20；分别限制 50/100；ID≤512、cursor≤4096；分页正文≤60000，超长单条拒绝；游标绑定内容快照。
- [x] DSH 暴露一个受保护的队列任务入口，所有远程操作在队列开始时检查 signal；用 `(providerAid, callerAid)` 的 JSON 键保存远程选择，切换/新建要求可信 callerAid。
- [x] 在程序切换前记录既有桌面选择，再显式暂停普通聊天的“人工切换跟随”，不修改原绑定。续聊按精确原 ID 激活；空白会话已被其他远程选择占用时拒绝复用。
- [x] 桌面 read 复用 `sessionHistory.readSession`；网页 read 使用当前页面。先前 run 未选择时仍独立新建；依赖身份的能力在旧宿主下明确拒绝并提示升级。
- [x] 更新注册表测试的预期内置路径，其它插件仍保持 readiness/run 和生成扩展。
- [x] 运行 `npm run build && node --test dist/tests-ts/dsh-task-abilities.test.js dist/tests-ts/dsh-agent.test.js dist/tests-ts/dsh-cdp.test.js dist/tests-ts/agent-ability.test.js dist/tests-ts/dsh-history.test.js`；完成设计匹配和代码质量复审后提交。

## 四、文档、构建与部署验收

文件：`docs/desktop-agent-ability.md`、`packages/dsh/README.md`、`packages/dsh-chrome/README.md`；候选版本相关清单和锁文件；新增 `docs/verification/2026-11-10-dsh-task-management-ability.md`。

- [x] 写出各参数/结果、Owner 发布命令和“recent → switch → read/run”的人工操作；明确重载清除选择、网页范围及未发布不可发现。
- [x] 运行专项、完整 `npm test`、`npm run build:packages`、相关包预检、`npm pack --dry-run` 和 `git diff --check`。候选包在隔离目录实际安装并加载，版本、入口和包文件一致。
- [x] 本地全部通过后提交代码，在 `.246` 的隔离候选目录安装核心/AUN/DSH；候选宿主加载 DSH 完成真实桌面闭环，原后台保持运行。此项没有声称完成 `.246` 的 AUN Owner 审批，AUN 真实调用在下项 `.239` 核验。
- [x] `.246` 桌面验证通过后更新 `.239` 目标；发布 readiness/recent/read/switch/new/run，独立 Peer 验证 L1 和各 L3、在线发现。不会从本地注册推断发布成功。
- [ ] 从真实 Peer 发起最近任务、切换和续聊；Owner 逐次确认，收到同一 operation 的最终结构化结果，核对真实 sessionId 和文字。未确认则保留请求并报告待确认，不自动批准或重发。
- [ ] 在验收记录保存源码提交、候选包摘要、各检查结果与真机调用 ID；更新计划勾选后提交。保持当前分支，不发布 npm、不合并 main。

当前验收证据见[任务管理验收记录](../../verification/2026-11-10-dsh-task-management-ability.md)。代码及候选已提交；六项真实业务请求等待 Owner 确认，未计为完成。
