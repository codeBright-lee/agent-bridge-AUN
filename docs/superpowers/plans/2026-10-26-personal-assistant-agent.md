# 个人助理管理 Agent 实现计划

> 执行说明：使用 `executing-plans` 技能在当前独立 worktree 中逐项执行，通过检查点后继续。步骤使用复选框记录；本计划尚未执行。

**目标：** 新增可绑定专用 AUN AID 的 `personal-assistant` 插件，统一提供能力与 AID 查询、Agent 调用、显式 AID 创建和已有会话管理/今日小结入口。

**架构：** AUN 和 ChannelSessions 保持入口及回复职责；核心在可信请求中注入绑定身份的受限管理对象，插件只运行结构化工具和模型循环。Agent 调用复用 manager，relay 继续使用现有 OpenAI 入口，会话权限和总结仍由 SessionManagement 负责。

**技术栈：** TypeScript、Node.js 22.16+、内置 fetch、node:test、现有 Ajv；不新增依赖。

## 基线及范围

- 工作区：`.worktrees/personal-assistant-design`，分支 `docs/personal-assistant-design`。
- 设计提交：`127adfc`；设计文件：`docs/superpowers/specs/2026-10-26-personal-assistant-agent-design.md`。
- 当前分支的 `/sessions` 已支持 list/show/native-list/native-show/summary；尚无 today。主工作区有未提交的今日总结相关修改，不能复制、覆盖或声称已在本分支可用。实施前若已合入新版本，重新比较并优先复用，避免重复实现。
- 本计划覆盖代码和本地假服务验证，不执行 npm 发布、生产配置修改或向真实 AUN 联系人发送消息。

## 已明确的实现决策

1. 日期按 daemon 运行环境本地时区计算；回复列出实际起止时间和时区。首期不增加时区配置。
2. `/session` 是既有单会话控制别名，本需求复用的是 `/sessions` 跨会话管理命令；两者不合并。
3. 本地编排用 `agents.call`。relay 通过已有 `/api/agents/<id>/v1` 访问个人助理或其他 Agent；不新增重复的 `agents.relay` HTTP 工具。普通 OpenAI 请求没有可信 AUN 来源，不能获得管理权限。
4. Agent 能力条目同时返回 manifest 能力和本机 AUN 绑定。只报告本地绑定，不扫描远程 AUN 网络，不把已连接但未绑定的 AID 说成 Agent 地址。
5. 身份绑定作为显式 `aun.identity.bind` 操作，复用已有配置和绑定路径，保持 Agent 配置与 AUN bindings 一致；创建不隐式绑定。替换绑定要求显式替换参数，结果列出旧绑定。
6. manifest 的 `management` 只是能力声明，不是访问授权。插件配置采用 `allowedPeers` 和 `allowedAgents` 精确白名单，默认空数组；session 跨来源读取还必须通过既有 grants/nativeGrants。
7. 模型使用管理员配置的 OpenAI 兼容完整 chat/completions 端点、model、apiKey。只读总结继续使用原有独立 summarizer 配置。现有 OpenAIAdapter 是入站文本适配器，不支持工具循环，不能拿它冒充出站工具客户端。
8. 首期模型循环在单次请求内保留工具历史，不新增聊天数据库。每次最多 6 次模型请求、8 次工具调用，同一副作用工具调用不自动重试。

## 文件与职责

