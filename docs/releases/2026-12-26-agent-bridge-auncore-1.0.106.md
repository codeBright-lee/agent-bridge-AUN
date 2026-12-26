# agent-bridge-auncore@1.0.106 发布记录

`agent-bridge-auncore@1.0.106` 已发布至 npm，`latest` 已核对；`.246` 已从 `1.0.105-test.20261225.1` 升至正式版 `1.0.106`，状态 `ready`，后台健康 `ok`。

## 源码与产物

- 上一正式版：`1.0.102`；本版高于发布前 registry、主线、`.246` 及只读核对的 `.193` 已装版本。
- 构建源码：`main / c8a288a11d005131539c678c2d71492fa1c55f7e`（准备 AUN 1.0.106 并验证新群提及模式）。从该提交导出干净源码构建，不含共享工作区其他人的未提交修改。
- 正式发布标签：`agent-bridge-auncore@1.0.106`，指向上述实际构建提交。
- SHA256：`8a32851fbb29b3a9be3d85f9a4434edd5f308592162dfd64cdc26bf9fc0ec2f7`。
- npm 完整性：`sha512-I7zvhuiO5T1+7Pqyu2s4Pay4aBBnxulnJpQx+O2+x8KfWwhIaRMpapeWVJOY4EYXi/XR376IlalRxLM5MrlKZw==`。
- npm shasum：`cd289bab21d779404a698600a3efe6d3bb3b88e0`；62 个包文件，FastAUN 固定为 `0.5.47`。
- 相对上一正式 npm tarball：新增 2、修改 9、删除 1 个文件；具体路径和全部包内文件摘要见[机器记录](2026-12-26-agent-bridge-auncore-1.0.106.json)。

## 发布范围与验收

本版包含自动接受群邀请、群与私聊会话隔离、结构化提及和服务端群提及模式过滤、群回复及各入口日志。新群先创建，再设置并回读 `mention-only`，最后邀请成员；SDK 没有原子的创建提及模式参数。

- 本地群专项 44/44；完整 `npm test` 共 4172 项，4121 通过、0 失败、51 项按现有平台条件跳过。首轮有一项 ACP 恢复时序用例失败，ACP 专项 38/38 及完整重跑均通过；未修改 ACP 或降低断言。
- `npm run build:packages`、发布预检、`npm pack --dry-run`、脚本语法和 `git diff --check` 均通过；核对包内入口、运行时和清单版本、schema、依赖及隔离安装加载。
- `.246 / DESKTOP-HANKUMD` 的冻结候选真实 SDK 验收 14/14：建群后、邀请前设置提及模式；单人 @ 只由目标回复，全体 @ 两端回复，无提及不投递 Agent；另覆盖普通群模式、话题／无话题及私聊 @。邀请由两个接收插件各自自动接受，脚本未代调接受接口。
- 真机时间：北京时间 2026-12-26 12:36:04–12:36:58，专用群 `10200.agentid.cn`；测试后正常解散专用群并关闭插件、连接与存储，仅清理隔离身份目录。每条原消息、入口时间和回复关联见[真机验收](../validation/2026-12-26-AUN新建群提及验收.md)。
- npm 上传仅一次，受理后短暂排队；等待 registry 可见后核对准确版本、`latest` 和完整性，重新下载官方 tarball，与冻结包逐字节一致。新隔离目录直接安装 registry 版本、加载和校验全部 62 文件通过。

## .246 正式升级

使用既有 `POST /api/plugins/aun/update` 指定正式版本。首次下载因 npm 元数据尚未可用返回 `ETARGET`，旧版保持 `ready`；确认远端完整及精简元数据和 `npm view --prefer-online` 均可解析正式版后重试，升级成功。核验脚本曾因误用隐藏锁文件路径中断，修正为 `node_modules/.package-lock.json` 后只读复核通过，未再次升级或修改已装代码。

北京时间 12:46:24 复核：运行时 `1.0.106 / ready`，后台健康 `ok`；实际加载目录全部 62 个文件与冻结／registry 包一致，安装锁中的版本、下载地址和完整性一致。配置与身份绑定 SHA256 保持不变；豆包、DSH、管家和管理员插件的版本及状态保持不变。

- 实际目录：`C:/Users/molian/.agent-bridge/state/npm/agent-bridge-auncore/node_modules/agent-bridge-auncore`。
- 升级前完整备份：`C:/Users/molian/.agent-bridge/verification/aun106-c8a288a1/online-backup`；本次未触发替换阶段回滚。
- 配置摘要：`d98d370e37c096efd1cd72b851c542782c915ad30e30bc2ff63eb181b42b82bf`。
- 绑定摘要：`8bd5b2468173bbcb277e7a2dccf6d0d3bcfd4d3eead61b8ec86ce30114a10ccd`。
- 原始构建、发布、registry 安装及升级证据保存在 `~/.local/state/t3code-aun-verification/aun-release-1.0.106-c8a288a1/`。

## 日志与限制

成功升级后的 AUN 日志无 `error`，仍有以下警告，未将其描述为全部正常：

- 四个线上身份补收 `g-92409.agentid.cn` 的遗留邀请时，服务端返回 `-33002 / group is not active: dissolved`。已由包含群号和邀请号的日志明确关联到该群；不能据此判断用户当前聊天的其它群已解散。邀请处理逐群捕获失败后继续处理其它邀请；本轮新群真实验收成功。
- 既有部分绑定目标插件未安装，因此跳过连接；Owner 名片同步仍有缺少有效 ETag 或签名时间的重试警告。本轮未删除身份或调整绑定。

固定 `ChannelIngress` 仅替代模型生成；注册、邀请接受、加密、入站和回包均经过真实 AUN 服务。未操作 APP 建群界面、调用桌面模型或验证群附件；创建和设置是两个 RPC，不保证原子性。私聊提及开关、单群 Agent 覆盖、群规则与自主／交互语义的剩余差异见[兼容审计](../plans/2026-12-25-AUN私聊群聊参数兼容审计.md)，本版不声明完全兼容。本轮未升级 `.193` 或其它主机。
