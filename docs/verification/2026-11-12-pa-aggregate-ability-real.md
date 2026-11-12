# PA 聚合与桌面业务 Ability 真机验收

## 目标与环境

验证 `devproj.agentid.cn → pa246.agentid.cn → 桌面 Provider` 的加密 Ability 调用。每个桌面插件声明自己的业务能力，PA 汇总真实 Provider、用途、参数和结果契约；跨机器登记 `dsh-linux.agentid.cn`，不把普通聊天当作能力调用。

测试主机为 `molian@192.168.31.246`。源码工作目录保持 `main`；最终候选提交为 `ab6c116f4ece6928862f5cb481547acf1fd8c677`。PA `1.0.26`、豆包 `1.0.52` 均通过现有插件升级接口安装，不重启 daemon 或桌面程序。PA 包内 22 个文件、豆包 251 个文件逐项摘要与候选一致，两个插件均为 ready。千问、ZCode 按用户要求保留现场，暂缓业务验收。

## 已验证与待验证

| Provider | 可发现的业务能力 | 真实调用结论 |
| --- | --- | --- |
| workbuddy246.agentid.cn | 聊天、图片、文档 | 聊天通过；实际 PNG、Word 文件经 devproj 下载并核对摘要 |
| dshfor246.agentid.cn | 聊天、文档 | 聊天通过；实际 TXT 文件经 devproj 下载，正文及摘要匹配 |
| doubao246.agentid.cn | 聊天、图片、视频、文档 | 聊天、PNG、Word、MP4 的真实聚合调用及附件下载通过；最终候选完成确认框续聊和视频下载 |
| qw246.agentid.cn | 聊天、图片、文档 | 原生任务查询返回 `IDENTITY_OWNER_MISMATCH`，任务未提交；用户要求暂缓 |
| zcode246.agentid.cn | 聊天、图片、文档 | 检测到用户草稿、待确认或生成状态，安全拒绝切换；保留现场 |
| hms246.agentid.cn | 聊天 | 真实调用返回 `PA_AGGREGATE_HERMES_OK` |
| dsh-linux.agentid.cn | 远端已声明的 task/run 等能力 | 跨机调用返回 `PA_AGGREGATE_CROSS_DSH_OK`；PA 升级后查询原 requestId 成功，没有重发任务 |

清单发布、Owner 验证成功与业务真实执行成功分别记录；不以 readiness 代替业务验收。

## PA 发现故障修复

发现 TTL 原来只有 5 秒，较慢回复可能超时；失败后缓存请求号，后续查询会报“本地 AUN 请求不存在或不属于该对端”。PA 1.0.24 按协议将发现窗口提高至最多 30 秒，失败时清除自己的缓存；仅在明确丢失记录时重新发送只读发现，不自动重放业务调用。

回归测试覆盖窗口/TTL/等待时间一致、发送失败后重新发现、待处理发现记录丢失后的恢复，且业务只发送一次。后续发现请求仍处于等待状态时，保留 pending，不提前判定任务完成。

最终候选完整 `npm test` 共 1842 项，1835 通过、7 跳过、0 失败；PA 聚合、远端能力、豆包专项 101 项全部通过。`npm run build:packages`、两包发布预检、`npm pack --dry-run`、隔离目录实际安装加载及 `git diff --check` 通过。7 个跳过项是 Linux 环境下既有的 Windows 专属测试，相关插件另行在 Windows `.246` 验证。

## 豆包视频下载修复与文件证据

原生视频播放地址为 `v3-default.douyin.com`，旧下载校验没有接受该域名。最终仅新增这个精确域名，继续拒绝未验证的 `v4-default.douyin.com`；相应拒绝断言先在旧代码失败，再在修复后通过。保留既有 HTTPS、端口、禁止重定向、内容类型、文件头、单项与总大小检查。

`.246` 上使用最终豆包 `1.0.52` 对原生视频的只读下载返回 120835 字节，类型 `video/mp4`、MP4 文件头通过，SHA-256 为 `d581049a18bc2f58e2a655972668e745239e0f79f4105a7b253302e645e86a7a`。

