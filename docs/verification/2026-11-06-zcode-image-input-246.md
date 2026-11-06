# ZCode 图片附件就绪误判与 .246 真机验收

日期：2026 年 11 月 6 日。分支：`feature/zcode-cdp`。修复源码：`dc503a0084e7188a1ce5e66deb4dbaa31dca8914`。

## 原始故障与修复

北京时间 18:39:15，`.246` 收到 `lihui7.agentid.cn → zcode246.agentid.cn` 的图片描述请求，附件数量为 1，trace 为 `e1b91d0b-db13-4c5a-a751-db794e0aa55f`。18:39:45 返回“准备 ZCode 附件失败：ZCode 附件上传未就绪，未发送消息”，Agent 调用耗时 30414 毫秒。

CDP 只读检查确认图片实际已上传：原任务中留有一个 `data-composer-attachment-kind="image"`、`data-upload-status="ready"` 的缩略图。文件名“微信图片_20260918131724_162_34.jpg”存在于 `img.alt`，该卡片没有带 `title` 的后代元素。插件快照只读 `title`，因此得到空文件名，与原文件名比较一直不相等，直至 30 秒超时。本次不是回复正文丢失，也不是 AUN 没有收到图片。

修复仅在快照文件名读取中增加 `img[alt]` 回退，复用原来的上传状态、文件名、附件身份、会话及发送前校验。新增一项按真实图片 DOM 建模的回归：图片只用 `alt` 保存文件名时应成功发送，并保留中文文件名和完整字节；先确认旧实现出现相同超时，再确认修复通过。

## 本地验证与部署

- ZCode 专项：82 项通过，0 失败。
- 完整 `npm test`（包含 `npm run build:packages`）：1442 项，1436 通过，6 跳过，0 失败；跳过项为 Linux 上的 Windows 专用进程、端口、安装器与卸载测试。
- ZCode 发布预检、`npm pack --dry-run`、隔离目录实际安装与加载、清单和运行时版本一致性、`git diff --check` 均通过。
- 包共 19 个预期文件；隔离安装、远端候选及远端最终安装目录的逐文件 SHA-256 完全一致。
- 先提交修复，再热更新 `.246` 为 `1.0.16-verify.20261106.3`，健康状态为 `ready`。原安装保存在 `C:\Users\molian\zcode-image-20261106-backup`。

部署前版本核对：npm registry 为 `1.0.13`，主线为 `1.0.15`，`.246` 为 `1.0.16-verify.20261106.2`。本次使用新的独立测试版本，没有复用旧版本产物，也没有发布 npm。

包 SHA-256：`8f562a332f38fc015bb978888519bafd1dbc8ec2f86d9894ec462e5c7798ec19`。

包完整性：`sha512-jrMHnG8ZHwC2EvaufGK06RSbdXTfaMfX0Q5iQ4hrm67Yk15J+5F0Rbh4/gtKiXtiJNAzxsPh0b1Uv4uUxaUnWw==`。

## 真实 Peer 验收

使用已有 `devproj.agentid.cn` 身份，通过 AUN 加密图片消息发送至 `.246` 正式绑定 `zcode246.agentid.cn → zcode`。SDK、路由、桌面和模型均为真实运行，提示词不泄露预期识别答案。

| 输入 | 大小 | SHA-256 | 实际识别结果 |
| --- | ---: | --- | --- |
| 用户本次失败的同一张 JPG | 132575 字节 | `1cdc0fade1de6c0eaf2df32e27d6a415a309fc9e6d8438fe49209e7c95ed2c18` | 独立 `type:text` 返回“送友人”标题及山水、城楼、送别人马的完整描述 |
| 左红右蓝 PNG 校验图 | 985 字节 | `86edf1ded9309a285d153486dc2ae25706689e702fc92507c2bd98b7d9644905` | 独立 `type:text` 正确返回左半红色、右半蓝色 |

JPG 话题为 `image-input-f1a8cccf-6280-42e0-95ab-d2019148d693`，18:49:25 发送，18:49:58 收到文字，回复 ID 为 `m-d0de040ff96f4425b0cd60a741a85da2`。

PNG 话题为 `image-input-55ed0328-49d4-4856-bd1e-ab70c4388fa5`，18:50:21 发送，18:50:48 收到文字，回复 ID 为 `m-8ac47b8ef71b4ba297ea3b1641d4fdee`。两条任务的 AUN 日志均确认“文本已发送”和“任务处理完成”。

测试前核对原会话、附件 ID、文件名、就绪状态及空草稿后，仅移除插件此次失败所遗留的未发送图片卡片，原图片文件保留。测试结束恢复原桌面任务 `session_9d0e203ab5edce5a1a03295986f38629`，确认空闲、无草稿、无附件、无权限面板。ZCode 和 AUN 均保持 `ready`，原绑定保留。

SDK 关闭连接时仍出现既有 `pull invalidated` 同步警告，两次均在成功收取文字后出现，未影响验收。未修改 SDK。

本次没有以 `lihui7` 身份代发或重放原消息，没有直接检查用户聊天网页，也没有重复测试文件生成、图片生成或视频；已验证同一原图和 PNG 经真实 Peer 完成图片输入及文字回传。机器可读证据见[验收 JSON](2026-11-06-zcode-image-input-246.json)。
