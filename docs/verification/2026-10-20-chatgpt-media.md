# ChatGPT/Codex 附件传输验证

验证日期：2026-10-20。只连接 `m2lih@100.98.44.120` 的现有桌面 CDP，不重启桌面，不调用收费生成接口。早期桌面验证未更新插件；正式 AID 验证前由整合流程通过官方接口安装候选核心 1.0.35、ChatGPT 插件 1.0.8，并核对实际 `cdp-client.js` 哈希。

## 自动验证

本次 `npm test` 完成 TypeScript 编译、插件打包和全量 337 项测试，全部通过；`git diff --check` 通过。

`tests-ts/chatgpt-plugin.test.ts` 的 24 项测试覆盖附件输入透传、结构化输出保留、文件/图片/视频字节回读、空正文附件回复、原生投递脚本编译、路径和会话隔离、读取前检查大小、失败清理及原始错误保留。原生输出脚本在隔离 VM 中执行，模拟 IPC 元数据与桌面文件服务；视频使用 5 MiB 测试字节，检查每次 CDP 返回的 Base64 不超过 256 KiB、分块重组完整以及读取中切换会话立即失败。另验证 `source: null`、空 `origin` 的桌面原生回应兼容，拒绝其他来源、非空来源域及错误请求 ID，且每次使用不同的随机请求 ID。

输出先限定本轮随机目录和精确助手消息，再读取原生元数据，要求 `isFile`、正整数大小及本轮创建时间；超过限额不会读取二进制。二进制由 `appServices.workspaceFiles.read` 的 `blob` 表示读取，接口自身没有大小限制参数，因此读取前检查元数据，缓存前检查精确 Base64 长度，分块重组后检查字节数、编码与通用附件规则。文件在元数据检查后发生大小变化时拒绝返回。打包脚本同时复制 `attachments.js`，独立插件包可加载附件校验依赖。

桌面原生文件引用元素的 `data-prompt-link-href` 与普通链接均受相同路径限制。首轮侧栏仍使用 `client-new-thread` 占位 ID 时，只有主机和占位 ID 均未变化、本轮用户消息已确认提交、新助手消息仅有一个合法会话 UUID，才允许映射到该 UUID；多会话、未提交或侧栏 ID 变化均拒绝。分块长度先检查安全整数与上限，缓存清理同时失败时保留读取主错误。

## 真实桌面观察

- 桌面原生 `appServices.workspaceFiles.createTemporaryFile` 与 `releaseTemporaryFile` 接口存在，可接收文件字节；入口按当前页面 bundle 动态定位，没有写死 hash。
- 图片的 `ClipboardEvent('paste')` 可显示附件预览。普通文本文件需要 `File.path` 指向原生临时文件，仅构造浏览器 `File` 会被忽略；补上路径后观察到桌面向模型主机 `.codex/attachments/...` 写入文件的原生请求。该路径交给桌面原生上传流程，没有直接把 Windows 本地路径交给 Linux 模型；输出读取参数使用活动会话的 `hostId`，从该模型主机读取本轮目录。
- `vscode://codex/read-file-metadata` 对探测文本文件返回 `createdAtMs`、`mtimeMs`、`isFile: true` 和 `sizeBytes: 19`，确认创建时间字段真实可用。
- 远端模型工作区曾遇到工具连接持续重试；已停止该探测轮次，改用独立的 Windows 本地模型会话，未重启桌面或更改用户配置。
- `2026-10-20T11:26:16.391Z` 发起的真实三附件轮次已提交文本、PNG 和现有 MP4。随机标记仅放在文本附件中，模型最终准确报告 `CHATGPT_RANDOM_MARKER_e496bffc-9cd2-4855-b4cf-1968a77652ff`，并报告已原样复制三个附件。PNG 经桌面粘贴后被重命名为 `codex-clipboard-ebabe81f-d9d0-4186-a8f0-8e1ff9284ad5.png`。
- 该轮模型完成后 CDP 没有断开，但 `direct` 只返回文字和空附件列表。实际文件链接是带 `data-file-reference`、`data-prompt-link-href` 的 `span`，原选择器未识别；本次已补支持，且不放宽本轮随机目录限制。
- 元数据回读超时的根因是原生桥使用 `window.dispatchEvent(new MessageEvent('message', { data }))`，回应的 `source` 为 `null`、`origin` 为空，原先只接受 `source === window` 而忽略成功回应。修复后严格匹配本次随机请求 ID，并兼容这两种来源。
- 此前直接返回整段视频时 WebSocket 断开，现改为页内缓存和 256 KiB Base64 分块。`read-file-binary` 对该 5 MiB MP4 仍无回应，改用同一桌面已有的 `workspaceFiles.read` 后，三个文件的原生回读分别耗时 47、45、79 毫秒。
- `2026-10-20T11:55:28.841Z` 使用编译后的生产 `readArtifacts` 只读回查同轮输出，先确认本轮用户消息、精确助手消息、侧栏占位 ID 与 `local` 主机均未变化，再读取三个文件。本地共取得 29 个分块，单块最大 262,144 个 Base64 字符；全部输出大小与 SHA-256 均和输入一致，没有再发送模型任务。
- 最后检查输入框仅有空白，附件移除按钮数量为 0，未遗留探测附件。

