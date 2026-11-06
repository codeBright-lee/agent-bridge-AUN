# ZCode 文档分析正文回传修复

日期：2026 年 11 月 6 日，以下时间均为北京时间。分支：`feature/zcode-cdp`。主机：`molian@192.168.31.246`。

## 日志结论

用户首次分析文档时，正文已经由 ZCode 完整返回；故障发生在 AUN 附件回复的发送形式。

| 时间 | 实际链路 |
| --- | --- |
| 18:00:31.416 | 开始处理“分析一下这个会话讨论些什么” |
| 18:01:16.408 | Agent 返回 1355 字符正文和 1 个附件 |
| 18:01:16.580 | 上传原 HTML 文件，大小 22871 字节 |
| 18:01:16.612 | 确认发送 `type:file`，随后直接结束任务，没有独立文本消息 |
| 18:02:17.527 | 用户追问为何只有文件 |
| 18:02:47.200 | Agent 返回 775 字符，附件数为 0 |
| 18:02:47.232 | 确认发送文本消息，用户因此看到正文 |

首次 trace ID：`fceb6827-aa74-4b22-bf72-b35d31bc7b8b`；追问 trace ID：`4cf49d06-6e00-4f58-ac9d-9fcbc01c989a`。ZCode 回复日志保存了首次分析正文；无需再次调用模型才能获得该正文。

ZCode 最终回复引用了源 HTML 的正式文件链接，既有附件采集将其作为文件交付。管理器有附件时调用 `replyAttachments(items, response.text)`；AUN 仅为图片单独发送说明，普通文件和视频把正文放在附件消息的 `text` 中。用户截图里的文件卡片未展示这段正文。第一次“发送成功”只证明文件消息投递已确认，不能证明聊天界面显示了分析文字。

## 修复范围

复用既有图片说明发送逻辑，在全部附件卡片发送确认后，独立发送一次完整 Markdown 正文及全部下载链接。文件、图片和视频保留原话题、原消息引用与加密发送；混合附件不重复长篇正文。正文发送失败仍单独报告阶段，不重发附件、不降级明文。

未修改 ZCode 模型调用或源文件链接识别。本次同时保留 `.246` 已部署的 Peer Ability 回执处理：仅复用 `8ba165b` 的 `peer-messaging.ts` 及对应回归，避免候选部署时退回旧行为。

源码提交：`6c1264b2270e5c8fcdb5a7c0e3fb4b8f0310def2`。本地验证通过并提交后，才部署对应构建物。

## 本地与包验证

- HTML 和视频携带长篇分析时，必须有独立文本消息，且完整保留正文、Markdown 格式及回复关联。
- 图片、文件、视频的正文发送失败与混合附件回归通过。
- 完整 `npm test`：1440 项，1434 通过、6 跳过、0 失败，包含 `npm run build:packages`。
- 跳过项为 Linux 上的 Windows 专用测试：WorkBuddy/Qwen 进程清理、端口归属、DSH 安装路径、旧后台隔离及卸载。
- AUN 发布预检、`npm pack --dry-run`、隔离安装和入口加载通过；包声明、清单及运行时版本一致；`git diff --check` 通过。
- tarball 共 28 个预期文件，隔离安装、远端候选和最终安装均逐文件字节核对一致。

测试包：`agent-bridge-aun@1.0.47-verify.20261106.1`，高于 registry/主线的 `1.0.46` 及 `.246` 原 `1.0.47-test.20261106`，没有发布 npm。

SHA-256：`ea2fd18d4faac01b362b322c9464f80389f73feda281bc6dadda2adf77d0c606`。

完整性：`sha512-V/9QnEWUcvg+qv1FBcooS8rO2DJJ85bNG4ypkUq6Z1SMtDuDaZBxQ3Pw8aqVvaLdhtV0USGPayibe+naSXX/bQ==`。

升级后 AUN 为 `ready`，`zcode246.agentid.cn → zcode` 的绑定保留，ZCode 仍使用 `1.0.16-verify.20261106.1`。旧 AUN 包备份位于 `.246` 的 `C:\Users\molian\aun-caption-20261106-backup`。

