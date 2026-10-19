# AUN 图片与文件传输实施计划

> **执行要求：** 使用 `subagent-driven-development` 或 `executing-plans` 逐项执行，先编写失败测试，再实现并验证；完成记录填写在本文。

**目标：** 使用 TypeScript 打通 AUN 与 WorkBuddy 的图片、文件收发，并保留原对端、话题及会话隔离。

**架构：** 公共请求与响应使用附件字节，通道负责协议与存储。AUN 使用 SDK Storage VFS 私有上传和限定对端的分享，入站由 VFS 下载并校验。WorkBuddy 在其桌面上下文中上传输入文件、提取本轮产物，公共代码不读取模型输出的任意本机路径。

**技术：** TypeScript、Node.js 内置测试、现有 CDP WebSocket、`@agentunion/fastaun@0.5.18`，不增加依赖。

## 文件职责

- `src-ts/agent.ts`、`channel.ts`：公共附件输入输出及通道回复能力；兼容豆包分支已提交的 `AgentImage` / `images`。
- `src-ts/attachments.ts`：字节、文件名、数量、大小、图片内容验证，供通道和 WorkBuddy 共用。
- `src-ts/plugin.ts`、`plugin-manager.ts`、`channel-sessions.ts`：附件能力检查、完整转交、禁止将带附件正文误判为会话命令。
- `src-ts/plugins/aun/attachments.ts`：标准引用解析、VFS 下载与完整性校验、私有上传与分享引用。
- `src-ts/plugins/aun/messages.ts`、`index.ts`：纯附件入口、原话题回复和可见错误。
- `src-ts/plugins/workbuddy/cdp-client.ts`、`index.ts`：桌面文件输入和本轮产物输出，保持队列及会话行为。
- `scripts/build-packages.mjs`：独立插件携带公共附件验证模块。
- 对应 `tests-ts/*.test.ts`：协议、权限、完整性、转发及桌面适配回归。
- 构建基线只复用 `42a2fe5` 已提交的 `agent-availability.ts` 及测试和必要导出，不移植豆包功能。

## 任务 1：恢复构建基线

- [x] 读取 `git show 42a2fe5:tests-ts/agent-availability.test.ts`，将该已提交回归测试加入本分支，运行 `npm run build`，确认现有缺失模块错误。
- [x] 读取并复用 `git show 42a2fe5:src-ts/agent-availability.ts`；WorkBuddy 的 `findExecutable` 增加既有实现的导出，不改变查找行为。
- [x] 运行 `npm run build` 和 `node --test dist/tests-ts/agent-availability.test.js`，预期构建通过、可用性检查通过。

## 任务 2：公共附件与转发

- [x] 增加失败测试：图片字节不匹配、空文件、越界大小、中文文件名、旧文本插件兼容、附件插件能力不足明确失败。
- [x] 使用下列公共类型，旧 `images` 在转发时转为 `kind: "image"`，不要求旧图片插件升级：

```ts
export interface AgentImage { data: Uint8Array; filename: string; contentType: string }
export interface AgentAttachment extends AgentImage { kind: "image" | "file" }
// AgentRequest.attachments?: AgentAttachment[]
// AgentResponse.attachments?: AgentAttachment[]; images?: AgentImage[]
// ChannelMessage.attachments?: AgentAttachment[]
// ChannelMessage.replyAttachments?: (items: AgentAttachment[], text?: string) => Promise<void>
// Plugin.attachmentInput?: boolean
```

- [x] 统一限制：每个文件 32 MiB，每条消息 8 个文件、合计 64 MiB；保留原始 basename，禁止空名、控制字符；对象键另行转换为 ASCII。图片以 PNG、JPEG、WebP 的内容签名与 MIME 一致为第一轮展示范围，其余内容按文件传输。
- [x] `plugin-manager.ts` 将附件连同 task/sessionId 转给支持附件的 Agent；响应交给 `replyAttachments`；通道不支持时给出可见错误，不静默丢弃。
- [x] `channel-sessions.ts` 对带附件请求不执行 `/new` 等会话命令，正常排队；测试相同话题串行与不同话题的隔离。
- [x] 运行公共附件、插件管理器和会话测试，预期全通过。

## 任务 3：AUN 附件收发

