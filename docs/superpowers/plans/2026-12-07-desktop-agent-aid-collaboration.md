# 桌面 Agent 经 AUN 协作实施计划

> 执行要求：使用 `subagent-driven-development` 按任务实现；实现后先做需求符合性审查，再做代码质量审查。独立调查可并行，共享工作区的代码任务顺序执行。任务一后先完成任务三的协议与宿主上下文传递，再做任务二服务，避免先实现一个无法携带完整调用链的服务入口；桌面原生接入仍在任务四。

**目标：**让千问、WorkBuddy 的真实桌面会话知道自身 AID，经 AUN 发现并调用对方，结果回到原会话；保留管理员全部原行为，支持有界的逐级协作。

**架构：**新增可信会话绑定和受限协作端口，复用 `AunRemoteAbilityService`、消息账本、契约/设备校验及 Owner 审批。以可选、带版本的 Ability 负载扩展传递调用链，旧请求不生成新字段、不改变指纹。桌面通过原生 MCP 或可执行 Skill 使用同一工具语义；后台固定身份，模型不能指定自身身份、原生会话或链上下文。

**技术栈：**现有 TypeScript、Node.js、fastaun、JSON Schema、CDP 与客户端原生 MCP；不增加模型服务或通用调度平台。

**需求依据：**[已确认的需求与用例](../specs/2026-12-07-desktop-agent-aid-collaboration-design.md)。

## 工作区与现状

- 隔离工作区：`.worktrees/desktop-aid-collaboration`，分支 `feat/desktop-aid-collaboration`，基点 `3acf7095`。主工作区有其他并行改动，本轮不混入。
- AUN 已有固定身份实例、精确契约、设备证据、持久结果及逐次授权。SDK 订阅立即返回，认证回包先落账，不能改回等待业务结束。
- `aunPeerMessaging` 在宿主和 AUN 两端只允许个人助理；保持原限制，新增独立协作入口。
- WorkBuddy 已有标准 Skill 执行脚本的真机历史。千问 `.246` 的公开客户端模块支持自定义 MCP 和技能安装；运行态只读验证已确认先取得 `auth.getLocalIdentityStatus` 的 scope 并在查询时传入 `expectedScope`，可读取真实历史工具 part。普通自定义 MCP 的 HTTP 请求编号与 in-flight 原生工具 part 仍须用一次真实调用验证。
- 旧通用 CLI 的管理身份、模型传入的 `sessionId`、技能文件中的 `selfAid` 均不能证明原生会话归属。
- 未修改源码时首次完整测试因缺少 `TMPDIR` 失败；已设置隔离临时目录重跑，最终以实际日志为准，不更改业务代码掩盖环境错误。

## 实施边界与接口

仅新增六类动作：`self`、`catalog`、`discover`、`devices`、`call`、`result`。若契约详情需独立读取，`discover` 的适配层内部复用 `info`，不开放任意 CLI 参数。调用输入包含目标 AID、精确能力、参数、发现编号和明确设备，不包含 `selfAid`、`sessionId`、任意文件路径、管理命令或链字段。

```ts
interface CollaborationChain {
  version: 1;
  rootRequestId: string;
  parentRequestId: string;
  ancestors: string[];
  deadlineAt: number;
  maxDepth: number;
}
interface NativeSessionEvidence {
  pluginId: "workbuddy" | "qwenwork";
  nativeSessionId: string;
  toolCallId: string;
}
```

链字段放在加密 Ability payload 的 `agent_bridge_collaboration`，不塞进业务 `params` 或 SDK RPC 参数。校验认证调用者等于祖先末项、当前 Provider 不在祖先中、有限深度与剩余总时限；新一跳由可信端口派生。首批上限为三次业务调用深度、总时限十分钟；各跳只消耗剩余预算。对端设备必须在在线发现中宣告支持本扩展，否则协作工具明确不支持，不让旧 Provider 静默丢链。

原生会话证据由客户端调用宿主或可验证的 CDP 适配取得；模型自报字段不能构造它。后台关联插件实例、原生会话、当前 AID 与绑定代次，解绑、改绑、重载时撤销。一个插件多个 AID 且不能唯一关联时拒绝；同 AID 不同会话各有独立请求和发现范围。