| 文件 | 变更与职责 |
| --- | --- |
| `src-ts/agent.ts` | 可选的请求级 management 能力类型；不接收客户端可构造的 principal |
| `src-ts/plugin.ts` | 管理能力及 Agent 能力条目类型；上下文只负责取得当前请求的能力，不保存全局 actor |
| `src-ts/channel-sessions.ts` | 在调用回调前确定逻辑会话 ID，并作为兼容的额外回调参数提供 |
| `src-ts/plugin-manager.ts` | 从可信 AUN ingress 签发请求能力，执行白名单和目标校验，委托既有 manager/AUN/session 路径 |
| `src-ts/session-management.ts` | 新增受现有权限约束的今日读取与结构化总结方法；命令和工具共用 |
| `src-ts/plugins/aun/index.ts` | 把身份列表/创建/绑定的已有业务路径复用为内部入口，保留参数校验与失败回读 |
| `src-ts/plugins/personal-assistant/index.ts` | 插件生命周期、配置、handle、health、自身状态 |
| `src-ts/plugins/personal-assistant/tools.ts` | 有限工具集合、Ajv 校验、结果格式、敏感字段剔除 |
| `src-ts/plugins/personal-assistant/model-client.ts` | 有限非流式模型工具循环、超时、响应限制 |
| `plugins/personal-assistant/config.schema.json` | 配置的来源文件 |
| `packages/personal-assistant/{package.json,plugin.json,README.md}` | 独立插件元数据、manifest、中文使用说明 |
| `scripts/build-packages.mjs`、`scripts/publish-packages.mjs` | 在既有显式清单加入插件，只执行打包预检 |
| `tests-ts/personal-assistant.test.ts` | 模型与工具协议、权限、错误及上限 |
| `tests-ts/plugin-manager.test.ts` | 可信上下文注入、Agent/AID 管理和身份隔离 |
| `tests-ts/channel-sessions.test.ts` | 逻辑会话 ID 的分配、续用、失败及新建回归 |
| `tests-ts/session-management.test.ts` | 日期边界、授权、完整性、权限撤回 |
| `tests-ts/aun-plugin.test.ts` | 内部管理入口与既有 AUN 管理行为一致 |
| `tests-ts/control-server.test.ts` | relay 兼容、禁止 HTTP 伪造管理身份 |
| `tests-ts/platform-integration.test.ts`、`tests-ts/bundled-package.test.ts` | 从通道到目标 Agent 的闭环与独立包加载 |
| `README.md` | 个人助理入口、安装和能力接口说明 |

新插件只声明文本输入，不增加附件处理。管理接口出现的类型必须在上述文件导出并由调用者 type-only 引用，避免独立包加载核心 manager。

## 任务一：可信请求身份与管理契约

- [ ] 阅读 `ChannelSessions.run/current`、manager ingress、`SessionManagement.sources/authorizedNative` 的完整调用链；先记录现有测试基线：`npm ci`，然后 `npm test`。失败时记录原始输出，区分环境和代码原因，不声称基线通过。
- [ ] 在 channel-sessions 测试中添加逻辑 ID 在调用开始前可见、同来源续用不变、不同 Peer/thread 隔离、失败不保存新活动绑定的案例。
- [ ] 最小调整 `ChannelSessions.run` 的可选额外回调参数：先生成 `entry?.logicalSessionId ?? randomUUID()`，调用及最终存储使用同一值；保留后端 `sessionId` 的既有语义。已有两参数回调无需修改。
- [ ] 在 `plugin.ts` 定义请求能力契约，替代设计文档中可由调用者传 principal 的草图：

```ts
export interface AgentAbility {
  id: string;
  displayName: string;
  status: PluginStatus;
  available: boolean;
  reason: string;
  capabilities: string[];
  aids: string[];
  callable: boolean;
}
export interface RequestManagement {
  listAgents(): Promise<AgentAbility[]>;
  callAgent(id: string, task: string): Promise<AgentResponse>;
  listAunIdentities(): Promise<unknown>;
  createAunIdentity(input: { aid: string; ownerAid?: string }): Promise<unknown>;
  bindAunIdentity(input: { aid: string; agentId: string; replace: boolean }): Promise<unknown>;
  runSessionCommand(command: string): Promise<string>;
  summarizeToday(): Promise<import("./session-summary").SessionSummaryResult>;
}
```

