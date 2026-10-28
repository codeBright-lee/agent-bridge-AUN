# 个人助理 npm 分发、模型来源与 ABWeb 管理设计

## 状态与目标

按用户最新意见修订；本文供实现前评审。本文中的包名调整、界面和模型适配均为待实现内容，不表示已经发布或部署。通用模型管理的完整契约见[配套设计](2026-10-28-personal-assistant-model-providers-design.md)。

将现有个人助理能力以 `agent-bridge-pa` 独立 npm 包提供，在 ABWeb 中发现、安装、配置、启停和升级，并加入后续核心整包。复用已合并到 `main` 的个人助理实现，保留已有身份、权限与会话边界。ABWeb 允许个人助理选择五个现有桌面 Agent 之一作为模型来源，直接使用该桌面客户端当前登录和选择的模型；也保留 Claude CLI、Codex CLI 及 OpenAI 兼容接口。

本轮只编写设计文档，不修改业务代码，不发布 npm，也不调整 `.246` 等远程主机。

## 一、为什么测试过，ABWeb 仍没有管理入口

根据现有代码和[真机验证记录](../../verification/2026-10-26-personal-assistant-workbuddy-real.md)，有三个独立环节：

| 环节 | 已确认的现状 | 对 ABWeb 的影响 |
| --- | --- | --- |
| 分支真机测试 | `.246` 曾通过隔离目录运行 `personal-assistant@1.0.0`，完成 AUN 对话及 WorkBuddy、DSH 调用；记录明确未发布 npm | 本地测试成功不会使 npm 远程目录自动增加插件 |
| npm 分发 | 2026-10-28 查询 `agent-bridge-pa` 和 `agent-bridge-personal-assistant` 均返回 E404 | 目前不能从公开 npm 安装这两个包 |
| 网页配置 | 已安装列表仅为 CLI Agent 提供配置按钮；个人助理没有该入口 | 即使本地加载成功，也无法通过 ABWeb 编辑模型和调用白名单 |

此外，ABWeb 的 `Channel 设置` 只展示通道插件，`managementPage` 目前也只允许通道声明。个人助理属于 Agent，不应为了显示设置而改为通道。

以上是本地代码与历史记录的核对结果，本轮没有登录 `.246` 检查当前进程、版本或计划任务。历史记录还显示，该主机测试时使用过 `manual` 更新策略，运行进程与计划任务入口曾不一致；后续真机验收须重新确认，不能直接假设自动更新已经启用。

## 二、名称与兼容关系

| 项目 | 修订方案 |
| --- | --- |
| npm 包名 | `agent-bridge-pa` |
| 清单插件 ID | `personal-assistant` |
| 显示名称 | 个人助理 |
| 插件类型 | `agent`，声明 `chat`、`management`、`health` 能力 |
| 源码目录 | `src-ts/plugins/personal-assistant/` |
| 独立包目录 | `packages/personal-assistant/` |
| 核心随包目录 | `plugins/personal-assistant/` |
| 配置与会话归属 | 继续使用现有 `personal-assistant` ID |

`agent-bridge-pa` 是新的 npm 包名，清单仍使用 `id: "personal-assistant"`。包元数据增加 `agentBridge.id: "personal-assistant"`，明确分发包与运行插件的对应关系。现有安装器按包名后缀推断 ID 的位置需统一改为：优先使用有效的 `agentBridge.id`，缺省时继续使用包名后缀。显式 ID 必须与磁盘清单一致，包名称、版本、路径、兼容性和信任校验继续有效。

远程目录响应也返回解析后的 ID；ABWeb 按该 ID 匹配已安装记录，不再通过包名字符串自行猜测。下载、安装、更新、回滚、重复检测和版本状态统一使用同一解析规则；升级默认使用已安装记录的 `packageName`。发布脚本按各目录真实 `package.json.name` 选择包，不能再假设目录名就是 npm 名后缀。

新包复用 `src-ts/plugins/personal-assistant/` 的运行实现；不新增 `src-ts/plugins/pa/`、`plugins/pa/` 或 `packages/pa/`，不复制模型循环、工具或 AUN 协议。运行实例的 manifest、磁盘 manifest、包版本和构建入口必须一致。

只维护这一份个人助理包，不再并行发布另一个旧名称包。如果本机已有测试副本，按同一插件 ID 识别；相同 npm 来源走升级流程，来源发生变化时走显式替换并校验发布者和版本，不能仅凭相同 ID 静默覆盖。配置、AID 和会话不迁移，因为它们本来就属于同一个 ID；替换前必须保留回滚副本，ABWeb 只显示一个个人助理 Agent。

## 三、发现、下载和自动升级

### 3.1 npm 自动发现