## 任务一：调用链与可信会话范围

**文件：**新增 `src-ts/plugins/aun/collaboration-context.ts`、`tests-ts/aun-collaboration-context.test.ts`。

- [x] 先写失败测试：正常 A→B→C、独立反向任务、身份歧义、旧绑定失效、过期、重复祖先、自调、深度超限、同 AID 会话不可互查。
- [x] 实现链解析、派生及期限信号；只接受有限普通对象，认证 caller 必须为祖先末项，查询不得派生新业务链。
- [x] 实现后台签发的会话句柄与绑定快照校验；不导出接受模型参数即可获得权限的接口。
- [x] 编译后运行 `node --test dist/tests-ts/aun-collaboration-context.test.js`，记录先失败再通过；`git diff --check` 后提交。

完成记录：`dc8a8342`，8 项红测因模块缺失失败，最小实现后 8/8 通过，编译与差异检查通过；独立需求审查、质量审查均未发现待修问题。原生证据核验、实际业务隔离与恢复仍由后续接线验收。

## 任务二：受限 AUN 协作服务与目录

**文件：**新增 `src-ts/plugins/aun/collaboration-service.ts`、`tests-ts/aun-collaboration-service.test.ts`；按需要最小修改 `remote-ability-cli.ts`。

- [x] 测试固定自身 AID、不开放管理参数、固定目录文本、认证关联、错误帮助不透传、目标歧义、会话请求归属及发送未知后不重发。
- [x] `catalog` 同时设置本地请求 ID 与 payload 的 `request_id`，使用独立话题；只接纳固定管理员认证回包并核对关联。文本账本保持旧 `pending` 语义，目录服务按实际有效 JSON 判定完成。
- [x] 仅返回需求白名单字段及观察时间，不把 `/abhelp`、管理命令或历史交给模型；管理员原响应不改。
- [x] 按可信会话摘要隔离远端调用服务的数据目录，复用发现、设备、参数和结果校验。返回原 requestId；查询不调用业务 handler。
- [x] 通过测试、需求审查及质量审查后提交。

实现提交：`3ea949a3`。需求审查发现“发送后绑定失效丢失原请求状态”的 P1，已在 `80b70c92` 修复，`26a8994a` 补充永久改绑隔离回归；需求与质量复审均通过。外层宿主及 AUN 遮罩由 `48fae73f` 修复。`69fada57` 将可信协作首次等待缩短到最多五秒，pending 直接返回原号，普通 CLI 保持原行为；该增量需求与质量审查通过，相关专项 42/42。此五秒约束是消息端口等待预算，不代表底层传输耗时的硬上限。

## 任务三：AUN 协议、账本与宿主接线

**文件：**修改 `src-ts/plugins/aun/{index,ability-operations,ability-operation-store,remote-ability-cli,native-topics}.ts`、`src-ts/{plugin,plugin-manager,agent}.ts`、`src-ts/plugins/{agent-task-ability,agent-task-abilities}.ts`；新增/扩展对应 AUN 回归。

- [x] 测试旧无扩展记录读取和指纹不变、新链入站解析、持久审批/重放不丢链、实际截止时取消、共享桌面资源忙碌拒绝。
- [x] 在线发现可选宣告协作版本并保留认证设备证据。远端服务由可信选项装入扩展，不接受模型覆盖。
- [x] 操作账本仅在扩展存在时纳入指纹，审批后传入宿主；`native-topics` 的快照及实际调用必须都转发，不能只改类型。
- [x] 在经校验的桌面原生会话执行点关联 Provider AID，入站 Peer AID 不能作为自身身份；普通管理员调用保持原分支。
- [x] 为整链 deadline 创建实际 AbortSignal；拒绝等待链占用同一插件桌面资源的下一跳，保持 SDK 回包处理畅通。
- [x] 回归 AUN peer/remote/operation/confirmation/native-topics 与 plugin-manager/manager 专项，审查后提交。

实现提交：`19f71572`（协议与可信执行上下文）、`85a3168c`（桌面宿主端口）、`74e64802`（共享桌面忙碌拒绝）。协议需求审查通过；质量审查的 deadline 计时器问题已由 `23b69eab` 修复并复审关闭，正常结束和失败后实际 timer、上游监听均释放，取消仍到达 handler。该轮六专项 217/217 通过；完整构建及原生真机验收另记。

