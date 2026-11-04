# AUN 原生 FS 与 ec 命令兼容实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: 使用 `subagent-driven-development` 或 `executing-plans` 按任务执行；每项任务使用复选框跟踪，并在提交前完成专项验证。

**目标：** 在不依赖 EvolCore 的前提下，由 AUN 插件提供原生 FS 服务与 `mab fs` 入口，并仅在 AUN 私聊收到一条明确的 `ec fs ...` 指令时做受限兼容转换；个人助理的远端 FS 读取改用该服务。

**架构：** 新增纯 TypeScript FS 执行器，接收已解析的结构化请求，按当前 AUN 连接和可信后端选择 SDK 的 personal storage 或 group.fs；CLI 与 AUN 消息适配器只负责入口解析和授权上下文。个人助理通过宿主注入的受限类型化服务读取远端公开/授权文件，不在插件内启动 `ec`。

**技术栈：** TypeScript、Node.js `node:test`、`@agentunion/fastaun` Storage VFS、现有 PluginContext/ControlServer、AUN 消息信封与现有能力操作账本。

## 执行进度

- 已提交设计与计划：`7114bbf`、`1375e0e`。
- 已提交配置弃用说明：`d762b9b`。
- 文件传输通道已提交：`ee60e98`；文件传输 CLI 参数解析已提交：`b751366`。
- Task 3 核心生命周期校验和个人助理 reader 迁移已提交：`4c8a395`。
- Task 1、Task 2 和 Task 5 的实现与专项测试已完成；HTTP 206 部分响应也增加拒绝逻辑与回归测试。
- Task 4 的 README、设计、计划和本地验收记录已同步；AUN 包 `npm pack --dry-run` 包含预期的 23 个文件。`.246` 真机闭环、隔离安装和发布没有执行，须在后续部署验收中完成。

## 文件责任与依赖边界

- 创建 `src-ts/plugins/aun/fs.ts`：FS 目标解析、命令参数、后端选择、结果结构、权限与大小上限；不访问进程 argv，不执行 shell。
- 修改 `src-ts/plugins/aun/index.ts`：把当前 AID 连接的 storage/group fs 适配给 FS 执行器；增加 AUN 插件 `fs` CLI 命令；在入站文本消息的明确命令分支调用兼容解析器；不改变普通聊天处理。
- 修改 `src-ts/cli.ts`、`src-ts/cli-commands.ts`：增加顶层 `mab fs` 路由和帮助；`mab fs` 请求通过现有控制 API 发送到 AUN 插件，不能在 CLI 进程另开 SDK 连接。
- 修改 `src-ts/plugin.ts`、`src-ts/plugin-manager.ts`：增加只读/受限 FS 服务接口，供个人助理获取；不暴露 SDK client、私钥、任意 RPC。
- 修改 `src-ts/plugins/personal-assistant/remote-ability.ts`、`owner-context.ts`、`index.ts`：把 FS cat 依赖改为注入的 AUN FS reader；保留规范路径、旧路径回退、契约验证、TTL 和大小校验。
- 创建或修改 `tests-ts/aun-fs.test.ts`、`tests-ts/aun-message-fs.test.ts`、`tests-ts/personal-assistant-remote-ability.test.ts`：覆盖正常路径、错误路径、授权和兼容边界；不发送攻击性 payload。
- 修改 `packages/aun/README.md`、相关设计/验收文档：记录 `mab fs` 和 AUN 消息兼容入口，明确附件上传仍独立复用 Storage，不改为普通 FS copy。

## Task 1：FS 结构化执行器与 SDK 适配

**文件：**

- 创建：`src-ts/plugins/aun/fs.ts`
- 修改：`src-ts/plugins/aun/attachments.ts`（仅在需要时抽取共享路径/大小校验；不重写附件流程）
- 测试：`tests-ts/aun-fs.test.ts`

- [x] **步骤 1：先写失败测试。** 使用 mock personal storage 和 mock group.fs，测试以下输入输出：
  - `stat`、`lstat`、`ls`、`cat` 将 `AID:/path` 解析为 SDK 参数，返回 `{ command, backend, path, node/items/text }`；
  - `cat --authoritative` 只允许 personal storage，并要求调用低层 `storage.get_object` 时传 `consistency: "authoritative"`；
  - `mkdir`、`rm`、`chmod`、`setfacl/getfacl`、`token`、`find`、`df`、`link`、`mount`、`approve/reject`、`umount` 分别调用已有 SDK 方法；
  - group 后端对 SDK 不支持的 `chmod`、token 等返回 `UNSUPPORTED`；未知子命令、跨后端复制、路径越界、超过输出预算返回明确错误；
  - FS 执行器只接受结构化调用上下文和已连接 client，不读取环境变量或启动子进程。
