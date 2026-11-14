# 常驻后台更名与桌面管理员实施计划

> 执行方式：使用 executing-plans 技能在当前会话逐项实施；先按 test-driven-development 补失败回归，再实现。在独立 worktree `feat/daemon-manager` 操作，不混入主工作区已有改动。

**目标：** 实现独立无模型 `agent-bridge-manager`，保留个人助理并将其显示名改为“AI管家”，将后台包更名为 `mu-agent-daemon`。

**架构：** 复用 AUN 绑定和 `RequestManagement`，管理插件只负责确定性命令。宿主在通用会话/总结分流之前识别 manager；桌面范围及无模型会话查询在宿主再次校验，附件和取消通过已有 Agent 请求传递。旧后台包依赖键、CLI、配置目录与锁路径保留兼容。

**技术栈：** TypeScript、Node.js 原生测试、现有 Ajv、npm 构建与打包脚本。设计依据：[已确认设计](../specs/2026-11-14-daemon-manager-design.md)。

## 任务一：隔离与基线

- [x] 创建 `.worktrees/daemon-manager`、分支 `feat/daemon-manager`，复用本机已安装依赖，保留原工作区。
- [x] 运行 `npm test > /tmp/daemon-manager-baseline.log 2>&1`，检查最终统计；记录已有失败，不能将其归因于本轮。
- [x] 提交本计划：`git add docs/superpowers/plans/2026-11-14-daemon-manager.md && git commit -m '新增后台与桌面管理员实施计划'`。

## 任务二：无模型管理插件

文件：新增 `src-ts/plugins/manager/index.ts`、`src-ts/plugins/manager/commands.ts`、`tests-ts/manager.test.ts`；清单见任务四。

- [x] 先写行为回归，动态加载尚不存在的插件，断言真实入口的帮助、桌面过滤与透传行为。例如：

```ts
const { ManagerPlugin } = require('../src-ts/plugins/manager');
const plugin = new ManagerPlugin();
await plugin.activate(context);
const result = await plugin.handle({ task: '/abhelp', management });
assert.ok(JSON.parse(result.text).commands.some((item: {command: string}) => item.command === '/ablist'));
```

- [x] `npm run build && node --test dist/tests-ts/manager.test.js`，确认因模块/功能缺失而失败。
- [x] 增加 `managerManifest`、生命周期及 `handle()`，命令定义与帮助共用；配置要求具体 `allowedPeers`。桌面 ID 集合为 `workbuddy/qwenwork/doubao/chatgpt/dsh/dsh-chrome/zcode/hermes`。帮助覆盖 `/abhelp`、`/ablist`、`/abstatus`、`/abcall`、`/abaid list/create/bind`、只读 `/absessions`。
- [x] `/abcall` 使用 `management.callAgent(id, body, attachments)`，只剥命令头；结果保留原管理 `sessionId`。拒绝未知目标、非法管理命令及非透传命令的附件；不调用模型或个人助理实现。
- [x] 回归具体检查：多行正文和附件原值、桌面结果会话隔离、具体来源校验、空白来源拒绝、CLI/管理/跨机排除、AID 自身改绑拒绝、创建失败不重放、总结参数拒绝。
- [x] 同命令验证通过后检查差异。

## 任务三：宿主分流、附件与只读会话

文件：`src-ts/plugin.ts`、`src-ts/plugin-manager.ts`、`src-ts/session-management.ts`、新增 `src-ts/desktop-agents.ts`、`tests-ts/manager-ingress.test.ts`、已有会话测试。