## 任务四：原生 MCP/Skill 接入

**文件：**新增 `src-ts/plugins/aun/collaboration-mcp.ts` 与测试；按实际入口修改 `src-ts/plugins/workbuddy/{index,cdp-client}.ts`、`src-ts/plugins/qwenwork/{index,cdp-client}.ts`；若需要 CLI 入口，修改 `src-ts/cli.ts`；新技能材料由协作模块生成。

- [x] MCP 仅声明六类受限工具；正文返回工具结果，不向当前任意活动窗口追加消息。测试输入校验、只读身份、未知工具、并发/取消和作用域。
- [x] WorkBuddy 使用真实桌面每会话工具：在原生 `beforeSend` 取得会话、实例及本地传输证据，注册六工具并精确完成原调用；不依赖独立 CodeBuddy CLI 或模型自报环境变量。原生 `self` 已实测。
- [x] 千问使用原生 HTTP MCP，以实时 scope、原生 session/turn/assistant/tool 和完整输入核验唯一调用；HTTP 请求编号不作为会话证明。证据不唯一时拒绝，原生 `self` 及 TC-01 已实测。
- [x] 自动接入只修改本工具/MCP 专属配置，保留原用户配置并读回；关联失效后停止发送。凭据仅留本机运行入口，不写入 skill、文档或工具结果。配置清理及只读身份已有专项和原生运行证据。
- [ ] 在新建、恢复、重新打开会话中验证身份与工具；客户端身份核验不通过的状态记录为阻塞，不能声称双向成功。
- [x] 通过本地测试和两阶段审查后提交。

共用六工具定义：`3ef2a6a0`。WorkBuddy 原生接入：`3289bc9f`；附件交付：`a42cd0a0`，实际写入原生工作区、核对字节及 SHA-256、登记并回读原会话产物。宿主取消竞速丢失原请求号已由 `710e07b4` 修复：协作专用路径等待实际 AUN 收尾，期间保留任务及桌面占用；需求复审 50/50 通过，质量审查及同步异常清理检查通过。普通任务取消行为不变。底层不响应取消时，占用会持续到实际结束。WorkBuddy 5.12.3 没有已发现的用户取消通知或待完成项查询接口，已如实记录原生超窗限制。

千问接入：`e0f05791`，按实时 scope、原生会话、turn、assistant message、toolCallId 及完整 lazy 输入核验，不采用 HTTP 编号作为身份。`76aa1d31` 修复首轮待绑定状态隔离，明确未发送时只释放本次 reservation，未知提交保留原 execution 约束，既有已核验会话仍可继续；增量需求与质量复核通过，千问专项 220/220。附件由 `89802b46` 接入原 MCP 的 `artifactPublication`，以原消息回读确认发布；`9152c126` 下需求复审 21/21、质量审查 47/47 通过。此前 `.246` 的独立 `self` 探针不等于当前实现或完整 AUN 业务验收。

真机 TC-05 暴露千问 2.4.3 原任务为受管本机 `host/qxc`，原实现只接受 `local`，业务成功且文件下载后仍无法准备发布。`8892718a` 增加精确的 `qxc` 分支：使用原生 `files.getArtifactNavigation` 核对文件路径、规范路径和原任务根目录，保留长度、完整字节 SHA-256、上下文及最终身份复核；`local` 不变，未知环境继续拒绝。回归先红后绿，千问等专项 250/250；独立质量审查隔离运行 32/32，无确定缺陷。随后真机在重载后的原千问会话，仅用 `self` 和两次原号 `result` 完成旧附件的唯一卡片发布与正常打开，全量字节一致，未重新执行业务。原脚本把 Markdown 排版判为正文缺失的报告保留，受限离线复核 33/33 后确认内容完整；TC-05 文件交付通过，详见验收记录。

最终整合审查的三项 P1 已关闭：`a8988ce7` 补齐 WorkBuddy 最终交付复核，`0b949d69` 恢复千问旧无链 DSH 中继兼容，`65d86df5` 补齐千问各交付分支的身份及存活复核。共用失效结果遮罩位于现有打包模块（`f4e0990b`），继续复用原请求号及禁止重发语义。固定 `65d86df5` 聚焦复审 59/59 通过，前次三个复现均已关闭；本地完整验证也已重跑。真实原生会话及业务验收的条目仍待实测。