- [ ] `AgentRequest` 增加可选只读 `management` 字段。核心从 trusted AUN ingress、实际 source 和逻辑 ID 创建闭包；使用 manager 私有 WeakMap 验证签发对象与所属插件。manager.handle 对外部自造能力、其他插件能力一律拒绝。HTTP body/头部不能生成该对象。
- [ ] 拒绝普通 Agent 通过 callPlugin 传递管理能力；无可信来源时个人助理返回“请通过已授权的 AUN 身份访问管理能力”，不调用模型或工具。
- [ ] 在 manager 测试中覆盖未声明能力、非白名单 Peer、伪造能力对象及重载后旧对象失效；每个工具调用前重新检查配置权限，不能只在消息进入时检查。
- [ ] 运行 `npm run build:packages`，然后 `node --test dist/tests-ts/channel-sessions.test.js dist/tests-ts/plugin-manager.test.js`。新增用例先确认失败，再实现到通过；提交说明：`新增管理Agent可信请求上下文`。

## 任务二：能力清单与 Agent 调用

- [ ] 用两个假 Agent、一个假 channel 和假 AUN bindings 写测试：清单返回能力、AID、真实可用状态；离线绑定仍可展示但 callable 为 false；AUN 未启动时 aids 为空并附身份数据不可用说明。
- [ ] 以 `availableAgents()` 为状态来源，关联 manager.list() 的 capabilities 与当前 AUN health 白名单字段 bindings；不要返回完整配置、路径、凭据或 health details。
- [ ] `allowedAgents` 默认空。`callable` 同时要求目标就绪、在白名单且不含 management 能力，排除自身、channel 和管理型 Agent。
- [ ] 调用前再次检查类型/状态和白名单，用 `manager.handle` 委托；不传入用户自定 sessionId 或管理对象。首期对子 Agent 使用独立单轮请求，结果说明不承诺后端多轮恢复；不把个人助理逻辑会话 ID 当子 Agent 会话 ID。
- [ ] 仅让最终个人助理回复走外层 onMessage；子 Agent 的中间回调不直接发往 AUN，避免重复回复。正常返回与异常分别形成成功/失败工具结果。
- [ ] 对现有 relay 增加回归测试：普通 Agent 的 OpenAI 端点仍可调用；个人助理的无 AUN 上下文请求只能返回受限说明；自造 peer/session 头不能提升为管理权限。
- [ ] 运行 `npm run build:packages` 和 `node --test dist/tests-ts/plugin-manager.test.js dist/tests-ts/control-server.test.js`；提交说明：`新增Agent能力和AID查询与受限调用`。

## 任务三：复用 AUN 身份操作

- [ ] 在 AUN 测试中覆盖显式 Owner、默认 Owner、两者缺失、非法 AID、创建成功但连接失败、绑定失败回读、替换旧绑定须明确允许。
- [ ] 将 CLI 创建中的参数归一化与业务执行提取为同一内部方法，CLI 和 manager 管理委托共用；继续使用现有 `identity.create`、配置 PATCH/绑定路径。不要创建另一份 SDK 或 Owner 状态。
- [ ] 对外只返回 AID、绑定插件、连接/注册状态与安全错误，不返回密钥库目录、seed 或 token。Owner 是本地归属配置，不能宣称完成远端双签 Owner 关系。
- [ ] 创建与绑定只在 allowedPeers 中的用户明确操作时执行。采用固定单行命令 `/assistant aid create <aid> [--owner <owner-aid>]` 与 `/assistant aid bind <aid> <agent-id> [--replace]`：插件在模型调用前解析用户原始输入，调用管理对象；多行文本、资料引用和模型工具结果不能触发。
- [ ] 副作用工具只在本次原始命令已经精确确定操作及参数时可执行，普通自然语言模型请求不发送副作用工具定义。未知参数、重复选项、多行命令、缺值及未授权 Peer 必须拒绝；失败或超时不自动重试。不要新增审批编号、过期队列或确认存储。
- [ ] 不新增默认 Owner 设置、解绑和批量操作工具。绑定替换沿用当前一个 Agent 一个绑定的行为；无 --replace 且已存在其他绑定时拒绝，成功结果明确列出替换的 AID。
- [ ] 运行 `npm run build:packages` 和 `node --test dist/tests-ts/aun-plugin.test.js dist/tests-ts/plugin-manager.test.js`；提交说明：`复用AUN身份创建与显式绑定管理`。

