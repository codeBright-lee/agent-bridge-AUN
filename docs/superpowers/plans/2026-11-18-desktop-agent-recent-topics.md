# 桌面 Agent 最近话题实施计划

> 面向开发 Agent：使用 `subagent-driven-development` 按任务实现；用户已明确授权本会话多 Agent 编写 TypeScript，无需再次询问执行方式。

**目标：** 在 AUN 插件内把 WorkBuddy、豆包的原生最近对话展示为 APP/EvolAi 话题，发送文本时继续对应原生对话。

**架构：** 复用桌面插件已有 `agent/task/recent/switch/run`，AUN 负责持久话题投影、授权校验和消息回传。每个原生任务独立映射到合法 `thread-*`；按目标插件串行执行选择与续聊，并把既有远程任务 Ability 入口纳入同一队列。普通话题保持现有通道路径。

**技术栈：** TypeScript、Node.js `node:test`、现有 AUN SDK、现有原子话题存储；不新增依赖。

设计：[桌面 Agent 最近话题投影设计](../specs/2026-11-18-desktop-agent-recent-topics-design.md)。工作区：`.worktrees/desktop-agent-recent-topics`，分支 `feat/desktop-agent-recent-topics`。基线 `e9abdae`，设计提交 `76368f2`。ACP-APP 只读参考更新到 `fd38bd7d2`。

## 接口与职责

| 文件 | 责任 | 执行者 |
| --- | --- | --- |
| `src-ts/plugins/aun/thread-types.ts`、`thread-store.ts` | 可选原生映射字段及完整验证，旧快照兼容 | 投影 Agent |
| `src-ts/plugins/aun/thread-service.ts` | 最近会话稳定投影、过滤、详情、删除墓碑 | 投影 Agent |
| `src-ts/plugins/aun/native-topics.ts`（新增） | 能力发现、目录校验、原子选择与续聊、统一任务调用队列 | 任务适配 Agent |
| `src-ts/plugins/aun/index.ts` | Menu、Owner、绑定版本、原生消息分派、附件与生命周期接入 | 集成 Agent |
| `tests-ts/aun-native-projection.test.ts`（新增） | 存储、投影及目录合同回归 | 投影 Agent |
| `tests-ts/aun-native-topics.test.ts`（新增） | 能力边界、选择交错及结果校验回归 | 任务适配 Agent |
| `tests-ts/aun-native-contract.test.ts`（新增） | 真实 AUN 插件 Menu 与入站链路回归 | 集成 Agent |
| `src-ts/plugins/aun/README.md`、本计划和验收文档 | 支持范围、验证证据和限制 | 主 Agent |

约定原生投影保留 `nativeProjection: true`、`agentPlugin`、`agentSessionId`、`agentSessionUpdatedAt`，另保存当前 AUN 关联版本（来自 `binding_times`，旧配置缺省为空字符串），防止改绑再绑回时复用旧选择。普通 `ThreadRecord` 不携带原生字段。目录端口接收可信 `ThreadContext` 和提交 guard；原生目录类型可直接复用本工程已有会话类型。

## 任务 1：投影与持久化（可独立并行）

- [x] 先在 `tests-ts/aun-native-projection.test.ts` 写会话投影的失败测试。使用临时 `AunThreadStore` 和可控的原生目录端口；原生任务 `native-a/native-b` 投影后断言：

```ts
const first: any[] = await service.options({ self, peer }, { metadataOnly: true });
assert.equal(first.length, 2);
assert.equal(first[0].agentSessionId, "native-a");
assert.ok(isTopicId(first[0].value));
const second: any[] = await service.options({ self, peer }, {});
assert.equal(second[0].value, first[0].value);
assert.equal((await service.query({ self, peer }, first[0].value)).agentSessionId, "native-a");
```

