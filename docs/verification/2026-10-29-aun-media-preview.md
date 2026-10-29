# AUN 图片预览、视频播放与文件下载验收

## 根因与修改

- 原出站图片和普通文件上传为私有对象，并仅向接收方 AID 授权；浏览器媒体控件和直接打开链接时不携带 AID 凭据，因而返回 `403 Forbidden`。仅在消息正文补充同一受限地址不能修复预览。
- 参考 `evolcore/src/aun/msg/upload.ts` 的 `ec msg` 实现，在 AUN 插件内部统一使用 SDK `storage.writeBytes` 的 `public: true`、`overwrite: true`，发送 `owner_aid`、`object_key`、`filename`、`content_type`、`size_bytes`、`sha256` 标准附件引用，不调用外部 `ec` 命令，也不增加 EvolCore 运行依赖。
- 图片发送 `type: image`、视频发送 `type: video`；普通文件发送 `type: file`，并在正文提供标准对象下载地址。原 Peer、thread 和请求引用保持一致。
- 附件发送状态失败或未知时保留可读下载链接提示，不自动重发结果未知的消息，不降级明文发送附件引用。入站私有分享下载仍兼容。
- 新上传附件按标准可预览对象公开读取，持有对象地址者可读取；随机对象路径不替代访问控制。旧私有对象不会自动改变权限。

## 本地验证

- 回归测试先复现旧行为的 9 项失败，再通过 AUN 专项测试全部 73 项，覆盖标准公开上传、媒体分组、文件下载链接、发送状态未确认、加密失败及元数据校验。
- `npm test`：794 项，790 通过、0 失败、4 跳过；测试命令包含 `npm run build:packages`，构建通过。
- 4 个跳过项均因当前环境为 Linux：Windows 后台进程清理、自定义安装目录识别、安装向导后台隔离、卸载停止后台。
- `npm run publish:packages -- --only=agent-bridge-aun` 预检和 `git diff --check` 通过。
- 待发布版本为 `agent-bridge-aun@1.0.37`，包声明、清单、运行时版本一致，依赖保持 `@agentunion/fastaun@0.5.18`。
- `npm pack --dry-run` 仅包含预期 15 个文件；已在本地和 `.246` 隔离目录实际安装并加载候选包。
- 候选包完整性：`sha512-xON1uj8e35jJLiu4i5KPoRM3+K7PZMUrWqcZlx/LELjkvFyNVLaLHCPDnSt0OUlqqa7pl+zYg2uz2gPcqgxMmw==`。

## `.246` 候选包真实传输

- 仅测试 `molian@192.168.31.246`；未访问 `.225`，未修改系统设置、登录凭据或既有 AID 绑定。
- 在隔离目录加载候选 `1.0.37`，暂时停止原 AUN 连接，使用 `doubao246.agentid.cn` 向 `devproj.agentid.cn` 加密回传附件。结束后恢复原 AUN 通道，AUN 和豆包健康状态均为 `ready`。
- 本轮使用已生成的真实 PNG、已有 MP4 和带本轮标记的 TXT，验证实际 AUN 上传、传输、对端下载；不将固定附件回传描述为重新生成任务。
- 测试话题：`aun-public-246-9ba6eb15-4342-4083-bece-91404163f86d`。

| 类型 | 字节数 | 对端消息 ID | 匿名读取 | 内容校验 |
| --- | ---: | --- | --- | --- |
| 图片 | 662182 | `m-829549a4eac94b7b99ef771686e6f108` | HTTP 200 | SDK 下载与匿名下载 SHA256 均一致 |
| 视频 | 89320 | `m-4aa0091cb38c469c92b76d8008a4adc1` | HTTP 200；Range HTTP 206、32 字节 | SDK 下载与匿名下载 SHA256 均一致 |
| 文件 | 81 | `m-446e2baf2f29435096f1e3ec8a073b47` | HTTP 200；正文含下载地址 | SDK 下载与匿名下载 SHA256 均一致 |

- SDK 对同一消息可能重复通知，临时验收器按 `message_id` 去重；不同消息 ID 的同类型重复回传仍视为失败。生产通道已有重复消息过滤。
- 对端 SDK 超出内联读取上限时使用既有下载票据路径完成下载并校验，不把内联限制告警当成附件传输成功或失败的唯一依据。
- 验收证明标准媒体消息和匿名读取、视频分段读取可用；未直接观察用户 AUN 客户端的界面渲染，不以 `message.send` 成功替代客户端显示验收。

## 发布后待核对

- 核对 npm registry 版本和包完整性，隔离安装 registry 包并复测。
- 使用标准升级接口更新 `.246` 的 AUN 插件，核对实际运行版本、包文件和健康状态。
- 使用 `devproj.agentid.cn` 发送真实生图任务，验证豆包生成至正式 AUN 回传的完整路径。