真实轮次的输入和输出如下。所有哈希均由发送端或回读端对实际完整字节本地计算。

| 类型 | 输入/输出字节数 | 输入 SHA-256 | 输出 SHA-256 |
| --- | ---: | --- | --- |
| 文本 | 58 / 58 | `0cea02e11e6e05d65f48136694b93f86ad43ddc6364c346667d4c3bc655cfb71` | `0cea02e11e6e05d65f48136694b93f86ad43ddc6364c346667d4c3bc655cfb71` |
| PNG | 97 / 97 | `becf0cf30d6978325d9ccdea315923e2dbbf7e591c2857b92b5f82e41957bb98` | `becf0cf30d6978325d9ccdea315923e2dbbf7e591c2857b92b5f82e41957bb98` |
| MP4 | 5,287,422 / 5,287,422 | `3efe0068020113fe767464a5330b41e183fa0b9a5500bedbff7cb53d3d5a1427` | `3efe0068020113fe767464a5330b41e183fa0b9a5500bedbff7cb53d3d5a1427` |

本机验证脚本为 `/tmp/chatgpt-media-output-readback.cjs`，完整结果为 `/tmp/chatgpt-media-output-readback-evidence.json`，其中 `sha256Match: true`。会话为 `local:client-new-thread:0de373c1-41ce-41eb-9f7c-534cce77c72b`，助手会话 UUID 为 `01a1590b-7a2a-7022-981c-34668be9ad8e`，最终消息为 `msg_091ee90347995c1a016ad74ff1bff48190ae9713c466879d3d`，输出目录为 `agent-bridge-chatgpt-a78c9f6b-29df-4557-888f-d05cdec51a7c`。

## 正式 AID 首次验证与失败定位

正式脚本使用仓库 SDK 0.5.18 和整合区编译后的 `uploadAunAttachments`、`normalizeAunMessage`、`downloadAunAttachments`；只接受来源 `codexapp.agentid.cn` 且 `thread_id` 精确匹配的回传，按消息 ID、文件名和真实 SHA-256 去重。随机串仅存在于 TXT 附件中，PNG 和 5,287,422 字节 MP4 均复用既有文件，不生成媒体。

`2026-10-20T12:17:39.196Z` 已通过 `devproj.agentid.cn → codexapp.agentid.cn` 发送一次三附件，话题为 `chatgpt-aid-formal-783321a4-31f5-4eb6-be03-58e86020f2ea`，发送消息 ID 为 `m-fb682b41caae459d816c62b687f29a22`。发送前桌面同一 `local` 验收会话空闲、无草稿、无附件及缓存。`12:18:08.447Z` 正式 AID 收到文本失败反馈“附件处理失败：ChatGPT 新会话身份尚未确认，未读取输出附件”，未收到附件，未重发。