## 真机正文与文件验收

使用增强后的 `scripts/verify-ordinary-files.mjs`，由真实 `devproj.agentid.cn` 向 `zcode246.agentid.cn` 发送文件。验收必须同时收到字节正确的新文件和包含附件内随机串的独立 `type:text` 消息；仅文件卡片内存在 `text` 不算通过。

首轮话题：`ordinary-file-37c5618e-b1a4-4ffa-aa46-6c63a023592b`。18:18:43 收到字节正确的 92 字节文件，18:18:45 收到独立文本，证明文件与正文的分开发送已经生效。但代码块内的随机串缺失，增强验收仍判定失败，没有把这轮报告为通过。

进一步读取当前助手行确认：ZCode 的 `row.kind=assistantText`、`row.rowId=13`、`row.text` 含完整 Markdown 与随机串，而代码块的可见 DOM 只有语言标签 `text`。既有 `innerText` 采集因此漏掉代码块本体。不能用整轮 `copyText` 替代，因为它包含其它助手行的中间回复。

后续修复复用已有用户原文的 React 行数据读取方式，仅在助手类型、行 ID 与当前 DOM 一致时读取 `row.text`，保留代码块和表格 Markdown；其它行和工具内容不采集，缺少行数据时仍沿用 DOM。已先增加回归并确认旧实现返回 `text`、缺失代码块，再修复通过。

ZCode 修复提交：`8d38e74ebfcfb7aba3567942c1a0d056c5ccc336`。候选版本为 `1.0.16-verify.20261106.2`，完整测试重新执行：1441 项，1435 通过、6 项相同 Windows 专用测试跳过、0 失败。ZCode 发布预检、隔离安装加载通过，19 个包文件在隔离目录、远端候选与最终安装中逐字节一致；新快照读取旧真实回复时，代码块及完整随机串均存在。

ZCode tarball SHA-256：`025782c5ab2a22c4d35ff1231efa37548d9639df5ffc5dbd221235b37487266d`。

完整性：`sha512-/PC5cNs8FQOKOi1kI3Vq5rRbyB21ne8VkV4lHNL5odpRTa2uaS+j+Po5k918gSZx92k/4VYcPQNCNfsuA/eB2A==`。

### 最终闭环通过

增强脚本明确要求在最终正文使用 Markdown 代码块报告附件内的随机串。18:27:43 从真实 `devproj` 发送文件，话题为 `ordinary-file-596f7b3a-a187-4e8b-8cdf-ad042e2b4775`；18:29:00 Peer 收到两条独立消息：

| 类型 | 验收结果 | 消息 ID |
| --- | --- | --- |
| `file` | 92 字节，逐字节等于原始 72 字节加指定追加行 | `m-0e95812e51234ca980711def34081469` |
| `text` | 625 字符，包含 Markdown 代码块及仅在输入附件中的完整随机串 | `m-2ff726900b6a4c90bb22a1bd4a78553b` |

输入 SHA-256：`1bfd3442a0407e8510636cde9ff89ac5f7c0b76365b28bb134a70c018b18ea90`；输出 SHA-256：`f42da2e22571dd9585e2a0777d7c1243e2532820a09c59761191cdf1711e61c9`。AUN 日志依次确认“附件消息已发送”“附件正文已发送”“任务处理完成”，脚本最终 `passed: true`。没有模拟 SDK、CDP、模型或文件下载。

SDK 下载时报告既有 `range exceeds inline limit 65536 bytes` 警告，标准下载流程仍成功取得文件并通过字节校验；没有修改 SDK 或外部仓库。

结束时 `.246` 的 AUN `1.0.47-verify.20261106.1` 和 ZCode `1.0.16-verify.20261106.2` 均为 `ready`，恢复测试前桌面任务 `session_9d0e203ab5edce5a1a03295986f38629`。ZCode 旧包另存于 `C:\Users\molian\zcode-markdown-20261106-backup`。机器可读记录见同名 JSON。

本轮未发布 npm、未升级其它主机；未重复生成图片和视频，未直接检查用户聊天网页 UI。真机验收覆盖 Peer 实际收到的正文消息和真实文件字节。
