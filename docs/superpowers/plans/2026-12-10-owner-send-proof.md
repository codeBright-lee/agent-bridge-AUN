# 安装 Owner 请求发送凭证实施计划

> 按已批准设计使用 executing-plans 技能逐项实施，验证后提交。

**目标：** 让全新安装流程只有在 SDK 返回真实 `operation_id` 后才报告 Owner 请求已提交，并把提交、等待、失败和结果未知完整写入维护日志。

**结构：** AUN 插件将注册与 Owner 绑定拆成两个明确阶段：先按 SDK 要求带 Owner 注册并写入初始声明，再调用当前身份客户端的 `bindOwneraid`。插件返回并记录绑定任务回执；安装器保存回执中的 `operation_id`，后续只查询原身份的归属状态，不重复发送。

**技术：** TypeScript、Node.js `node:test`、现有 AUN SDK 0.5.47、Windows 安装器维护日志。

---

### 任务 1: AUN 创建返回真实 Owner 请求回执

**文件：**
- Modify: `src-ts/plugins/aun/index.ts:62-67,535-580`
- Modify: `src-ts/plugin.ts:156-163`
- Test: `tests-ts/aun-create-ownership.test.ts`
- Test: `tests-ts/aun-plugin.test.ts`

- [x] **步骤 1: 写失败测试**

  扩展 AUN 创建 fixture，让 `AIDStore.register` 记录 options，已连接 subject 客户端的 `bindOwneraid` 返回 `{ status: "pending", operation_id: "bind-1" }`；断言注册只产生初始声明、绑定调用发生、创建结果返回 `operation_id`。增加异常和缺少 `operation_id` 场景，断言创建结果为未同步且错误明确包含发送结果未确认。

- [x] **步骤 2: 运行测试确认失败**

  运行 `npm run build:packages && node --test dist/tests-ts/aun-create-ownership.test.js`，预期新断言因当前没有调用 `bindOwneraid` 而失败。

- [x] **步骤 3: 最小实现**

  保留 SDK 要求的 `register(aid, { type: "agent", owner })`，区分初始声明与请求发送；在 `ChannelIdentity.create` 注册并连接后调用 subject 客户端的 `bindOwneraid(owner)`，校验状态为 `pending` 或 `completed` 且 `operation_id` 为合法字符串。成功回执写入日志并返回；异常、无操作号或不支持时返回 `directorySync.status = not_synced` 与明确错误，不将 `single_sided` 描述为已发送。内部自动批准路径继续复用现有 `watchCreationOwner`，仅在它确实完成共识时跳过外部请求。

- [x] **步骤 4: 运行专项测试确认通过**

  运行 `npm run build:packages && node --test dist/tests-ts/aun-create-ownership.test.js`，确认新增和既有 AUN 创建测试通过。

- [x] **步骤 5: 提交**

  `git add src-ts/plugins/aun/index.ts src-ts/plugin.ts tests-ts/aun-create-ownership.test.ts && git commit -m "记录 Owner 归属请求发送凭证"`

### 任务 2: 安装器持久化发送凭证并写明日志

**文件：**
- Modify: `installer/node/automatic.ts`
- Modify: `installer/node/common.ts`
- Modify: `tests-ts/installer-node.test.ts`
- Modify: `installer/README.md`

- [x] **步骤 1: 写失败测试**

  在 FakeApi 中让 CLI `create` 返回 `data.operationId`（HTTP 创建接口保留 `operation_id`），断言 `AutomaticSetup` 将该值写入 `installer-onboarding.json`，维护日志包含“Owner 请求已提交”和操作号；让无操作号返回被拒绝，断言流程不进入审批轮询并报告“发送结果未确认”。续装场景断言幂等 `create` 恢复连接后只查询归属，不重复发送绑定请求。

- [x] **步骤 2: 运行测试确认失败**

  运行 `npm run build:packages && node --test dist/tests-ts/installer-node.test.js`，预期新断言因进度类型未保存回执且当前流程直接轮询而失败。

- [x] **步骤 3: 最小实现**

  为 Bridge 进度增加 `ownerRequest`（包含 `operationId` 和提交时间）；创建命令返回后立即校验并保存回执，调用 `Journal.write` 记录 Bridge AID、Owner AID、操作号和提交结果。无回执时写入失败原因并抛出，不进入 `owner()` 等待。续装以幂等 `create` 恢复连接，已有身份不得重新提交绑定，再执行 `ownership` 查询；日志逐次记录查询结果、共识状态和等待原因。

- [x] **步骤 4: 更新安装说明**

  在 `installer/README.md` 明确维护日志字段和用户可见状态：只有包含 `operation_id` 的“Owner 请求已提交”才代表已发送；“发送结果未确认”不得解释为 Owner 未回复。