新包沿用现有平台约定：

- 包名为 `agent-bridge-pa`。
- `keywords` 包含 `mu-agent-bridge-plugin` 和 `mu-agent-bridge-agent`。
- `agentBridge.plugin` 指向 `./plugin.json`，`agentBridge.type` 为 `agent`。
- `agentBridge.id` 为 `personal-assistant`，与清单 ID 一致。
- `agentBridge.requires` 声明已验证兼容的核心版本范围。
- 包含可加载入口、完整运行依赖、配置 Schema 和中文 README。

ABWeb 通过现有 `/api/plugins/catalog` 查询 npm，不增加写死的远程插件名单。发布成功后仍须等待 npm 搜索索引可见，再验证实际目录返回 `agent-bridge-pa`；仅 `npm view` 成功不能算目录发现通过。

### 3.2 首次安装

在“已安装插件 → npm 插件目录”显示新包的名称、版本、类型、说明及“安装”按钮。点击安装后，由 daemon 执行现有 npm 下载与校验流程；浏览器只调用控制 API。安装后仍在 ABWeb 的已安装插件表内以原 ID `personal-assistant` 管理。

下载后校验真实包名、版本、`agentBridge.id`、清单、入口及核心兼容性。包声明的 ID 只用于识别，不能据此继承现有插件的信任或自动覆盖其来源。成功后刷新已安装列表；失败时显示服务端返回的具体原因，不显示为已安装。安装、配置、启动、AID 关联分别报告结果。

首次独立安装通过按钮触发；新核心整包随安装一并提供 `plugins/personal-assistant/`，其中 npm 元数据为 `agent-bridge-pa`。现有五分钟检查负责已安装插件的更新，不据此承诺所有远程新包都会自动安装。

### 3.3 后续更新

复用现有 npm 提供者信任和三种更新策略，不新增轮询器：

| 策略 | 已安装个人助理发现新版本后的行为 |
| --- | --- |
| 自动下载并安装 | 通过信任与兼容性校验后下载、安装，按现有插件升级流程恢复运行状态 |
| 自动下载，手动安装 | 下载到缓存，等待用户确认安装 |
| 手动下载和安装 | 显示可升级版本，由用户操作 |

默认信任 `m2lihui` 的既有规则继续有效，但以包的实际发布者为准，不能按包名前缀推断可信。用户可取消提供者或单插件信任；策略为 `manual` 时不自动下载安装。升级失败沿用现有回滚和日志机制。

## 四、ABWeb 管理入口

### 4.1 已安装插件列表

`personal-assistant`（远程包名显示为 `agent-bridge-pa`）提供“配置、启动、停止、重载”，以及适用时的升级操作。ABWeb 显示运行时插件 ID 和 npm 包名，避免用户误以为产生了第二个 Agent。

配置入口不依赖插件已就绪，避免首次缺少配置时无法修正。保留现有 Agent 类型显示规则；本轮不扩展运行方式枚举，也不为个人助理伪造 CLI 或 CDP 类型。

个人助理设置放在已安装列表的配置对话框中，不增加 Channel 标签，也不放宽 `managementPage` 的路径和类型限制。插件 Schema 继续负责字段约束，ABWeb 负责呈现和提交，不复制管理工具逻辑。

### 4.2 模型来源与配置字段

| 中文字段 | 配置键 | 行为 |
| --- | --- | --- |
| 模型来源 | `modelProvider` | `openai` 或 `plugin`；兼容已保存的 `claude-cli` 旧值 |
| 模型插件 | `modelPlugin` | 从 daemon 返回的模型来源中选择，保存真实插件 ID |
| 模型接口地址 | `endpoint` | 提示完整 `/chat/completions` 地址 |
| 模型名称 | `model` | OpenAI 兼容接口使用的模型名称 |
| 模型密钥 | `apiKey` | 密码输入；显示已配置状态，留空保留原值；本机免认证服务可以不填写 |
| 允许访问的 Peer AID | `allowedPeers` | 每行一个，例如 `example.agentid.cn`；默认空名单 |
| 允许调用的 Agent | `allowedAgents` | 每行一个插件 ID，例如 `workbuddy`、`dsh`；默认空名单 |
| 请求超时 | `timeoutMs` | 毫秒，复用现有 1～120 秒限制，默认 120 秒 |

不配置模型仍可使用已有显式 `/assistant` 命令；自然语言调度需有效模型配置。模型插件选项来自 daemon 的通用模型来源 API，插件增删无需修改 ABWeb 源码。已安装但未就绪的来源显示状态和具体原因；已保存的选择暂不可用时保留配置，不自动切换来源。HTTP 模型地址继续由管理员填写。