| Provider | 实际下载文件 | 字节 | SHA-256 |
| --- | --- | ---: | --- |
| 豆包 | PNG 图片 | 610550 | `035af18ff5747549e059178000215647acdd6c64524267594141f10f66e49104` |
| 豆包 | pa-aggregate-doubao.docx | 36982 | `c01b7b4a3aa88bd84b2d60055cbdefd0371ea021f7819e39b0ba8987c38e908c` |
| 豆包 | blue_circle_move_right.mp4 | 31689 | `197ab08c8ada65f274e90b6bda4940f295c950b7dd37d18407149f8a509d9fa4` |
| 豆包 | blue_circle_3s.mp4（最终候选确认后续聊） | 25367 | `3567e381359fad82881110f59e4c91ef298d52a7a982febf7987aec9a97c7c2c` |
| WorkBuddy | pa-workbuddy-ability.docx | 6710 | `4e4b77bf9c996addfbeb6d581740fbdf8e76af38df9bde70b31b36e66f024608` |
| WorkBuddy | pa-workbuddy-blue.png | 22297 | `b96ee6c5c8a2a3a9c623661def3f4bca5e35c8591bbb066c629fe03c7d226ed8` |
| DSH | pa-dsh-ability.txt | 18 | `5443a05c187d91b012d2934b199274a1adf7dc8126071e14ee520da674d71cab` |

以上附件由真实 devproj 通过 Provider 的 AUN FS 引用下载，核对 owner_aid、字节和 SHA-256。MP4 核对 `ftyp` 文件头；DSH TXT 核对正文 `PA_DSH_DOCUMENT_OK`。DSH 首次断言误写为 `application/*`，实际 TXT 为 `text/plain`；随后只下载原任务的既有文件完成核验，没有重新执行任务。

本轮使用本工程 AUN SDK 收发与 FS 上传/下载，验收脚本没有调用 `ec` 命令；EvolCore 与外部参考仓库未修改。

## 原生交互确认与续聊

最终豆包视频请求 `c-03ab26d7-a7a6-4c7f-9032-1c932c94a9f0` 返回参数确认题和原生会话 `38453364399417346`，没有附件。严格附件断言因此失败，未将这次回包算作视频交付成功。

随后同一 Provider/认证调用者（PA）经已有 `agent/task/switch` 选择该原生会话，再用 `agent/video/generate` 发送选项 `1`。实际请求 `c-4edad842-4ae4-4c59-a82f-1c8e54ec3e02` 返回视频；devproj 下载上表的 `blue_circle_3s.mp4`，验证大小、摘要和 MP4 文件头全部通过。没有重新创建视频任务、重启桌面或绕过 Owner 审批。

最终桌面回复说明原生视频模型额度已用完，MP4 由桌面 Agent 本地渲染完成。本例验证的是视频附件实际交付及确认后的续聊，不能作为原生视频模型推理成功的证据；原生视频 CDN 下载另有独立记录。

当前 Ability 的 completed 仅表示这次调用已返回；原生交互题仍表现为文字和 sessionId，没有独立的 waiting_for_input 协议状态。调用方必须识别交互题，展示给用户，再选择原会话继续回答；不能把首次 completed 当作图片/视频/文档已产出。本轮证明现有接口可完成这条续聊链路，尚未证明 PA 模型能自动完成任意多轮交互。未扩展协议或自动替用户选择。

## 发布状态与边界

本轮候选基线：npm PA `1.0.21`、豆包 `1.0.49`；`.141` 分别为 `1.0.21`、`1.0.49`；`.246` 为本轮前一候选 `1.0.25`、`1.0.51`。最终候选选用更高的 PA `1.0.26`、豆包 `1.0.52`。

豆包 `1.0.52` 已正式发布至 npm latest，实际构建源码为 `56ec14099a2793a324d8d5f4793168d8fe1e7171`。北京时间 18:43 完成 registry 完整性、隔离安装、入口加载和 251 个文件逐项复核；`.246` 运行包与该发布物一致。完整追溯见[豆包发布记录](../releases/2026-11-12-doubao-1.0.52.md)。

PA 要求核心 `mu-agent-bridge >=1.0.85`；`.246` 已使用 `1.0.85`，但 npm 核心最新仍为 `1.0.82`。PA 的正式自动升级发布需要先完成配套核心及整包发布验收，不能把 `.246` 验收包等同于已向其它主机发布。千问身份权限、ZCode 用户现场、缺少 ChatGPT 桌面程序均保留原状；本轮不操作 `.225`，也不升级 `.141`。

## 复现

脚本：`docs/verification/2026-11-12-pa-aggregate-peer.cjs`。需要本机可用的 devproj 身份、已安装的 AUN 包及通过 SSH 隧道访问的管理接口；不输出身份凭据。脚本只批准本轮准确匹配的 PA 外层和 Provider 内层申请。

