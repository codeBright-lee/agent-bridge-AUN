# Bridge 定向发现与独立 AUN 命令实施计划

日期：2026-11-20（北京时间，按最新方案修订）。依据：[已确认的方案](2026-11-19-ai-steward-bridge-discovery.md)。EvolCore 当前只读基线为 `d64539ff36c23dad3bb9583ec5d7369ba1b57f60`。本计划区分已实现、本地验证和真机验收，未执行的任务不得勾选。

## 1. 目标与边界

Owner 在私聊中对 EvolCore 管理的 `devproj.agentid.cn` 说“用 246 上的 WorkBuddy 总结代码”时，devproj 使用自己的 AUN 工具读取 Owner 路由资料，唯一找到 `bridge246.agentid.cn`，再定向查询及调用。不在 devproj 环境安装 mab，不导入或接管其身份，不群发探测。

本工程 AUN 插件负责同步可检索用途、维护 Owner 确认的主机路由、验签和归属核验，以及本工程自身的 mab 等价命令。Bridge 无需安装或运行 EvolCore。外部 devproj 可以继续在 EvolCore 运行，这是两端独立的含义。

代码只修改 `src-ts/plugins/aun/` 及对应 AUN 回归测试。EvolCore、ACP-APP 只读；不修改共享核心、其他插件、manager 或 personal-assistant。现有 `allowedPeers`、`allowedAgents` 和绑定撤销检查保持；本轮不能宣称实现“全部同 Owner Agent 自动免绑定”。

文档和代码按阶段分别提交，只包含当前任务文件。当前 main 中存在其他任务的未提交及未跟踪文件，不暂存、不清理、不覆盖。临时文件使用当前 `$TMPDIR`。不生成攻击性测试或利用载荷，不在日志、文档和提交中保存凭据。

## 2. 源码核对与复用点

| 文件或链路 | 当前实现 | 本计划的处理 |
| --- | --- | --- |
| `src-ts/plugins/aun/owner-directory.ts` | authoritative 名录读取、Owner/摘要校验、条件版本写入及冲突重试 | 复用标准名录结构；只向已核验联系人的标准 `remark` 追加 Owner 确认的主机称呼 |
| `src-ts/plugins/aun/index.ts` 的 `refreshOwnedProfile()` | 验签和当前归属通过后同步标准名片资料 | 将签名 `description` 同步到标准联系人资料，保留 Owner 名称、备注、范围和屏蔽项 |
| `src-ts/plugins/aun/directory.ts` | list、show/info 精确匹配和分页 | 扩展查询面，独立保存本工程备注、团队和屏蔽资料；固定输入比较 ec 基线 |
| `src-ts/plugins/aun/index.ts` 的 CLI 路由 | 动态 `mab aun` 命令、已有管理身份检查和 JSON 结果封装 | 增加 bridge/message/ability 子命令，复用认证，不开放匿名管理写入 |
| `src-ts/plugins/aun/ownership.ts` | 强制刷新名片并核验新鲜 Owner 共识 | 复用到路由登记与解析，不以配置或名录文本授予 Owner 权限 |
| `src-ts/plugins/aun/agentmd-menu.ts` | 本地已连接身份的名片读取和 Owner 发布校验共用 | 公开名片远端 get 使用只读独立路径；不放宽 put/set 权限 |
| `src-ts/plugins/aun/fs*.ts` | 原生 AUN FS、完整对象读取和基础 CLI | 核对 max-bytes、输出及错误差异，补本流程需要的等价项 |
| `src-ts/plugins/aun/peer-messaging.ts` | 加密发送、幂等请求账本、认证回包关联 | 复用账本；文本回复不直接标成业务完成，未知状态不重发 |
| `src-ts/plugins/aun/thread-*.ts` | 独立话题、历史及摘要 | 复用自身索引，核对 list/show/history/summary show 的对齐差异 |
| `tests-ts/aun-directory.test.ts`、`aun-owned-profiles.test.ts` | 名录与资料同步回归、SDK fixture | 扩展现有 fixture，新增定向路由专项；临时目录使用 TMPDIR |

功能对照仅只读核对 EvolCore 当前提交 `d64539ff36c23dad3bb9583ec5d7369ba1b57f60`。`cc-aun-bridge` 使用标准签名名片字段，`exttype` 仅在源名片已有时保留；内部联系人行使用名字、备注名、AID 三列。不得复制其运行配置、身份或缓存；不为 Bridge 路由新增 EvolCore 没有的 contacts 字段。

## 3. 阶段一：用途同步、路由登记和精确解析

这是外部 devproj 无 mab 定向发现所需的首个可交付增量。该阶段不以本机解析成功代替外部真机互通。

### 3.1 最小回归

