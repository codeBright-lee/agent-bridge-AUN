# 桌面 Agent AUN 协作 .246 验收记录

状态：**双桌面文字协作、原会话修订、千问文件恢复交付、管理员原路径及外部入口经双桌面逐级协作已验证。** 管理员派发后协作的链路与采纳成立，但一轮测试回执长度不合约定，原报告保留失败。本记录不把注册成功或固定 `self` 探针当成业务协作通过。[实施计划](../superpowers/plans/2026-12-07-desktop-agent-aid-collaboration.md)及[测试场景](../superpowers/specs/2026-12-07-desktop-agent-aid-collaboration-design.md)为验收依据。后续跨日记录保留实际北京时间，不按文件名推断日期。

## 测试环境与保护

2026-12-07 北京时间，使用 `AGENTS.md` 的 restore 密钥和 `IdentitiesOnly=yes` 连接 `molian@192.168.31.246`，只读 `hostname` 返回 `DESKTOP-HANKUMD`。

盘点时正式后台 `mu-agent-daemon@1.0.101` 的 `127.0.0.1:26107` 健康正常，AUN 插件 `1.0.84`（SDK `0.5.31`）、WorkBuddy 插件 `1.1.50`、千问插件 `1.0.46` 就绪。WorkBuddy 桌面 `5.12.3`，千问 `2.4.3-26120204`。这些是原环境版本，不是本分支代码已部署的证据。

测试不覆盖用户草稿、不删除用户会话、不读写外部工程。当前千问编辑器有 55 字未发送内容；探针仅在页面内比较逐字一致、编辑器和 URL 相同，未保存草稿正文或哈希。临时本机 HTTP 连接器的随机 Bearer 只用于配置接入，不作为 AID 身份证据；仓库不保存令牌。

## 千问原生接入探针

通过原生 `mcp.createCustomMcpServer` 注册普通 HTTP MCP，配置读回及运行状态确认连接成功，工具 `self` 可发现。随后按以下路径创建独立测试会话，不激活测试页面，也不操作原编辑器：

1. `projects.getOrCreateDefaultWorkspace` 获取专属工作区。
2. `chats.create` 省略 `initialMessage`，只创建独立 chat/subchat。
3. `chats.get` 回读并核对创建的两个标识。
4. `agent.submitMessage` 使用精确标识、稳定 `submissionId/userMessageId` 和 `durableAcceptance:true` 提交固定的 `self` 测试。

| 证据 | 实际结果 |
| --- | --- |
| 新会话创建时间 | 北京时间 `2026-12-07 23:30:51` |
| 首轮提交时间 | 北京时间 `2026-12-07 23:30:54` |
| chatId | `mxdfgi5g2zfyjyl9` |
| subChatId | `mxdfgi5ghz5mvrio` |
| assistantMessageId | `dc1687f1-9d5b-4f6f-aba6-75c61415f2dc` |
| 原生 toolCallId | `call_391d6eb40c7f4c80818b3144` |
| HTTP 请求 | 仅 1 次 `tools/call`，工具 `self`，参数 `{}` |
| HTTP 会话证据 | 没有 `_meta` 或 `x-qw` 关联头；JSON-RPC ID 不能作为原生调用 ID |
| 模型结果 | 原生消息 `completed`，精确回复 `SELF_PROBE_OK` |
| 原草稿保护 | 前后长度均 55，页面内逐字一致、同编辑器、同 URL 全部通过 |

HTTP 到达后立即读取、额外等待 300ms 后读取、再等待 900ms 后读取的三次实时快照均有同一原生调用 ID、完整 `input` 和 `input-streaming` 状态。时间是脚本等待标签，不是精确测量的网络耗时。实际包装名为 `mcp__qw-builtin__qwenwork_mcp_tool_call`，完整输入为：

```json
{"arguments":{},"toolName":"mcp__ab_native_self_probe_20261208__self"}
```

三次均观察到 `_accumulatedInputJson` 字段存在，但当时未采集原值及解析后与 `input` 相等的布尔值。完成后该字段已被原生删除，因此本记录不推断这项条件已经实测通过。该差异已反馈给实现 Agent：不能把直接工具的 `state=call` 规则未经验证套到所有 lazy 包装，也不能广泛接受未完整输入。

清理使用原生 `mcp.removeServer`，随后配置数量、运行实例数量和实时运行快照数量均为 0；临时 HTTP 服务、反向隧道和 CDP 转发关闭。测试会话保留供审计。

非敏感原始证据位于本机仓库外 `/tmp/qwen-native-self-probe-evidence-20261207.json`，完成回读 `/tmp/qwen-native-self-probe-readback-20261208.json`，探针脚本 `/tmp/qwen-mcp-self-native-probe-20261208.cjs`。文件名中的 `20261208` 是脚本标签，实际运行时间以上述原生记录为准。

## 候选源码的本地与 SDK 阶段验证

以下证据属于历史候选 `9152c12657d5a5a1a1fc6d338cd1427324f418c9`，不是后续修复提交的验收结果。

- 完整 `npm test`：3031 项，3000 通过、0 失败、31 项既有跳过；日志 `/tmp/agent-aid-collaboration-final-gate.log`。使用隔离 `TMPDIR`，跳过项涉及 Windows/VSS、实机条件及既有飞书夹具，没有协作专项跳过。
- `npm run build:packages`、差异检查通过。实际打包、隔离安装及宿主与三插件独立加载通过；报告 `/tmp/desktop-collaboration-pack-MGauVa/report.json`，构建记录与源码一致且 `dirty=false`。
- 2026-12-08 北京时间 00:36:34–00:36:39，在 `.246` 独立候选目录 `C:\Users\molian\agent-bridge-validation\desktop-collaboration-9152c126` 完成 `sdk-20261208-02`。四个候选包上传哈希一致，实际安装成功；使用候选 SDK `0.5.47`，退出码 0、`report.ok=true`、清理错误为空。
- 五个测试身份通过实际 SDK 加载、证书与私钥有效性检查、连接及候选 `readAunOwnership` 校验。三个 Agent 为预期 Owner、共识且锁定，读取的是完整既有归属缓存；不能据此宣称重新取得了远端归档。两个 Owner 为已验证 human。
- 身份目录使用 `C:\Users\molian\agent-bridge\aun`；未读写外部工程的 `.evolcore`。seed 仅由现有策略在内存中使用，没有输出或写入配置、证据。
- 正式 daemon / WorkBuddy / 千问 PID 前后均为 `24180 / 32932 / 34012`，健康检查正常、17 插件。候选 SDK 进程已退出；此阶段没有创建桌面窗口、注册协作工具或触发模型。