- [x] 在临时目录加载真实 manager 与测试 AUN/桌面插件，先断言 `/help`、`/sessions summary`、自然语言今日总结都只进入 manager；模型/总结替身调用即失败。确认新增测试失败。
- [x] 在 `ChannelSessions.run()` 和现有总结快捷入口前增加 manager 路由；沿用已验证 ingress、管理能力签发/撤销、消息回复、附件校验及来源会话 ID，不将能力开放给普通 `handle()`。
- [x] 将 `RequestManagement.callAgent` 增加可选 `readonly AgentAttachment[]` 参数，宿主校验并复制附件字段；老调用保持兼容。对 manager 的列举、调用、改绑以及会话命令统一限制本机桌面。
- [x] `SessionManagement.command` 接受可选受限插件范围，查询、快照读取与原生记录获取时应用；受限范围禁止总结请求。不创建第二份历史存储。按原生 provider 实际能力返回不支持。
- [x] `npm run build && node --test dist/tests-ts/manager*.test.js dist/tests-ts/session-management.test.js dist/tests-ts/native-session-management.test.js dist/tests-ts/plugin-manager.test.js`；验证个人助理管理调用不变。
- [x] 运行 `git diff --check`，仅提交插件及接口相关文件，提交说明 `新增无模型桌面 Agent 管理员`。

## 任务四：打包、显示名与宿主更名

文件：根包与锁文件，`packages/manager/*`、`plugins/manager/*`，`scripts/build-packages.mjs`、`scripts/publish-packages.mjs`；所有插件包的宿主依赖；`src-ts/core-updater.ts`、`plugin-manager.ts`、`control-server.ts`、`daemon-lock.ts`；安装和恢复脚本、README、个人助理清单及当前文档。

- [x] 补失败回归：新后台名称和 manager 打包入口正确；个人助理显示“AI管家”；新旧宿主依赖键分别校验，两个键一起存在时不能忽略任何一个；后台升级查询新 registry 包名。
- [x] 后台版本采用高于当前源码/registry/测试机的候选版本，manager 首版用测试预发布号。先只读查询版本，不使用同号覆盖正式包。
- [x] 根包 `name` 改为 `mu-agent-daemon`；新插件要求新宿主版本。旧依赖键仅作兼容读取，与新键使用 AND 组合。插件发现关键词 `mu-agent-bridge-plugin` 保持不变，`mab/agent-bridge` 命令和数据路径不改。
- [x] 更新器接受已验证的新旧宿主身份，下载新名候选并沿用原目录事务替换、健康检查及回滚；旧安装首次迁移须显式运行本次新实现，不声称旧二进制可自行发现新包。
- [x] 包内清单和运行时清单同步，构建和发布枚举加入 `manager`，个人助理仅更新显示名和必要宿主依赖。
- [x] 运行 `npm test`、`npm run build:packages`、现有发布脚本预检，执行 `npm pack --dry-run` 并在隔离目录实际安装与加载本地包；检查 `git diff --check` 后提交。

## 任务五：提交后 `.246` 真机验收

文件：新增 `docs/verification/2026-11-14-daemon-manager.md` 与对应 JSON 证据；不写凭据。

- [x] 显式执行 `ssh -o BatchMode=yes -o IdentitiesOnly=yes -o ConnectTimeout=7 -o StrictHostKeyChecking=yes -i ~/.ssh/id_ed25519_19216831_246_restore_20261023 molian@192.168.31.246 hostname`，只读核对服务入口、当前版本和插件状态。
- [x] 用已提交源码构建，记录产物完整性，先在独立目录部署候选；保存旧入口/配置及恢复方式，不覆盖线上未备份数据。
- [x] 使用独立测试 AID 验证 manager 帮助、本机列表、实际桌面文本与附件回传、来源隔离及零管理层模型调用；保留原个人助理。
- [x] 验证新后台启动/重启/健康、单实例锁、旧入口迁移与回滚，再恢复原测试配置；必要验证失败则停止后续部署并记录实际证据。
- [x] 运行文档检查、`git diff --check`，提交验收记录。本轮不执行 npm 正式发布、不升级其他主机；发布须另行完成项目全套门槛。

## 任务六：收尾

- [x] 对照设计逐项审查命令、权限、无模型分流、打包与迁移；复查相关调用链，修复发现的问题后运行针对性回归。
- [x] 更新本计划的完成状态与精确验证结果，提交文档。
- [x] 报告分支、提交、验证证据及未通过或未执行的真机项目；不把本地模拟称为真机验收。


## 本地执行记录（2026-11-14）

