# AUN 图片与文件传输核查及接入建议

日期：2026-10-19。本文保留实施前代码核查与设计依据；用户确认后已按[实施计划](../plans/2026-10-19-aun-attachments.md)完成 TypeScript 接入，最终验收见文末。

## 结论

AUN 协议和 SDK 已支持图片与通用文件，EvolCore 已有收发实现。核查时 bridge 的 `feat/aun-no-ec` 基线只转发文本；本轮实现后已贯通 AUN 与 WorkBuddy 的图片、文件双向传输及原话题回复。

应复用 SDK 的 Storage VFS 和 AUN 标准附件 payload。仅发送文件名、下载链接文本或本地路径，不等于完成图片展示与文件传输。

## 参考版本与只读范围

| 仓库 | 更新结果 | 本次读取版本 |
| --- | --- | --- |
| `~/dev-lih/kite`，SDK 位于其 `aun-sdk-core/` 子目录 | `git pull --ff-only` 成功，从 `1f03bf2d` 快进 | `57e275e0`，分支 `master_1.0.0` |
| `~/dev-lih/evolcore` | pull 已 fetch，合并因本地修改被 Git 拒绝；未 stash、reset 或覆盖 | 通过 `git show origin/main:<路径>` 读取最新远程 `e6c777e5`；本地仍为 `c2fdabfe` |
| bridge 的 `.claude/worktrees/aun-no-ec` | 本次核查基线 | `c6bc3a0`，分支 `feat/aun-no-ec` |

用户提供的 SDK 目录名为 `aun-core-sdk`，实际目录名为 `aun-sdk-core`，Git 仓库根是它的父目录 `kite`。

EvolCore 阻止合并的本地文件包括 `.gitignore`、`docs/evolcore-install-script.md`、`package.json`。这些本地修改全部保留。两个参考仓库均未修改代码或生成构建产物。豆包工作树不属于本次修改范围。

## bridge 实施前调用链

1. `src-ts/plugins/aun/messages.ts` 的 `normalizeAunMessage` 只读取字符串 payload 或 `payload.text`；无正文的附件消息直接被过滤。
2. `src-ts/plugins/aun/index.ts` 的 `onMessage` 构造 `ChannelMessage`，回复固定发送 `{type: "text", text}`，已有 `thread_id` 透传。
3. `src-ts/plugin-manager.ts` 的入口只把 `task`、`sessionId` 交给 Agent，并调用 `message.reply(response.text)`。
4. `src-ts/agent.ts` 的 `AgentRequest` 和 `AgentResponse` 均无附件字段；`src-ts/channel.ts` 也没有附件回复接口。
5. WorkBuddy 的 `direct()` 返回字符串，只读取 `[data-assistant-content].innerText`，以 `conversation-finished-footer` 判断完成；未获取图片字节、文件节点或下载内容。

因此，只修改 AUN 发消息的 JSON 不足以完成需求。生成端提取、公共响应转发、Storage 上传和接收端展示必须连通。

## SDK 的权威接口

参考 `kite/aun-sdk-core/docs/sdk/09-payload-reference.md`：

- 图片使用 `payload.type = "image"`，文件使用 `payload.type = "file"`；不能把业务类型放在 `message.send` 的顶层参数中。
- 二进制先上传，消息中放 `payload.attachments` 引用，不直接嵌入大块 Base64。
- 引用可含 `url`、`owner_aid`、`bucket`、`object_key`、`filename`、`content_type`、`size_bytes`、`sha256`。
- 长期对象引用与临时下载票据是两类地址；下载应通过 Storage 授权流程获取可用地址。
- 话题字段继续放在 payload 内，随消息加密保护。

推荐使用 `client.storage`，源码为 `ts/src/storage/vfs.ts`：

| 接口 | 用途 |
| --- | --- |
| `writeBytes(path, data, options)` | 内存内容上传，SDK 编排预检、秒传、小对象及大对象上传 |
| `uploadFile(localPath, remotePath, options)` | 上传与 SDK 同一机器上的文件 |
| `readBytes(path, options)` | 获取对象内容 |
| `downloadFile(path, localPath, options)` | 下载为本地文件，可校验完整性 |

bridge 当前依赖 `@agentunion/fastaun@0.5.18` 已有上述 VFS 方法。最新源码中的新增行为仍需与该安装版本逐项核对，不能以参考仓库更新替代 npm 依赖升级验证。

