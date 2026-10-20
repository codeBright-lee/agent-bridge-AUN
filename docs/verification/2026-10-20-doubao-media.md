# 豆包媒体收发验证（2026-10-20）

本次变更为豆包插件 1.0.15。复用桌面网页的原生文件上传入口和已有 CDP 请求链，增加文件、图片输入；生成图片沿用既有图片解析与下载能力。视频输入明确拒绝。未发布 npm、未修改正式插件和 AUN 配置、未重启桌面或后台。

## 实现和能力范围

- `DoubaoPlugin.attachmentInput=true`，`complete(text, signal, attachments)` 增加第三参数，原有纯文本调用保持兼容；旧客户端接到附件时明确报错。
- 文件和图片经过公共附件校验，再经原生 `File` 上传。等待 React 附件状态达到 `Normal`，文件还须 `parseState=1`；上传超时、错误和取消均终止。
- 上传前检查当前草稿；已有文字或附件时拒绝。每个上传文件使用随机前缀和序号，仅清理本次附件。清理失败保留原始上传异常，并合并报告清理异常。
- 文件使用原生 `10052` 附件块中的 `type=3`，图片为 `type=1`，文本保留独立消息。不会把文件内容拼入提示词。
- 普通文件和视频出站尚未支持：当前验证到的原生生成产物为 `creation_block` 图片；未获得可验证的原生普通文件或视频产物协议，也未新增付费视频生成。文本里的“已生成文件”等描述不能证明附件已传输。
- 网页原生上传 accept 包含文档、文本、源码和 PNG/JPEG/WEBP，不包含视频。`video/*` 输入在访问 CDP 前返回“豆包桌面端不支持视频附件输入”，不会静默丢弃。

## 原生前端产物协议核对

只读检查同一豆包桌面页面的 `chat.824b947ed6.js` 及其静态模块，未发起新的生成。前端确实包含视频和文件相关能力：

- `s2-canvas-video-generation-composer.346152f84b.js`（67850 字符）含 `video_generation_prompt`、`creation_video_upload_file_tool` 和 `AttachmentTypeVideo`，说明另有专用视频生成及附件流程。
- `async-canvas-video.95a22584eb.js`（1025 字符）导出 `videoArtifactPreviewCanvasPluginMatcher({creation})`，画布名称为 `video-artifact-preview`，说明存在视频产物预览入口。
- `s2-markdown-file-artifact-card.038cc3ce1d.js`（110435 字符）和 `module_block_file.513ea240fb.js`（18111 字符）表明原生前端也包含文件卡片模块；前者读取 `content.creation_block.creations`，也兼容 `content_obj.creations`。

这些静态模块不足以确认普通文件或视频的完整产物结构、完成状态及可信下载地址。当前真实会话只获得过图片产物，没有已验证的文件或视频产物可供解析和下载测试，因此未添加推测性的 fixture 或正文 URL 抓取。这里的“未支持”仅描述本桥接的当前能力，不能据此判断豆包平台本身不支持文件或视频生成；普通聊天上传入口不接收视频，也不能代表专用视频流程不接收视频。

## 真实桌面验证

远程连接使用 `m2lih@100.98.44.120`；通过本机 SSH 转发端口 19227 连接远端豆包 CDP 9227。使用独立测试会话 `38448206756488706`，未修改正式会话配置。

| 验证 | 结果 |
| --- | --- |
| 新客户端随机 TXT 输入 | 39 字节，SHA-256 `6caa9b58b5b907a832085a51b9af4ea727c5208033c2737749b3a1c313030397`。提示词只有“仅回复附件文件中的完整校验标记，不要添加其他内容。”，不含标记；真实回复 `DOUBAO_1be8ae0ef2a84081a51f09e876bdb9a2`，与文件完全一致。 |
| 新客户端 PNG 输入 | 64×64、左半红右半蓝，281 字节，SHA-256 `fcf86cbb536156cc21228ca4829647c0a9d59aa99da9363ff6336f54293b0d39`。提示词不透露颜色；真实回复“左边红色，右边蓝色。”。请求后检查草稿区为空。 |
| 新客户端图片生成 | 提示词“请生成一张简单图片：纯白背景中央一个蓝色圆形，没有文字。”；豆包实际返回 8 张 PNG，客户端均提取并下载。 |
| 首张生成图下载 | MIME `image/png`，828595 字节，SHA-256 `c0b67a076e69934a301913836821f7a9125bd603a0133424fa4fab08e3ce87ea`；通过既有 HTTPS 域名、MIME、魔数和大小校验。 |
| 真实 MP4 输入拒绝 | 只读复制现成 4 秒 MP4，5287422 字节，SHA-256 `3efe0068020113fe767464a5330b41e183fa0b9a5500bedbff7cb53d3d5a1427`。调用返回“豆包桌面端不支持视频附件输入”；未触发视频生成。 |