```sh
PA_TEST_BASE=http://127.0.0.1:36107 node docs/verification/2026-11-12-pa-aggregate-peer.cjs /path/to/node_modules/agent-bridge-aun /path/to/result.json
```

可用 `PA_AGGREGATE_CASES` 指定本轮案例，`PA_EXPECT_PROVIDERS` 指定必须完整发现的 AID 数组。`PA_RESUME=1` 查询结果文件中的既有请求，不重复提交业务。附件验收由真实 devproj 下载 Provider 的 AUN FS 引用，核对来源、大小和 SHA-256。

WorkBuddy 请求号 `c-17768fd4-cf61-490e-8198-dc8542a5b7ec`，DSH 请求号 `c-b2e8f4bf-6b41-4a93-a04e-c32bf2060643`。两项均收到匹配 call_id、operation_id、definition_id 的加密最终 result。

## 自然语言聚合调用补验

北京时间 2026 年 11 月 12 日 19:28–19:31，在 `.246` 使用 PA `1.0.27`、Claude CLI 插件 `1.0.7` 完成真实自然语言链路：`devproj → pa246 → workbuddy246`。实际构建源码为 `d39fab1`；两个插件均经升级接口安装，运行包逐项摘要与本地已验收包一致，保留 daemon 和桌面进程。

首次故障是模型目录超过 64000 字符后被截断；PA 改为模型目录保留全部 Provider 摘要、按需获取完整契约。随后发现 Claude 将宿主 Ability 工具误作 CLI 原生工具，返回 `No such tool available`；模型专用系统提示明确宿主执行工具调用，普通 CLI 聊天不变。

最终模型持久历史包含一次 `ability_list` 和一次真实 `ability_call`，目标为 `workbuddy246.agentid.cn` 的 `agent/chat/run`。AUN 账本仅有一个对应业务请求 `c-b0e63ce3-37fe-4c5c-a647-9c88256e0a91`；完成回包的 call_id、operation_id、definition_id 和 ability_path 均匹配，WorkBuddy 返回 `PA_NATURAL_WB_1794482886350`。devproj 随后收到 PA 的加密最终回复。判定同时核对工具历史、账本和实际回包，不以模型复述测试标记作为成功证据。

补验前对应专项 76 项通过；完整测试 1843 项中 1836 通过、7 个 Windows 专属项跳过、0 失败，构建、包预检及隔离实际安装加载通过。证据见同目录 `2026-11-12-pa-natural-workbuddy.json`。当前只证明自然语言聊天调用；自然语言最终对话的附件自动转交和任意多轮交互仍待验收。PA `1.0.27`、Claude CLI 插件 `1.0.7` 尚未正式发布 npm，配套核心发布门槛仍保留。

用户可在 `pa246.agentid.cn` 对话中发送：

> 请通过 Ability 调用 WorkBuddy，让它只回复“人工验收成功”，把实际结果返回给我。

PA 的聚合目录支持本机已绑定 AID 自动汇总，以及配置登记的跨机器 Provider；目录包含真实 Provider、能力用途和契约。每项任务仍由对应 Provider 执行，并保留其 Owner 授权要求。

## 自然语言附件回传补验

PA `1.0.28`、AUN `1.0.62` 已在 `.246` 通过原插件升级接口安装，保留后台和桌面进程。此前真实豆包图片任务虽然成功，PA 最终对话却只收到文件说明；修复后，通过自然语言查询同一个已完成请求 `c-eda5c86e-6861-4407-8af3-3039279db8c7`，devproj 实际收到加密图片消息、下载链接并下载成功，没有重新生成图片。

Provider 原文件与 PA 转交文件均为 1514437 字节，SHA-256 都是 `022b38df8b445039a5f2816993e4002c02b5dd6be3bcc9c39cda117974736075`。持久工具历史显示 `ability_request_get` 已收集附件；恢复期间仅新增只读发现请求。精确账本关联和下载证据见 `2026-11-12-pa-natural-attachments.json`。这证明自然语言查询原请求可以恢复图片附件，Word 自然语言生成与最终交付仍在单独补验。

独立审查发现合法成功状态 `succeeded` 会被附件读取拒绝，AUN `1.0.63` 复用既有成功状态集合进行修复。回归先复现失败再通过；附件专项 22 项通过，完整测试 1847 项中 1840 通过、7 个 Windows 专属项跳过、0 失败，两包发布预检及 `git diff --check` 通过。该版本仍须完成提交后的真机复验，不能据此视为已发布 npm。