- [x] `tests-ts/aun-owned-profiles.test.ts` 覆盖已验签标准 description 同步、过期投影清理，以及 Owner 手工名称、备注、范围和屏蔽状态保持。
- [x] `tests-ts/aun-bridge-discovery.test.ts` 覆盖标准 remark 路由、签名 description 用途、相似主机边界、歧义和未核验联系人拒绝。
- [x] 覆盖零匹配、读取失败、签名用途未同步、Owner 变化、屏蔽、范围变化和发现期间无消息发送。
- [x] 唯一候选才读取该目标名片；发现阶段不遍历或联系其他 Agent。
- [x] 登记测试覆盖 Owner 鉴权、条件版本冲突重试、幂等回读、长备注保留及用途核验失败不写入。

### 3.2 数据和命令契约

继续使用 Owner Storage `/data/directories/v2/contacts.json` 的既有联系人字段。签名名片 `description` 说明桌面桥接用途并同步到 Owner contacts；Owner 确认的主机称呼追加至标准 `remark`，例如 `246桌面桥接`。内部联系人生成行是 `名字 | 备注名 | AID`，devproj 可用 `ec directory info` 核对 description，再用 `ec aid agentmd get` 验签。路由不依赖 `exttype`，不添加 `bridge_route` 或其他自定义 contacts 字段。

备注别名按全半角、零宽字符、空格和大小写规则规范化后匹配，解析必须唯一命中一个有效的 Owner 内部联系人。登记入口先验签并取得最新 description，在同一次条件版本写入中同步标准 description、追加标准 remark，保留原备注、权限、屏蔽状态和其他联系人；不提供自定义路由撤销操作，Owner 可通过既有名录管理方式维护标准备注。

本工程拟提供：

```text
mab aun bridge register <BridgeAID> --alias <联系人备注名> --self <已连接OwnerAID> --json
mab aun bridge resolve --host <主机标识> --self <本工程已连接AID> --json
```

登记必须在已认证的本机管理入口执行，`--self` 必须是本工程当前已连接的 Owner 身份，并核验目标的当前 Owner、名片签名和描述。不得用任意 `--self` 接管 devproj、自动加载外部私钥或替换失败身份。缺少 Owner Storage 写权限时返回错误，不把本地缓存当远端登记成功。

`resolve` 只读完整名录，执行范围、屏蔽、用途和备注匹配；唯一目标再验签并核验当前归属及联系人 description 一致。保留 `{ok,message,data}`，成功含 aid、hostAlias、ownerAid、名录来源/版本及核验状态；失败含 `data.code` 且退出码非零。错误至少区分 `BRIDGE_NOT_REGISTERED`、`BRIDGE_AMBIGUOUS`、名录不可读/无效、归属未确认及用途不符。可执行性、在线状态与调用授权不混进定位成功。

实施文件：扩展 `owner-directory.ts`、`index.ts`、`bridge-discovery.ts` 及对应 AUN 测试。写入沿用条件版本与重试规则；不增加 EvolCore contacts schema 不存在的字段。

### 3.3 外部调用方资料

- [x] 交付文档说明 devproj 使用自己的 directory、agentmd、ecmsg；不要求其执行 mab 或安装 Bridge 专用技能。
- [x] 标准 remark 生成内部联系人行，`ec directory info` 获取标准 description，目标名片重新验签，无需自定义 contacts 字段或额外文件读取流程。
- [x] 名录读取失败、范围不符、未核验、歧义或签名用途不符时停止，不选择首条、不群发探测、不伪造身份。
- [x] 区分资料发布、devproj 名录生成和真实调用；不修改 devproj 配置或冒用其身份。

## 4. 阶段二：mab 名录查询等价

- [ ] 扩展 `parseDirectoryCommand()`：refresh/list/info/find/show/blocked；list 位置关键词、多组 filter、type/scope/owner、过滤后分页；保留已发布 show 别名兼容。
- [ ] 同组 filter 为 OR，多组及位置关键词为 AND。支持名称、AID、描述、exttype、Owner 与本地备注；名称归一和精确优先的多结果/模糊匹配按固定基线验收。
- [ ] internal 对 Agent 要求 Owner 匹配及 owned 核验；pa-team 使用 open_pa_context 与核验状态；my-agent-team 使用本工程自己的名单，保留顺序、上限和残留成员诊断，不能读取 EvolCore config.team。
- [ ] 本工程 AUN 数据目录按当前 AID 保存快照、备注、团队和本地屏蔽；不存在或无效时显式诊断，旧快照不能表示刷新成功。写文件采用原子更新及边界校验。
- [ ] refresh 返回真实 pulled/regenerated 状态；blocked 合并 Owner 与本地屏蔽并标来源；精确查询失败返回结构化 NOT_FOUND 和相近候选。
- [ ] 保持 JSON 外壳，业务字段放 data，同一输入只剥离外壳即可比较基线的结果、顺序、分页、matchedBy/matchKind/truncated/synced 等字段。
- [ ] 增加 AUN 查询专项，包括读取失败、离线、Owner 变化、多页、备注及未知类型保留；先验证最小失败，再实现和回归。