首次 `sdk-20261208-01` 因外层 PowerShell 把 Node SQLite 实验警告当成错误而中断，没有形成通过证据；保留该运行目录后，改为独立 stdout/stderr 启动并使用新运行目录，完成上述第二次验证。没有重发业务请求。

脱敏证据保存在仓库外 `/tmp/aun-collaboration-sdk-9152c126-20261208/evidence/`，含 SDK 报告、事件、上传哈希、加载检查、正式进程前后检查和证据 SHA-256 清单。

该候选后的最终整合审查发现三个 P1：WorkBuddy 与千问原生交付前缺少身份/存活状态复核，以及千问旧无链 DSH 转发未剥离新增可信上下文。修复及新候选证据如下，不沿用以上候选的通过结论。

## 修复候选 `65d86df5` 的本地验证

2026-12-08，北京时间。源码固定为 `65d86df574a45f4434d0fe108c4f629a04b7e21f`，构建记录与该提交一致、`dirty=false`。

三个 P1 分别由 `a8988ce7`（WorkBuddy 交付前后复核）、`0b949d69`（千问旧无链中继兼容）、`65d86df5`（千问交付前原生身份及存活复核）修复；共用安全遮罩由 `f4e0990b` 提供。失效回包不含旧正文、目录或附件，保留安全原号；无安全原号且不能确认未发送时返回 `sent:null` 并禁止重发。千问未发布的本次文件被清理，已发布产物不会因旧调用失效而被删除。

独立审阅在固定提交上重新运行前次三个复现及四个专项，59 项全部通过，无失败或跳过，三个 P1 均关闭。本轮限定已发现问题，未发现新增确定缺陷；不将此结论当作真机通过。

| 检查 | 实际结果及证据 |
| --- | --- |
| 完整 `TMPDIR=/tmp/agent-aid-collaboration-session-tmp npm test` | 3048 项，3017 通过、0 失败、31 项既有跳过；日志 `/tmp/agent-aid-collaboration-65d86df5-gate.log` |
| `npm run build:packages` | 由上述 `npm test` 前置完整执行，退出成功 |
| 四包 `npm pack --dry-run` 及实际打包 | 入口、插件清单及配置 schema 齐全，无凭据文件；报告 `/tmp/desktop-collaboration-pack-6LfBcg/report.json` |
| 隔离实际安装及加载 | 宿主 `PluginManager` 与 AUN、WorkBuddy、千问三插件通过；构建来源为固定提交 |
| 差异检查 | `git diff --check` 通过，交付时工作区干净 |

以下版本号仅标识隔离候选包，不是正式发布；同名旧版本的 registry 包不是本次产物，部署以 SHA-256 区分。本轮不发布 npm。

| 包 | 候选版本 | SHA-256 |
| --- | --- | --- |
| `agent-bridge-aun` | `1.0.106` | `53f771f3460868b78a78bc4066e5390cdd64a955cfc5563485df272fcd3bbfa0` |
| `agent-bridge-auncore` | `1.0.87` | `348b4a69a5cbeb2d4da7a1ad9e4e3c2a67885f58264006df89669ae8a0d5fa81` |
| `agent-bridge-workbuddy` | `1.1.50` | `feb41ce20254647bf2cec038e6eeb1f483406725dfbcde7676de33991514fb0a` |
| `agent-bridge-qwenwork` | `1.0.46` | `436d24a5415892fee760938f9791a304396ad8364796a5d6df4bc5d704743264` |

## 修复候选的真实 SDK 与原生身份

新候选部署在 `.246` 独立目录 `C:\Users\molian\agent-bridge-validation\desktop-collaboration-65d86df5`。上传的四个包 SHA-256 与上表一致，实际安装及加载检查通过。`sdk-20261208-02` 于北京时间 2026-12-08 01:03:26–01:03:31 完成，退出码 0、`report.ok=true`，五个真实身份有效性及归属检查通过，无清理错误。原始 UTF-8 报告及事件保存在 `/tmp/aun-collaboration-sdk-65d86df5-20261208/evidence/`。

通过正常 `desktopApi.newWindow()` 创建千问独立窗口 `window-2`，指定新 target，未复用旧主窗口。原主窗口 55 字草稿仅在页面内核对 `sameText/sameEditor/sameUrl=true`，没有保存正文或哈希，核验后删除临时比较状态。

首轮 `self-20261208-01` 在 WorkBuddy 连接阶段失败，未触发模型业务：测试脚本未显式设置宿主运行端口，默认 `9229` 优先于插件配置的实际 `50393`。仅修正仓库外 runner 的进程端口注入，增加接线断言；没有修改产品或重启正式桌面。

修正后的 `self-20261208-02` 于北京时间 01:08:25–01:09:56 通过，退出码 0、`report.ok=true`。原始事件恰有两条原生 `self` 调用，分别为：

| 真实桌面 | 工具所得自身 AID | 管理员 AID |
| --- | --- | --- |
| WorkBuddy | `bridge-home-bfdc66de.agentid.cn` | `bridge-home-e3d37697.agentid.cn` |
| 千问 | `bridge-http-bfdc66de.agentid.cn` | `bridge-home-e3d37697.agentid.cn` |

该轮无业务 `call`、无能力发布或审批，无清理错误；前后正式健康检查正常、17 插件，原 daemon / WorkBuddy / 千问三 PID 保留。证据位于 `evidence/self-20261208-02/`。后续真实协作及文件验收结果待补录，不能仅以 `self` 通过代替。

## TC-01 真实讨论与原会话修订

运行 `tc01-tc05-20261208-01`，北京时间 01:10:32–01:18:10，候选仍为 `65d86df5`。千问在真实原生会话 `mxdj14ia81psw3vx` 依次取得自身身份、管理员目录、精确契约及设备，并调用 WorkBuddy 的 `agent/task/run`。最初若干发现工具参数不符合 schema，在契约层被拒绝；模型随后读取 schema 并自行修正，没有增加业务调用。

- 原请求：`call-62e710e8-b3d1-4cba-b52a-1b8e74af872e`。
- 认证来源为千问 AID `bridge-http-bfdc66de.agentid.cn`，Provider 为 WorkBuddy AID `bridge-home-bfdc66de.agentid.cn`，经真实 Owner 精确批准。
- 业务 `call` 一次、WorkBuddy handler 一次，完成后的两次成功 `result` 查询沿用原号且结果完全一致。
- WorkBuddy 自行生成回执短语“星火汇流校验口令”，返回 12 条具体修改建议；短语没有出现在发起输入或审阅子任务中。
- 千问在原会话输出修订需求、逐条意见处理和 5 项待决定问题。11 条建议原句进入正文，另一条仅把句末句号改为分号衔接，内容及量化数值保留；回执短语与对端一致。

