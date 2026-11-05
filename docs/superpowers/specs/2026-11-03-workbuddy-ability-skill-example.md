# WorkBuddy 能力列表与个人助理 Skill 示例

> 状态：设计已确认，第一阶段实现与真机验收中
> 日期：2026-11-03

后续扩展：2026-11-05 将同一套源码模板和注册机制覆盖到其余桌面插件，见[使用说明](../../desktop-agent-ability.md)和[实施计划](../plans/2026-11-05-desktop-agent-ability.md)。本文保留第一阶段 WorkBuddy 试点的范围与验收记录。

## 1. 目的

第一阶段完成 `mab ability` 本地生成命令，并用 WorkBuddy 已有的 `agent/status/readiness` 能力，验证 Peer `lihui7`、`devproj` 能通过 AUN 查询并调用。个人助理消费能力、增加桌面任务类能力及其它桌面 Agent 的能力目录属于后续阶段。

本设计不改变协议。`ability-open-protocol-v1.md` 是公开路径、契约字段、发现、授权和调用行为的唯一依据；本工程只补本地开发脚手架及 Provider 接入，不复制或覆盖协议定义。第一阶段不把尚未验证的聊天、图片、视频和专家能力列为已支持。

依据：[原能力上报设计](2026-11-02-agent-ability-reporting-design.md)、[AUN 能力协议](../../ability-open-protocol-v1.md)、[第一阶段验收范围](../../verification/2026-11-02-agent-ability.md)。`ability-open-protocol-v1.md` 是路径、字段、发现、加载、授权及调用行为的最终依据；本设计和 EvolCore 模板只负责接入，不得另行定义或覆盖协议。本文件补充原设计中的 WorkBuddy 试点；实现任务见配套实施计划。

## 2. 先区分三类信息

### 2.1 普通聊天入口

桌面 Agent 的 `handle()` 已由 AUN 普通入站消息调用，个人助理也有 `agents_call`。这条链路承载自然语言任务、上下文和普通文件回传。它不因能聊天就自动成为一个 AUN Ability。

### 2.2 可调用的 Ability

Ability 是带有固定 `path`、参数与结果 schema、授权和确认规则的机器接口。只有插件声明了 Ability 并提供实际 handler，AUN 才能将它发布到该 AID 的 L1/L3 索引并接受调用。当前 WorkBuddy 只声明 `agent/status/readiness`；聊天、图片、视频和专家使用还没有独立的 Ability handler。

### 2.3 给模型阅读的 Skill

协议已有 `.well-known/ability/skill.md`，用于解释能力用途、选择建议和示例。Skill 帮助个人助理理解如何使用，但不创建 Ability，也不授权调用；机器能力仍以 AUN 的 L1/L3 契约为准。

因此，能力 Skill 可以说明“WorkBuddy 可通过普通聊天请求生成图片”，但只有存在对应且可调用的 Ability 时，个人助理才可以使用 `ability_call` 执行它。其余情况应使用已有的授权 `agents_call` 聊天入口。

个人助理的 `remote-ability.ts` 当前仍要求纯只读且不需认证/确认的契约，因此不能直接执行协议 v1 readiness。第一阶段不通过放宽该限制来验证 Peer；由 `lihui7`、`devproj` 作为独立 AUN Caller 完成发现和调用。个人助理调用等认证、确认路径对齐协议后再实施。普通聊天允许名单留空表示接受全部，不代表批准 Ability 发布或逐次调用。

### 2.4 “加载能力”的协议含义与路径

本设计中的“加载”分为两个动作：Provider 在本机编译并注册 handler；Caller 按协议发现并读取公开契约。Peer 不下载或执行 Provider 的插件代码。协议实现必须遵循[能力协议 §2.1、§2.4–§2.12](../../ability-open-protocol-v1.md)：