实施文件：`directory.ts`、`index.ts`，按需新增 AUN 内部的查询/文本归一/本地资料模块及对应测试。不改变 shared CLI 路由；沿用已有 mab directory 转发到 AUN 插件的入口。

## 5. 阶段三：远端公开名片、FS 和话题读取

- [ ] `mab aun agentmd get <任意合法AID>` 读取并验签公开名片，不要求目标为本机连接，不导入目标身份；返回正文、来源、摘要及核验信息。
- [ ] put/set 继续受原已连接身份和 Owner 发布校验限制，新增公开 get 不改变 Menu、写锁和受保护字段。
- [ ] `mab fs cat` 对齐本流程使用的 authoritative 和 max-bytes，校验完整对象的路径、版本、大小、哈希及 UTF-8；超限返回错误，不提供截断正文。
- [ ] 固定样例比较 ls/stat/cat/find 的参数、分页、输出、失败含义；只修正本方案需要且有测试的差异，不全局重构文件系统。
- [ ] 对照 `mab aun thread list/show/history/summary show` 的范围、游标及字段；只读本工程历史，不引入外部 thread 索引。
- [ ] 运行远端名片、既有发布、FS 和话题专项，确认公开读取与身份管理权限没有混用。

## 6. 阶段四：本工程消息 CLI 与正式 Ability 查询

- [ ] 增加 `mab aun message send/query` 参数解析、认证管理入口和连接选择，复用 peer-messaging 的加密发送、持久请求账本及回包校验。
- [ ] CLI 发送允许本工程获准身份，不能直接绕过原限定 personal-assistant 的内部端口；通过 AUN 内部共用函数接入，保留旧端口限制及其回归。
- [ ] send 保存原请求、Caller、接收 AID、话题和目标对应关系；query 只查原账本，不触发发送。明确 pending/unknown/投递完成/实际业务结果，文本消息不冒用 Ability 终态。
- [ ] 附件只读取原认证请求的真实关联结果；拒绝查询无关身份或不存在请求。超时不重发，不自动换桥或换桌面。
- [ ] 在 AUN 插件内提供 `mab aun ability remote list/info/discover/devices/call/result`。先读取实际 well-known 及 detail_ref，目录、wire、契约分别校验；不将 manager /abcall 声称为正式 Ability。
- [ ] Ability list 支持 search/limit/page，info 返回所选契约和使用说明，devices 只查同一有效发现证据；call 依据实际 schema 和设备选择，result 只查原请求。拒绝、待确认、未知和失败结构保留。
- [ ] 不修改或新增依赖 personal-assistant 插件。可只读研究既有客户端，但 AUN 插件发布物须自包含，不能通过 ec 或其他插件运行。
- [ ] 增加各 CLI 最小可运行验证及专项回归；功能对照存在缺口时在任务表中保留未完成，不能将同名入口等同功能相同。

## 7. 构建、提交与 .246 真机验收

每个代码增量先运行构建及相关 AUN 专项，完成本地验证后提交，再将对应提交构建的 AUN 插件部署到 `.246` 的隔离测试实例。不得替换未经验证的在线产物，不重启承载当前会话的实例。

本地基本命令：

```sh
npm run build:packages
node --test dist/tests-ts/aun-bridge-discovery.test.js dist/tests-ts/aun-directory.test.js dist/tests-ts/aun-owned-profiles.test.js dist/tests-ts/aun-evolcore-isolation.test.js
git diff --check
```

随实施补充 agentmd、fs、thread、peer-messaging、Ability 对应专项文件，不能引用尚未创建的测试声称通过。完成阶段四后运行完整 npm test；如出现与本轮无关的失败，保留输出并定位，不修改其他任务文件来掩盖问题。

.246 先按 AGENTS.md 指定密钥执行只读 hostname 探测，核对主机、安装版本、进程、端口、真实 AUN 连接及可用桌面。之后按以下顺序验收：

1. 在隔离测试实例加载已提交的 AUN 插件，记录提交、包 SHA-256、实际加载路径和版本；现有线上状态及回滚入口先核对。
2. 使用获准的 Owner 管理连接，将主机称呼追加至目标标准 remark；签名 description 同步后回读确认；重复登记幂等，且不创建管家绑定、不修改访问权限。
3. 使用多个普通 Agent、多桥、相似别名及跨页候选测试唯一定位；检查发现期间没有 message.send，也没有遍历其他主体的名片。
4. 在无 EvolCore 的本工程环境执行 mab 等价发现与查询；失败状态不依赖 EvolCore 缓存或命令兜底。
5. 外部无 mab 场景需由 devproj 自己的真实会话执行：Owner 私聊提出任务，devproj 从现有 ec directory 的内部联系人和详情核对唯一目标，验签后通过自己的 AUN 通道查询目录并提交一次 WorkBuddy 只读任务。不能由本机代发冒充 devproj；未完成该场景时报告“外部闭环未验收”。
6. 检查返回的 bridgeAid、workbuddy 桌面、Caller、原话题、最终正文与附件关联。桥离线、未授权、无桌面、别名冲突各自如实失败，不跨桥重复执行。