原 runner 报告为失败，原因是把包含前后说明的最终回复按“整串纯 JSON”解析；TC-05 因此没有执行。该格式要求属于验收脚本约束，需求只要求实际讨论与修订。保留原失败报告，没有覆盖为通过；随后只读取得已完成的同一 assistant 消息，用候选相同 DOM 选择器及合并算法恢复原文字，离线核对上述真实链路和采纳结果，没有重新调用模型或派发原业务。测试脚本后续需兼容唯一完整 JSON 对象及句末标点差异，继续保留全部业务断言。

原始事件、失败报告与恢复文字位于 `/tmp/aun-collaboration-sdk-65d86df5-20261208/evidence/tc01-tc05-20261208-01/`，其中 `qwen-final-response.json` 标明了读取方法、原会话和 assistant 消息。正式三 PID 及 17 插件健康正常，本轮测试发布已撤销，无清理错误。

## 第二次 TC-01 与 TC-05 首次业务结果

`tc01-tc05-20261208-03` 于北京时间 2026-12-08 01:29:14–01:36:30 运行，源码仍为 `65d86df5`。TC-01 在真实千问会话 `mxdjp4rzivw5rgwp` 通过：原号 `call-220b7337-1597-4fd0-86f2-4a6229f9e2fd`，千问采纳 WorkBuddy 的两条建议并将建议原句纳入修订正文，回执“事实点先对齐周报再落笔”来自对端实际回复。

同一会话随后单独获准调用 `agent/document/generate`，原号 `call-05140d75-4a01-4f47-88cc-0fc02ed8e6bf`。文档业务成功、真实附件已完整下载，原消息没有附件卡片，两次结果工具均返回 `ok:false`、`QWEN_ATTACHMENT_DELIVERY_FAILED`；不能记为文件已交付。只读核对原任务目录后证实 `backend=host`、`executionEnv=qxc`，根目录规范路径一致、为真实非符号链接目录且可写。旧实现要求 `local`，在准备目录前失败；原生本地打开接口同样只支持 `local`。

本轮失败报告完整保留，清理阶段曾因撤销回执未含预期关联字段而超时。随后使用原 Owner 完成撤销并独立读取公共索引，WorkBuddy、千问均为 `paths=[]`，revision 分别为 5、4；不将脚本超时直接记作清理成功。正式三 PID 及 17 插件健康不变。原始证据位于 `/tmp/aun-collaboration-sdk-65d86df5-20261208/evidence/tc01-tc05-20261208-03/`。

## 千问附件修复与本地复核

修复提交 `8892718a6bb809ee1807551c67f8096d56013ace` 只增加受管本机 `qxc` 的原生导航校验：精确核对文件路径、规范路径及原任务根目录，保持 `local` 路径、未知环境拒绝、完整字节 SHA-256、唯一原生调用及最终身份校验。新增回归先红后绿；千问等专项 250/250，独立增量质量审查隔离运行 32/32，无确定缺陷。

本轮完整验证：`npm test` 共 3052 项，3021 通过、0 失败、31 项既有跳过；其中包含 `npm run build:packages`。四包 `npm pack --dry-run`、实际打包、隔离安装及加载通过，`git diff --check` 通过。日志 `/tmp/agent-aid-collaboration-8892718a-gate.log`、`/tmp/desktop-collaboration-8892718a-pack-check.log`，产物 `/tmp/desktop-collaboration-pack-QrcN0Z`。尚未据此宣称修复后的真实卡片交付通过。

## 反向与外部链的未完成轮次

TC-02 的 `tc02-20261208-01` 于北京时间 01:44:05–01:45:20 结束，报告失败，源码为 `65d86df5`。WorkBuddy 原生会话 `4456c4a1-1bb5-45ec-aa01-5321fd20fbdd` 的 `self/catalog/discover` 均成功，但没有执行 `devices/call`，只查询了不存在的 `probe`；业务调用为零。模型最终称旧实例工具全部不可用，与真实成功事件不符，原因仍在核查。本轮未重发业务，无清理错误，正式健康正常。

外部链 `external-20261208-01` 于北京时间 01:46:49–01:47:39 在发现阶段失败：验收脚本请求读取 128 KiB 加一字节，超过 SDK 64 KiB 内联上限，`sent:false`，没有业务调用或 handler。该问题位于仓库外验收适配，修正后须以新的独立轮次记录结果，不能覆盖原失败报告。

修正后的 `external-20261208-02` 于北京时间 01:49:32–01:51:12 完成 Owner → WorkBuddy 的真实入站，原号 `call-8cb05932-8d93-45d9-a485-7d99bf2013ae`，WorkBuddy handler 一次。但它没有调用千问，仍出现宿主工具成功、模型报告 `CLIENT_TOOL_NOT_FOUND` 的差异，整轮失败，无清理错误。

只读核对 WorkBuddy 5.12.3 原生运行时后，确认当前底层工具注册没有进入已有会话运行时的执行函数 Map；该运行时对相同会话、未知 Provider 的事件也会返回 `CLIENT_TOOL_NOT_FOUND`，与本工程额外监听器形成两个完成路径。缓存会话的高层 `registerClientTools` 可复用原生运行时。此冲突路径已经独立复核，但没有本次每条 complete 的先后日志，不能把先后顺序表述为直接实测；修复及真机复验另记。

## TC-05 原请求重载恢复与文件交付

`recovery-20261208-01` 于北京时间 01:56:11–01:58:16 运行 `8892718a` 候选，复用原千问会话及账本，未启动 WorkBuddy，也没有新业务 `call`、发布或审批。原文档请求 `call-05140d75-4a01-4f47-88cc-0fc02ed8e6bf` 的 handler 总计仍为一次。原生 `self` 重新取得千问自身 AID，两次 `result` 沿用该原号，完整结果相同。

- 原文件 `团队周报助手-需求.md`，2487 字节，SHA-256 为 `a28ebfc6472d92307529fe29472ae6622d84891a1635763293a70545de1aea05`；AUN 下载、原任务目录落盘及正常打开后的全量字节一致。
- 首次恢复查询经原 MCP `structuredContent.artifactPublication` 发布卡片，属于原 assistant 消息 `b29bffd3-3057-4ea0-aa96-66f44b649e48` 和工具 `call_58d8babec44b479a907e9ff8`，原生状态为 `output-available/published`。
- 第二次查询返回 `attachment_delivery:delivered`，没有重复发布卡片；原会话范围及绑定版本不变。正常 `desktopApi.openPath` 返回 `true`。
- 两 Provider 公共索引仍为空，正式三 PID 及 `health=ok/plugins=17` 不变，候选正常停止。