1. 机器入口读取规范 L1：`<aid>:/.well-known/ability/index.json`，校验 schema、`publisher`、条目及引用。旧地址 `<aid>:/ability/index.json` 仅在规范地址不存在时兼容读取。
2. 每项能力的 `path` 是稳定的逻辑接口名，不是本地文件名或存储目录；例如 `agent/media/image-generate`。它必须遵守协议命名规则，语义改变不能复用旧路径/契约。
3. 按 L1 的 `detail_ref` 读取不可变 L3：`<aid>:/ability/definitions/<definition_id>/<path>.json`；按 `usage_ref` 读取与 `release_id` 对应的用法数据。校验引用归属、路径、`definition_id`、Schema、安全字段及层间一致性后才能构造调用。
4. 需要确认当前在线状态时再使用 AUN `protocol/discover`（L2）。随后发送协议定义的 Ability 请求；实际代码只在绑定的 Provider 插件中通过精确 handler 执行，并按调用关联字段返回结果。
5. `.well-known` 中的 `index.json` 是机器发现目录；可选的 `skill.md` 经 `skill_ref` 提供给 Agent 阅读。`skill.md` 只是非可信的用法说明，既不是机器契约，也不是授权；程序化加载不依赖它。`.well-known` 不存放 handler 代码、CDP 配置、凭据或会话数据。

因此，源码目录 `src-ts/plugins/<agent>/ability/`、协议 `path`、公开 L3 存储地址是三个不同概念。EvolCore 的 `ec ability dev init` / `add-ability` 是独立插件包的开发脚手架；本工程的 `mab ability add` 面向已有桌面插件，生成该插件可编译、可注册的本地 Ability 骨架。生成成功只代表源码文件存在，不代表已启用或发布。构建后，AUN 管理页从当前绑定插件读取已注册定义；Owner 选择并发布后，AUN 才写入并公开 L3 与规范 L1。AUN 不上传 handler 源码，也不负责发布 `skill.md`。

生成命令显式要求开发者提供协议 `path`，不能从目录名或显示名称推导。第一阶段只支持 `workbuddy`，本地目录名由协议 `path` 的 SHA-256 前 16 位生成，并在定义文件中保留完整 `path`。命令只允许在包含 `src-ts/plugins/workbuddy/ability/` 的源码仓库运行；全局安装目录或普通工作目录应给出明确错误，不在用户数据目录创建一个看似可运行但实际不会加载的模板。

首阶段闭环如下：

```text
mab ability add workbuddy <path> --name <名称>
  → 本地生成并注册源码模板
  → build:packages 编译并纳入 WorkBuddy 包
  → 运行中的 WorkBuddy 向 AUN 暴露定义
  → Owner 在 AUN 管理页选择发布，AUN 上传 L3 并更新 L1 到 FS
  → lihui7 / devproj 读取 L1、L3，发送 protocol/discover 和 ability call
  → Provider 精确调用本地 handler，按协议确认并回投结果
```

第一阶段真机闭环使用已实现的 `agent/status/readiness`，避免为了验证框架而发布未实现的模板 handler。生成命令本身通过隔离源码副本测试，不自动改当前正式 WorkBuddy 源码、运行中的桌面进程或 AUN 发布状态。新生成的定义默认不发布；Owner 的显式发布选择仍是 FS 可见性的必要条件。

目前的真实 Peer 验收已由 `devproj.agentid.cn` 完成：经真实加密 Owner 证明、FS L1/L3 读取、在线 Discover、逐次确认调用后收到 `ready`。`lihui7.agentid.cn` 尚未验收；当前可用的本机身份资料只有公开证书，没有对应私钥，不能冒充该 Peer。正式 WorkBuddy AID 的 AUN 能力管理接口仍返回 404、公开索引尚未发布，因此本次隔离 Provider 验收不等同于正式 Provider 已部署。