后续可复用脚本的一次 TXT 再测，AUN 上传下载已成功（39 字节、SHA-256 `16b370a94463c87d3d7a77aaa16f381da4ff90d70f400308b735c14a571024df`），但豆包返回原生错误 `710022004 rate limited`。该次不计为成功的桌面输入验证；此前成功的随机 TXT、PNG 和图片生成均为真实 CDP 结果。

## 真实 AUN 传输验证

全部复用公共 `uploadAunAttachments`、`parseAunAttachment`、`downloadAunAttachments`；未拼接带凭据的 HTTP 地址。每个客户端使用独立 SDK slot，只处理精确来源和本次 `thread_id`；未清空收件箱或消费其他会话。未注册新身份。

1. 首张豆包生成图在 `devproj.agentid.cn` 完成受限分享上传下载，828595 字节和 SHA-256 完全一致。
2. 经主任务确认，独占现有测试身份 `agentbridge-a.agentid.cn`；没有使用 qwen 独占的 `agentbridge-b.agentid.cn`。
3. 话题 `doubao-media-4de61c12-4c5b-4764-ae1a-f9f2ee6db0a7`：`devproj.agentid.cn` 发真实加密附件消息给 `agentbridge-a.agentid.cn`。接收端通过附件引用下载随机 TXT（49 字节、SHA-256 `40d71f7629c1aca1d3fa9f935de62758ff807910acbbf9f73865798e2303110d`）和上述红蓝 PNG，两者字节与发送前完全一致。
4. 同一话题中 `agentbridge-a.agentid.cn` 回传前面真实生成的首张豆包图片；`devproj.agentid.cn` 实际收到附件引用、下载得到 828595 字节，SHA-256 仍为 `c0b67a076e69934a301913836821f7a9125bd603a0133424fa4fab08e3ce87ea`。

跨身份测试验证了真实附件消息和下载；桌面读取、生成在此前独立 CDP 测试中完成。由于后续平台限流，未把它们描述为本次同一条生产 AID 消息的完整闭环。正式 `doubao-lih.agentid.cn` 的入口配置及部署后闭环由主任务验证。

## 本地验证和复现

先红测试，确认纯文本请求缺少附件块、插件没有附件能力、视频误走 CDP。实现后另补草稿保护、精确清理、上传与清理同时失败、启动阶段失败清理测试。最终 `npm test`（编译、打包及全部 TypeScript 测试）333 项全部通过，`git diff --check` 通过，`node --check scripts/verify-doubao-media.mjs` 通过。豆包 1.0.15 的打包目录包含公共 `attachments.js` 和豆包专用 `plugins/doubao/attachments.js`。

可复用脚本：`scripts/verify-doubao-media.mjs`。先构建，显式设置 `DOUBAO_CDP_PORT` 和 `DOUBAO_CONVERSATION_ID`，再运行：

```sh
node scripts/verify-doubao-media.mjs text
node scripts/verify-doubao-media.mjs image /tmp/doubao-colors.png
node scripts/verify-doubao-media.mjs generate
```

图片模式需提供左红右蓝 PNG。可选设置 `AUN_TEST_AID`、`AUN_TEST_PATH`、`AUN_TEST_SEED`，脚本将用现有身份对输入及首张生成图做公共 AUN 存储往返校验；此选项本身不是跨 AID 消息测试。`generate` 会实际发起图片生成，平台可能返回多张。输出仅打印正文、文件名、大小和哈希，不打印分享令牌、签名 URL 或登录凭据。

限制与风险：原生 DOM、React 属性或私有附件协议更新可能需要适配；上传有独立 90 秒上限，回复沿用配置超时。普通文件、视频出站未宣称支持，视频输入明确拒绝；限流期间不重复生成或伪造成功。