原恢复报告保留 `ok:false`：它要求文件连续包含原修订回复全文，把 Markdown 排版转换误判为缺少内容。随后只读取得完整文件逐段核对：标题改为 Markdown、内联章节改独立标题、①至④改有序列表、行动步骤箭头改分号，其余正文、数值、四项输入和七个步骤顺序均保留，两条建议原句完整。实际发送的文档生成正文与文件仅去除末尾换行后逐字一致。受限格式检查 33/33 通过，删除文字、数值、条目及改变顺序的反例仍失败，没有重新调用模型或生成文件。

据实际链路和离线内容复核，TC-05 文件交付通过，不能把原报告改写为脚本整轮通过。证据目录 `/tmp/aun-collaboration-sdk-8892718a-20261208/evidence/recovery-20261208-01/` 中保存原报告、`native-parts.json`、`content-audit.json`、`offline-reverified-proof.json` 和离线说明；仓库不收录会话全文或附件字节。本轮同时覆盖了 TC-06/TC-09 的“重载后重新核验原会话并查询原请求”部分，其他身份改绑、隔离及超时场景仍按实际覆盖范围记录。

## WorkBuddy 原生工具修复及最终候选

`0370af705de667da6a3ec8d5dca0230a0f27125d` 将工具接入改为缓存会话的官方 `registerClientTools/execute`，由原生 runtime 唯一完成调用。独立需求复审用安装包提取的 runtime、主进程 router 和代理复现另一项 P1：原生注销不是幂等操作，不存在绑定和其他 renderer 的绑定均返回无专用 `code` 的同一错误；历史 provider 盲注销会阻断重连，首次未配置协作也会阻断普通聊天。该候选没有部署。

`806fee1286adb28b5e22fa5bec190cd6cb73d98b` 删除盲注销和无用途历史集合，仅注销本实例已成功登记的绑定。注册失败保留原错误；注册后核验失败精确撤销；注销连接或所有权失败报告并保留失败项供重试，不根据错误消息吞掉异常。五个严格原生语义回归先红后绿，WorkBuddy 与宿主关联专项 69/69。独立需求复审的原生函数复现确认停用重启和首次未配置的 `beforeSend=true`，P1 关闭；质量审查隔离专项 66/66，无确定缺陷。原生源码和复现仅保存在仓库外。

| 最终候选本地检查 | 实际结果 |
| --- | --- |
| 完整 `npm test`（含 `build:packages`） | 3064 项，3033 通过、0 失败、31 项既有跳过 |
| 四包实际打包、隔离安装与加载 | 通过，构建记录为 `806fee12`、`dirty=false` |
| 差异检查 | `git diff --check` 通过 |
| 日志 | `/tmp/agent-aid-collaboration-806fee12-gate.log`、`/tmp/desktop-collaboration-806fee12-pack-check.log` |
| 固定产物及哈希清单 | `/tmp/desktop-collaboration-pack-9b0O4v/report.json` |

以下哈希用于隔离候选校验，版本号不代表 npm 发布；`0370af70` 的候选包不得混用。

| 包 | 候选版本 | SHA-256 |
| --- | --- | --- |
| `agent-bridge-aun` | `1.0.106` | `8156c03689c611043d781e0e7e8b8adaf7e222ccf8f7cd599386d07d331ef580` |
| `agent-bridge-auncore` | `1.0.87` | `348b4a69a5cbeb2d4da7a1ad9e4e3c2a67885f58264006df89669ae8a0d5fa81` |
| `agent-bridge-workbuddy` | `1.1.50` | `5dfe5a4faef8c7ceb629f1628e242d451571b79d085e70be3eac6ef1a9e817e9` |
| `agent-bridge-qwenwork` | `1.0.46` | `f8735999d2b56a8149b9d82057e2b646d28008e77714f15ca09ded3e7c6d8548` |

## `806fee12` 反向调用与千问激活故障

`tc02-tc03-external-20261208-01` 于北京时间 2026-12-08 02:38:45–02:40:52 运行固定 `806fee12`。四包上传哈希、实际安装、构建来源与 SDK `0.5.47` 检查通过。WorkBuddy 原生会话 `f8dae46a-5b63-4272-bac3-a51d8c8b40da` 实际完成 `self/catalog/discover/devices/call`；认证调用者为 WorkBuddy AID，目标为千问 AID，原号 `call-f3cdaf17-31cb-45a1-8574-19c9f151fe20`。业务调用、千问 handler、Owner 精确审批各一次，原号查询两次，重发零次。

千问创建 chat `mxdm7zgwr094jydo` 和唯一 subChat `mxdm7zgw6kj8wfp4` 后，后续核验失败，未发送模型消息。WorkBuddy 两次查询均收到真实 `execution_failed`，最终明确未取得审阅意见，TC-02 失败；按顺序停止后续 TC-03 与 external-chain，没有继续业务。原始报告保持 `ok:false`，没有用工具注册成功替代协作成功。

后续只读核对确认该 chat/subChat 存在、scope 有效、指定 `window-2` 输入为空且未生成；该窗口仍在旧测试任务，新 chat 对应的 `[data-chat-id]` 侧栏行数为零。日志仅持久化外层错误，嵌套 `cause` 未留存，因此不把后续快照冒充原始内层错误。只读提取的千问原生源码另确认：底层 `chats.create` 没有必然刷新当前 renderer 的侧栏缓存；官方创建包装会刷新列表，官方当前窗导航直接使用 chat/subChat。原实现新建后调用依赖侧栏行的 `activateSession`，该接线需要修复，不能仅增加等待或跳过身份校验。

候选 PID `35056` 已退出，无清理错误；独立查询两个 Provider 公共索引均为空，revision 为 13/12。正式三 PID 及 `health=ok/plugins=17` 保持正常。原 main 草稿仅在本轮操作前后页面内存比较，长度 55、`sameText/sameEditor/sameUrl=true`，随后清除比较槽；该证据不代表跨全部历史轮次逐字未变。独立 `window-2` 暂保留用于后续修复验收，未关闭原 main。