- [x] **步骤 2：运行失败测试确认尚未实现的行为，并在修复前复现公开 HTTP 206 被错误接受的问题。**
- [x] **步骤 3：实现最小执行器。** 定义 `AunFsClient`、`AunFsRequest`、`AunFsResult` 和 `AunFsError`；复用 AUN SDK 的 `storage.list/stat/lstat/readBytes/mkdir/remove/rename/copy/find/df/mount/unmount/symlink/setVisibility/setAcl/removeAcl/listAcl/issueToken/revokeToken/listTokens/approveMount/rejectMount` 以及 `group.fs` 对应方法。路径解析拒绝空 AID、绝对本地路径、`.`/`..` 片段和控制字符；默认限制单次文本 256 KiB、列表 512 项、二进制摘要 64 KiB。
- [x] **步骤 4：补充 authority 原始 RPC 适配。** 仅在 storage client 暴露 `call` 时调用 `storage.get_object`，参数包含 owner、default bucket、去前导斜杠的 object key、`consistency: "authoritative"`；否则返回不支持，不静默改用缓存读取。
- [x] **步骤 5：重新运行专项测试和 `git diff --check`。** 专项结果和完整门槛见[验收记录](../../verification/2026-11-04-aun-native-fs.md)。

## Task 2：AUN 插件 CLI、顶层 `mab fs` 与消息兼容入口

**文件：**

- 修改：`src-ts/plugins/aun/index.ts`
- 修改：`src-ts/cli.ts`、`src-ts/cli-commands.ts`
- 修改：`src-ts/plugin.ts`（CLI 服务接口如需公开）
- 测试：`tests-ts/aun-message-fs.test.ts`、`tests-ts/cli-commands.test.ts`、`tests-ts/aun-plugin.test.ts`

- [x] **步骤 1：先写失败测试。** 测试 `mab fs stat ... --as aid --json` 通过控制 API 到 AUN 插件；`mab aun fs ...` 与顶层入口得到同一结果；`ec fs cat ...` 只在 AUN 消息文本完整匹配单条命令时转换；代码块、引用、多条命令、普通聊天和未知参数不执行；普通读取需公开/已授权，写入、删除、ACL、token、mount 需要明确 Owner 确认；消息发送者不能用文本中的 `--as` 改变宿主身份。
- [x] **步骤 2：运行对应测试确认失败。**
- [x] **步骤 3：在 AUN 插件增加 `fs` 命令定义。** `executeCommand` 解析 `fs` 前缀，选择已连接 AID：显式 `--as` 必须属于当前连接；无 `--as` 仅在唯一连接时默认；多连接时拒绝。将 argv 交给 Task 1 执行器，返回现有 `commandResult` 的 `{ ok, message, data }`。
- [x] **步骤 4：增加消息适配器。** 在 `onMessage` 完成签名/来源校验后、普通聊天分流前，识别严格的单行 `ec fs` 命令；拒绝换行、代码围栏、管道、重定向、shell 元字符、未知参数。只读命令可按 AUN 消息授权读取公开对象；写操作回复“需要 Owner 明确确认”，不隐式执行。执行结果通过现有 `sendText` 回原 thread，失败不进入 Agent 聊天。
- [x] **步骤 5：在核心 CLI 增加 `fs` 保留命令，转发到 `/api/plugins/aun/commands`；保留动态插件命令格式，仅认证管理入口可返回 token 和分享链接，运行日志及远端兼容入口不泄露这些值，二进制正文不进入命令 JSON。**
- [x] **步骤 6：运行专项测试、构建和 `git diff --check`。**

## Task 3：个人助理远端 FS 读取迁移

**文件：**

- 修改：`src-ts/plugin.ts`、`src-ts/plugin-manager.ts`
- 修改：`src-ts/plugins/personal-assistant/remote-ability.ts`
- 修改：`src-ts/plugins/personal-assistant/owner-context.ts`
- 修改：`src-ts/plugins/personal-assistant/index.ts`
- 测试：`tests-ts/personal-assistant-remote-ability.test.ts`、`tests-ts/personal-assistant-owner-context.test.ts`

- [x] **步骤 1：先写失败测试。** 注入 fake `AunFsReader`，断言能力索引读取优先 `/.well-known/ability/index.json`，仅在明确不存在时回退 `/ability/index.json`；detail_ref 读取和 owner context 读取使用同一 reader；reader 失败时缓存状态、字节上限和错误语义保持原有行为；测试把 `ec` 可执行文件设为不存在，证明 FS 读取不再启动子进程。
- [x] **步骤 2：运行专项测试确认失败。**
- [x] **步骤 3：在 PluginContext 注入最小 `readAunFile(providerAid, path, options)` 能力，AUN 插件实现为当前 AID 的 SDK reader，并只允许公开或已获授权对象。** 不返回 client，不接受任意 RPC；personal-assistant 仅保存函数引用。
- [x] **步骤 4：改造 remote-ability 和 owner-context 使用 reader。** `ecPath` 只保留旧配置兼容和警告，不参与原生 FS 读取；调用消息、请求查询和 coordination 的 `ec msg/thread` 单独由本计划 Task 5 迁移，不计入 FS reader 的完成范围。
- [x] **步骤 5：运行专项测试、完整 `npm test`、`npm run build:packages` 和 `git diff --check`。**

