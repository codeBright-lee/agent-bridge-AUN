# ChatGPT/Codex 附件传输验证

验证日期：2026-10-20。前期观察连接 `m2lih@100.98.44.120` 的现有桌面 CDP，未更新插件或重启桌面与守护进程。后续文件往返验收已部署并重载 AUN 1.0.30、ChatGPT 1.0.8，详情见末尾；不调用图片或视频生成接口。

## 自动验证

`tests-ts/chatgpt-plugin.test.ts` 的 23 项测试覆盖附件输入透传、结构化输出保留、文件/图片/视频字节回读、空正文附件回复、原生投递脚本编译、路径和会话隔离、读取前检查大小、失败清理及原始错误保留。原生输出脚本在隔离 VM 中执行，模拟 IPC 元数据与二进制响应；视频使用 5 MiB 测试字节，检查每次 CDP 返回的 Base64 不超过 256 KiB、分块重组完整以及读取中切换会话立即失败。模拟字节不代表真实可播放 MP4 已通过模型往返。

输出先限定本轮随机目录和精确助手消息，再读取原生元数据，要求 `isFile`、正整数大小及本轮创建时间；超过限额不会读取二进制。返回后检查 Base64、元数据长度与通用附件规则。打包脚本同时复制 `attachments.js`，独立插件包可加载附件校验依赖。

桌面原生文件引用元素的 `data-prompt-link-href` 与普通链接均受相同路径限制。首轮侧栏仍使用 `client-new-thread` 占位 ID 时，只有主机和占位 ID 均未变化、本轮用户消息已确认提交、新助手消息仅有一个合法会话 UUID，才允许映射到该 UUID；多会话、未提交或侧栏 ID 变化均拒绝。分块长度先检查安全整数与上限，缓存清理同时失败时保留读取主错误。

## 真实桌面观察

- 桌面原生 `appServices.workspaceFiles.createTemporaryFile` 与 `releaseTemporaryFile` 接口存在，可接收文件字节；入口按当前页面 bundle 动态定位，没有写死 hash。
- 图片的 `ClipboardEvent('paste')` 可显示附件预览。普通文本文件需要 `File.path` 指向原生临时文件，仅构造浏览器 `File` 会被忽略；补上路径后观察到桌面向模型主机 `.codex/attachments/...` 写入文件的原生请求。该路径交给桌面原生上传流程，没有直接把 Windows 本地路径交给 Linux 模型；输出读取参数使用活动会话的 `hostId`，从该模型主机读取本轮目录。
- `vscode://codex/read-file-metadata` 对探测文本文件返回 `createdAtMs`、`mtimeMs`、`isFile: true` 和 `sizeBytes: 19`，确认创建时间字段真实可用。
- 远端模型工作区曾遇到工具连接持续重试；已停止该探测轮次，改用独立的 Windows 本地模型会话，未重启桌面或更改用户配置。
- `2026-10-20T11:26:16.391Z` 发起的真实三附件轮次已提交文本、PNG 和现有 MP4。随机标记仅放在文本附件中，模型最终准确报告 `CHATGPT_RANDOM_MARKER_e496bffc-9cd2-4855-b4cf-1968a77652ff`，并报告已原样复制三个附件。PNG 经桌面粘贴后被重命名为 `codex-clipboard-ebabe81f-d9d0-4186-a8f0-8e1ff9284ad5.png`。
- 该轮模型完成后 CDP 没有断开，但 `direct` 只返回文字和空附件列表。实际文件链接是带 `data-file-reference`、`data-prompt-link-href` 的 `span`，原选择器未识别；本次已补支持，且不放宽本轮随机目录限制。
- 此前一次直接大视频回读遇到 WebSocket 断开，当前改为页内缓存和 256 KiB Base64 分块，避免一次返回整段视频。补丁后只读回查同一轮输出仍遇到 `CDP Runtime.evaluate 超时`，未取得真实输出文件字节，无法核实模型声称的 SHA-256 一致。
- 最后检查输入框仅有空白，附件移除按钮数量为 0，未遗留探测附件。

真实轮次输入如下。下列哈希由发送端本地计算；输出列尚无可核对的完整字节证据。

| 类型 | 输入字节数 | 输入 SHA-256 | 输出 SHA-256 |
| --- | ---: | --- | --- |
| 文本 | 58 | `0cea02e11e6e05d65f48136694b93f86ad43ddc6364c346667d4c3bc655cfb71` | 未取得 |
| PNG | 97 | `becf0cf30d6978325d9ccdea315923e2dbbf7e591c2857b92b5f82e41957bb98` | 未取得 |
| MP4 | 5,287,422 | `3efe0068020113fe767464a5330b41e183fa0b9a5500bedbff7cb53d3d5a1427` | 未取得 |

## 前期尚未证实的链路

尚未完成真实 AID 请求的附件载荷类型、最终附件回传及输入输出 SHA-256 一致性验证。文件、图片和视频的真实端到端往返均不能据此文档宣称通过。即使视频后续字节往返一致，也只证明文件传输；本次没有验证模型理解视频画面或音频内容。全程无需生成图片或视频。

## devproj 文件往返验收

本节更新前述普通文件链路的验证结果，图片和视频仍按前期记录说明。

- 分支 `chatGPT-pic-gen` 已包含 `main` 的 `d0dbbae`，复用已有 ChatGPT 附件实现。
- 用 `devproj.agentid.cn` 向 `codexapp.agentid.cn` 发送普通文件，复现 `附件接收失败：AUN 附件 MIME 类型无效`。根因是引用中的 `content_type` 为空；现在使用存储元数据或 `application/octet-stream`，带 `charset` 的 MIME 按基础媒体类型比较，继续校验大小与哈希。
- ChatGPT 文件输出读取超时的根因是 Electron 原生 `fetch-response` 的 `source` 为 `null`、`origin` 为空。接收端兼容该事件，仍按随机请求 ID 匹配，拒绝其他来源。
- 已部署并重载 AUN 1.0.30、ChatGPT 1.0.8；部署前备份在远端 `C:\Users\M2LIH\.mab\chatgpt-file-backup-20261020-200217`。
- 2026-10-20 20:15（北京时间），话题 `chatgpt-file-40c8133b-0a2d-46a3-869e-89efc5905969` 完成真实往返。发送文件引用故意保留空 MIME，随机校验串仅在文件正文中；回复准确给出该串，并以 `type: file`、`content_type: text/plain` 回传附件。

| 项目 | 发送与接收结果 |
| --- | --- |
| 文件名 | `文件传输验证.txt`，一致 |
| 大小 | 50 字节，一致 |
| SHA-256 | `4a7c4252047f7d4b9c7aa47246fdb2c5a7e62acaa84400e0bd8e6b0b67e8cb1d`，一致 |

本地完整 `npm test` 通过 338 项，覆盖空 MIME、带参数 MIME、类型及哈希不一致拒绝、Electron 原生响应兼容和外站响应拒绝。AUN 会话附件的协议收发与字节一致性已验证；本轮未人工验证前端文件卡片显示，也未重测真实图片和视频往返。