证据目录 `/tmp/aun-collaboration-sdk-806fee12-20261208/evidence/tc02-tc03-external-20261208-01/` 保留原报告、事件、`verified-failure-proof.json`、`qwen-readonly-diagnostic.json` 和清理记录。客户端源码及哈希仅保存于仓库外 `/tmp/desktop-research-qwen-20261208/renderer-navigation-evidence.json`，不提交外部工程代码。

## 千问当前窗口导航修复与候选检查

固定提交 `61655271bc1ead6d2582804282255ab9494a8d43` 仅替换协作新建后的导航路径，普通任务激活不变。已核验千问 `2.4.3-26120204` 的当前窗口官方 `navigateToChat`；从该窗口已加载的精确模块导入，导入完成后重新检查原 scope、连接及取消信号，在 renderer 再核对原任务、空草稿和未生成状态。官方导航完成后实际读回目标 chat/subChat 才绑定。失败或取消保留已创建 ID，不创建第二个任务、不发送模型消息、不调用主窗聚焦入口。

新增回归先红后绿，最终千问、MCP、AUN 服务关联专项 258/258。固定提交的隔离需求审查 98/98、质量审查 78/78，均无跳过、未发现确定缺陷。以提取的原生函数复核成功、取消及第三任务切换，均无残留 pending navigation；该证据不代替真实桌面业务。

| 候选本地检查 | 实际结果 |
| --- | --- |
| 完整复跑，含 `build:packages` | 3072 项，3041 通过、0 失败、31 项既有跳过；退出码 0 |
| 实际命令及日志 | `TMPDIR=/tmp/agent-aid-collaboration-session-tmp npm test -- --test-timeout=60000`；`/tmp/agent-aid-collaboration-61655271-gate-02.log` |
| 四包实际打包、隔离安装及加载 | 通过；`/tmp/desktop-collaboration-61655271-pack-check.log` |
| 构建及差异 | 来源固定 `61655271`、`dirty=false`；`git diff --check` 通过 |
| 包清单 | `/tmp/desktop-collaboration-pack-MGKJwx/report.json` |

首次完整检查日志 `/tmp/agent-aid-collaboration-61655271-gate.log` 保留失败状态：既有 Windows Terminal 夹具并发返回的首项与断言预期不一致；既有 `cc-tunnel-running-sessions` 长时间未结束，主控仅终止本轮对应子进程，完整结果为 3028 通过、2 失败、31 跳过。随后两个文件分别受限复跑通过（25 通过/1 既有跳过及 4/4），没有修改无关测试；以第二次完整通过作为部署门槛，不覆盖首次报告。专项诊断日志分别为 `/tmp/cc-tunnel-running-sessions-61655271-diagnostic.log` 和 `/tmp/codex-tunnel-terminal-61655271-diagnostic.log`。

下表仅为隔离候选的上传完整性依据，未发布 npm。

| 包 | 候选版本 | SHA-256 |
| --- | --- | --- |
| `agent-bridge-aun` | `1.0.106` | `d14a7bbd8f2bf406b14f641d04983b338571c0269a8839d837aa26e236bc8eee` |
| `agent-bridge-auncore` | `1.0.87` | `348b4a69a5cbeb2d4da7a1ad9e4e3c2a67885f58264006df89669ae8a0d5fa81` |
| `agent-bridge-workbuddy` | `1.1.50` | `5dfe5a4faef8c7ceb629f1628e242d451571b79d085e70be3eac6ef1a9e817e9` |
| `agent-bridge-qwenwork` | `1.0.46` | `62a27dacb771df43cfc4e5d29669970309f88b1aed3d6b5815a9d50e8d894ca8` |

## `61655271` 反向调用与模块定位故障

`tc02-tc03-external-20261208-01` 于北京时间 2026-12-08 03:14:16–03:16:51 运行，固定候选安装及四包完整性检查通过。WorkBuddy 原生会话 `e3f7019e-5f0c-468d-8c70-128366f56bfc` 发起唯一原号 `call-caa33191-b08c-47dc-bba3-e11dbef22cad`；Owner 审批和千问 handler 各一次。handler 约 5557ms 后失败，两次原号查询均为 `execution_failed/business_ok=false/result_validated=true/resend_allowed=false`，重发为零。TC-03、AC-14、external-chain 和额外恢复查询均停止，没有继续派发业务。

千问创建 chat `mxdni8i5cny03xzd` / subChat `mxdni8i5vxuoir11`，外层错误仍为创建后核验失败、未发送消息。只读诊断确认 scope 有效，独立窗口输入为空、未生成，仍在旧测试会话；`performance` 精确导航模块记录计数为零，未进入该诊断的 import 或导航。该快照与当前产品的模块唯一性前置失败相符，不能冒充原始嵌套错误栈。静态客户端入口确实导入官方导航模块，资源计时列表缺失不能当作模块不存在；最小修复与后续验证另记。

候选 PID `35628` 已退出，两 Provider 索引为空，revision 为 15/14；正式三 PID 与 `health=ok/plugins=17` 不变。main 草稿本轮前后长度 55、`sameText/sameEditor/sameUrl=true`，比较槽已清除；`window-2` 保留供诊断。

原失败报告和 764 条事件保存于 `/tmp/aun-collaboration-sdk-61655271-20261208/evidence/tc02-tc03-external-20261208-01/`；`verified-failure-proof.json`、`qwen-readonly-diagnostic.json`、`candidate-error-logs.json` 及 `cleanup-verified.json` 分别记录失败计数、现场、原日志和清理证据。没有把本地审查通过写成真机业务通过。

## 静态模块定位修复与候选检查

只读核验 `qwen-static-import-check.json` 确认，`window-2` 的资源计时记录仍为零，但当前入口的 `modulepreload` 包含导航模块；静态链为 `index.html → index-BvUilrRp.js → App-DhCUjvWl.js → http-feedback-adapter-2pnxPZkj.js`。从当前安装精确 URL 导入成功，`iR/name=navigateToChat`、`hE/name=getCurrentView`；仅调用后者读取旧任务，没有导航、业务、候选启动或 main 操作。此额外证据不修改原失败报告。

修复提交 `ab1c4673c9a81cc81328706ee90f67cebdf01050` 删除资源计时历史前置，改为先核对 `file:`、无 hostname 及精确已验证安装路径，再从静态关系定位模块。导入前地址复核、原 scope/socket/task、取消超时、官方导出和最终目标读回不变；普通激活路径不变。空计时列表与伪装 UA/错误安装目录两项回归先红后绿，千问、MCP、协作服务专项 259/259。固定提交的独立需求审查 99/99、质量审查 79/79，均无跳过、未发现确定缺陷。

