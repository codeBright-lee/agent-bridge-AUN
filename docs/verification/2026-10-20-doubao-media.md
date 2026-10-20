# 豆包媒体收发验证（2026-10-20）

本次变更为豆包插件 1.0.16。复用桌面网页的原生文件上传入口和已有 CDP 请求链，增加文件、图片输入；生成图片、普通文件和视频统一解析为附件。视频输入仍明确拒绝，因为桌面普通附件入口不接受视频。未发布 npm、未修改正式插件和 AUN 配置、未重启桌面或后台。

## 实现和能力范围

- `DoubaoPlugin.attachmentInput=true`，`complete(text, signal, attachments)` 增加第三参数，原有纯文本调用保持兼容；旧客户端接到附件时明确报错。
- 文件和图片经过公共附件校验，再经原生 `File` 上传。等待 React 附件状态达到 `Normal`，文件还须 `parseState=1`；上传超时、错误和取消均终止。
- 上传前检查当前草稿；已有文字或附件时拒绝。每个上传文件使用随机前缀和序号，仅清理本次附件。清理失败保留原始上传异常，并合并报告清理异常。
- 文件使用原生 `10052` 附件块中的 `type=3`，图片为 `type=1`，文本保留独立消息。不会把文件内容拼入提示词。
- 出站只接受原生 `2074` 图片/视频块和 `10020` 文件块；正文链接、本地路径、头像和封面不会当作附件。异步视频必须通过本轮问题 ID 或回复引用 ID 精确关联。
- 图片、文件和视频下载均限制可信 HTTPS 域名、MIME、魔数和大小；每条最多 8 项，单项 32 MiB，总计 64 MiB。文件和视频地址缺失时通过页面原生只读接口解析，不拼接外部凭据。
- 同一客户端从上传到媒体下载完整串行执行；并发连接复用同一次页面发现和 WebSocket。页面成功或失败回调只写入对应控制器的结果，前轮超时后的晚回调不会覆盖下一轮；产物地址解析固定使用本轮控制器和请求地址。
- SSE 问题 ID 从原始 JSON 文本提取，兼容超过 JavaScript 安全整数范围的数字字段，避免异步视频引用因精度损失无法匹配。
- 网页原生上传 accept 包含文档、文本、源码和 PNG/JPEG/WEBP，不包含视频。`video/*` 输入在访问 CDP 前返回“豆包桌面端不支持视频附件输入”，不会静默丢弃。

## 原生前端产物协议核对

只读检查同一豆包桌面页面的 `chat.824b947ed6.js` 及其静态模块，未发起新的生成。前端确实包含视频和文件相关能力：

- `s2-canvas-video-generation-composer.346152f84b.js`（67850 字符）含 `video_generation_prompt`、`creation_video_upload_file_tool` 和 `AttachmentTypeVideo`，说明另有专用视频生成及附件流程。
- `async-canvas-video.95a22584eb.js`（1025 字符）导出 `videoArtifactPreviewCanvasPluginMatcher({creation})`，画布名称为 `video-artifact-preview`，说明存在视频产物预览入口。
- `s2-markdown-file-artifact-card.038cc3ce1d.js`（110435 字符）和 `module_block_file.513ea240fb.js`（18111 字符）表明原生前端也包含文件卡片模块；前者读取 `content.creation_block.creations`，也兼容 `content_obj.creations`。

静态模块与真实异步视频消息共同确认了 `2074` 视频块；普通文件使用已核对的 `10020` 结构。普通聊天上传入口不接收视频，不能代表专用视频流程不接收视频。

## 真实桌面验证

远程连接使用 `m2lih@100.98.44.120`；通过本机 SSH 转发端口 19227 连接远端豆包 CDP 9227。使用独立测试会话 `38448206756488706`，未修改正式会话配置。