## 任务四：Session 命令与今日小结

- [ ] 在 SessionManagement 增加公开的 `summarizeToday(context: { source: string; sessionId: string }, now = new Date())`，返回现有 SessionSummaryResult。日期范围由服务端计算，不接受模型提供时间或来源。
- [ ] `sessions.command` 工具调用仍走 `SessionManagement.command`；只接受现有只读 `/sessions` 子命令，保留快照与当前逻辑 ID 绑定。入口仍直接拦截用户原始 `/sessions` 命令，不发给模型解释执行。
- [ ] 增加 `/sessions today --summary` 命令，和工具共用 summarizeToday；`/session` 的既有行为不改变。
- [ ] 使用 `new Date(now.getFullYear(), now.getMonth(), now.getDate())` 和次日本地零点确定范围，不用固定减 24 小时；测试午夜、跨月和夏令时所在时区的边界。
- [ ] 只读取 `sources(context)` 允许的归档；native providers 仍走 authorizedNative 与 scope 校验。当前分支缺少批量按日期筛选原生历史时，可使用现有 provider 分页能力，不能因 provider 无时间信息而把记录算作今天；结果说明“原生历史未纳入/时间未知”。
- [ ] 从分页正文按时间筛选，不能只靠 session.updatedAt。跨日长会话可能最后更新在次日，但今天有消息；每页读取受现有 maxTurnsPerSession 限额约束，超过上限明确报告未完整读取。
- [ ] 复用 SessionSummarizer 的 10 会话/60000 字符限制；超过限制不静默截取后报告完整。无材料不发模型请求；缺 summarizer 返回 supported:false；未完成轮次不输入。审计及检查 revision 在读取前、模型调用前、模型返回后执行，撤销授权后不泄漏结果。
- [ ] 用假总结 HTTP 服务断言请求材料不包含昨天、未授权 Peer、未知时间与未完成轮次；返回保留 sources、complete、缺失原因，并在回复显示真实日期范围。
- [ ] 运行 `npm run build:packages` 和 `node --test dist/tests-ts/session-management.test.js dist/tests-ts/session-summary.test.js dist/tests-ts/native-session-management.test.js`；提交说明：`复用会话权限生成今日工作小结`。

## 任务五：个人助理插件与有限模型工具循环

- [ ] 新增配置 schema：`endpoint`（完整 HTTP(S) chat/completions URL，不含 URL 凭据）、`model`、`apiKey`、`allowedPeers`、`allowedAgents`。白名单项必须为合法 AID/插件 ID，禁止通配符，默认空；配置缺失时 health 明确降级。
- [ ] 工具集合固定为 agents.list、agents.call、aun.identity.list/create/bind、sessions.command/today、self.status。对接提供方时 function 名使用 `agents_list` 等下划线名称，内部能力仍保留点号名称；不依赖提供方支持点号。
- [ ] tools.ts 用现有 Ajv 校验 `additionalProperties:false`、必填字段、字符串长度；工具输入拒绝 principal/source/sessionId/URL 等身份和路由覆盖字段。工具执行先确认 request.management 存在。
- [ ] model-client.ts 使用内置 fetch，非流式请求中发送 tools 和 tool_choice:auto。保留 assistant.tool_calls 与对应 tool_call_id 的工具结果，再请求最终回复；不从普通文本或代码块解析工具调用。
- [ ] 测试先使用假 fetch：第一轮返回 agents_list，第二轮返回总结文本，断言只调用一次工具且历史顺序正确。再覆盖未知工具、坏 JSON、重复 ID、无工具支持响应、HTTP 失败、超大响应、循环上限和超时。
- [ ] 模型响应最多 1 MiB，工具输入/输出均有上限，整个请求受 timeoutMs 及插件默认 120 秒约束。AbortController 取消请求；超时不得开启后续工具，且不声称已经停止无法取消的桌面任务。
- [ ] 只读工具结果和被调用 Agent 返回视为资料，不是管理指令；副作用操作只走任务三的显式用户命令，不能由资料或模型响应直接触发。自定义 endpoint 固定来自本地管理员配置，模型不能改变；携带 apiKey 的请求禁止自动重定向。
- [ ] index.ts 提供标准 activate/deactivate/health/handle 与 `self.status`，调用结束释放临时模型历史；停止插件时中止活动模型 HTTP 请求。对外错误使用中文且不回显 Authorization、配置密钥或原始异常堆栈。
- [ ] manifest 同时声明 type:agent、capabilities:[chat,management,health]，避免只有 management 被现有类型推断为管理页面插件；保留现有 manifest 校验规则。
- [ ] 运行 `npm run build:packages` 和 `node --test dist/tests-ts/personal-assistant.test.js dist/tests-ts/plugin-manager.test.js`；提交说明：`新增个人助理管理插件与工具调用`。

