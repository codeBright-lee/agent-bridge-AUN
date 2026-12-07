# 桌面 Agent AUN 协作 .246 验收记录

状态：**千问 → WorkBuddy 的真实文字协作及原会话修订已验证；反向、多级和文件协作尚待验收。** 本记录不把注册成功或固定 `self` 探针当成业务协作通过。[实施计划](../superpowers/plans/2026-12-07-desktop-agent-aid-collaboration.md)及[测试场景](../superpowers/specs/2026-12-07-desktop-agent-aid-collaboration-design.md)为验收依据。后续跨日记录保留实际北京时间，不按文件名推断日期。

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

## 业务验收待办

| 场景 | 当前状态 |
| --- | --- |
| TC-01 千问原生工具经 AUN 调用 WorkBuddy并续接 | 真实链路及原会话采纳通过；原脚本格式误判与离线复核如上 |
| TC-02 WorkBuddy 反向调用千问 | 首轮原生发现成功但模型未派发业务；失败记录与原因核查如上 |
| TC-03 管理员旧路径兼容 | 本地回归进行中；真机待运行 |
| TC-04 真实 A→B→C→B→A | 受控宿主集成通过；真实 SDK/桌面待运行 |
| TC-05 附件生成、取得及原会话交付 | 原文档已生成且完整下载；千问环境判断失败，`8892718a` 修复后待同原号恢复验收 |
| TC-06 至 TC-10 身份恢复、设备、授权、未知状态和链边界 | 有专项回归；对应真机状态另记 |

当前未将本功能分支部署到正式后台，未发布 npm，也未升级其他主机。部署必须在源码已提交且本地必要验证通过后执行；不能用旧正式后台的健康状态代替新产物验收。