- [x] 增加失败测试：纯附件不丢弃、允许来源过滤不变、无效引用拒绝、大小或哈希不符拒绝、正确向 VFS 传 owner/bucket/token。
- [x] 入站仅接受可定位的 Storage 引用，下载前查询元数据、限制大小，读取后再次校验长度、哈希及图片字节。分享 token 只从与 owner/object_key 一致的 URL 提取，不抓取任意正文 URL；无 token 时只接受对端自己的对象。
- [x] 增加失败测试：中文原名保留、对象键 ASCII、私有上传、`allowedAids: [peerAid]`、分享失败不发送附件也不转公开、原 thread/ref 保留、混合图片文件分开发送。
- [x] 出站使用 `client.storage.writeBytes` 与 `client.storage.lowlevel.createShareLink`。上传采用 `{public:false, overwrite:false}`；share 有效期 24 小时；在 payload 中保留 `owner_aid/bucket/object_key/url/filename/content_type/size_bytes/sha256`，URL 使用可提取 token 的 path 格式并校验服务端结果。
- [x] 附件消息使用 `encrypt:true`；失败不得为附件重试明文。上传/分享失败和发送部分成功给出可见错误；同一次重试复用已上传引用，不重传字节。保留既有纯文本回复行为。
- [x] 运行 AUN、公共转发测试与 `git diff --check`。

## 任务 4：WorkBuddy 桌面适配

- [x] 通过已配置 SSH/CDP 检查空白测试任务及文件输入节点；发送仅涉及自有测试文件的任务，记录本轮产物节点与真实读取方式，不输出登录参数和正文隐私。
- [x] 增加失败测试：只收集本轮消息的实际产物、无正文附件可完成、旧消息/头像/普通引用链接排除、下载失败不能变成成功文本。
- [x] `WorkbuddyClient` 增加可选 `complete` 结构化响应和附件输入；保留 `direct` 文本兼容。上传使用页面 File/DataTransfer 或实测上传入口，把实际字节送给桌面，而不是传 bridge 本机路径；发送前等待附件处理完成。
- [x] 产物在桌面页面上下文读取或通过已核验的本机文件接口读取；仅访问本轮明确文件产物，限制大小、类型、次数。远程 Windows 路径不能交给 Linux fs 读取。
- [x] WorkBuddy 插件声明附件输入能力，保持现有 queue、`/new`、专家选择与旧会话保护；CLI 无附件支持时明确拒绝，不丢文件继续执行。
- [x] 独立打包包含共用附件文件；运行 WorkBuddy 与打包回归测试。

## 任务 5：审查、真实验收与提交

- [x] 运行 `npm test` 和 `git diff --check`；按需求审查后再做质量审查，修复影响功能的问题。
- [x] 选择自有测试 AID（沿用已有测试身份，不向其他联系人发送），启动本分支的隔离 AUN/WorkBuddy 测试入口；不切换正在执行的桌面任务。
- [x] 从 AUN 发带图片/文件的请求到 WorkBuddy，确认桌面实际收到附件；再要求生成自有文本文件和 PNG，确认原话题回信的附件可下载、哈希一致、图片类型正确。
- [x] 用另一话题确认回复路由不混入主话题；附件消息发送与实际下载分别记录，不能用模拟测试代替现场验收。
- [x] 关闭测试入口与 SSH 隧道，删除自建临时凭据和测试文件；保留用户桌面产物及必要验收记录。
- [x] 更新本文的执行与实测结果，中文提交代码与文档。只在 `feat/aun-no-ec` 提交，不修改 SDK、EvolCore 或豆包工作树。

## 执行记录

计划于 2026-10-19 写入，用户已确认上游设计并授权直接实施与 WorkBuddy 最后收发验证。现场若有产品接口限制，应记录实际失败步骤并继续完成可验证代码，不能声称完整验收通过。

## 实施与验收记录

- `npm test`：267 项通过；`git diff --check`：通过。
- 现场闭环：AUN 入站文本和 32×32 PNG 被 WorkBuddy 实际读取；WorkBuddy 生成 `e2e-result.txt` 与 `e2e-result.png`，回传后文件 SHA-256 分别为 `d49cf62af10bc888025d2eba9ff01f7ce52d36f7a08083f3cd156344650f0a01`、`f6a996480096b673a0b79ff45d7d2c95e3962ce3c4a5d4a3a5532736beede47d`，与桌面产物一致。
- 另一话题只收到自身的文本消息，未收到主话题附件；现场测试入口、临时文件和 SSH 隧道已关闭。