首批可选来源必须包含以下现有五个桌面 Agent。选择桌面来源时，使用对应客户端当前登录账号和已选模型，不要求个人助理重复保存 API Key：

| 插件 ID | ABWeb 显示名 | 模型调用方式 |
| --- | --- | --- |
| `workbuddy` | WorkBuddy | 使用 WorkBuddy 当前模型；插件把模型请求与普通任务派活分开调度 |
| `qwenwork` | 千问办公 | 使用千问办公当前账号和模型；复用其桌面通信，不向普通聊天会话混入个人助理上下文 |
| `doubao` | 豆包 | 使用豆包当前账号和模型；模型调用与普通桌面对话隔离 |
| `dsh` | DeepSeek Harness | 使用 DSH 当前模型配置；通过专用调用模式返回结构化决策 |
| `chatgpt` | ChatGPT | 使用 ChatGPT 客户端当前账号和模型；模型调用与普通桌面对话隔离 |
| `claude-cli` | Claude CLI | 复用 CLI 用户级默认模型和登录；结构化输出模式关闭原生工具、hooks、MCP，并传播取消 |
| `codex-cli` | Codex CLI | 复用 CLI 用户级默认模型和登录；通过专用 JSON 输出模式返回结构化决策 |
| `openai` | OpenAI 兼容接口 | 使用现有 `endpoint`、`model`、`apiKey` |

五个桌面插件都需要提供配套设计中的 `modelProvider.complete` 专用入口。原生支持结构化输出的来源直接使用原生接口；普通文本来源通过提示协议和完整 JSON 校验转换为统一决策，不以缺少原生 JSON Schema 为由排除这五个来源。个人助理继续执行现有工具循环，模型插件不获得 `RequestManagement`。

调用使用独立模型会话和插件队列，不能把内部提示追加到用户正在进行的任务。需要切换桌面会话的插件，先等待目标任务结束并确认没有用户输入，再进入内部模型会话；结束后仅在活动会话仍归本次调用所有时恢复。模型调用不能借用用户会话的停止按钮，不能通过重启桌面进程来取消。

原有 `modelInput` 和 `modelInputGuard` 表示 Claude 专用无工具输入保护，继续保留严格语义；新的通用模型能力另行声明，不把“可以聊天”当成“已禁用原生工具”。五个桌面客户端的原生工具约束和取消方式由各自适配器负责并报告实际能力，不能仅靠提示词声称隔离成功。

五个桌面插件完成适配且 ready 时，ABWeb 五项都应可选。模型来源调用失败时返回具体插件和阶段，例如排队、连接客户端、提交请求、等待响应、结构化响应校验；不能折叠为“API 不可用”。旧核心缺少通用调用保证时拒绝新模式，已验证的 Claude 兼容路径继续按原保护判断。

选择任一桌面 Agent 时沿用该客户端自己的登录、模型和基础配置，不在个人助理配置中复制模型密钥。Claude CLI、Codex CLI 也沿用用户级默认模型；不能把模型配置成功等同于真实调用成功。

首期表单不编辑 `aid`，AID 关联继续通过 AUN 身份页完成。远程 Ability、Owner 共享上下文等既有高级配置本轮不新增表单，但保存基础配置必须保留它们，不能清空未展示字段。

### 4.3 配置 API、反馈和权限

- 读取现有 `GET /api/plugins/<id>/config`，保存使用现有 `PATCH /api/plugins/<id>/config` 合并语义。
- 按行整理白名单，移除空行和重复项；最终由服务端 Schema 校验。不自动填入当前 Peer，也不增加通配符授权。
- 不把脱敏占位符 `******` 或未填写的密钥提交为新密钥；不把接口返回配置整体回写。
- 可选模型字段未填写时不提交空字符串；已有值保持不变。切换来源不会自动删除另一来源的配置。
- 保存期间禁用提交按钮；失败时保留输入并显示具体错误，成功后显示结果并刷新列表。若返回需要重启，则明确提示，不能报告已生效。
- 沿用 ABWeb 配对及登录权限。密钥不写入浏览器持久缓存、提示、日志或文档；管理能力仍由核心按可信 AUN 来源及白名单授权。

## 五、打包与发布边界

独立包和核心整包都从原 `personal-assistant` 目录构建，包含同一插件 ID。新包的 npm 名称为 `agent-bridge-pa`；独立包不能依赖仓库中的兄弟目录。发布预检必须实际加载入口，避免只检查文件存在。

新包版本、两份 manifest 和运行时版本保持一致；以发布前 registry 和现有测试版本确定下一版本，不降低本地已安装版本。ABWeb、通用模型接口涉及的核心及七个来源插件按实际改动发布新版本，禁止覆盖已发布版本。

