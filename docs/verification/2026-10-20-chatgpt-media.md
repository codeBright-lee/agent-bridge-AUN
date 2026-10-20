# ChatGPT/Codex 附件传输验证

验证日期：2026-10-20。只连接 `m2lih@100.98.44.120` 的现有桌面 CDP，不更新生产插件、不重启桌面或守护进程，不调用收费生成接口。

## 自动验证

本次 `npm test` 完成 TypeScript 编译、插件打包和全量 336 项测试，全部通过；`git diff --check` 通过。

`tests-ts/chatgpt-plugin.test.ts` 的 23 项测试覆盖附件输入透传、结构化输出保留、文件/图片/视频字节回读、空正文附件回复、原生投递脚本编译、路径和会话隔离、读取前检查大小、失败清理及原始错误保留。原生输出脚本在隔离 VM 中执行，模拟 IPC 元数据与桌面文件服务；视频使用 5 MiB 测试字节，检查每次 CDP 返回的 Base64 不超过 256 KiB、分块重组完整以及读取中切换会话立即失败。另验证 `source: null`、空 `origin` 的桌面原生回应兼容，拒绝其他来源、非空来源域及错误请求 ID，且每次使用不同的随机请求 ID。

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

## 尚未证实的链路

尚未完成真实 AID 请求的附件载荷类型、最终附件回传及输入输出 SHA-256 一致性验证；上面的通过结果仅覆盖桌面附件输入、模型复制及生产客户端读取输出，不代表完整 AID 端到端链路。MP4 字节往返一致只证明文件传输，本次没有验证模型理解视频画面或音频内容。全程没有生成图片或视频。