## Task 4：文档、兼容说明与验收

**文件：**

- 修改：`packages/aun/README.md`
- 修改：`docs/superpowers/specs/2026-11-04-aun-native-fs-design.md`
- 创建：`docs/verification/2026-11-04-aun-native-fs.md`

- [x] **步骤 1：补充 README。** 给出 `mab fs` 的读取和传输示例、AUN 消息兼容边界；附件上传仍走独立 Storage 引用。Task 5 迁移结果及限制见设计文档和验收记录。
- [x] **步骤 2：运行隔离 mock 验收。** 本地测试覆盖 FS、AUN 消息、传输、个人助理远端 Ability 和派活；当前 worktree 不依赖运行中的 `ec` CLI。
- [ ] **步骤 3：在 `.246` 对已安装版本执行只读公开 L1/L3 FS 真机读取和 Ability 闭环。** 本轮未部署测试版本，因此未执行。
- [x] **步骤 4：运行 `npm test`、`npm run build:packages`、`git diff --check` 并记录通过项和未执行项。** 本次只完成代码与本地验证，不发布、不部署。

## Task 5：Ability 远程消息与协调从 ec CLI 迁移

**文件：**

- 修改：`src-ts/plugins/aun/index.ts`、`src-ts/plugins/aun/ability-operations.ts`
- 修改：`src-ts/plugins/personal-assistant/remote-ability.ts`、`coordination.ts`、`tools.ts`、`index.ts`
- 修改：`src-ts/plugin.ts`、`src-ts/plugin-manager.ts`（如需注入窄化的 AUN messaging port）
- 测试：`tests-ts/personal-assistant-remote-ability.test.ts`、`tests-ts/personal-assistant-coordination.test.ts`、`tests-ts/aun-ability.test.ts`

- [x] **步骤 1：先写失败测试。** Ability 发现/发送/查回执经注入的 AUN port 执行，不调用 `execFile`；请求/响应按 `call_id`、`operation_id`、`definition_id`、AID、path 和 TTL 关联；pending/unknown 不自动重发；Discover 按 `aid-ability/2` 和 Provider device 路由。派活限白名单 AID，本地关联 threadId、任务 AID 和状态；发送回执不标记 completed。
- [x] **步骤 2：运行专项测试确认失败。**
- [x] **步骤 3：在 AUN 插件增加窄化 Peer messaging 服务，使用当前身份的 AUN SDK 消息发送和宿主持久请求账本；不向个人助理暴露通用 `client.call`。** SDK 无 request 查询 API 时，本地状态只记 pending/unknown；收到严格关联的加密业务结果后才报告执行状态。
- [x] **步骤 4：将 `RemoteAbilityClient` 改为调用 AUN messaging port；保留 L1/L3 校验、结果 schema 和幂等语义。**
- [x] **步骤 5：将 coordination 派活改为 AUN 消息与本地任务关联；状态接口只显示本地已收到的回复，不伪造远端 thread/history。**
- [x] **步骤 6：运行专项测试和 `git diff --check`。**

## 预期提交顺序

1. `新增 AUN 原生 FS 执行器`
2. `接入 AUN FS CLI 与消息兼容`
3. `迁移个人助理 FS 读取到 AUN`
4. `迁移个人助理 Ability 与派活到 AUN`
5. `记录 AUN 原生 FS 验收`

## 自检结果

- 设计中的 20 类 FS 子命令均在 Task 1 的命令矩阵中列出，后端不支持时有明确 `UNSUPPORTED` 路径。
- 原有附件上传没有被错误合并进 `cp`；Task 4 明确继续使用 Storage 附件引用。
- AUN 消息兼容范围已按用户确认收窄为单条明确 `ec fs`，没有本机 `ec` 替换或模型字符串执行。
- `remote-ability` 中的 `ec msg` 和 `coordination` 中的 `ec thread` 由 Task 5 单独迁移并验证。
- Task 5 专门覆盖 Ability 发送/结果及 coordination 的 ec msg/thread 路径，不把它们错误归入 FS Reader 任务。
- 复用根项目已有的 `yaml@2.9.1`，为 AUN 独立包补声明直接运行依赖；不使用 shell 执行用户输入。运行日志不记录 token、私钥或原始聊天内容；任务正文及已收到回复仅按功能要求保存在本地受限权限账本。