WorkBuddy 反向真机调用暴露旧底层工具注册旁路了原生 runtime 的工具表，形成成功结果与 `CLIENT_TOOL_NOT_FOUND` 的两个完成路径。`0370af70` 改用缓存会话的官方 `registerClientTools/execute`；独立需求复审又发现注销不存在绑定会经原生代理抛异常，阻断重连和未配置时的普通聊天。`806fee12` 删除历史 provider 盲注销，仅清理本实例已成功登记的绑定；真实注册错误保留，注销失败报告并保留登记以供重试。五个严格原生语义回归先红后绿，相关专项 69/69；复用提取原生 runtime 和代理的独立复现转绿，需求复审通过，质量审查隔离专项 66/66 通过、未发现确定缺陷。固定候选仍须通过下述真机验收。

`61655271` 修复千问协作创建后的当前窗口导航：仅在已核验构建 `2.4.3-26120204` 上，从当前窗口已加载的准确模块调用官方 `navigateToChat`，不再依赖新任务是否已进入侧栏缓存。导入后重新核验原 scope、连接和信号，再检查原任务、空草稿及空闲状态；等待目标 chat/subChat 呈现并实际读回后才绑定。取消或任务变化保留已创建 ID，不重建、不发送消息，普通 `activateSession` 保持原行为。回归先红后绿，关联专项 258/258；固定提交的独立需求审查 98/98、质量审查 78/78，均未发现确定缺陷。原生函数时序复核覆盖成功、取消和第三任务切换；真实反向业务仍单独验收。

`ab1c4673` 修正模块定位：真实窗口的 `performance` 精确资源记录为零，DOM、静态导入链和只读 import 则确认官方模块存在且导出正确。现在限定 `file:`、无主机名及精确安装目录，从已核验静态链解析模块；原身份、任务、取消和目标读回保护不变。两项新增边界先红后绿，关联专项 259/259；固定提交独立需求审查 99/99、质量审查 79/79，未发现确定缺陷。

真机导航通过后暴露富文本 DOM 展示与原生输入序列化不同，`1e227fa7` 改用唯一关联 controller 的官方 `getValue()`，仍严格比较原任务。独立需求审查随后复现失败恢复会误清已变化原生草稿的 P1；该候选未部署。`096fa2e1` 最小修正为协作失败保留草稿，普通任务恢复不变。关联专项 271/271，固定提交需求复审 111/111、质量复审 91/91，无跳过、未发现确定缺陷，原 P1 复现已关闭。真实反向、多级及管理员业务继续单独验收。

## 任务五：构建、回归与使用文档

**文件：**按实际模块依赖修改 `scripts/build-packages.mjs`；更新两份需求/审阅文档的状态及版本指纹，新增 `docs/desktop-agent-collaboration.md`；新增包加载与协作集成测试。

- [x] 独立加载构建后的 AUN/WorkBuddy/千问包，确认编译入口和共享模块齐全；没有运行时引用的模块不复制。
- [x] 普通受控集成用例覆盖六动作、A→B→C、会话隔离、绑定失效、审批、超时原请求查询、附件归属；不构造攻击性载荷。
- [x] 执行 `TMPDIR=/tmp/agent-aid-collaboration-session-tmp npm test`、`npm run build:packages`、`git diff --check`。任何必要失败均先诊断，未通过不部署。
- [x] 文档给出真实安装、身份关联、工具调用与故障处理入口；未通过项按证据列明，不把文字输出等同文件交付。审查后提交。

构建依赖：`cf5d84d9`、`b1460ee9`，仅复制原生客户端实际导入的共用工具定义，包专项 11/11。受控集成：`c9c14930`，使用三个真实宿主/AUN 服务，SDK 消息、存储及桌面 handler 为外部边界替身；验证 A→B→C→B→A、逐次审批、父链、结果查询不重跑和会话隔离。该证据不替代真实 SDK 或桌面模型验收。