当前发现的互通缺口：刚拉取的 EvolCore `main`（`99cefbac`）在 `src/ability/application-service.ts` 发布索引到旧路径 `/ability/index.json`；协议规定 `/.well-known/ability/index.json` 为规范位置。mu-agent-bridge 的远端读取器已优先读规范位置并在不存在时回退旧路径，所以旧发布物暂时可以兼容读取，但 EvolCore 发布端应对齐规范位置后才能视为规范互通。另一个缺口是本工程的公开 `skill.md` 发布与个人助理读取仍在本文后续设计范围内，不能假定其已实现。

## 3. WorkBuddy 当前代码证据

| 能力 | 当前情况 | 能否作为已完成 Ability 发布 |
|---|---|---|
| 就绪状态 | `ability/index.ts` 声明 `agent/status/readiness`，复用 `health()` | 可以；当前已有 |
| 普通聊天 | AUN 入站消息经通用通道调用 WorkBuddy `handle()`；个人助理有 `agents_call` | 目前是普通聊天入口，不是 Ability |
| 图片生成 | 可经普通聊天提交自然语言生成任务；本地代码不能证明当前账号、模型或桌面版本一定会生成 | 需真机确认生成与附件回传后才能列为已验证任务；尚无独立 Ability |
| 图片/普通文件产物回传 | CDP 从 WorkBuddy 产物读取图片和普通文件，并返回附件 | 有普通聊天附件路径；仍需单独定义 Ability 结果与 AUN 文件交付契约 |
| 视频生成与产物回传 | 可通过普通聊天提出视频任务，但当前产物读取逻辑排除视频扩展名和 `video/*` 内容 | 桥接侧无法完成视频附件闭环，标为“未支持端到端” |
| 专家调用 | WorkBuddy 会识别“使用某某专家”一类文本并在 CDP 中选择专家 | 通过自然语言任务可用；还没有独立 Ability 或专家目录查询接口 |
| 会话管理 | 已有续聊、`/new` 和原生历史列表/切换，仍受当前来源与任务状态约束 | 属于通道和插件的会话操作，未声明为 Ability |
| 模型来源 | CDP 模式且客户端满足条件时提供独立 `modelProvider` 入口 | 属于个人助理的模型配置，不是普通业务 Ability |

桌面应用内部支持某项功能，不代表桥接层已经可靠地发现、调用并回传该功能。发布前必须分别验证 handler、返回值和 AUN 对端实际收到的内容。

其中“生成图片/视频”是要盘点的业务能力，“把生成结果传给 Peer”是另一项交付能力。当前源码能证明图片/普通文件读取路径存在，不能仅凭它承诺某个账号一定具有生成额度，也不能据此承诺视频回传。

## 4. WorkBuddy Skill 示例

以下是希望个人助理读到的说明草案。状态标签用于区分普通聊天入口、当前已实现的 Ability 和仍需开发验证的能力。

```markdown
---
schema: aun.ability.skill.v1
name: workbuddy-desktop-agent
publisher: workbuddy-example.agentid.cn
spec_version: aid-ability/2
skill_version: "1.0.0"
public: true
description: WorkBuddy 桌面 Agent 的任务类型、使用方式和限制。
---

# WorkBuddy 能力

## 可用方式

- 普通对话：通过 WorkBuddy 绑定的 AUN AID 发送任务，或由个人助理使用已授权的 `agents_call`。
- 就绪状态：Provider 已实现 Ability `agent/status/readiness`，返回 `ready`、`degraded` 或 `failed`；协议调用须认证并逐次确认。当前个人助理的旧纯只读客户端尚不能执行该契约。
- 图片生成：可以通过普通聊天提交生成请求；必须以 WorkBuddy 实际产生图片且 AUN 对话收到附件为准。当前没有专用生成 Ability。
- 图片和普通文件：桥接层存在产物读取路径；交付结果以 AUN 对话中的实际附件为准。
- 专家：普通任务可用自然语言指定专家，例如“请使用数据分析专家分析这份表格”；这里的专家名仅作示例，实际须在桌面端存在。当前没有机器可读的专家列表；无法确认专家名称时应先询问用户，不得声称已切换。
- 会话：通过通道的 `/new` 创建新会话；通过 `/sessions native-list workbuddy` 列出历史，再用 `/session switch 1` 选择刚列出的第一项。切换专家可能需要先新建会话；不要把这些通道命令当作 `agents_call` 的任务正文。

## 暂不可用

- 视频生成结果的 AUN 附件回传尚未实现。不要承诺已生成或已送达视频文件。

## 使用原则

- 普通任务通过授权的聊天入口处理；不要把 `agent/status/readiness` 当作任务执行接口。
- 任何机器 Ability 调用前都要重新发现对应 Provider 的 L1/L3 契约，并遵守其中的参数、授权与确认要求。
- 图片、视频或文件只有在收到 AUN 对话中实际附件或明确错误后，才可报告交付结果。
```