| 候选本地检查 | 实际结果 |
| --- | --- |
| 完整测试，含 `build:packages` | 3073 项，3042 通过、0 失败、31 项既有跳过；退出码 0 |
| 实际命令及日志 | `TMPDIR=/tmp/agent-aid-collaboration-session-tmp npm test -- --test-timeout=60000`；`/tmp/agent-aid-collaboration-ab1c4673-gate.log` |
| 四包实际打包、隔离安装及加载 | 通过；`/tmp/desktop-collaboration-ab1c4673-pack-check.log` |
| 构建及差异 | 来源固定 `ab1c4673`、`dirty=false`；`git diff --check` 通过 |
| 包清单 | `/tmp/desktop-collaboration-pack-MXQXVc/report.json` |

以下哈希仍仅用于隔离候选校验，未发布 npm。

| 包 | 候选版本 | SHA-256 |
| --- | --- | --- |
| `agent-bridge-aun` | `1.0.106` | `3f3b423bbc5e9ddfc6d6110dc081bb098691ff413cd4d4522151fbd111b7a2dd` |
| `agent-bridge-auncore` | `1.0.87` | `348b4a69a5cbeb2d4da7a1ad9e4e3c2a67885f58264006df89669ae8a0d5fa81` |
| `agent-bridge-workbuddy` | `1.1.50` | `5dfe5a4faef8c7ceb629f1628e242d451571b79d085e70be3eac6ef1a9e817e9` |
| `agent-bridge-qwenwork` | `1.0.46` | `fcf5856c579928d92dc299754abe044a4c9f2823db348aa44f0cb36a43a355be` |

## `ab1c4673` 导航通过与提交校验失败

本轮 TC-02 的唯一请求 `call-82747a6b-b6a7-4990-9b28-ff6579cf42d8` 已完成千问新建、导航及两次同一范围 `native-bind`，目标为 chat `mxdo4dtieyuue9fw` / subChat `mxdo4dti0ag97y20`。handler 约 44 秒后返回 `QWEN_SUBMIT_FAILED`：发送按钮未就绪或输入校验失败、未发送消息；两个原号查询均为业务失败。后续 TC-03、AC-14、external-chain 和恢复查询停止，没有重派。

只读任务、DOM 与历史核对确认新会话、scope、当前窗口和按钮有效、无生成，原生历史 user/assistant 均为零。失败后测试输入仍在编辑器：实际 `params.task` 1062 字、`innerText` 1066 字、`textContent` 1024 字；换行分别为 35、42、0，去除全部空白仍不相等。请求入口至客户端直接传递原 task，比较基准正确；不能用换行规范化或放宽文本校验掩盖。提交前原 editor 凭据没有落盘，事后快照不能证明当时其他 guard 全部成立，也不能把输入回执当作发送成功。继续调查实际原生编辑器和序列化入口。

候选 PID `19692` 已退出，空索引 revision 为 17/16；正式三 PID 和健康正常，main 本轮 55 字草稿的逐字、编辑器和 URL 比较通过并清除比较槽。`window-2` 及本轮测试输入保留，未点击发送。原始事件、失败报告和只读诊断保存在 `/tmp/aun-collaboration-sdk-ab1c4673-20261208/evidence/tc02-tc03-external-20261208-01/`；正文比对只输出长度、相等布尔和空白类别，没有额外导出 DOM 全文或草稿哈希。

进一步只读核对找到了实际富文本编辑器的唯一关联 controller：官方 `getValue()` 返回 1062 字，与原任务逐字一致，CR 为 0、LF 为 35。DOM 中缺少的 `5.` 是富文本列表结构，不能把 `innerText` 的展示差异当作提交文本丢失。实际安装源码确认发送捕获也读取同一 `editorRef.getValue()`，提交前再次核对该值；根因是桥的发送前内容校验读取了 DOM 展示文本。`qwen-editor-structure.json` 保存这次正式比对，原失败状态不变。

完整取证后，仅在该测试 chat/sub、原 editor/URL/scope、零原生消息、无生成且官方值仍逐字等于本轮原任务时，用已核实的 controller `clear()` 清理本次桥接测试稿。清理前后均零消息，官方值和 DOM 均为空，原任务、编辑器和窗口一致；没有点击发送或操作 main。证据 `qwen-clear-test-input.json` 保存在同一目录，独立测试窗口继续保留供修复复验。

## 官方输入序列化修复与固定候选 `096fa2e1`

`1e227fa750fa7de9661d3382b0373a0218074cbd` 将协作任务的输入检查改为原生发送入口使用的 `editorRef.getValue()`，仍逐字比较原任务，不规范化空白。只在唯一可见编辑器上读取关联的原生 controller；转发 ref 与 composer 的 `editorRef` 必须唯一且为同一对象，读取后再次核验任务和关联。输入回执丢失时只重新连接并核对已有值，不重放输入；提交前仍核验原连接、任务和取消状态。普通无协作链任务继续原路径。

独立需求审查在该候选复现另一项 P1：提交失败后的旧恢复逻辑按 DOM 比对清理草稿，可能清掉原生值已经变化、但 DOM 展示仍相同的输入。该候选未部署。`096fa2e1498d6af078ce97ff5b7c4b580bc2e871` 仅让协作失败保留原生草稿，普通任务的恢复逻辑不变。回归先红后绿；同一独立复现改为插入一次、点击零次、清理零次，原生变化后的值完整保留。复现证据位于 `/tmp/qwen-input-spec-096fa2e1-unoll1gn/`，仓库不保存实际草稿正文。

最终关联专项 271/271 通过。固定提交的独立需求复审 111/111、质量复审 91/91，均无跳过、未发现确定缺陷；前述 P1 已关闭。质量审查同时核对实际安装客户端的原生发送捕获，确认使用同一 `editorRef.getValue()`。这些检查不替代本候选的真机结果。

| 候选本地检查 | 实际结果 |
| --- | --- |
| 完整测试，含 `build:packages` | 3085 项，3054 通过、0 失败、31 项既有跳过；退出码 0 |
| 实际命令及日志 | `TMPDIR=/tmp/agent-aid-collaboration-session-tmp npm test -- --test-timeout=60000`；`/tmp/agent-aid-collaboration-096fa2e1-gate.log` |
| 四包实际打包、隔离安装及加载 | 通过；`/tmp/desktop-collaboration-096fa2e1-pack-check.log` |
| 构建及差异 | 来源固定 `096fa2e1`、`dirty=false`；`git diff --check` 通过 |
| 包清单 | `/tmp/desktop-collaboration-pack-rymB1L/report.json` |