| 验证 | 结果 |
| --- | --- |
| 新客户端随机 TXT 输入 | 39 字节，SHA-256 `6caa9b58b5b907a832085a51b9af4ea727c5208033c2737749b3a1c313030397`。提示词只有“仅回复附件文件中的完整校验标记，不要添加其他内容。”，不含标记；真实回复 `DOUBAO_1be8ae0ef2a84081a51f09e876bdb9a2`，与文件完全一致。 |
| 新客户端 PNG 输入 | 64×64、左半红右半蓝，281 字节，SHA-256 `fcf86cbb536156cc21228ca4829647c0a9d59aa99da9363ff6336f54293b0d39`。提示词不透露颜色；真实回复“左边红色，右边蓝色。”。请求后检查草稿区为空。 |
| 新客户端图片生成 | 提示词“请生成一张简单图片：纯白背景中央一个蓝色圆形，没有文字。”；豆包实际返回 8 张 PNG，客户端均提取并下载。 |
| 首张生成图下载 | MIME `image/png`，828595 字节，SHA-256 `c0b67a076e69934a301913836821f7a9125bd603a0133424fa4fab08e3ce87ea`；通过既有 HTTPS 域名、MIME、魔数和大小校验。 |
| 真实 MP4 输入拒绝 | 只读复制现成 4 秒 MP4，5287422 字节，SHA-256 `3efe0068020113fe767464a5330b41e183fa0b9a5500bedbff7cb53d3d5a1427`。调用返回“豆包桌面端不支持视频附件输入”；未触发视频生成。 |
| 真实异步视频出站 | 仅复用本轮已生成的 4 秒 MP4，不重新生成；原问题 ID 精确关联视频消息，`vid=v0269cg10004dbblc727dld5ec042230`，下载 89320 字节，MIME `video/mp4`，SHA-256 `ab3c62b9f4698a6e9fbd8ff8d4ceb7b4f61e97fd6fade3da4cef5b2d52f49d38`。 |
| 普通文件地址解析 | 已核对原生 `10020` 文件结构并调用 `/alice/message/get_file_url`；测试 TXT 下载 27 字节，内容 `DOUBAO_MEDIA_PROBE_20261020`，SHA-256 `5ca3b399ce5f417b6f4ea60d4e95da48f265a6fcb95061806a5fc8da988dcdf1`。平台限流前未诱发模型新的真实文件卡片。 |

后续可复用脚本的一次 TXT 再测，AUN 上传下载已成功（39 字节、SHA-256 `16b370a94463c87d3d7a77aaa16f381da4ff90d70f400308b735c14a571024df`），但豆包返回原生错误 `710022004 rate limited`。该次不计为成功的桌面输入验证；此前成功的随机 TXT、PNG 和图片生成均为真实 CDP 结果。

## 真实 AUN 传输验证

全部复用公共 `uploadAunAttachments`、`parseAunAttachment`、`downloadAunAttachments`；未拼接带凭据的 HTTP 地址。每个客户端使用独立 SDK slot，只处理精确来源和本次 `thread_id`；未清空收件箱或消费其他会话。未注册新身份。

1. 首张豆包生成图在 `devproj.agentid.cn` 完成受限分享上传下载，828595 字节和 SHA-256 完全一致。
2. 经主任务确认，独占现有测试身份 `agentbridge-a.agentid.cn`；没有使用 qwen 独占的 `agentbridge-b.agentid.cn`。
3. 话题 `doubao-media-4de61c12-4c5b-4764-ae1a-f9f2ee6db0a7`：`devproj.agentid.cn` 发真实加密附件消息给 `agentbridge-a.agentid.cn`。接收端通过附件引用下载随机 TXT（49 字节、SHA-256 `40d71f7629c1aca1d3fa9f935de62758ff807910acbbf9f73865798e2303110d`）和上述红蓝 PNG，两者字节与发送前完全一致。
4. 同一话题中 `agentbridge-a.agentid.cn` 回传前面真实生成的首张豆包图片；`devproj.agentid.cn` 实际收到附件引用、下载得到 828595 字节，SHA-256 仍为 `c0b67a076e69934a301913836821f7a9125bd603a0133424fa4fab08e3ce87ea`。
5. SDK 固定为仓库的 `@agentunion/fastaun` 0.5.18，在独立话题 `doubao-media-28e6dca5-4224-454a-812b-c2177e9659d0` 中复用上述 PNG（828595 字节）、MP4（89320 字节）和原生 URI 解析下载的 TXT（27 字节），完成 `devproj.agentid.cn → agentbridge-a.agentid.cn → devproj.agentid.cn` 双向附件消息传输；两方向三项附件的 MIME、字节数和 SHA-256 全部一致。未再生成媒体。