## EvolCore 已有实现

以下路径均按远程 `e6c777e5` 核查：

| 文件与入口 | 已实现的行为 |
| --- | --- |
| `src/aun/msg/upload.ts` 的 `uploadBufferAndBuildPayload` | 校验非空与大小、SHA-256、随机对象目录、存储键清理、SDK 上传、构造标准附件引用 |
| 同文件的 `uploadFileAndBuildPayload` | 读取本地文件后复用内存上传；当前大小上限为 256 MiB |
| `src/channels/aun.ts` 的 `sendFile` / `sendImage` | 将输出加入 outbox，上传后发消息，处理断线与失败 |
| `processAttachments` / `downloadAttachment` | 下载票据、有限重试、哈希校验；图片交给视觉输入，其他文件落盘并交给可读文件的 Agent |
| `applyReplyContextToPayload` | 保留话题和原消息关联，避免附件回复丢失上下文 |
| `src/core/message/response-engine.ts` | 处理 `[SEND_FILE:...]` 文件标记；主动模式支持 Agent 通过 `ctl file` 发文件 |

EvolCore 的文件路径出口依赖其 Agent 与通道进程可访问同一文件。bridge 的 WorkBuddy 可能在远程 Windows、bridge 在 Linux；不能直接让 Linux 读取 Windows 路径，也不能只解析模型输出的任意路径就上传。

## 存储权限不能直接照搬

EvolCore 当前 `uploadBufferAndBuildPayload` 调用 `storage.writeBytes` 时显式使用 `public: true`。这可以让接收端按对象引用下载，但附件本体公开可读；消息加密不等于附件本体加密。

最新 SDK 文档 `docs/sdk/09-storage-rpc-manual.md` 明确：普通个人私有对象向指定 AID 分享，应使用 `storage.create_share_link` 并显式设置 `allowed_aids: [peerAid]`。普通路径 ACL 的 `r` 授权不能替代这类下载分享。省略 `allowed_aids` 默认允许任意 AID。

建议默认私有上传，再创建限定原对端的分享引用。分享链接的鉴权、有效期，以及目标 AUN 客户端是否识别该引用，必须联调后再确定为可用方案。分享失败应明确报错，不能自动改为公开上传。日志不得记录分享令牌或带令牌的完整 URL。

## 最小接入建议

优先完成“桌面 Agent 生成附件 → 原 AUN 话题展示或下载”的出站闭环，再单独接入入站图片与文件。相较于只新增图片专用字段，统一附件字段能让图片和 PDF、表格、压缩包共用上传及转发流程；相较于把所有链接视为附件，只接受明确产物可避免抓取普通引用链接。

建议公共响应增加可选 `attachments`，每项包含实际字节、原始文件名、MIME 和展示种类。AUN 协议字段只留在通道内部，Agent 插件不拼接 Storage RPC。已有文本 Agent 保持兼容。

| 修改位置 | 需要完成的部分 |
| --- | --- |
| `src-ts/agent.ts` | 统一图片与文件响应；明确出站字节来源 |
| `src-ts/channel.ts` | 可选附件回复能力；不支持附件时明确反馈 |
| `src-ts/plugin-manager.ts` | 在同一请求中转交文本和附件，不能静默丢弃附件 |
| `src-ts/plugins/aun/index.ts` | 校验、私有上传、授权分享、标准 payload、原对端与话题关联、失败反馈 |
| `src-ts/plugins/workbuddy/cdp-client.ts` | 根据实测的本轮产物节点提取文件，获取真实字节；禁止把历史消息或图标当产物 |
| `src-ts/plugins/workbuddy/index.ts` | 返回附件，保持当前串行队列和会话控制行为 |
| 对应测试与插件打包 | 验证转发、兼容、权限、失败与打包结果 |

存储键应使用随机目录和 ASCII 安全文件名；原始中文文件名保留在 `filename` 中。图片展示种类需结合字节识别，不仅依赖扩展名。图片和普通文件混合时按展示种类分别发送，保留相同话题与原消息关联。

第一轮不移植 EvolCore 的整个 outbox 子系统，但必须明确上传失败、发送失败与部分成功的结果，不得显示“已发送”却没有消息。重试发送应复用已上传引用，避免反复上传。