以下候选以完整源码和包哈希区分，未发布 npm。后续仅修改文档的提交不改变本次待测产物。

| 包 | 候选版本 | SHA-256 |
| --- | --- | --- |
| `agent-bridge-aun` | `1.0.106` | `c59dda06c7e731b26746a7785da0aae7f742f3cc96ecf1a453709a4c496e6adf` |
| `agent-bridge-auncore` | `1.0.87` | `348b4a69a5cbeb2d4da7a1ad9e4e3c2a67885f58264006df89669ae8a0d5fa81` |
| `agent-bridge-workbuddy` | `1.1.50` | `5dfe5a4faef8c7ceb629f1628e242d451571b79d085e70be3eac6ef1a9e817e9` |
| `agent-bridge-qwenwork` | `1.0.46` | `3da64121b1e486da37add42b0856e288d3aa40a6057cf5f2cc3aafb4d5773404` |

## `096fa2e1` TC-02 真实反向协作与内容复核

`tc02-tc03-external-20261208-01` 于北京时间 2026-12-08 04:16:24–04:20:42 运行固定候选。四包上传完整性、独立安装与加载、源码 `096fa2e1/dirty=false` 及 SDK `0.5.47` 核对通过。WorkBuddy 原生会话 `d4e2753e-2426-448e-bfa2-879a799f571e` 发起唯一原号 `call-e54745de-e74b-4a6c-8dd2-af2ba3e43627`，调用者为 WorkBuddy AID、目标为千问 AID；实际加密 AUN 出站、精确 Owner 审批和千问 handler 均一次。千问完成任务，三次原号 `result` 中两次成功且完整结果一致，查询未重跑业务。

千问真实生成回执“复核回执-甲评审-行动清单096f”，入口与审阅子任务中均未预置；返回 `FOLLOWUP-OWNER`、`BLOCK-ESCALATION` 两条具体建议。WorkBuddy 原会话保留真实 `problem/suggestion`，逐条说明采纳原因，两条建议原句均完整进入修订正文，初稿中不存在这些建议。

原报告保留 `ok:false` 和“完整初稿未实际交给对端”断言失败，后续 TC-03、AC-14、external-chain 和额外恢复查询因此停止。只读内容比较确认：对端收到的完整初稿 597 字，最终复述 594 字，唯一差异是首标题 `【初稿：会议纪要转行动清单方案】` 改为 `【会议纪要转行动清单方案】`；首行后的全部正文、数值、7 个转换步骤及 11 个模板列逐字保留。仅在内存副本恢复该首标题标签后，原 `verifyDiscussion` 全部断言通过；没有修改原事件、最终正文或失败报告，也未重新派发。受限离线复核 8/8，删除正文、删除或改变数值、删除步骤、步骤调序、删除模板列六个反例均仍失败。

据真实调用、原会话采纳及上述内容复核，TC-02 业务协作通过；不能据此把原脚本整轮记为通过。证据位于 `/tmp/aun-collaboration-sdk-096fa2e1-20261208/evidence/tc02-tc03-external-20261208-01/`，包含原报告、事件、`offline-title-analysis.json` 与 `offline-title-reverification.json`；脚本为仓库外 `offline-title-audit.cjs`。

候选 PID `20432` 已退出，两 Provider 公共索引为空，revision 为 19/18；正式三 PID 和 `health=ok/plugins=17` 正常。main 本轮 55 字草稿的逐字、编辑器及 URL 比较通过并清除临时槽；`window-2` 保留供剩余验收，不操作 main。后续仅准备独立 TC-03 与 external-chain 新任务，不重跑本项或重发原号。

## `096fa2e1` TC-03 管理员兼容与协作结果

独立 `tc03-external-20261208-02` 于北京时间 2026-12-08 04:24:24–04:27:21 使用同一候选运行，没有重跑 TC-02。真实 human Owner 经加密 AUN 发送 `/abhelp`、`/ablist --json` 和普通 `/abcall workbuddy`，均在各自原请求正确回投；普通文本任务的原生协作业务 `call` 为零。原事件 `manager-legacy-proof` 保存三个管理请求号，AC-14 原管理员路径通过。

随后由管理员 `/abcall` 派发协作，WorkBuddy 原生会话为 `7b9a8a49-e2bd-48e1-b6bd-fdc09dd50f69`，其自身 AID 调用千问的原号为 `call-6cd3bc12-a019-4d74-8a67-fed213a8d9c8`。六类工具全部在该原会话执行，业务调用、真实出站、千问 handler 及 Owner 精确审批均一次；两次成功原号查询结果完全相同。最终完整初稿逐字存在于实际审阅任务，千问两条真实建议的 `problem/suggestion` 被完整保留，两条建议原句进入修订正文，原初稿不存在这些意见。

原报告仍为 `ok:false`：千问生成的回执“秋灯校卷毕”仅 5 字，没有遵守用例提示的 6 至 40 字；回复另含允许解析的额外 `reviewNote` 字段。WorkBuddy 在待决定事项中主动说明偏差并保留真实回复，没有重派。只读离线诊断仅在 VM 内将回执最小长度改为 1，其余原 `verifyDiscussion` 断言全通过；这证明调用与采纳成立，不消除实际输出偏差，不能记为原脚本整轮通过。TC-03 记录为旧路径通过、协作核心链成立、回执长度未满足测试约定，不重跑业务以追求格式通过。

原报告、事件与 `offline-receipt-analysis.json` 位于 `/tmp/aun-collaboration-sdk-096fa2e1-20261208/evidence/tc03-external-20261208-02/`。外部链因首败停止尚未执行。候选 PID `16420` 已退出，两 Provider 索引为空，revision 为 21/20；正式三 PID、`health=ok/plugins=17` 及 main 本轮 55 字草稿比较正常，临时槽已清除，独立测试窗保留。

## `096fa2e1` 外部入口与逐级协作通过

独立 `external-20261208-03` 于北京时间 2026-12-08 04:30:45–04:33:32 使用同一候选运行，退出码 0、原始 `report.ok=true`。真实 human Owner SDK 是外部入口，向 WorkBuddy 提交根请求；后续由 WorkBuddy 原生模型使用自己的六工具调用千问，不由 SDK 代发桌面下一跳。