## 正式 AUN 路由验收

最终候选部署后，使用 SDK 0.5.18、正式接收端 `doubao-lih.agentid.cn` 和唯一话题前缀 `doubao-formal-17daa2f7-c659-4817-8ed8-aebfbce57587`，从 `devproj.agentid.cn` 各发送一次。发送前核对部署版本 `1.0.16` 及已部署 `cdp-client.js` SHA-256 `f7df26834c451ad84d0f9de181161402dc709b65c0f56a771442ed0d7af063c2`；提示词不包含 TXT 随机标记。结果如下：

| 验证 | 结果 |
| --- | --- |
| TXT 真实识别 | `formal-marker.txt`，46 字节，SHA-256 `059aee4ea434cb794d54006dd4e1f5bb4b215f044571f528998b9c3b97ec32f5`；正式路由回复随机标记 `DOUBAO_FORMAL_c2e7266dbb30494b9cf7a4ccc0ba1298`，校验通过，无附件产物。 |
| PNG 真实识别 | `formal-colors.png`，281 字节，SHA-256 `fcf86cbb536156cc21228ca4829647c0a9d59aa99da9363ff6336f54293b0d39`；正式路由回复“左边红色，右边蓝色”，校验通过，无附件产物。 |
| 视频输入边界 | 复用现成 `formal-existing.mp4`，89320 字节，SHA-256 `ab3c62b9f4698a6e9fbd8ff8d4ceb7b4f61e97fd6fade3da4cef5b2d52f49d38`；正式路由回复“附件处理失败：豆包桌面端不支持视频附件输入”，校验通过，未触发视频生成。 |

本次正式三项均未返回自然图片、文件或视频 artifact；现成 MP4 的原生解析、下载及 SDK 双向传输属于前述独立证据，不计作正式请求产物。验证脚本遇到一次 AUN 过期 ACK 日志，三项消息均已按精确话题收到，未自动重试或继续发送。

跨身份测试验证了真实附件消息和下载；桌面读取、生成在此前独立 CDP 测试中完成。由于后续平台限流，未把它们描述为本次同一条生产 AID 消息的完整闭环。正式 `doubao-lih.agentid.cn` 的入口配置及部署后闭环由主任务验证。

## 本地验证和复现

先红测试，确认纯文本请求缺少附件块、插件没有附件能力、视频误走 CDP。实现后另补草稿保护、精确清理、上传与清理同时失败、启动阶段失败清理测试。并发审查修复后 `npm test`（编译、打包及全部 TypeScript 测试）345 项全部通过，`git diff --check` 通过，`node --check scripts/verify-doubao-media.mjs` 通过。豆包 1.0.16 的打包目录包含公共 `attachments.js` 和豆包专用 `plugins/doubao/attachments.js`。

并发审查补充了完整上传/发送/下载串行、前轮超时晚成功、前轮超时晚失败和连接去重四项回归；旧实现四项均失败。数字问题 ID 使用会发生舍入的 `59158521582734851`，旧实现因视频关联失败超时。修复后五项定向回归通过，审查独立 VM 复现脚本也确认两轮回复各自正确且只创建一次连接。

可复用脚本：`scripts/verify-doubao-media.mjs`。先构建，显式设置 `DOUBAO_CDP_PORT` 和 `DOUBAO_CONVERSATION_ID`，再运行：

```sh
node scripts/verify-doubao-media.mjs text
node scripts/verify-doubao-media.mjs image /tmp/doubao-colors.png
node scripts/verify-doubao-media.mjs generate
```

图片模式需提供左红右蓝 PNG。可选设置 `AUN_TEST_AID`、`AUN_TEST_PATH`、`AUN_TEST_SEED`，脚本将用现有身份对输入及首张生成图做公共 AUN 存储往返校验；此选项本身不是跨 AID 消息测试。`generate` 会实际发起图片生成，平台可能返回多张。输出仅打印正文、文件名、大小和哈希，不打印分享令牌、签名 URL 或登录凭据。

限制与风险：原生 DOM、React 属性或私有附件协议更新可能需要适配；上传有独立 90 秒上限，回复沿用配置超时。平台限流期间不重复生成或伪造成功；普通文件卡片仅完成结构、原生地址解析和下载验证，尚未宣称模型生成文件闭环。