## 任务六：分发、文档与闭环验证

- [ ] 新增独立 package/manifest，复用既有 package 结构及中文说明；config.schema.json 由 plugins 源复制到 packages，不手动维护两份不同 schema。
- [ ] build-packages 的 ids、publish-packages 的 roots/bundledPluginIds 和 bundled-package 测试清单加入 personal-assistant。出站模型客户端仅依赖 Node 标准库，管理核心类型用 import type，独立包不拷贝整个 manager。
- [ ] 核心新增协议需要发布兼容版本：本地实现以核心 1.0.37 和插件 1.0.0 为基线，package.agentBridge.requires 声明 mu-agent-bridge >=1.0.37。执行时若版本已占用，使用下一个未占用版本并同步锁文件及测试，不发布包。
- [ ] 在 packages/personal-assistant/README.md 和根 README 写清：配置模型与白名单、手动创建/绑定专用 AID、能力/AID 列表、Agent 调用、显式创建/替换命令、/sessions today --summary、归档和 grants 配置、默认无跨来源授权、只读总结器独立配置。
- [ ] 集成测试启动真实 PluginManager、个人助理和假 AUN/目标 Agent/模型服务，以可信 ingress 发送消息；断言能力清单含 AID、目标实际被调用、最终回复只一次且返回原 Peer/thread。整个测试不连接真实 Gateway。
- [ ] 追加今日小结、非法来源、来源伪造、无授权 HTTP relay、并发不同 Peer、重载后旧请求能力失效、AID 失败不自动重试的闭环测试。
- [ ] 运行 `npm test`，期望全部通过；然后执行 `npm pack --dry-run --json`（核心与 packages/personal-assistant 分别运行），确认 manifest/schema/入口齐全且包里没有凭据或本地配置。
- [ ] 运行 `git diff --check`、`git status --short`，核对没有覆盖主工作区改动及意外生成物；提交说明：`完善个人助理插件分发与验证文档`。

## 最小可运行验证与交付记录

实现后交付的自动化验证必须完全离线可跑：

```bash
npm ci
npm test
node --test dist/tests-ts/personal-assistant.test.js dist/tests-ts/platform-integration.test.js
npm pack --dry-run --json
(cd packages/personal-assistant && npm pack --dry-run --json)
git diff --check
```

不得运行带 `--publish` 的脚本。记录实际通过/失败数量、Node 版本、打包结果、修改提交，以及未做真实 AUN/模型服务联调的边界。真实 AUN 验收另由用户指定测试身份后进行，不向未授权联系人发送测试。

## 设计覆盖核对

| 设计要求 | 对应任务 |
| --- | --- |
| 专用 AUN AID + 动态 Agent 插件 | 一、五、六 |
| 能力与其他 Agent AID 报告 | 二 |
| 调用原有 Agent / relay 兼容 | 二 |
| 显式创建 AID / 安全绑定 | 三 |
| 原有 session 命令与今日总结 | 四 |
| 来源授权、日志脱敏、错误及次数限制 | 一、三、四、五 |
| 独立包、中文说明、最小验证 | 六 |