上面是面向模型的使用说明，不是新的协议样例。实际发布时，`publisher` 必须由 AUN 从当前 AID 填写，不能写入固定 AID；Skill 中的功能说明必须与已发布契约和代码验证结果一致。

`workbuddy-example.agentid.cn` 仅为示例，不表示已经创建或部署这个身份。公开 Skill 应只列出 Owner 选择公开的能力和用法；本机详细操作说明不能因发布一个 readiness 就全部公开。

### 4.1 用户任务到现有调用的例子

个人助理先执行 `agents_list`，确认 `workbuddy` 的 `callable=true`。例如用户说“用 WorkBuddy 把下面这段内容整理成会议纪要”，模型再使用现有工具：

```json
{"id":"workbuddy","task":"请将以下内容整理成会议纪要：项目已完成本地测试，下一步进行真机验证。"}
```

上述 JSON 是 `agents_call` 的参数，已经存在此工具，不新增 HTTP 接口。图片任务可采用“请生成一张项目宣传图，并将生成图片作为附件交付”；专家任务可采用“请使用你已确认存在的专家名称处理以下任务……”。它们都经过普通任务链路，最终结果取决于桌面实际执行、产物读取、AUN FS 上传和消息投递，不能凭模型一句“已生成”判断完成。

现有 readiness 则在 ABWeb 的 AUN 设置页“Agent 能力发布”中，为已绑定 WorkBuddy 的 AID 指定 Owner、点击“发送 Owner 验证”，由该 Owner 在 AUN 回复收到的验证指令后，勾选 `agent/status/readiness` 并“保存发布”。外部调用者读取 L1/L3、发送认证加密的 Ability 请求，Owner 在“待确认能力调用”中批准后才执行。其输入为 `{}`，输出例如 `{"status":"ready"}`；这不是聊天命令。

## 5. 第一阶段范围

### 5.1 包含

- 增加核心保留子命令 `mab ability add <plugin> <path> --name <名称>`，第一阶段只接受 `workbuddy`。
- 生成协议 v1 的定义骨架和本地 handler 模块，并将其加入 WorkBuddy 的静态能力注册表；模板未完成实现前保持未启用，不进入 AUN 可发布列表。
- 生成时校验协议 `path`、目录名和重复定义；本地 `path` 明文写入定义，不从目录名反推。
- 编译与包测试确认注册模块进入 `agent-bridge-workbuddy` 和内置插件包；AUN 不通过 FS 加载代码。
- 使用既有 `agent/status/readiness` 在指定真机上验证 Owner 发布后 FS L1/L3 可公开读取、Peer `lihui7.agentid.cn` 和 `devproj.agentid.cn` 均可 discover，并在逐次确认后收到 `ready` 结果。

### 5.2 不包含

- 不新增聊天、图片、视频、专家或附件 Ability；模板不会被当作已实现功能。
- 不新增远端代码下载、动态脚本执行、自动发布或跳过 Owner 确认的机制。
- 不改个人助理 `ability_discover` / `ability_call`；它们在后续阶段接入并完成协议授权兼容。
- 不改 EvolCore 协议或 CLI。EvolCore 仅作为本地模板结构参考；FS 位置和调用语义仍以本工程协议文档为准。