- [x] 运行 `npm run build`，再运行 `node --test dist/tests-ts/aun-native-projection.test.js`，确认因没有投影而失败；不得以导入缺失代替行为失败。
- [x] 扩展 `ThreadRecord` 和存储校验：投影字段须整体存在且格式合法；非法快照拒绝读取/写入；旧记录、摘要和墓碑保持有效。端口、字段及 service 方法签名通知其它 Agent。
- [x] 在 `options` 读取当前关系的原生最近目录后原子 upsert 映射；相同 ID 稳定去重，标题按现有字形规则处理，缺少原生时间时保持稳定的已有时间，刷新不冒充新活动；用户在 AUN 改名不被相同旧原生标题反复覆盖。
- [x] `query` 与目录返回真实 `agentSessionId`；原生 ID 与逻辑 `sessionId` 分离。现有普通话题与主话题不变。
- [x] 增加重启、两个 Peer、关联变更、归档/标签、删除墓碑、部分目录和读取失败测试。`complete=false`、`nextCursor` 或当前可见范围都不足以证明旧会话已删除；保留已知映射，执行时再次确认存在。列表失败明确报错，不能用空完整快照抹掉 APP 缓存。
- [x] 运行 `npm run build`、`node --test dist/tests-ts/aun-native-projection.test.js dist/tests-ts/aun-thread-service.test.js`、`git diff --check`；结果通过，依赖接口由任务 4 统一提交。

## 任务 2：桌面任务适配（可独立并行）

- [x] 在 `tests-ts/aun-native-topics.test.ts` 先写切换后原 ID 续聊、两个话题交错和错误 ID 拒绝测试。测试用可控 Promise 暂停 switch，断言调用序列只能是：

```ts
assert.deepEqual(calls.map(call => call.path), [
  "agent/task/switch", "agent/task/run", "agent/task/switch", "agent/task/run",
]);
assert.deepEqual(calls.filter(call => call.path.endsWith("switch")).map(call => call.params.sessionId), ["native-a", "native-b"]);
```

- [x] 实现 `AunNativeTopics`（新增文件），对外提供 `recent`、`run` 和既有 Ability 调用共用的串行 `call` 方法；先以最小空行为运行测试确认失败，再完成实现。使用现有 `PluginContext` 的能力端口，不直接导入具体桌面插件或共享核心私有状态。
- [x] `recent` 发现完整的 `recent/switch/run` 契约后以 `limit=50` 读取；不存在能力时返回不支持，真实读取失败抛中文错误；验证 ID、标题、时间、重复项、分页和完整性元数据，保持最近目录的范围信息。
- [x] `run` 在同一插件锁内依次 switch 与 run；两次均使用当前真实 Provider/Peer，switch 回显 ID 必须等于目标，run 回显 ID 也必须相等。每次执行前检查 signal、当前绑定与授权 guard；不伪造 AID，不新建替代任务。
- [x] 其它任务能力入口（包括任务别名）通过同一 `call` 队列，避免远程 Ability 在 switch/run 中间改选。取消只停止后续调用和交付；正在执行的宿主能力接口没有逐话题取消端口，锁须等实际 Promise 结束再释放，不能用提前 `abortable` 释放造成交错。
- [x] 结果附件只接受宿主契约内的 AUN FS 引用；参数最长 20,000 字符，输出最长 60,000 字符，错误不自动重试。使用现有 `parseAunAttachment` 等验证器。
- [x] 运行 `npm run build`、`node --test dist/tests-ts/aun-native-topics.test.js`、`git diff --check`；结果通过，依赖接口由任务 4 统一提交。

## 任务 3：Menu 与消息集成（依赖接口，先并行写失败测试）