AUN `1.0.63` 随后已通过更新接口安装，运行包 35 文件、PA `1.0.28` 的 22 文件逐项摘要匹配。自然语言查询 WorkBuddy 原请求 `c-ab9f35ef-dfc9-443b-bcf2-14758906a40c` 后，devproj 收到 PA 的加密 file 消息，实际下载 `pa-natural-document.docx`，2568 字节，SHA-256 为 `3ad84d44f1d9996328012359bf01ced456efb873f63e1033ecd344420c5529ad`。ZIP 无坏块、XML 可解析，Word 正文唯一文本为 `PA_NATURAL_DOCUMENT_1794484669136`，没有重复生成业务请求。见同一附件证据文件的 `documentRecovery`。

首次 Word 自然语言任务实际已由 WorkBuddy 生成，但 Claude 原生流误调用 `ability_request_get`，最终把工具不存在当作正常文字回复，未交付文件。PA `1.0.29` 对这一已复现故障增加一次受限纠正；只允许查询，阻止重新派发，纠正提示不写入历史。独立复核实际会话历史可以保存原请求号，新调用 ID 也不能重复派发。专项 75 项通过；完整测试 1850 项中 1843 通过、7 个 Windows 专属项跳过、0 失败；发布预检、构建及 `git diff --check` 通过。该 PA 候选仍须完成提交后的真机复验。

## 最终 PA 自然语言文档闭环

PA `1.0.29`（源码 `ab81a13929c9ff673c5ced79fe8e2d21e875afc7`）、AUN `1.0.63`、Claude CLI 插件 `1.0.7` 在 `.246` 逐项文件摘要核对一致。真实 devproj 发送自然语言后，PA 发现并调用 WorkBuddy 的 `agent/document/generate`，业务请求仅一条 `c-1181e5ae-f775-45b1-8c97-2fb297924235`。Owner 确认后执行，PA 查询同一请求并取回附件，devproj 收到加密 file 消息和文字链接。

最终下载 Word 2579 字节，SHA-256 为 `123e8d6d95de67ffa63d89afaf1ff7f2c0adf812028afddb63cd1d45e40eea71`，与 Provider 原文件完全一致；ZIP 无坏块，各 XML 可解析，Word 正文只有 `PA_NATURAL_DOCUMENT_1794486055251`。持久模型历史与精确 call_id、operation_id、definition_id 及 ability_path 均已核对，见附件证据的 `naturalDocumentFinal`。没有通过第二次用户催促取回文档，也没有重复派发业务。

同一最终版本查询既有图片时，已收集并转交图片，但随后 Claude CLI 结构化输出失败，最终文字为 `PA_REQUEST_FAILED`；本次不算自然语言图片链路完全通过，不发布 PA。独立只读模型复现随后返回了有效结构化结果，尚不能据此断定原失败原因；正在使用同一原图片请求复验，不重新生成。

人工测试可参考 `2026-11-12-pa-aggregate-manual.md`。千问、ZCode 仍按用户要求暂缓；本轮未操作 `.225` 或重启后台和桌面。

同一最终版本在新话题查询原图片请求的复验已通过：真实 devproj 收到加密 image 消息、最终文字和下载链接，实际下载 1514437 字节，SHA-256 与豆包原文件一致；没有新增图片生成业务。持久工具历史已核对附件为 collected，证据见 `imageRecoveryFinal`。这次成功不取消前一次 Claude 结构化输出失败记录，该间歇故障原因尚未确认，PA 正式 npm 发布仍暂停，核心配套发布门槛也未解除。


## 人工确认与 CLI 诊断补充

用户已人工确认“助理 AID → PA246 → WorkBuddy”调用成功。其它 Provider 的人工测试语句已补入 `2026-11-12-pa-aggregate-manual.md`，机器验收与用户人工验收继续分别记录。

CLI 原间歇失败的独立只读复现连续四次返回有效结构化结果，未捕到原故障，不能判定已修复。代码审查确认原实现将具体解析原因统一抹为泛化提示；Claude CLI 候选 `1.0.8`、PA 候选 `1.0.30` 为最终事件缺失、JSON 事件无效、结构化结果缺失、结构化校验重试耗尽及失败 result 增加固定错误码与中文原因，不回显模型正文、凭据或本地路径。覆盖失败 result 非零退出以及同模块/独立插件包错误对象路径。

新增两项回归均先复现失败再通过；完整 `npm test` 1852 项中 1845 通过、7 个既有 Windows 专属项跳过、0 失败，独立审查未发现剩余阻断项。此处只完善诊断；候选尚未部署 `.246`，保留用户当前人工测试的版本及进程，也未发布 npm。