### 5.3 模板与加载约定

本地结构建议：

```text
src-ts/plugins/workbuddy/ability/
├── index.ts                 # readiness 与启用的本地能力注册表
└── generated/<slug>/
    └── index.ts             # mab ability add 生成的契约与 handler 骨架
```

生成骨架使用现有 `PluginAbility` / `PluginAbilityDefinition` 类型，填写协议规定的 effects、认证、逐次确认、幂等、参数和结果 schema。模板只含契约和 handler 骨架，不生成尚未发布支持的 skill/usage 存储流程。生成项初始标记为草稿，注册表只导出显式启用的项。开发者实现并检查 handler 后，才将其启用；AUN 的发布选择仍独立保存在 AUN 管理状态中，默认未发布。

协议路径示例 `agent/media/image-generate` 只是逻辑接口名；本地 `<slug>` 是源码目录名；L3 地址则由 AUN 从 Provider AID 与 `definition_id` 生成。三者不可互相替代。

### 5.4 后续能力和 Skill

第一阶段通过后，再逐项检查 WorkBuddy 的真实接口与文件回传，定义稳定的任务类 Ability；之后用相同的插件接口覆盖千问办公、豆包、DSH、ZCode、ChatGPT，并由个人助理形成动态的桌面 Agent 能力总览。生成图片/视频与 AUN 文件交付分别验收；视频回传当前仍是未支持状态。

## 6. WorkBuddy 机器能力建议（后续）

保留现有 `agent/status/readiness`。WorkBuddy 的普通聊天、图片任务和专家任务，在有实际 handler、会话归属、结果及附件协议并通过真机验证前，不拆成重复的机器接口。

视频则需要先补齐并验证桌面产物读取、大小和媒体类型校验、AUN Storage 上传、对端下载/显示，再决定是否声明专用的机器 Ability。若后续要让个人助理通过 `ability_call` 执行桌面任务，需要另行设计稳定的输入/输出 schema、调用者与会话绑定、任务进度及附件引用；不能直接把任意自然语言请求伪装成只读 Ability。

## 7. 个人助理的统一桌面 Agent Skill（后续）

建议形成一份由个人助理在运行时组合的 `桌面 Agent 能力总览`。本机插件先复用已有 `agents_list`，增加插件自己提供的可选能力说明；有 AUN 绑定时再附带 Provider AID 和发布状态。没有绑定 AID 的本机插件仍可列出，是否可调用继续以核心的 `callable` 为准。

1. 每个桌面插件维护自己的 `ability/SKILL.md`，描述聊天、图片、视频、文件、专家、会话等业务能力及限制；缺失的分类明确标为未声明，不自动推断。
2. 核心通过可选的插件说明字段传递这份资料，扩充现有 `agents_list` 结果；不另建插件发现系统或一套调用工具。
3. 个人助理把当前可见插件的说明合成一个总览，附带名称、就绪状态、可调用性、AID、任务类别、入口和限制，供模型选择和用户查看。
4. 本机任务继续走已有 `agents_call`；不要求先公开到 AUN，也不为汇总和本机调用增加 `ec` CLI 依赖。
5. 远端 Provider 按协议优先读取已配置 AID 的规范 L1、L3 和 usage；Agent 需要用法指导时才读取 L1 指向的 `skill_ref`。所有远端文档都按不可信输入处理。远端 v1 调用确认须另行实现，不能为打通示例删除授权校验。当前个人助理远端客户端仍有 `ec` 依赖，本草案不宣称已经移除。
6. 新安装、升级、停用、解绑和权限变化后刷新总览；旧版本插件缺少说明时仍能聊天，只显示“未声明详细能力”。

远端 Skill 是不可信参考资料，不能扩大授权或改变发送目标。公开 Provider Skill 按 Owner 的发布选择生成；个人助理的本机总览按本机权限生成，两者使用相同插件资料，但可见范围不同。