只读检查确认本轮模型已准确读出 TXT 校验串，并把三个附件复制到本轮目录 `agent-bridge-chatgpt-d6b49b20-259d-4d94-bc99-0b0796a9e9e3`。精确助手消息为 `msg_091ee90347995c1a016ad75bf7b6a88190968f983f9df958cb`，会话 UUID 仍为 `01a1590b-7a2a-7022-981c-34668be9ad8e`。失败根因是长用户气泡在正文之外追加 `…` 和 `Show more` 展开按钮文字；原来的整个 `innerText` 精确比较把已提交消息误判为未提交。

修复只从 `[data-markdown-text-tone="user-message"]` 读取正文，无该节点时兼容旧气泡；去掉空白差异后仍精确比较完整提示词。主机、侧栏占位 ID、唯一会话 UUID、精确消息和随机目录检查均保留。新增回归测试实际执行生产轮询脚本：修复前因 `submitted: false` 失败，修复后长气泡提交判定通过，追加其他正文仍判为未提交。回归命令为 `npm run build && node --test --test-name-pattern='折叠长用户消息|首轮占位会话' dist/tests-ts/chatgpt-plugin.test.js`。

`2026-10-20T12:27:58.230Z` 在精确正文、会话及消息确认后，使用生产 `readArtifacts` 只读补取同轮三个文件，独立落盘后逐字节和 SHA-256 均相同，仍为 29 块、单块最多 262,144 个 Base64 字符。TXT 为 53 字节、哈希 `dd11087a19091549457997bf22cb228e0540d718492956c95ca6b622889107a0`；PNG、MP4 哈希与上表相同。此补取没有发送模型请求，也没有补传 AID，不视为正式闭环成功。

本机原始证据为 `/tmp/chatgpt-aid-formal-yufRh2/result.json`、`dom-observation.json`、`desktop-readback.json`；输入及补取输出分别落盘于该目录的 `input/`、`desktop-output/`。仓库保留不含随机串、分享令牌或地址的结构化记录：[正式 AID 证据](2026-10-20-chatgpt-aid-formal.json)。

## 修复后正式 AID 闭环通过

修复通过回归后，整合流程通过官方 API 热更新 ChatGPT 候选 1.0.8，未重启桌面。远端实际 `cdp-client.js` SHA-256 为 `bfd37052625c1732224838087edfdf279855635734f356006249734effdeb0dc`，`index.js` 为 `03428457ca7eee05b4d6f43a0fe422d252443d9971f93486c3390fba544c7e66`，与最终独立包一致。运行时清单、npm 清单及插件 JSON 均为 1.0.8。

只执行一次授权复验，逐字节复用首次输入的 TXT、PNG、MP4，使用新的唯一话题 `chatgpt-aid-formal-b17cf905-0a78-4ee7-8ec0-58e63055e605`。`2026-10-20T12:35:43.536Z` 经正式 SDK 发往 `codexapp.agentid.cn`，消息 ID 为 `m-383497e73c534965a22a1104c4a708f6`。`12:36:12Z` 起从该来源、该话题收到三条正式回传，SDK `payload.type` 分别为 `file`、`image`、`video`；三个实际文件名也都与输入相同。TXT 校验串在回复中匹配，提示词始终未包含该串。

使用整合区生产 `normalizeAunMessage` 解析引用、`downloadAunAttachments` 下载，在独立 `output/` 目录落盘后重新读取，逐个计算 SHA-256 并执行 `Buffer.equals`，全部一致。5 MiB MP4 触发 SDK `storage.get_object` 的 65,536 字节内联限制后，生产 helper 自动使用下载票据成功获取完整文件，没有手动替换引用、绕过校验或单独补传文件。`2026-10-20T12:36:13.684Z` 正式闭环验收通过；完成后仍在同一 `local` 验收会话，输入框无草稿、无附件、无 Stop 按钮、无残留验收缓存。