真机证据保存到 `docs/verification/2026-11-19-bridge-discovery-*.md/json`，记录实际命令、结果、失败及跳过原因。不要保存私钥、token 或完整敏感用户内容。

## 8. 发布与非本轮权限改造

代码实施和真机测试不等于授权立即发布 npm。若进入发布，按 AGENTS.md 完整门槛执行：版本高于 registry/main/测试主机最高值、清单和锁文件一致、完整测试、build:packages、预检、pack 检查、隔离安装加载、指定真机闭环，再发布、复核完整性、记录 release、创建附注标签并推送。任何必要环节不通过则停止发布。

完全免绑定、请求级最小权限仍涉及宿主与 manager；当前只能修改 AUN 插件，不能通过临时改 allowedPeers、伪造 Caller 或借用 Owner 绕过。此部分不在本计划允许的代码改动中，以设计文档第 9 节为依据单独处理工程边界。

## 9. 完成判据与进度

| 阶段 | 完成判据 | 当前状态 |
| --- | --- | --- |
| 实施计划 | 文件、命令、测试、外部接入和发布边界清楚，提交并交付 | 已完成；计划提交 `65445ec` |
| 一：路由基础 | 标准 description 同步、Owner 标准 remark 追加登记、唯一解析、签名用途与无群发回归通过 | 初版提交 `7f5f797`；2026-11-20 修订移除自定义路由字段，当前本地验证中 |
| 二：名录等价 | 对应固定输入的匹配、范围、分页、字段及错误语义一致 | 已完成；提交 `d6200de`、`3340b5b`、`05f5fc1`，本地回归通过 |
| 三：资料读取 | 任意远端验签名片、相关 FS 和话题差异补齐且回归通过 | 已完成；提交 `8921e88`、`75e8d2b`、`4ef3bf0`，本地回归通过 |
| 四：本工程调用 | 消息及 Ability CLI 的实际功能、认证、关联、未知状态验证完成 | 已完成；提交 `8faa4a3`、`a7e43a9`、`505b50c`、`9d6e026`、`6e825ee`、`3dc129f`、`0eb136e`，本地回归通过 |
| 真机 | .246 与外部无 mab 的 devproj 分别完成真实闭环 | 部分完成：`.246` 候选 `1.0.76-test.20261119.2` 在隔离实例加载成功，Owner 名录读取成功并精确拒绝未登记路由（`BRIDGE_NOT_REGISTERED`）；当前 manager AID 与 Owner 名录目标 AID 归属不同，外部 devproj 闭环未验收 |
| npm 发布 | 用户实际要求发布且满足全部门槛 | 未执行 |

### 9.1 2026-11-19 实施复核

阶段一至四的代码已由多 Agent 分工完成并合入 `main`。当前本地验证为 `npm test` 2288 个测试（2264 通过、24 跳过、0 失败），`npm run build:packages` 和 `git diff --check` 均通过。`.246` 已加载提交 `bd2033b` 对应的隔离候选，Owner 名录读取成功但 `bridge246.agentid.cn` 尚未登记 `desktop-bridge` 与 `246` 路由，因此返回 `BRIDGE_NOT_REGISTERED`；线上实例、绑定和桌面调用均未改变。实时共识显示 `.246` 的接收管理 AID `bridge246-verify-1116-v2.agentid.cn` 归属 `bridge246.agentid.cn`，与 `lihui7` 名录中的 `bridge246.agentid.cn` 是不同 AID 层级。外部 `devproj` 闭环仍未验收，详见 `docs/verification/2026-11-19-bridge-discovery.md`。

### 9.2 2026-11-20 标准资料修订

上述 9.1 是历史验证记录。本轮按最新 EvolCore `cc-aun-bridge` 名片及名录生成源码修订阶段一：不要求 `exttype`，不再新增或读取 `bridge_route`；只用既有 `remark` 和已验签 `description`。`.246` 线上 manager 已由 Owner 改为 `bridge246.agentid.cn`，其实际资料同步和 devproj 内部联系人生成需重新核验；旧字段缺失不再作为阻塞原因。用户给出的 `access` 只是准入示例，不复制其中的 AID，不修改实际准入配置。

阶段完成时更新本表和勾选项，并在同一相关提交中记录验证命令及结果。不得把部分阶段完成写成整套功能已交付。