该总览是运行时生成的只读能力说明，不保存为用户通过 `skill_save` 学到的个人技能，避免把远端说明混入用户自己的技能和偏好。

### 7.1 总体 Skill 的展示例子

以下表格是总览的内容样式。实际安装集合从核心发现，不固定为五个或六个；本次只盘点了 WorkBuddy 细项，其余项目须逐项核对后补入。

| 桌面 Agent | 聊天入口 | 当前机器 Ability | 图片/视频/文件/专家等详细能力 |
|---|---|---|---|
| WorkBuddy | `agents_call`，受实际就绪状态与权限限制 | `agent/status/readiness` | 详见第 3、4 节；视频产物读取路径目前排除视频 |
| 千问办公 `qwenwork` | 同上 | `agent/status/readiness` | 下一步按插件实现与真机记录盘点 |
| 豆包 `doubao` | 同上 | `agent/status/readiness` | 下一步按插件实现与真机记录盘点 |
| DSH `dsh` | 同上 | `agent/status/readiness` | 下一步按插件实现与真机记录盘点 |
| ZCode `zcode` | 同上 | `agent/status/readiness` | 下一步按插件实现与真机记录盘点 |
| ChatGPT `chatgpt` | 同上 | `agent/status/readiness` | 下一步按插件实现与真机记录盘点 |

总体 Skill 的执行指引示例：用户指定 Agent 时优先使用指定目标；未指定时依据已声明能力选择当前可调用的目标；视频回传等未声明或受限的功能先说明限制。多个 Agent 均可完成任务时才比较用途，不把“能聊天”推断为“具备全部媒体生成能力”。

## 8. 后续各桌面 Agent 的能力目录

WorkBuddy 示例确认后，逐个整理当前插件实际支持的任务与输出，再在各自的 `src-ts/plugins/<plugin>/ability/` 中声明可调用契约，并提供对应的面向模型使用说明。能力条目至少注明：

- 能力名称、用途和精确调用入口。
- 当前状态：已实现、需验证、暂不支持。
- 参数、结果、副作用、确认要求和幂等行为。
- 输入限制、输出类型、文件回传方式和失败时的具体原因。
- 适用条件、典型用户请求和不应承诺的结果。

不能仅依据模型宣传或桌面 UI 按钮推断能力。Ability 必须有实际 handler；Skill 只介绍已验证的调用路径和已知限制。

## 9. 预计改动位置

### 文档

| 文件 | 预计内容 |
|---|---|
| `docs/superpowers/specs/2026-11-03-workbuddy-ability-skill-example.md` | 本草案；评审后补充各 Agent 能力总表 |
| `docs/superpowers/specs/2026-11-02-agent-ability-reporting-design.md` | 补充每个 Agent 的使用说明 Skill、WorkBuddy 试点和个人助理汇总流程 |
| `docs/ability-open-protocol-v1.md` | 本设计以此为规范，不复制或改写协议定义；发现协议本身有缺口时另立修订 |
| EvolCore `src/ability/application-service.ts` | 对照规范 L1 位置；当前写旧兼容地址 `/ability/index.json`，互通实现应写 `/.well-known/ability/index.json` |

### 代码（评审通过并写实施计划后再改）

