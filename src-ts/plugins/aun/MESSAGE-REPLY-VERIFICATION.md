# 普通消息回包与附件查询核实（2026-12-17）

## 原任务证据

附件《AUN跨Agent任务闭环分析.md》的 SHA256 为 `fafe499db43d55abf70928b0c4ca5ef433241590d967d71921213c0f8abd3214`。文档将附件查询的 Ability 状态错误作为“普通消息无法回包”的证据，并据此认定方案已完成但未回流；当前代码和真实账本不支持该结论。

在 `.225` 读取原请求 `task-7528cb5c-feb0-4e42-b071-536c2b39bfa3`，本端 `wb37305.agentid.cn`，对端 `doubao-426q0x.agentid.cn`，话题 `evol-promo-1797478437`。北京时间 11:33:58.559 创建，11:34:33.219 收到关联回复，间隔 34.660 秒。账本为 `status: completed`、`deliveryStatus: delivered`，有一条 `type: text`、`role: reply`、`reply_state: completed` 的回复；`request_id` 和 `thread_id` 与原请求一致。

实际正文询问“Evol”对应哪个品类，提供食品、美妆、服装、其他选项，末尾说明原任务等待选择。因此本轮已经回包，但无法据此认定推广方案已完成。下一步需要用户提供产品品类及资料；本次未替用户回答，也未重发推广任务、切换身份或改发 Ability。

## 修复范围

- 原消息账本只接受文本回包，文件、图片、视频回复在入账前被拒收，随后又被回复路由跳过。现在按已认证来源、原请求和话题收集附件卡片，继续等待文本终态。
- `--attachment-output` 原先固定检查 Ability 成功结果，普通消息也会收到 `AUN_ABILITY_ATTACHMENT_READ_FAILED`。现在分别验证两类请求；普通消息待回包时报告普通消息状态，纯文本完成回复返回空附件列表。
- 普通消息附件按 Owner、bucket、object key 合并，保留补充的类型、大小、哈希与令牌约束；冲突明确失败。沿用现有 AUN FS 下载校验、附件数量与总字节预算，以及查询结束后的连接和绑定代次检查。
- 补充 CLI 帮助及说明，区分投递成功、本轮回复结束和业务目标完成。修改仅涉及本工程 AUN 与对应测试。

## 本地验证

代码提交：`a2172ffbad5f8ec8e316f6c67504fbeb39abfec9`（修复 AUN 普通消息附件回包与结果查询）。

`npm run build:packages`、`git diff --check`、真机脚本的 `node --check` 均成功。新增用例先复现失败，再验证修复：原始 8 个回归全部失败；审查补出的 4 个对象去重／元数据回归也先失败后通过。

- `aun-peer-messaging`、`aun-cli-discovery-integration`、`aun-message-cli`、`aun-default-return`、`aun-reply-routing`、`provider-delivery`：59 项通过。
- `aun-native-contract` 中与本次附件和结构化回复有关的抽选：5 项通过。
- `aun-attachments` 中 MIME、下载哈希、公开上传、分享读取和预算的抽选：7 项通过。

运行命令使用 `TMPDIR=/tmp node --test`；后两组用 `--test-name-pattern` 限定范围。本轮未运行完整 `npm test`，未运行不安全的攻击性测试，也未进行 npm 发布。另一次完整 `aun-native-contract` 执行到第 108 项均通过，随后在无关的 Goal 测试停住并被终止；不将该次执行计为全套通过，相关抽选已独立完成。

## .246 真实闭环

先提交，再从上述提交的 `git archive` 快照隔离构建；未创建额外 worktree。候选归档 SHA256：`7ead7a45f00da6604c8fdce13e93f3017f43c1157a9096adbdfd28de95a2c5c0`。远端解压前校验归档，解压后再次核对四个相关编译模块的哈希，与本地构建一致。

在 `molian@192.168.31.246` 的隔离目录运行已提交的 `tests-ts/aun-message-attachments-246.cjs`，使用已安装的真实 `@agentunion/fastaun@0.5.47`。没有替换在线插件或后台，没有调用真实用户的桌面任务。验收请求 `task-50166a1f-704d-4873-82fd-1e4671eb2e25`，结果 `passed: true`；开始 `2026-12-17T10:14:02.625Z`，结束 `2026-12-17T10:14:09.221Z`。

- 普通消息通过真实 E2EE 到达对端，等待状态附件查询不再误报 Ability。
- 真实文件及图片卡片均进入原请求账本，等待正文终态。
- 原请求查询下载真实 AUN FS 对象，正文重复引用去重，实际字节及哈希一致，未重复派活。
- 隔离插件重载后从磁盘恢复原请求与全部回包，可再次下载，字节未写入账本。

本轮上传的测试 FS 文件已主动清理，隔离插件和客户端已关闭。完整验收结果保存在测试机 `C:/Users/molian/.agent-bridge/verification/aun-message-a2172ffb-644562e6/run/result.json`。这证明真实 AUN 通信、回包入账与 FS 附件下载闭环，不代表原 Evol 推广方案已经生成，也不代替未执行的桌面 GUI 任务验收或正式发布门槛。