核心最低版本不能直接沿用旧包的 `>=1.0.37` 声明。发布前以实际包含可信管理上下文、包 ID 解析和通用模型接口的核心版本确定下限；旧核心不兼容时明确提示升级。Claude 模式原有 `modelInputGuard` 保护继续保留。

发布顺序为：兼容核心与 ABWeb → `agent-bridge-pa` → registry 与搜索目录验证 → 独立安装及运行验证。npm 账号和令牌只从现有本机配置读取，不进入仓库或输出。

## 六、实施涉及范围

| 位置 | 责任 |
| --- | --- |
| `src-ts/plugins/personal-assistant/` | 保留唯一运行实现，增加模型来源选择和统一结构化推理调用 |
| `plugins/personal-assistant/`、`packages/personal-assistant/` | 修改 npm 包名为 `agent-bridge-pa`，保留运行时清单 ID `personal-assistant`、Schema 及中文说明 |
| `scripts/build-packages.mjs`、`scripts/publish-packages.mjs` | 保留原目录，按真实 npm 包名选择发布目标，检查随包清单及入口 |
| `src-ts/plugins/abweb/public/`、ABWeb 包版本声明 | 配置按钮、对话框、保存反馈及生成的浏览器资源 |
| `tests-ts/bundled-package.test.ts`、`tests-ts/platform-integration.test.ts` | 原目录下新包名的打包、加载及控制 API 集成验证 |
| `src-ts/plugin-manager.ts`、`src-ts/plugin-catalog.ts`、`src-ts/control-server.ts` | 统一解析显式包 ID，处理重复安装与来源替换，提供通用模型来源查询及内部调度 |
| `src-ts/plugin.ts`、`src-ts/plugin-manifest.ts` | 模型能力、请求和结果的最小协议，保留旧插件兼容性 |
| `src-ts/plugins/workbuddy/`、`qwenwork/`、`doubao/`、`dsh/`、`chatgpt/` | 五个桌面 Agent 的专用模型请求、结构化输出及用户会话隔离 |
| `src-ts/plugins/local-cli/` | Claude CLI、Codex CLI 的模型请求统一适配和取消传播 |
| ABWeb 与目录相关测试 | 表单保存、密钥保留、错误反馈、发现和安装状态验证 |
| `README.md`、独立包 README 与发布说明 | 安装位置、配置路径、首次安装和自动更新区别 |

具体实施计划在本文评审完成后单独编写，本轮不执行代码修改。

## 七、验收标准

1. 独立包名为 `agent-bridge-pa`，核心整包仍包含 `plugins/personal-assistant`；在隔离目录中可以加载，包名、映射后的插件 ID、manifest 和版本匹配。
2. 旧 `personal-assistant` 的加载、配置与已有 AID 关联不变；安装新包不会自动迁移或覆盖旧状态。
3. npm registry 和实际 `/api/plugins/catalog` 均可查到新包；ABWeb 能安装，失败时保留准确状态和错误。
4. ABWeb 能在未启动时配置个人助理；模型来源动态生成，未就绪项显示原因；保存白名单和模型字段不会覆盖密钥、AID 或未展示的高级配置。
5. WorkBuddy、千问办公、豆包、DSH、ChatGPT 五个桌面来源都能从 ABWeb 选择；每个来源都用其当前登录的真实模型得到可解析的结构化决策，并通过 AUN 取得正确回复。
6. 五个来源的个人助理模型调用均不打断或污染用户当前桌面会话；取消请求可传递到目标操作；不支持的状态返回具体错误阶段。Claude CLI 和 Codex CLI 也遵循相同的模型调用契约。
7. 用现有可信 AUN 测试入口取得个人助理真实回复，并至少调用一个白名单 Agent；白名单外请求被拒绝。以对端收到的实际内容验收，不能只看 `ready` 或发送成功。
8. 验证可信提供者与三种更新策略，包括升级失败回滚；日志能区分下载、校验、安装、重载和消息处理阶段。
9. `.246` 真机验证前核对进程来源、计划任务入口、更新策略和当前配置并备份；只运行一个 daemon，不因验证关闭用户桌面任务。
10. 实现阶段完成构建、相关测试、包预检和 `git diff --check`，另存验证记录；真实未测部分如实列出。

## 参考

- [个人助理原设计](2026-10-26-personal-assistant-agent-design.md)
- [个人助理扩展设计](2026-10-26-personal-assistant-extensions.md)
- [Claude CLI 模型来源设计](2026-10-27-personal-assistant-claude-cli.md)
- [通道管理页面设计](2026-10-10-channel-management-pages-design.md)
- [个人助理与 ABWeb 通用模型管理设计](2026-10-28-personal-assistant-model-providers-design.md)