- [x] 复用 `tests-ts/aun-thread-contract.test.ts` 的 SDK/Owner fixture 形态，在新 `aun-native-contract.test.ts` 写真实 `AunPlugin` 入口测试：Owner token → options → 查询原生 ID → 普通消息携带 `thread_id` → 精确 switch/run → 加密文本回到原 thread。
- [x] 用真实 WorkBuddy/豆包任务能力的可控桩记录调用，普通 ingress 桩明确记录是否被调用；原生话题不得落入普通 ingress，普通话题必须仍进入。运行测试确认缺失原生投影/路由的断言失败。
- [x] 在 `activate` 建立任务适配器和投影端口；Menu 查询沿用现有 Owner/token/关联 guard。原生目录只向当前可信 Owner 关系开放，不给普通获准聊天的 Peer 自动暴露桌面全部历史。
- [x] 接收原生投影消息时在附件下载前拒绝入站附件；重新核对 Owner、原生绑定、关联版本、话题当前代次，走原生 `run`；普通话题继续原分派路径。
- [x] 原生文本复用 `channelMessage.reply`、`recordThreadSend` 和任务状态。结果 AUN FS 引用校验后直接发加密附件消息，携带原 thread 和消息引用；不下载重传、不丢附件、不把成功只写在日志。发送状态未知时保留错误且不重复运行任务。
- [x] 既有 `decideAbilityOperation` 的宿主调用改为同一个适配器 `call`，保留确认、持续授权、beforeStart、有效期和现有结果协议。
- [x] 补充两个话题并发、其它 Ability 插入、插件重载、绑定变化、删除期间任务完成、错误 ID、非 Owner、附件拒绝和输出附件回传断言。迟到回复丢弃，不能自动改发新线程。
- [x] 运行 `npm run build`、`node --test dist/tests-ts/aun-native-*.test.js dist/tests-ts/aun-thread-*.test.js dist/tests-ts/aun-ability-*.test.js`、`git diff --check`；183 项专项通过，依赖接口由任务 4 统一提交。

## 任务 4：审查、本地完整验证和提交

- [x] 投影与适配任务完成后先做设计符合性审查，再做质量审查；修正实际缺口后重新验证。各 Agent 编辑文件互不重叠，编译与提交由主 Agent 协调，不能使用 `git add .`。
- [x] 更新 AUN README、设计中的实施澄清及本计划：部分目录不会删除旧映射；任务调用锁处理交错；附件入站边界；取消仅保证输出隔离，不宣称原生执行已停止。
- [x] 运行 `npm test`（包含 `build:packages`），检查失败和跳过的实际原因；只有最终完整结果作为本轮证据。
- [x] 运行 AUN 包发布预检、`npm pack --dry-run`；隔离安装本地包并加载入口。只构建候选包，不发布 npm、不打正式标签、不合并主线。
- [x] 执行 `git diff --check`、检查修改路径与 ACP-APP 状态；实现代码已提交 `0ce4d96`，验收脚本与记录随后分批提交。

## 任务 5：`.246` 真机闭环（必须在代码提交后）

- [x] 使用 `ssh -o BatchMode=yes -o IdentitiesOnly=yes -o ConnectTimeout=7 -o StrictHostKeyChecking=yes -i ~/.ssh/id_ed25519_19216831_246_restore_20261023 molian@192.168.31.246 hostname` 探测；按工程规则核对可用密钥，不读私钥内容。
- [x] 只读检查运行版本、桌面健康、测试 AID 和端口；沿用已有 `tests-ts/aun-thread-246.cjs` 的隔离测试方式，候选只部署至测试目录和测试身份，不覆盖在线服务配置。
- [ ] 在隔离实例加载已提交的 AUN 候选，读取 WorkBuddy/豆包目录，核对真实原生 ID；对隔离测试对话执行两轮文本续聊并切换另一个测试话题，核对结果原生 ID 和消息 thread。
- [x] 记录真实 SDK 链路与 APP/Windows UI 实测的区别。豆包真实闭环通过，WorkBuddy 切回被忙状态拒绝；APP/Windows UI 明确列为未验证。
- [x] 验收证据保存为 `docs/validation/2026-11-18-desktop-agent-recent-topics.md`；记录候选提交、实际版本、通过项、阻塞项和清理结果，不记录认证信息或真实敏感正文。

## 本地验证记录

- 最新构建和原生专项：28/28；含话题与审批回归的专项：183/183。
- 完整 `npm test`：2116 通过、0 失败、9 项 Windows 平台跳过；包含 `npm run build:packages`。首轮发现的解绑错误码回归已稳定复现、修复并重跑全量。
- `node scripts/publish-packages.mjs --only=agent-bridge-aun` 通过，仅预检；候选版本 1.0.74，未执行 npm 发布或线上升级。
- 独立审查已复核删除/重载 lease 取消；外部 Owner 共识与同步宿主启动无法组成原子事务的边界见设计。