- [x] **步骤 5: 运行专项测试确认通过**

  运行 `npm run build:packages && node --test dist/tests-ts/installer-node.test.js dist/tests-ts/installer-aun-contract.test.js`。

- [x] **步骤 6: 提交**

  `git add installer/node/automatic.ts tests-ts/installer-node.test.ts installer/README.md && git commit -m "在安装日志记录 Owner 请求凭证"`

### 任务 3: 全量验证

**文件：**
- 真机脚本：`tests-ts/aun-owner-send-proof-246.cjs`，使用独立身份库与状态目录，不修改在线配置。

- [x] **步骤 1: 构建和专项测试**

  运行 `npm run build:packages`，再运行 AUN 和安装器专项测试。

- [x] **步骤 2: 完整测试**

  运行 `npm test`，确认退出码为 0 且无失败测试。

- [x] **步骤 3: 差异检查**

  运行 `git diff --check`，确认没有空白错误；检查 `git status` 只包含本轮提交之外的既有用户文件，不把它们纳入提交。

- [x] **步骤 4: 提交最终文档（如有）**

  仅提交本轮相关文件，并在最终报告中给出日志位置、operation_id 语义和未能读取 `.225` 本次旧日志的事实边界。


## 本地验证记录

- 使用 `.worktrees/owner-send-proof-verify` 隔离本轮源码，避免混入并行的 Codex Tunnel 改动。
- `npm test -- --test-timeout=60000`：3238 项，3204 通过、34 跳过、0 失败；构建与包构建成功。跳过项按既有平台条件执行。
- 默认全量运行曾因 `cc-tunnel-running-sessions.test.js` 卡住而手动结束；该文件独立复跑为 25 通过、1 跳过，全量有界复跑已通过。
- AUN 与安装器专项 167 项通过；覆盖回执、错误码/原因、进度、等待日志、插件重启不重发及旧 SDK 夹具兼容。
- 只读审阅未发现 Bridge 请求路径的 P1/P2；已修复并测试“枚举身份库异常时创建锁未释放”的 P3。
- `.225` 只读调查没有找到本次 1.0.119 的维护日志；这个事实不足以证明整机从未发过申请。本轮修复为后续安装提供可核对凭证。

## `.246` 隔离真机验收记录

- 主机：`molian@192.168.31.246`，`DESKTOP-HANKUMD`；目录：`C:\Users\molian\ab-owner-proof-8f6f09df`。候选在独立 npm 前缀实际安装，不替换在线后台，不重启桌面应用。
- 候选构建源码：`8f6f09df598305b5752c55200b6849548d344e90`，构建清单 `dirty=false`；验收脚本提交：`81350ba0`。使用真实 AUN SDK、插件 HTTP/CLI 处理器及安装器 `AutomaticSetup`，管理员启动与桌面发现为验收替身，本次不验证桌面对话。
- 隔离候选：`agent-bridge-auncore-1.0.90.tgz`；完整性：`sha512-aCFc3tgZsPnoDfBNtKblE0r/CVTJ6rupw0ikPKX5+Y/nTVOdGm1p74PYgU6HnTAzj926HsGLykrO+Myy8XBLvQ==`。此包仅用于本次验收，没有正式发布或升级其它主机。
- 首次验收因测试 Owner 仅订阅 `ownership.request`、没有消息订阅而未启动 SDK 的 P2P 自动拉取，最终超时。补齐测试订阅和接收、批准、异常日志后重新运行，未修改生产实现。
- 通过时间：北京时间 2026-12-10 16:19；Bridge：`proof-bridge-51b72e83aa85.agentid.cn`；Owner：`proof-owner-51b72e83aa85.agentid.cn`，使用相互独立的测试身份库。
- 安装器取得、进度保存及 Owner 收到的操作号一致：`833dcd15-2f2b-47cd-b522-3eebf2e7eabb`，回执时间：`2026-12-10T08:19:08.427Z`。Owner 批准返回 `completed`，安装器查询得到目标 Owner 共识。
- 重启隔离插件后续装成功，Owner 仅收到一次申请，`resumedWithoutResend=true`。在线配置前后 SHA256 均为 `bd3db624d180204cff2251b130306a5e0ba128f5e47c074ebfe311e20f6bdb55`。
- 真机证据：上述目录内 `run2\result.json`、`run2\aun-logs.json`、`run2\Local\mu-agent-bridge\maintenance.log` 与 `run2.log`；只取回结果和日志，不复制身份私钥。日志包含“Owner 请求已提交”、Owner 接收的同一操作号、审批查询及“Owner 共识已确认”。
- 真机退出码为 0，结果 `passed=true`。SDK 在空名录检查及隔离客户端关闭时输出过 `storage.fs.stat: object not found` 和 `message.v2.pull: rpc cancelled` 警告；上述回执、共识、续装和在线配置断言均通过。