历史候选 `9152c126` 完整测试 3031 项，3000 通过、0 失败、31 项既有跳过；构建、四包实际打包、隔离安装及加载通过。修复候选 `65d86df5` 已重跑：3048 项，3017 通过、0 失败、31 项既有跳过，构建及四包实际安装加载通过。真实 SDK 预检、候选完整性与各轮源码范围见[验收记录](../../verification/2026-12-07-desktop-agent-collaboration-246.md)。

千问 `qxc` 修复候选 `8892718a` 已重跑完整 `npm test`：3052 项，3021 通过、0 失败、31 项既有跳过；构建、四包实际打包及隔离安装加载均通过，`git diff --check` 通过。日志为 `/tmp/agent-aid-collaboration-8892718a-gate.log`、`/tmp/desktop-collaboration-8892718a-pack-check.log`，候选包位于 `/tmp/desktop-collaboration-pack-QrcN0Z`。未发布 npm。

最终 WorkBuddy 修复候选 `806fee1286adb28b5e22fa5bec190cd6cb73d98b` 已重跑完整 `npm test`：3064 项，3033 通过、0 失败、31 项既有跳过，包含 `npm run build:packages`。四包实际打包、隔离安装及加载、`git diff --check` 均通过；构建来源为固定提交、`dirty=false`。日志 `/tmp/agent-aid-collaboration-806fee12-gate.log`、`/tmp/desktop-collaboration-806fee12-pack-check.log`，包与哈希报告 `/tmp/desktop-collaboration-pack-9b0O4v/report.json`。`0370af70` 虽通过其当时完整测试，但因后续审查发现 P1，未部署；不能把它的测试结果作为最终验收。

千问导航修复候选 `61655271bc1ead6d2582804282255ab9494a8d43` 的完整复跑通过：3072 项，3041 通过、0 失败、31 项既有跳过，包含构建。实际命令为 `TMPDIR=/tmp/agent-aid-collaboration-session-tmp npm test -- --test-timeout=60000`，日志 `/tmp/agent-aid-collaboration-61655271-gate-02.log`。首次全量出现既有终端夹具次序断言失败，另一个既有隧道测试长时间未结束后由主控终止；该失败日志保留，两个专项分别复跑通过，未修改无关测试。四包实际打包、隔离安装加载和差异检查通过，构建来源固定且 `dirty=false`；报告 `/tmp/desktop-collaboration-pack-MGKJwx/report.json`。

模块定位修复候选 `ab1c4673c9a81cc81328706ee90f67cebdf01050` 完整测试 3073 项，3042 通过、0 失败、31 项既有跳过；使用同一带单项时限的命令，日志 `/tmp/agent-aid-collaboration-ab1c4673-gate.log`。构建、四包实际打包、隔离安装加载和差异检查通过，来源固定且 `dirty=false`；报告 `/tmp/desktop-collaboration-pack-MXQXVc/report.json`。真机业务结果另记。

官方输入与草稿保护候选 `096fa2e1498d6af078ce97ff5b7c4b580bc2e871` 完整测试 3085 项，3054 通过、0 失败、31 项既有跳过，包含构建；日志 `/tmp/agent-aid-collaboration-096fa2e1-gate.log`。四包实际打包、隔离安装加载和差异检查通过，固定构建且 `dirty=false`；报告 `/tmp/desktop-collaboration-pack-rymB1L/report.json`。后续文档提交不改变该待测产物，未发布 npm。

## 任务六：`.246` 真机闭环

**文件：**新增 `docs/verification/2026-12-07-desktop-agent-collaboration-246.md` 及必要脱敏证据。

- [x] 显式指定 `AGENTS.md` 的 restore 密钥，先 `hostname` 只读探测。记录实际运行版本、配置状态、已有会话与恢复路径；不读取私钥内容，不覆盖其他任务。
- [x] 本地检查通过并提交后，将该提交的测试产物按现有部署方式交付 `.246`；先核对完整性，保留回滚产物。`65d86df5` 使用独立候选目录，四包哈希、真实 SDK 及双端原生身份通过，不覆盖正式后台。
- [ ] 从真实桌面原生会话执行 TC-01、TC-02，再执行管理员兼容和至少一个真实中间 Agent 场景；不能 SSH 代发业务冒充原生工具。
- [ ] 执行 TC-05 文件交付及 TC-06 至 TC-10 的受控检查；没有前置条件时记录阻塞，不伪造结果，不重复未知业务。
- [ ] 保存每跳认证 AID、原生会话、请求/父子标识、真实对端回复、执行次数和最终用户输出；只提交本轮脱敏记录。

