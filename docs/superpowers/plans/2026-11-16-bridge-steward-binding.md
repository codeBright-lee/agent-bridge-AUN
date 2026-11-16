# Bridge 上级管家绑定实施计划

> **给执行代理：** 使用 `subagent-driven-development` 逐任务实现，完成后先核对规格，再审查代码质量；独立文件可交给多个子代理，集成与写入操作顺序执行。步骤使用复选框记录。

**目标：** 在 AUN 插件内完成邀请、申请、本机确认、白名单保存、可移植技能材料与撤销，让标准 AUN Agent 后续可以通过 manager 调用本桥桌面，无 EvolCore 运行依赖。

**架构：** `bridge-binding.ts` 负责串行、原子持久化的状态账本和固定技能材料；`AunMenu` 提供受限联系人准入操作；`index.ts` 负责协议和宿主控制 API 集成。宿主只补 manager 来源拦截和目录权限裁剪；页面复用插件命令 API。远端技能持久导入由调用端原生接口执行，Bridge 仅记录自报就绪。

**技术：** TypeScript、Node.js `crypto/fs`、现有 AUN SDK、`qrcode`、`node:test`、原生浏览器 JS。

依据：[设计方案](../specs/2026-11-16-bridge-steward-binding-design.md)。禁止修改 EvolCore、Android App、manager 插件和桌面插件。只提交本轮文件，不包含工作区原有其他文档。

---

## 文件与接口边界

| 文件 | 职责 |
| --- | --- |
| 新增 `src-ts/plugins/aun/bridge-binding.ts` | 账本类型、凭据摘要、状态迁移、限流、稳定技能模板、仅生成资料而不执行平台命令 |
| 修改 `src-ts/plugins/aun/menu.ts` | `bindingAccess`、`grantBindingAccess`、`removeBindingAccess`，复用现有队列、Owner 校验与原子保存 |
| 修改 `src-ts/plugins/aun/index.ts` | 本机命令鉴权、Bridge 快照、配置保存回读、加密私聊命令分流、执行前状态校验、健康详情 |
| 修改 `src-ts/plugin-manager.ts`、`src-ts/control-server.ts` | manager 来源与目标检查、授权桌面目录裁剪；配置串行条件保存与版本传递 |
| 修改 `src-ts/plugins/aun/public/{index.html,app.js,style.css}` | 邀请、二维码、确认、列表、技能下载和撤销 |
| 修改 `packages/aun/{package.json,README.md}`、同步包清单/锁文件 | `qrcode` 直接依赖、中文使用说明；不预定正式发布版本 |
| 新增专项 `tests-ts/aun-bridge-*.test.ts` | 状态、菜单、入站、命令、页面、包独立加载 |
| 修改 `tests-ts/manager-ingress.test.ts` | 宿主拒绝未授权 Peer 与目录不泄漏 |

状态记录最少包含 `invitationId/tokenHash/bridgeAid/bridgeAlias/ownerAid/association/createdAt/expiresAt/state`，申请后另有 `callerAid/bindingRequestId/requestedAt/confirmationExpiresAt`，批准后另有 `bindingId/boundAt/addedPeer/addedContact/callerSetupStatus`。关联标识取现有 `binding_times`，旧记录没有时间时固定为空字符串，不补造新时间。

菜单接口约定：

```ts
bindingAccess(aid: string, peer: string): Promise<{
  ownerAid: string; target: string; allowed: boolean; explicit: boolean; blocked: boolean;
}>;
grantBindingAccess(aid: string, peer: string, ownerAid: string, target: string): Promise<{ added: boolean }>;
removeBindingAccess(aid: string, peer: string, ownerAid: string, target: string): Promise<void>;
```

`allowed` 复用聊天准入语义；`blocked` 包含 `allow_from`、本地 `deniedAids` 和可读取目录的屏蔽项。无策略的旧开放身份保持无策略，`added=false`。写入前后核对 Owner/target，撤销只删除账本明确记录由本流程新增的项。

命令 API 沿用 `{protocolVersion:1, argv:["pair", ...]}`，输出 `{ok,message,data}`。创建 `data` 提供 `{invitation,command,temporarySkill,qrSvg}`；`invitation` 包含 `type:"agent-bridge.bind",schemaVersion:1,invitationId,token,bridgeAid,bridgeAlias,expiresAt`。列表 `data` 为 `{records:[...]}`，记录以 `bindingState` 对外展示，包含确认页所需权限，不返回凭据摘要或明文。技能 `data` 为 `{name,templateVersion,files}`，`files` 仅允许 `SKILL.md`、`references/connection.json`、`references/catalog.json`。目录模板明确 `observedAt:null` 与空数组，调用端必须用安装时真实 `/ablist --json` 结果填入。

## 任务 1：绑定账本与技能材料（子代理）