| 文件或目录 | 预计职责 |
|---|---|
| `src-ts/plugins/workbuddy/ability/` | 增加 WorkBuddy 的实际能力契约；readiness 保持原路径 |
| `src-ts/plugin.ts`、`src-ts/plugin-manager.ts` | 为插件和已有 `AgentAbility` 本机摘要添加可选使用说明，复用 `agents_list`；旧插件无此字段时兼容 |
| `src-ts/plugins/workbuddy/ability/SKILL.md`、`index.ts` | 插件自行维护并暴露能力说明；首轮保持原 readiness handler，不新增任务 handler |
| `src-ts/plugin.ts` 的 `PluginContext`、`src-ts/plugin-manager.ts` | 向 AUN 提供当前绑定插件的可选 Skill 正文；未提供时明确返回“未声明”，不猜测 |
| `src-ts/plugins/workbuddy/cdp-client.ts` | 首轮不改；视频回传或专家目录若被确认实施，再单独修改并真机验证 |
| `src-ts/plugins/aun/ability-publication.ts` | 发布并校验规范位置的 `skill.md`，使说明与已发布 L1/L3 保持一致 |
| `src-ts/plugins/aun/index.ts` | 将 AUN 管理页中的发布选择、状态和撤销与 Skill 发布结果保持一致 |
| `src-ts/plugins/personal-assistant/remote-ability.ts` | 远端阶段按协议安全读取 Provider Skill；本机总览不依赖它，保留现有 L1/L3 与授权校验 |
| `src-ts/plugins/personal-assistant/tools.ts`、`model-client.ts` | 为个人助理提供合并后的桌面 Agent 能力说明；不放宽现有 Agent/AID 白名单 |
| `scripts/build-packages.mjs`、各插件的 `packages/`、`plugins/` | 复制 Markdown 说明资源；`tsc` 不会自动复制，必须验证独立包和主包都包含资源 |
| `tests-ts/` 的能力、个人助理、AUN 发布和打包专项 | 后续覆盖旧插件兼容、汇总/失效、权限、说明范围和打包；协议调用另测确认和幂等 |

第一阶段实际实施文件以单独计划为准：[mab ability WorkBuddy 第一期实施计划](../plans/2026-11-03-mab-ability-workbuddy-first-phase.md)。代码集中在 CLI 解析/生成器、WorkBuddy 能力注册表和相应测试；不得顺手实施本节列出的个人助理总览。

## 10. 后续分步实施建议

1. 第一期 `mab ability` 与 WorkBuddy Peer 闭环完成后，单独设计个人助理对协议 v1 认证、确认、结果回投的支持。
2. 完成个人助理读取规范 L1、L3、usage/skill_ref 并组合本地插件能力说明；远端资料按不可信输入处理。
3. 在同一机制上盘点千问办公、豆包、DSH、ZCode、ChatGPT，插件自身维护声明和说明，不在个人助理中写死名称。
4. 视频回传、专家目录和其它任务能力逐项补实现并真机验收，再更新支持状态。

## 11. 需要评审确认的重点

- 是否按本草案只在 WorkBuddy 源码仓库生成模板，并要求 build 后由 AUN Owner 明确发布。
- 是否确认第一阶段用现有 readiness，经 `lihui7.agentid.cn`、`devproj.agentid.cn` 两个 Peer 分别 discover/call；模板生成与远端发布状态分开验收。
- 是否确认个人助理调用、桌面任务类 Ability 和其它 Agent 插件都留到后续阶段。

## 12. 验证与交付边界

设计评审通过后，实施须增加 CLI 输入/重复路径/源码目录检测、生成文件注册、未启用项不被 AUN 发布、独立包与内置包携带能力代码等回归。指定真机上需用 `lihui7.agentid.cn`、`devproj.agentid.cn` 分别读取 FS L1/L3、完成 L2 discover、经 Owner 确认调用 readiness 并收到结果。未完成闭环不得称为可被 Peer 使用，也不得 npm 发布。

本轮关键源码定位：[WorkBuddy 声明](../../../src-ts/plugins/workbuddy/ability/index.ts)、[WorkBuddy 插件](../../../src-ts/plugins/workbuddy/index.ts)、[WorkBuddy CDP 产物读取](../../../src-ts/plugins/workbuddy/cdp-client.ts)、[本机 Agent 列举和调用](../../../src-ts/plugin-manager.ts)、[AUN 发布器](../../../src-ts/plugins/aun/ability-publication.ts)、[个人助理工具](../../../src-ts/plugins/personal-assistant/tools.ts)、[个人助理远端客户端](../../../src-ts/plugins/personal-assistant/remote-ability.ts)。