入站另需贯通 `normalizeAunMessage → ChannelMessage → AgentRequest → WorkBuddy 上传/视觉入口`，包括下载权限、大小限制、完整性校验与临时文件清理。只取消空正文过滤或加入“收到文件”提示，不能宣称已支持入站附件。

## 验证记录与验收要求

2026-10-19 通过已配置的 SSH 和 CDP 对 WorkBuddy 进行只读检查：编辑器存在，当前任务的消息、回复、图片、链接节点均为零。没有发送测试提示，也没有完成图片生成、文件下载或 AUN 回传的现场验收。

后续现场验收应在 WorkBuddy 专用测试任务生成自有 PNG 和文本文件，确认可取得真实字节；再经测试 AID 的既有话题发回，验证图片显示、文件下载、哈希一致，且另一话题不收到该回复。测试不得切换用户正在执行的任务或向未指定联系人发送消息。豆包继续在其自己的工作树测试。

本次运行 `npm run build` 失败：`src-ts/plugin-manager.ts:1` 引用的 `./agent-availability` 在当前基线中缺失，报 `TS2307`。这是现有基线问题，未从其他工作树复制未提交文件来绕过。本文为文档变更，不改变运行行为；完成时检查 `git diff --check`。

自动验证至少覆盖：纯附件消息、原话题、中文文件名、大小边界、图片内容校验、限定对端分享、上传或分享失败、不支持附件的通道明确报错、旧文本插件兼容。端到端完成前不能把公共接口测试通过当作 WorkBuddy 附件能力已经可用。

## 最终实现与现场验收

2026-10-19 已在 `feat/aun-no-ec` 完成 TypeScript 实现：公共附件字节模型、插件能力检查与转发、AUN 私有上传及限定对端分享、入站完整性校验，以及 WorkBuddy CDP 附件输入和本轮产物提取。恢复构建所需的可用性模块来自既有提交 `42a2fe5`，未移植豆包实现。

入站通过 SDK 分享读取；无分享令牌时仅接受发送对端自己的对象。SDK 返回的下载票据最多允许三次 HTTPS 跳转，每跳重新校验地址、不携带 AID 凭据，并维持统一超时、流式大小限制和哈希校验。

WorkBuddy 图片由 File/DataTransfer 投递；通用文件先通过桌面已有适配器写入 Windows 临时目录，并在完成或失败时清理。附件标签出现不代表上传已完成，因此正文校验后等待发送按钮可用再点击。页面异步调用保持 Promise 引用，避免 CDP 等待期间被回收；产物只从本轮消息对应的任务与请求提取。

真实闭环使用已有自有身份 `devproj.agentid.cn → agentbridge-b.agentid.cn`，通过已配置远端 WorkBuddy 运行：

| 验证项 | 实测结果 |
| --- | --- |
| AUN → WorkBuddy | 文本文件与 32×32 红色 PNG 实际进入任务；回复包含文本文件中的校验标记 |
| WorkBuddy → AUN 文件 | `e2e-result.txt`，22 字节，发送为 `file` 并由对端重新下载验证 |
| WorkBuddy → AUN 图片 | `e2e-result.png`，96 字节，发送为 `image`，下载字节与原 PNG 完全一致 |
| 完整性 | 两项回传 SHA-256 均与桌面读取值一致，详见实施计划 |
| 话题隔离 | 主话题收到文件和图片；另一话题只收到自身 `/help` 文本回复 |
| 自动验证 | `npm test` 267 项全过，含独立插件打包检查；`git diff --check` 通过 |

现场发现并修复附件处理与发送按钮之间的异步时序问题；先验证新增用例失败，再修复，WorkBuddy 44 项相关测试和真实闭环均通过。SDK 与 EvolCore 只读，豆包工作树未改动。

当前边界：本轮只实测 WorkBuddy CDP；CLI 附件请求明确拒绝。图片按标准 AUN `image` 消息传输，已验证接收和下载字节，未逐一验证各 AUN 客户端的缩略图界面。文件和图片入口依赖 WorkBuddy 当前桌面适配器与产物面板属性，桌面版本改变后可能需要更新 WorkBuddy 插件。附件上限为单项 32 MiB、单条 8 项及总计 64 MiB，出站分享有效期为 24 小时。