- [x] 在 `tests-ts/aun-bridge-binding.test.ts` 写普通数据测试：创建仅落 SHA-256 摘要；一个有效邀请；首次申请锁定；同来源幂等、异来源拒绝；两个独立 10 分钟期限；重开账本不续期；损坏文件失败且不覆盖；撤销终态；来源/全局/状态限流；技能名与身份组合稳定、技能文件无 token。
- [x] 运行 `npm run build && node --test dist/tests-ts/aun-bridge-binding.test.js`，确认新模块缺失导致失败。
- [x] 实现 `BridgeBindingStore.open(path)`，注入可控时钟；`create/request/list/status/approve/reject/revoke/ready` 串行执行，使用临时文件、`mode:0o600` 与 rename。凭据 `randomBytes(32)`，只保存 SHA-256，固定长度 `timingSafeEqual`。读取校验所有安全相关字段、重复 ID 和状态必需字段，拒绝损坏账本。
- [x] `approve` 接收集成层回调，在保存 `applying` 后由回调写联系人和 manager 配置、回读，再保存 `bound`；失败保存 `failed`，不能远端恢复。`revoke` 先保存终态再调用清理回调。独立授权保留；失效记录不恢复成 bound。
- [x] 固定技能正文包含身份核对、实时目录、桥别名选择、结果等待、未知状态不重发、终态停止和持久技能接口边界；使用 JSON 序列化连接资料，不能插入可执行 shell。模板不伪造能力。
- [x] 重跑专项通过；规格核对后进行代码质量审查，修复后提交 `新增管家绑定账本与技能材料`。

## 任务 2：联系人受控授权（新子代理）

- [x] 在 `tests-ts/aun-bridge-menu.test.ts` 使用现有 menu 测试端口模拟：旧开放不写策略；受限联系人合并允许项；重复批准不重复添加；明确禁止项不能解除；Owner/target 变化失败；撤销只移除指定项，其他配置不变。
- [x] 先运行构建与专项确认缺接口失败，再在 `AunMenu` 加入上述三个方法，复用 `mutate/save/isBlocked/current/allowsChat`，不直接外写 `access-policy.json`。
- [x] 执行 `npm run build && node --test dist/tests-ts/aun-bridge-menu.test.js dist/tests-ts/aun-menu.test.js`。规格审查、质量审查后提交 `新增绑定流程的联系人准入接口`。

## 任务 3：宿主来源与目录权限（新子代理）

- [x] 修改 `tests-ts/manager-ingress.test.ts`，用普通非白名单 Peer 发 `/ablist --json`，计数 manager `handle` 未执行；非空 `allowedAgents` 时名单外桌面及能力均不出现；已授权但未就绪桌面仍能诊断。
- [x] 运行 `npm run build && node --test dist/tests-ts/manager-ingress.test.js` 确认新断言失败。
- [x] 在 `src-ts/plugin-manager.ts` 的 manager 入站分发前检查可信 AUN、当前 manager 的具体 `allowedPeers` 和 recipient AID，失败直接回复；不创建会话或归档任务。无显式 `config.aid` 的旧部署必须由就绪可信 AUN 的唯一当前关联确认接收身份。现有请求管理 API 的再次检查保留。在 manager `listAgents()` 遍历前按 `allowedAgents` 裁剪，空列表保留所有受支持桌面。
- [x] 配置 GET 增加 `_revision`；PATCH 兼容原正文并支持 `{_expectedRevision,_changes}`。所有同插件配置保存共用串行锁，条件保存重读当前版本、冲突返回 409 不写入。测试并发只能成功一次、过时版本不覆盖其他字段。
- [x] 执行 manager 专项与 `tests-ts/plugin-manager.test.ts`。规格审查、质量审查后提交 `收紧管理员入站与目录授权`。

## 任务 4：AUN 协议与批准集成（新子代理）

- [x] 新增 `tests-ts/aun-bridge-protocol.test.ts`，复用 AUN 测试 fixture 和 `receiveAunMessage`：无联系人准入的申请仅登记绑定；认证 sender 不一致、未加密、群、附件、来源过滤失败不分发；绑定 ACK/终态以相同 Bridge AID 加密直发，无 thread_id。
- [x] 增加命令测试：`pair` 必须有管理来源；批准/拒绝/撤销必须有 managementSession，写入前重验会话；create 只接受已连接、单一 manager 关联与已确认 Owner；不能自动创建/连接身份。
- [x] 在 `index.ts` activate 加载账本，损坏则记录健康异常并阻断全部 manager 入站；停用清理引用。注册命令帮助和 `pair` 分支；二维码 `qrcode.toString(JSON.stringify(invitation), {type:"svg"})`，不返回长期 token。
- [x] `pair approve` 先获取当前 manager 配置和菜单快照，串行 `applying`，先联系人后 manager `allowedPeers` 合并，经原控制 API 条件保存（读取 `_revision`、PATCH `_expectedRevision/_changes`）、重载并回读；复核 Owner、关联、管理会话及配置冲突。失败保持未完成，禁止自动回滚旧数组。
- [x] `pair revoke` 先终态阻断，再移除新增项；最后一个 Peer 时停止 manager，不能写空列表或占位符。回包失败保留真实状态，远端通过 status 恢复。
- [x] 在 normalize/去重后、文件和联系人准入前接入 `/bridge` 控制分支；从原始 payload 核对加密、from/to、群和附件；错误协议不落到普通执行。`status/help/skill/ready` 只能查询本申请/有效绑定。ready 仅记录自报状态。
- [x] 所有 manager 普通消息在进入队列与实际执行前核对绑定状态、Owner、关联和手工移除；只对本流程新增授权施加 gate，原有手工来源保留。对绑定管理来源明确拒绝 `/abaid create/bind`。
- [x] 健康详情暴露 `identityStoreSource` 和实际路径。绑定相关调用不启动 `ec/ecmsg`；保留原有路径回退且显式可诊断。
- [x] 运行新协议专项、所有 AUN 专项与 manager 回归；规格审查、质量审查后提交 `接入 AUN 管家绑定命令与授权流程`。