| 文件 | SDK 回传类型 | 输入/输出字节数 | 输入与落盘输出 SHA-256 | 逐字节比较 |
| --- | --- | ---: | --- | --- |
| `chatgpt-formal.txt` | `file` | 53 / 53 | `dd11087a19091549457997bf22cb228e0540d718492956c95ca6b622889107a0` | 相同 |
| `chatgpt-formal.png` | `image` | 97 / 97 | `becf0cf30d6978325d9ccdea315923e2dbbf7e591c2857b92b5f82e41957bb98` | 相同 |
| `chatgpt-formal.mp4` | `video` | 5,287,422 / 5,287,422 | `3efe0068020113fe767464a5330b41e183fa0b9a5500bedbff7cb53d3d5a1427` | 相同 |

完整本机复验证据为 `/tmp/chatgpt-aid-formal-tBZvT3/result.json`，输入及正式 AID 回传落盘分别位于同目录 `input/`、`output/`；仓库结构化证据同时保留首次失败和修复后成功记录。闭环覆盖 `devproj.agentid.cn → codexapp.agentid.cn → devproj.agentid.cn` 的正式 SDK 发送、生产入站、桌面文件复制、生产产物读取、正式回传、生产下载和独立落盘校验。

MP4 字节往返一致只证明文件传输，本次没有验证模型理解视频画面或音频内容。全程没有生成图片或视频。
## 普通文件 MIME 兼容与往返验证

- `devproj.agentid.cn` 向 `codexapp.agentid.cn` 发送普通文件时，曾因附件引用的 `content_type` 为空而报 `AUN 附件 MIME 类型无效`。修复后从存储元数据读取 MIME，缺失时使用 `application/octet-stream`；带 `charset` 的 MIME 按基础类型比较，大小和哈希校验仍保留。
- ChatGPT 文件回读兼容 Electron 原生 `fetch-response` 的 `source: null`、空 `origin` 响应，并继续按本次随机请求 ID 匹配，拒绝其他来源。
- 该修复此前已部署并重载 AUN 1.0.30、ChatGPT 1.0.8；部署备份目录为远端 `C:\Users\M2LIH\.mab\chatgpt-file-backup-20261020-200217`。
- 2026-10-20 20:15（北京时间），通过 `devproj.agentid.cn → codexapp.agentid.cn → devproj.agentid.cn` 完成普通文件往返。输入引用的 MIME 故意留空，校验串仅放在文件正文；模型正确读出校验串，并以 `type: file`、`content_type: text/plain` 回传文件。

| 项目 | 发送与接收结果 |
| --- | --- |
| 文件名 | `文件传输验证.txt`，一致 |
| 大小 | 50 字节，一致 |
| SHA-256 | `4a7c4252047f7d4b9c7aa47246fdb2c5a7e62acaa84400e0bd8e6b0b67e8cb1d`，一致 |

当时的 `npm test` 通过 338 项，覆盖空 MIME、带参数 MIME、类型及哈希不一致拒绝、Electron 原生响应兼容和外站响应拒绝。该次验证证明 AUN 会话附件字节往返一致；未人工验证前端文件卡片显示，也未重新测试图片和视频往返。

2026-10-21 11:31（北京时间）再次经 `devproj.agentid.cn → codexapp.agentid.cn → devproj.agentid.cn` 验证普通文件。只发送 93 字节 TXT，在既有本地 ChatGPT 会话中执行，不创建或生成媒体；回传正文包含附件内随机校验串，收到的 `type: file` 附件文件名、MIME、字节数和 SHA-256 均匹配，逐字节比较一致。测试话题为 `chatgpt-ordinary-file-5c8fd7da-5224-492a-9e19-820a20131ca5`，SHA-256 为 `f5e5417481656a54a186e586a102ac602f7cdb1c0dd08946dccc5305123d62ac`。结束后恢复并确认原会话仍空闲、无草稿、无附件及缓存。