- 计划提交 `55b5033`，第一批功能提交 `f1b4ca6`；工作分支 `feat/daemon-manager`，未混入原工作区未提交内容。
- 基线完整测试 1900 项，1893 通过、7 项 Windows 平台跳过、0 失败。
- 管理员命令先补失败回归，4 项先红后绿；真实 ingress、受限历史与既有管理专项 97/97 通过。依赖更名、后台更新与个人助理显示名专项 98/98 通过。
- 独立审查发现 AUN 图片预处理、旧启动脚本、向导关闭回滚及缺失配置步骤，均补正；图片处理链回归先失败再修复，不以 mock ingress 替代 AUN 附件链。
- 审查后完整 `npm test`：1911 项，1904 通过、7 项 Windows 平台跳过、0 失败；日志 `/tmp/daemon-manager-reviewed-full.log`。
- 后台 `1.0.86`、管理员 `1.0.0-test.20261114.1`、AUN `1.0.67-test.20261114.2`、个人助理 `1.0.32-test.20261114.2` 均为本地候选，未发布。
- 已对后台与管理员 tarball 在 `/tmp/daemon-manager-isolated-20261114` 实际安装并加载，身份、版本、中文显示名及无模型启动检查通过。
- npm 只读查询：旧后台 latest 为 `1.0.82`，新后台与 manager 包名返回 E404；这不证明正式发布权限。本轮不执行正式发布。
- `.246` 只读探测通过，在线核心 `1.0.82`，已保留原 `mab` 启动任务与在线个人助理；真机候选验收已完成，结果见下方验收记录。

## 最终验收记录

- 实现提交 `f1b4ca6`、`22c4fee`，迁移回滚修复 `a662865`、`c541a21`。
- `.246` 四套 Windows 隔离脚本测试通过；迁移备份遭 npm 清理的问题先在真实 npm 安装中复现，修复后同一闭环通过。
- 真实加密 AUN 验证帮助、本机列表、状态、禁止通用总结分流、身份查询、归档列表，以及 WorkBuddy 文本、文本文件与图片透传；重启后管理命令再次通过。
- 独立旧后台 `1.0.82` → 新后台 `1.0.86` → 使用安装器实际函数回滚旧后台，三个阶段健康检查通过；重复启动返回 1，原候选仍健康。
- 候选服务已停止，两项临时计划任务已移除；在线后台 PID 3664 健康，个人助理仍 ready。在线 PA 已由其它工作更新为 `1.0.33-test.20261114.1`，本分支不回退或覆盖它。
- 详细范围、证据和未验证项：[验收文档](../../verification/2026-11-14-daemon-manager.md)。本计划勾选表示授权实施与约定隔离验收完成，不代表正式发布门槛已通过。

- 收尾完整 `npm test` 再次通过：1912 项，1904 通过、8 项 Windows 跳过、0 失败；日志 `/tmp/daemon-manager-complete-full.log`。最终发布预检仍仅预检，不执行发布。

## 合并 main（2026-11-14）

- 按用户要求将 `feat/daemon-manager` 合入 `main`，以 `19a52f5` 为合并前主线；保留主线三跳提速、聚合能力草稿回退和模块依赖缓存修复。
- 解决包身份、包版本和个人助理运行时清单冲突，候选版本同步为后台 `1.0.87`、AUN `1.0.68-test.20261114.1`、AI管家 `1.0.34-test.20261114.1`；安装器最低版本及相关夹具同步，避免复用已发布的测试版本。
- 合并后完整 `npm test`：1918 项，1910 通过、8 项 Windows 专属跳过、0 失败，包含全部包构建；日志 `/tmp/daemon-manager-main-merge-tests.log`。
- 合并候选不发布 npm、不覆盖 `.246` 在线后台，提交后按项目规则进行隔离复测并单独记录结果。

- 合并提交 `025b9c6` 已完成 `.246` 加密文本、TXT、PNG 和重启复测，以及 `1.0.86 → 1.0.87 → 1.0.86` 隔离迁移回滚；临时服务清理，原在线后台与个人助理健康。[合并验收](../../verification/2026-11-14-daemon-manager-main-merge.md)。