`806fee12` 已在 `.246` 独立候选目录完成安装及真实 WorkBuddy 出站调用；但千问底层创建成功后当前侧栏没有新任务行，依赖侧栏的激活步骤失败，尚未发送模型消息。原号 `call-f3cdaf17-31cb-45a1-8574-19c9f151fe20` 的业务/handler/审批各一次、原号查询两次、无重发。后续管理员和外部接力用例按规则停止；正式后台及测试发布清理已核对。原生源码确认需要修复协作创建后的当前窗导航，任务四和任务六仍未完成，不能据此前本地审查将其标为通过。

`61655271` 复验仍在千问创建后失败。现场 `performance` 的精确导航模块记录为零；静态客户端导入图确认官方模块存在，当前定位前置过严。原号 `call-caa33191-b08c-47dc-bba3-e11dbef22cad` 的业务/handler/审批仍各一次、查询两次、无重发；后续场景停止，正式环境及本轮草稿核验正常。继续最小修正模块定位并重新走本地门槛及真机验收，不把这轮失败改记为通过。

`ab1c4673` 真实导航与新会话绑定通过，随后 `QWEN_SUBMIT_FAILED`。只读确认原生零消息，DOM 测试输入与实际 task 去空白后仍不相等；不能放宽发送前文本校验。原号 `call-82747a6b-b6a7-4990-9b28-ff6579cf42d8` 未重派，后续场景停止，正式环境及 main 本轮草稿检查正常。继续核对实际原生编辑器后修复提交接线，任务四和六尚未全部验收。

`096fa2e1` 的 TC-02 已完成真实 WorkBuddy → 千问调用及原会话采纳。原号 `call-e54745de-e74b-4a6c-8dd2-af2ba3e43627` 的业务、审批、handler 均一次，两次成功原号查询内容一致；两条真实建议原句进入修订正文。原脚本只因最终复述标题省略“初稿：”标签失败，正文、数值、7 个步骤及 11 个模板列逐字保留。保留原失败报告，受限离线复核 8/8 后确认 TC-02 业务通过；六个缺字、数值和条目反例仍失败。正式环境、空索引和 main 本轮草稿核验正常，剩余 TC-03 与 external-chain 使用独立新任务运行。

同候选独立 TC-03 已通过 AC-14 真实旧路径：`/abhelp`、`/ablist --json` 及普通 `/abcall workbuddy` 正确回投，普通任务协作 `call` 为零。管理员随后派发的协作原号为 `call-6cd3bc12-a019-4d74-8a67-fed213a8d9c8`，WorkBuddy 自身 AID 调千问一次，原号两次结果一致，两条建议逐字进入原会话修订。回执“秋灯校卷毕”为 5 字，低于用例要求 6 字，WorkBuddy 主动说明偏差；保留原失败报告，仅记录核心链和采纳成立，不消除实际格式偏差，不重派。外部链按首败停止，另用独立新任务验收。

## 验收映射与交付

| 要求 | 实施任务 | 真机用例 |
| --- | --- | --- |
| AC-01/02/09/13 身份、恢复、隔离 | 一、三、四 | TC-06、TC-09 |
| AC-03/04 目录、契约、目标与设备 | 二、三 | TC-01、TC-07 |
| AC-05/06/07/15 双向与原会话 | 二、三、四 | TC-01、TC-02 |
| AC-08/10 审批、结果及未知状态 | 二、三 | TC-08、TC-09 |
| AC-11/16 循环、预算、多级 | 一、三、四 | TC-04、TC-10 |
| AC-12 文档及附件 | 二、四、五 | TC-05 |
| AC-14 旧管理员兼容 | 三、五 | TC-03 |

代码任务先失败测试再最小实现，每个已验证任务单独中文提交；最终汇总实际检查和未通过项。本轮不发布 npm、不修改 EvolCore 或 ACP-APP，不把整个主工作区的其他更改带入。用户已选择多 Agent 执行，无需再次询问执行方式。