| 环节 | 真实证据 |
| --- | --- |
| 根请求 Owner → WorkBuddy | `call-8268a33a-ae04-4113-a3a1-48b7a77fc861`；认证来源 `bridge-owner-bfdc66de.agentid.cn`，Provider `bridge-home-bfdc66de.agentid.cn` |
| 下一跳 WorkBuddy → 千问 | `call-99749af7-27c7-462a-90ea-94376ed66383`；认证来源为 WorkBuddy AID，Provider `bridge-http-bfdc66de.agentid.cn` |
| 原生会话 | WorkBuddy `decf7c39-a0ca-4da0-aadb-8b865be848e8`；千问 `mxdq7x21bc50opiv` |
| 调用链 | 两跳 `rootRequestId` 相同；下一跳 `parentRequestId` 为根请求；祖先从 Owner 扩展为 Owner、WorkBuddy，`deadlineAt` 相同且 `maxDepth=3` |
| 认证与执行 | 两跳均加密并具真实发送设备证据；Owner 精确审批两次，WorkBuddy 与千问 handler 各一次 |
| 返回与采纳 | 真实结果按千问 → WorkBuddy → Owner 顺序返回；回执“青柚过秤记录已存”未预置，两条真实建议原句进入修订正文 |
| 原号查询 | 外部入口两次查询根请求结果一致；WorkBuddy 对下一跳原号重复查询亦一致，查询不增加业务发送或 handler 次数 |

此轮完整原断言通过，没有修改事件、原回复或业务断言，没有依赖离线格式补偿。证据为 `/tmp/aun-collaboration-sdk-096fa2e1-20261208/evidence/external-20261208-03/report.json` 和 `events.jsonl`。这是外部 Owner 加两个桌面 Agent 的真实逐级链，覆盖 TC-04/AC-16 的实际中间 Agent 场景及 TC-10 合法下一跳；不将它描述为三个不同桌面客户端的真机测试。三个宿主的链及拒绝边界另由本地受控集成覆盖。

本轮候选 PID `10520` 已退出，两 Provider 公共索引为空，revision 为 23/22；正式三 PID 及 `health=ok/plugins=17` 正常。main 本轮 55 字草稿的逐字、编辑器和 URL 比较通过，临时槽已清除。独立测试窗暂留供最终原会话恢复检查。

## WorkBuddy 原生会话重载与原号恢复

`wb-recovery-20261208-04` 于北京时间 2026-12-08 04:37:33–04:39:02 完成，退出码 0、原始 `report.ok=true`。新候选进程只重新加载 TC-02 的原 manager/AUN/WorkBuddy 状态，未启动千问。原逻辑会话 `715ba4c4-9f5f-4623-8fe4-3fb8f531836f`、原生会话 `d4e2753e-2426-448e-bfa2-879a799f571e` 和原请求 `call-e54745de-e74b-4a6c-8dd2-af2ba3e43627` 保持不变。

输入前精确激活原会话并核对空草稿、无生成或待确认、同一 `sourceInstanceId`。原生模型执行 `self` 重新取得自身 AID，再执行两次原号 `result`，均为 `business_ok=true/result_validated=true`，完整结果与重载前逐字一致。原 `scopeId`、`bindingVersion` 及完整调用账本不变；测试边界拒绝新会话、业务 `call`、发布和审批，没有重新执行千问 handler。

原报告及事件保存在 `/tmp/aun-collaboration-sdk-096fa2e1-20261208/evidence/wb-recovery-20261208-04/`。前后两个 Provider 索引均为空、revision 仍为 23/22，正式三 PID 及 `health=ok/plugins=17` 正常。结合前述千问 TC-05 原号文件恢复，已覆盖双端新建会话、重载后原生身份复核及原请求查询；仍不把它扩展为身份改绑和全部隔离排列的真机通过。

## 最终清理及未确认项

恢复候选 PID `34228` 已退出，最后独立检查的 WorkBuddy/千问公共索引均为 `paths=[]`、revision 为 23/22；正式 daemon、WorkBuddy、千问三 PID 仍为 `24180/32932/34012`，健康正常、17 插件。候选只在隔离目录执行，没有覆盖正式后台。

收尾时仅向精确 `window-2` target 调用一次原生 `windowClose()`，10 秒后 target 仍存在，关闭未确认；停止继续尝试，测试窗保留。关闭脚本的 `finally` 清除了本轮草稿比较槽，但最终 `sameText` 比较未完成，不能声称最后清理轮次草稿逐字核验通过；前述业务轮次各自的页面内比较证据仍有效。后续只读探测停止，未重复关闭或操作主窗。现有状态汇总为仓库外 `/tmp/desktop-collaboration-096fa2e1-final-status-from-root.json`，未知项按未知记录。

本轮不发布 npm、不升级正式后台或其他主机。测试窗口关闭和最后草稿逐字比较的未确认项保留在交付限制中，不将它们抹除为清理全部通过。

## 业务验收状态

| 场景 | 当前状态 |
| --- | --- |
| TC-01 千问原生工具经 AUN 调用 WorkBuddy并续接 | 真实链路及原会话采纳通过；原脚本格式误判与离线复核如上 |
| TC-02 WorkBuddy 反向调用千问 | `096fa2e1` 真实调用、原号查询及原会话两条建议采纳通过；原脚本标题标签误判和离线复核如上 |
| TC-03 管理员旧路径兼容 | AC-14 真机通过；管理员派发后实际协作与采纳成立，5 字回执未满足测试约定，原报告保留失败 |
| TC-04 真实 A→B→C→B→A | 外部 Owner → WorkBuddy → 千问 → WorkBuddy → Owner 整轮原脚本通过；不是三个桌面客户端的真机组合 |
| TC-05 附件生成、取得及原会话交付 | 真实生成、完整取得、同原号恢复、原消息卡片及正常打开通过；原脚本格式误判与离线复核如上 |
| TC-06 身份与恢复 | 双端新建及原会话重载核验、原号查询通过；改绑和多 AID 排列由本地回归覆盖 |
| TC-07 能力与设备 | 正常真实发现、设备与契约通过；未发布、过期及歧义排列由本地回归覆盖 |
| TC-08 Owner 与授权范围 | 真实精确审批通过；拒绝、撤销及范围排列由本地回归覆盖 |
| TC-09 超时、查询与隔离 | 原号查询不重跑、双端原会话恢复通过；其他超时和隔离排列由本地回归覆盖 |
| TC-10 调用链边界 | 本地循环、深度、时限拒绝及桌面忙碌回归通过；真实合法两跳共享总预算通过 |

当前未将本功能分支部署到正式后台，未发布 npm，也未升级其他主机。部署必须在源码已提交且本地必要验证通过后执行；不能用旧正式后台的健康状态代替新产物验收。