## 任务 5：页面、依赖与说明（新子代理）

- [x] 页面测试覆盖只选择已连接 manager 身份、创建/刷新/批准/拒绝/撤销、未报告就绪状态、复制邀请与下载临时技能、独立技能三文件下载、过期提示；现有身份管理保持可用。
- [x] 增加“上级管家”区域，复用命令 API 与 Bearer 管理登录；正文用 textContent，二维码 SVG 用 Blob URL，旧对象 URL 及时撤销。确认前显示真实 caller、owner、动态桌面范围及历史读取权限，显示禁止身份创建/改绑；无在途任务时操作提示。列表不显示凭据。
- [x] URL fragment 仅本地解析校验版本/结构并展示邀请，打开不发批准请求；未配置且未验证远程地址时使用邀请 JSON，不制造手机可达链接。不增加外部 CDN。
- [x] `packages/aun/package.json` 加入根包已有版本范围的 `qrcode` 直接依赖；同步锁文件与生成的插件包清单。中文 README 补命令、鉴权、路径来源及调用端持久技能边界。
- [x] 运行页面专项、`npm run build:packages`、`npm pack --dry-run --json`（工作目录 packages/aun）；在隔离目录安装并 require AUN 包，移除临时文件。规格审查、质量审查后提交 `新增管家绑定页面与独立包依赖`。

## 任务 6：全量验证、提交与真机（主代理）

- [x] 完整规格检查与独立代码审查，修复遗漏；运行 `npm test`、`npm run build:packages`、`git diff --check`，记录实际输出。仅使用无害数据，不生成攻击性 payload。
- [x] 更新本计划完成情况和 `docs/verification/2026-11-16-bridge-steward-binding.md`，明确本地、隔离包和真机证据；提交代码后才能部署。
- [x] 用 AGENTS.md 指定密钥对 `.246` 只读 `hostname` 探测，核对运行路径/版本/状态与在途任务；只部署已提交构建，不发布 npm。若必要验收无法执行，保留证据并停止部署或发布。
- [x] 真实 AUN：新 Peer 未授权拒绝 → 邀请 → 加密申请 → 有管理会话批准 → `/ablist --json` → WorkBuddy 无副作用任务结果 → 另一现场桌面结果 → AUN 重载/daemon 重启后再次调用 → 撤销 `revoked` 与拒绝新任务。不得修改 EvolCore 或 Android 工程。
- [ ] 调用端持久技能与新会话发现需要其真实原生接口；本轮未调用该接口，已列为未验收，未发送 `/bridge ready`，不能以 Bridge 模拟代替。
- [x] 真机通过后保存并提交验收记录；本轮不发布 npm、不升级其它主机、不创建正式发布标签。

## 当前执行状态（2026-11-16）

任务 1–5 已由多个实现子代理与只读审查子代理完成；规格和质量审查通过。新增来源精确清理、联系人管理会话最终写前核验、普通绑定 Peer 加密私聊门禁、配置 CAS、账本损坏/丢失拒绝均有回归。代码按本轮文件集中提交，不包含其他历史工作区文件。

最终完整 `npm test`：2065 项，2057 通过、0 失败、8 项 Linux 不适用的 Windows 测试跳过；包含 `build:packages`。AUN 与后台包预检、打包清单及隔离实际安装加载通过。首次全量曾遇到页面子代理尚在补充的 4 项红灯，修复冻结后已重新完整运行上述结果。详见 [验证记录](../../verification/2026-11-16-bridge-steward-binding.md)。

`.246` 已用提交后的候选通过 10 项真实检查：首次绑定后 WorkBuddy/DSH 各一次、AUN 重载后 WorkBuddy 一次、daemon 真实重启后 DSH 一次，共四次实际结果及入口计数核对；撤销返回 `revoked` 且新请求未进 manager/桌面。产品提交 `6cbca42`，脚本提交 `96475b6`。首轮脚本 runtime 端口问题已修正并提交，产品源码未变化；全新 state 重跑通过。候选进程已退出、原桌面会话恢复、在线后台健康，完整证据见验证记录及 JSON。

调用端原生持久技能导入及新会话发现尚未验收，页面仍为 VM 验证；不能将 Bridge 的 `bound` 或 `reported_ready` 视为双端完成。本轮不发布 npm、不替换在线后台、不升级其他主机。
