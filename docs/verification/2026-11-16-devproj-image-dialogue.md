# devproj 原用户对话图片回传验收

## 验收口径更正

上一轮测试通过 SDK 使用 devproj 身份向 bridge246 发起 `/abcall`，验证了 `.246` 的 WorkBuddy 生成图片，并由 bridge246 向 devproj 回传附件。但 SDK 创建的测试话题不带用户来源委托，不能据此认定图片已经发到用户与 devproj 的对话。

实际会话记录确认：`manager-help-3462aab2-f414-4c5a-87b0-974a8c2c2f3c` 收到图片并保存了 PNG；devproj 仅向 bridge246 回复“收到，夕阳海边灯塔图片已生成，下载链接已收到；暂不调整。”。用户与 devproj 的对话当时没有对应图片。此前通过 EvolCore `ec msg`/`ecmsg` 的发送记录只作为历史事实，不作为 AUN 插件独立发送能力的验收。

## AUN 原生闭环

本工程 AUN 插件直接使用 AUN SDK `message.send`、文件存储及通道附件回复接口，不依赖 EvolCore 的消息命令。附件回复实现在 `src-ts/plugins/aun/index.ts` 的 `replyAttachments`，使用 `src-ts/plugins/aun/attachments.ts` 中的 `uploadAunAttachments`；转交他人对象时先使用 `downloadAunAttachments` 校验，再以本端 AID 上传，不能只改 `owner_aid`。

2026-11-16 14:56（北京时间），通过 `.246` 已部署的 AUN 插件向 WorkBuddy 发出 `/abcall workbuddy 请生成一张夕阳下海边灯塔的图片。`。AUN SDK 发送回执为 `delivered`，调用消息 ID `m-2ea0354df2c1499689f5bd4334010ad3`。在线插件收到任务后约 36 秒，经 `replyAttachments` 回传一条加密 `image` 消息，ID `m-59e6bef772d7428daf8e8add49700ec1`，含 1 个附件，关联调用消息；主话题在传输层省略 `thread_id`，AUN 收件端仍按主身份对话收到图片。图片为 1536 × 1024 PNG，2,099,260 字节，SHA256 `ad14558b04be90f992fffd8cecabecd0c0ad1687417f3eac868a3188966d522b`，已从 AUN 附件实际下载并校验。首次脚本错误地要求主话题也必须带 `thread_id`，等待超时；修正验收筛选后通过 AUN 历史接口取回同一条关联回包，没有重新发起生图。

随后使用 devproj 的 AUN SDK 身份，在原用户主话题 `main:devproj.agentid.cn:lihui7.agentid.cn` 上传并发送已校验图片。发送载荷为加密 `image`，附件引用由本端上传接口生成，图片消息 ID `m-df3d1dd6eb964d448f184d9452f5745b`、回执 `delivered`。为复核图片与说明分开发送，又发送同一已校验图片一次，消息 ID `m-8bb6c9eccb264c91bfd318ac209ed24a`、回执 `delivered`；说明消息 ID `m-a007937a31734eedaaff0032fc80f28e`、回执 `delivered`。这两次是验收脚本通过 AUN SDK 发送，**不是 devproj 模型自动调用消息工具**，且造成同一测试图片重复出现。

## 真实模型委托复测

真实 devproj 已在用户来源会话中读取 `/abhelp`、查询 `/ablist` 并向 bridge246 发送 `/abcall`。但尝试用 `ecmsg` 将图片转回来源会话时被 EvolCore 托管校验拒绝，要求 `--check-every`；这不是 AUN 插件的发送结果，后续改用 AUN SDK 完成了真机收发闭环。

因此已验证 `.246` AUN 插件原生生成结果回传，以及 devproj 身份通过 AUN SDK 向用户话题发送图片；尚未验证桌面模型能否在其可用工具集中自行调用 AUN 媒体发送接口。普通文本“收到”、进度及下载链接不算图片交付。没有修改 EvolCore 或 Android。

## 公开说明与验证范围

`bridge246` 名片已移除 `ec msg`/`ecmsg` 的调用示例，改为 AUN 原生参数、`reply`/`replyAttachments`、附件下载校验与上传流程，明确第三方对象所有者检查、主话题省略字段及用户来源话题。公开名片 SHA256 为 `8846f9355c12e2a4490188bb4f92a96469de83c374d0234650a4fb95f583ea30`，远端读回验签 `verified`，身份归属保护字段保持一致。一次过长正文更新被既有 4096 字节限制拒绝；精简到限制内后才发布成功，并复核了公开内容。

本轮复用已有实现，没有新增 `abrelay` 或消息命令。AUN 插件、附件、管理员及管理员入口相关测试共 101 项通过、0 失败、0 跳过，`git diff --check` 通过。测试创建的三条周期复查已删除，保留原有系统触发器。结构化证据见[原生图片中继 JSON](2026-11-16-aun-native-image-relay.json)。

本轮用户图片交付以 AUN `delivered` 回执为证，未复核接收端界面的实际显示或接收端历史；发送方按对端查询的入站历史不包含自身出站消息。未验收模型自动转交、文件与视频的本轮真机闭环，也未发布 npm 或升级其它主机。仅改调用说明及验收文档，因此没有为本轮重跑完整 `npm test` 或构建新的插件发布物。SDK 的数据库恢复提示和大文件内联限制提示仍存在，本次实际附件下载校验和投递成功，未据此声称提示已修复。
