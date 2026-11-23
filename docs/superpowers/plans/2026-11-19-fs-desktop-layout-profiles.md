# 桌面布局 AUN FS 分发实施计划

> 执行者要求：使用 `executing-plans` 技能逐项执行、记录检查结果；用户明确要求子 Agent 执行时再使用 `subagent-driven-development`。所有步骤以复选框记录，完成一项验证后再进入依赖它的下一项。

**目标：** Owner 授权的发布端检测并验证桌面版本布局，以 `public` 发布到 AUN FS；其他 Agent 只读获取布局、验证兼容性，失败时正确提示升级或通知维护 Owner。

**架构：** 宿主统一管理布局来源、索引、缓存、退避、发布和通知；各桌面插件复用现有 CDP 客户端执行受限描述符的只读探测，保留各自的原生身份、草稿、任务提交与结果判断。先完成千问闭环，再逐个接入其余五个桌面适配器，不新建插件或 CDP 操作框架。

**技术栈：** 现有 TypeScript、Node.js、`node:test`、Ajv、`semver`、AUN SDK、各插件 CDP 客户端和 AUN FS。新增业务代码统一使用 TypeScript，不增加 Python、外部进程或 npm 依赖。

设计依据：[桌面 Agent 版本布局通过 AUN FS 分发设计](../specs/2026-11-19-fs-desktop-layout-profiles-design.md)，包含用户已确认的发布端、只读权限、兼容尝试和新旧版本引导。计划日期为北京时间 2026-11-19；2026-11-20 补充千问双机兼容验收，2026-11-23 继续实现并记录实际测试条件。

## 现状与执行边界

### 2026-11-23 实施检查点

- 继续使用独立 worktree 和 `feat/fs-desktop-layout-profiles` 分支。最新候选源码提交为 `a5e2f4c`，构建标记 `dirty:false`；未发布 npm、未替换三台机器的常驻后台、未合入主线工作树。
- 全部本地测试为 2406 项，通过 2381 项、失败 0 项、跳过 25 项。其中 24 项需要 Windows 环境，1 项需要托管会话不允许的跨文件系统临时目录。18 包发布预检和 10 个相关候选包的隔离安装、运行时入口加载通过。
- 千问新增独立安装版本读取器，交叉核对文件版本、产品版本和版本目录，避免把 `2.1.0.0` 当成完整构建号；不放松安装/运行身份一致性检查。`.246` 实测发现已安装 `2.1.0-26111906`，运行页面仍为 `2.1.0-26111801`，正确阻止发布。未重启桌面来改变现场。
- `.246` 的豆包和 DSH 只读布局检查通过；WorkBuddy 当前控件未匹配、ZCode 工作区不可见、ChatGPT 的 CDP 不可连接。隔离后台完成旧版→候选→重启→旧版回滚，配置持久化通过，原后台 PID `16404` 和桌面进程集合保持不变。
- `.246`、`.192`、`.225` 常驻 daemon 均为 `1.0.101`，更新策略均为 `auto-install`，相关插件均允许自动更新。候选版本高于已核对的 registry、主线及三台主机基线；更新器只读取 `latest`，当前尚无本轮自动更新成功的证据。
- `.246` 没有已连接的 `lihui7.agentid.cn` 发布身份。真实 Peer 首轮/续聊、公开 FS 上传与权限回读、通知送达及 Owner 确认保持未通过；不使用人类私钥代替授权连接。
- 本地实现与回归已经核实的步骤勾选完成；早期首次失败日志未独立保留的步骤不补造历史。涉及真实消息、公开 FS、整套部署或未具备测试条件的复合步骤继续留空。详细证据和剩余条件见[真机验收记录](../../verification/2026-11-23-fs-desktop-layout-profiles-real-hosts.md)。

### 2026-11-20 实施检查点（历史）

- 工作分支为 `feat/fs-desktop-layout-profiles`，工作树为 `.worktrees/fs-desktop-layout-profiles`；后续仍在此处开发，不修改其他 Agent 的主线工作树。
- 已实现任务 1—5 的主体、发布候选账本、受认证 Peer 验收上下文、条件上传、通知去重及管理页。新增功能已运行 61 项相关回归及独立包构建，全部通过；这不替代任务 11 的真实验收。
- 任务 8 的其余五个桌面适配器已分别接入并提交；历史和待选择交互不声明为独立布局验收操作。候选版本已分配；完整 npm 测试共 2400 项，通过 2375 项、失败 0 项、跳过 25 项，后者含 Windows 环境及外部集成条件限制。真机及升级验证仍待完成。
- 实机版本：`.246` 千问 `2.1.0-26111801`，`.225` 千问 `2.1.0-26111906`；后者较新，原双机旧新假设已失效。`.192` 后台可达，更新策略为自动安装，千问当前未就绪；`.225` 最近一次后台 HTTP 查询失败，需重新检查。
- 候选包版本须超过 `.246` 的 AUN `1.0.76-test.20261120.3` 与千问插件 `1.0.40-test.20261119.2`，并重新核对 registry、主线和三台机器。默认更新器只发现 npm 的 `latest`，仅打包测试版本不能声明自动更新成功。

- 按用户 2026-11-20 的最新指令，在独立 worktree `.worktrees/fs-desktop-layout-profiles`、分支 `feat/fs-desktop-layout-profiles` 工作，验收后再合并。执行前重新检查工作区，只提交本任务文件；不能覆盖其他终端正在修改的 ABWeb、AUN 或安装器文件。
- `bb91d5f` 已修复千问首页预分配任务 ID 并保存六个桌面适配器布局样本；这不是动态布局加载器。`.246` 的千问 `2.1.0-26111801` 仅证明布局读取和首页身份校验通过，尚未证明本轮 Peer 通信通过。
- `PluginContext.readAunFile` 当前只允许个人助理使用；`AunPlugin.readAunFile` 通过已连接身份读取授权文件，不能当作公开读取的证明。新增受限布局入口，不放宽原入口。
- `src-ts/plugins/aun/fs.ts` 已有公开读取、重定向校验、大小限制和 ACL 操作；公开读取中的 429/5xx 目前归为 `ACCESS_DENIED`，必须保留真实状态再判断是否重试。
- `AunPeerMessagingStore` 已有发送前落账、幂等请求号和发送结果未知的处理；`AunPlugin.peerConnection` 当前限制普通发送来源，不能为了通知把桌面插件接入任意发送入口。
- 本功能是本工程桌面兼容机制，不修改 EvolCore、ACP-APP 或它们的协议。若执行时需要参考这些仓库，先按用户既有要求拉取远端，再只读查看；不借此修改共享核心来适配外部协议。
- 所有新增注释、文案、文档和提交说明使用中文。不得输出凭据。新增测试只使用正常配置、合成状态和隔离权限检查，不生成攻击性负载。

## 千问双机测试矩阵

本计划的兼容性验收必须覆盖两台实际主机。`.225` 保留旧版千问办公，`.246` 使用新版千问办公；具体版本号在验收前从安装元数据、运行进程和 CDP 页面分别读取，不在计划中写死。两版布局差异较大，不能只验证一台机器或把一份选择器样本套到两版。

| 主机 | 版本角色 | 必须完成的检测 | 权限与环境边界 |
| --- | --- | --- | --- |
| `.225`（`molian@192.168.31.225`） | 旧版布局基线 | 记录安装/运行/CDP 版本、PID 和草稿状态；采集旧版 Profile；隔离缓存命中；用 `devproj.agentid.cn` 完成首轮和续聊 | 只读测试端，不写公开 FS，不升级、关闭或重启桌面进程 |
| `.246`（`molian@192.168.31.246`） | 新版布局基线 | 记录安装/运行/CDP 版本、PID 和草稿状态；先采集并验收新版 Profile；隔离缓存命中；用 `devproj.agentid.cn` 完成首轮和续聊 | 仅在 Owner 授权时作为发布候选端；发布前核对公开权限、ACL、哈希和另一 AID 只读结果 |

验收必须为两台机器分别保留完整版本键、平台/渠道/语言、Profile 修订号和 SHA-256。索引同时保存两份不可变 Profile；交叉使用时仅做只读控件和身份探测，差异布局应拒绝操作且不输入、不点击、不提交。只有真实 Peer 往返成功，才能把对应版本标记为通信通过；布局下载、CDP 连通或页面可见不等于通信通过。

## 文件与职责

| 文件 | 改动职责 |
| --- | --- |
| 新建 `src-ts/desktop-layouts/profile.ts` | 共享数据类型、宿主侧严格 schema、版本关系和有限候选选择 |
| 新建 `src-ts/desktop-layouts/controls.ts` | 无第三方依赖的受限控件查询生成；桌面包仅引入此运行时文件及 type import |
| 新建 `src-ts/desktop-layouts/sync.ts` | 布局字节校验、缓存、原子落盘、single-flight 和有固定截止时间的重试状态 |
| 新建 `src-ts/desktop-layouts/service.ts` | 宿主配置、向自身插件绑定的读取入口、版本引导、维护通知及状态快照 |
| 新建 `src-ts/desktop-layouts/publisher.ts` | 发布机器的安装版本扫描、空闲采集、候选/验收账本和上传流程 |
| 新建 `src-ts/plugins/aun/desktop-layouts.ts` | 复用 AUN FS/消息账本的窄接口：公开读取、受权发布、固定 Owner 通知、查询原通知 |
| 修改 `src-ts/plugin.ts`、`src-ts/plugin-manager.ts`、`src-ts/cli.ts` | 类型与能力注入、插件生命周期、现有调度器和停止清理；不扩展普通 FS/Peer 权限 |
| 修改 `src-ts/plugins/aun/index.ts`、`src-ts/plugins/aun/fs.ts` | AUN 连接/绑定校验、FS 错误字段和专用布局端口 |
| 修改 `src-ts/control-server.ts`、`src-ts/plugins/abweb/public/app.ts`、`index.html` | 已认证配置与只读状态展示，复用 ABWeb 结果弹窗 |
| 修改 `src-ts/plugins/{qwenwork,workbuddy,doubao,dsh,zcode,chatgpt}/index.ts`、`cdp-client.ts` | 接入 profile 快照和既有 CDP 检查；逐插件验证，不重写原生任务流程 |
| 修改 `scripts/build-packages.mjs`、`tests-ts/bundled-package.test.ts`、`tests-ts/publish-packages.test.ts` | 把共享运行时模块带进真正引用它的独立插件包，验证入口和清单 |
| 新建 `tests-ts/desktop-layout-{profile,sync,service,publisher}.test.ts` | 纯逻辑、状态与故障回归 |
| 新建 `tests-ts/aun-desktop-layouts.test.ts`、`tests-ts/desktop-layout-adapters.test.ts` | FS/通知边界和逐插件探测回归 |
| 新建 `tests-ts/abweb-desktop-layouts.test.ts` | 管理认证、候选验收登记、配置条件更新及状态展示回归 |
| 新建 `tests-ts/desktop-layouts-real-hosts.cjs` | 调用已构建客户端只读采集及 probe，千问另核对完整安装版本；不发送 Peer 消息，不作为完整通信或发布验收脚本 |
| 新建 `tests-ts/desktop-layouts-daemon-real-host.cjs` | 使用独立状态、ABWeb 和随机端口验证升级、重启、持久化及回滚，不加载桌面或 AUN 插件 |
| 修改 `docs/desktop-layout-compatibility.md` | 区分已有内置布局和新动态加载机制，补配置与故障处理说明 |
| 新建 `docs/verification/2026-11-23-fs-desktop-layout-profiles-real-hosts.{md,json}` | 记录实际版本、候选完整性、只读检查、隔离后台生命周期和明确未通过的通信/权限项目 |

`dsh-chrome` 的网页流程和 Hermes 没有本设计要求的桌面版本样本，本轮不宣称支持；`dsh` 只在桌面 CDP 模式接入。共享模块被间接带入其他包时只核对打包依赖，不为此启用新行为。

## 固定契约与默认值

以下是本计划要求实现的契约，现有代码尚未提供。数据类型和解析函数都在 `profile.ts` 定义，后续任务不得另起同义字段。

```ts
export interface LayoutIdentity {
  pluginId: string;
  desktopVersion: string;
  platform: "win32" | "linux" | "darwin";
  channel: string;
  language: string;
}
export interface LayoutControl {
  tag?: string;
  attributes: Record<string, string>;
  classTokens?: string[];
  ancestor?: { tag?: string; attributes: Record<string, string>; classTokens?: string[] };
}
export interface LayoutProfile {
  schema: "agent-bridge.desktop-layout.v1";
  publisher_aid: string;
  identity: LayoutIdentity;
  revision: number;
  min_plugin_version: string;
  controls: Record<string, LayoutControl>;
}
export type LayoutOperation = "chat" | "new-session" | "resume-session" | "attachment" | "interaction" | "history";
export interface LayoutProbe {
  ok: boolean;
  reason: string;
  controls: Record<string, { matches: number; visible: boolean; blocked: boolean }>;
}
export interface LayoutRetry {
  firstFailureAt: number;
  deadlineAt: number;
  nextAttemptAt: number;
  attempts: number;
  lastCode: string;
}
export interface LayoutIndexEntry {
  identity: LayoutIdentity;
  path: string;
  revision: number;
  sha256: string;
  size_bytes: number;
  min_plugin_version: string;
  status: "published" | "revoked";
  compatible_versions: string[];
}
export interface LayoutIndex {
  schema: "agent-bridge.desktop-layout-index.v1";
  publisher_aid: string;
  revision: number;
  entries: LayoutIndexEntry[];
  policies: Array<{ pluginId: string; platform: LayoutIdentity["platform"]; channel: string;
    language: string; latest_verified_version: string; recommended_version: string; min_supported_version?: string }>;
}
export interface LayoutDiagnostic {
  identity: LayoutIdentity;
  kind: "compatible-new-version" | "adaptation-needed" | "known-version-regression" | "version-unknown";
  latestVerifiedVersion?: string;
  profileHashes: string[];
  missingControls: string[];
  errorCode: string;
}
export interface LayoutRelease {
  entry: LayoutIndexEntry;
  profileBytes: Uint8Array;
  index: LayoutIndex;
  expectedIndexRevision: number;
  verificationRecordId: string;
}
export interface LayoutVerification {
  candidateHash: string;
  identity: LayoutIdentity;
  operations: LayoutOperation[];
  sourceCommit: string;
  peerAid: string;
  peerRequestId: string;
  resultReceivedAt: number;
}
export function parseLayoutProfile(bytes: Uint8Array, publisherAid: string): LayoutProfile;
export function compareDesktopVersion(pluginId: string, left: string, right: string): -1 | 0 | 1 | undefined;
export function classifyLayoutVersion(input: {
  current: string;
  latest?: string;
  minimum?: string;
  exactFound: boolean;
  compatible: boolean;
  indexAvailable: boolean;
  compare(left: string, right: string): -1 | 0 | 1 | undefined;
}): "compatible" | "upgrade-required" | "adaptation-pending" | "unconfirmed" | "sync-pending";
export function nextLayoutRetry(state: LayoutRetry, now: number, random: number, retryAfterMs?: number): number | undefined;
```

`LayoutControl.attributes` 不是任意属性授权。schema 限定属性白名单和每个插件的控件名；初始白名单为 `role`、`aria-label`、`contenteditable`、`data-testid`、`data-voice-input-target`、`data-slot`、`data-appearance`、`data-slate-editor`、`data-composer-input`。`classTokens` 只匹配已知稳定类名的单个 token，用于千问等旧类名布局，不允许把完整选择器填进该字段。其他现存稳定标记按接入任务逐项加入白名单和回归；不接受脚本、坐标、协议方法、文件路径或动态任务 ID。查询由本机代码对属性和值分别转义生成，不能拼接远端代码。

Ajv、npm 插件版本比较和厂商版本排序只在宿主 `profile.ts` 中执行；桌面客户端仅使用已验证 profile 的类型和 `controls.ts`，避免给原本零依赖的桌面包增加 Ajv/semver。AUN 模块对这些模型采用 `import type`，其存储路径、身份和字节边界仍在 AUN 端口复核。

| 项目 | 确定规则 |
| --- | --- |
| 发布路径 | `/bridge/desktop-layouts/v1/index.json`；profile 为 `/<插件>/<完整桌面版本>/r<修订>/layout.json`，路径归属于同一个受信发布 AID |
| 发布身份、通知 Owner | 本部署均配置为 `lihui7.agentid.cn`；允许分别配置，未配置时禁用远端同步及通知，继续原有内置路径，不猜其他身份 |
| 发布开关 | 本地 `publisherEnabled=false`；仅 Owner 指定的单台机器开启，发布凭据不传读取端 |
| 文件预算 | 索引最多 128 KiB、profile 最多 64 KiB；单 profile 最多 32 个控件、每个控件最多 8 个属性、父级深度最多一层、属性值最多 256 字符；均拒绝未知字段 |
| 精确与兼容匹配 | 同插件、平台、渠道及适用语言；优先精确版本，兼容候选去重后最多三个；明确撤销/低于支持下限的配置不能候选 |
| 刷新与采集 | 索引正常刷新不频于五分钟，首次版本缺失或布局失败可启动一次同步；发布端每五分钟只扫描安装元数据，CDP 只在已连接且空闲时读一次 |
| 重试 | 起始退避 2 秒，随失败次数翻倍，乘以 `[0.5, 1.5]` 抖动，最终间隔最多 15 分钟；若有 `Retry-After` 则至少等待其要求，不早于其要求重试，也不延长截止时间 |
| 总预算 | 每个下载、上传或通知任务首次临时失败后固定一小时；每次 I/O 最多 15 秒且取剩余预算较小者；重启、轮询和新入站消息不得重置同一失败任务的时限 |
| 本机缓存与账本 | 插件缓存为其 `dataDir/desktop-layouts/`；宿主配置与脱敏状态为 `stateDir/desktop-layouts/`；使用临时文件加 `rename`，读取时重新核对内容哈希 |

schema 字段、版本与 SHA-256 校验统一在共享模块完成。`schema` 与 `min_plugin_version` 无法满足时报告明确的运行时升级要求；厂商桌面版本只在已知格式内比较，不能把厂商构建号当 npm 版本或字符串排序。

## 任务 1：实现 profile 格式、版本分类与只读探测条件

文件：新建 `src-ts/desktop-layouts/profile.ts`、`controls.ts`、`tests-ts/desktop-layout-profile.test.ts`；复用 `tests-ts/fixtures/desktop-layouts.json` 作为采样依据，不直接把样本当已发布配置。

- [x] 写最小失败测试：正常的千问 profile 可以解析；超出格式、来源不符和非当前插件的控件名被拒绝。测试只使用普通 JSON，不构造攻击载荷。以下分类用例加入同一测试文件：

  ```ts
  import assert from "node:assert/strict";
  import test from "node:test";
  import { classifyLayoutVersion, compareDesktopVersion } from "../src-ts/desktop-layouts/profile";

  test("没有精确版本先判断兼容，网络失败不提示升级", () => {
    const common = { current: "2.1.1", latest: "2.1.0", exactFound: false,
      indexAvailable: true, compare: (a: string, b: string) => compareDesktopVersion("qwenwork", a, b) };
    assert.equal(classifyLayoutVersion({ ...common, compatible: true }), "compatible");
    assert.equal(classifyLayoutVersion({ ...common, compatible: false }), "adaptation-pending");
    assert.equal(classifyLayoutVersion({ ...common, current: "2.0.2", compatible: false }), "upgrade-required");
    assert.equal(classifyLayoutVersion({ ...common, compatible: false, indexAvailable: false }), "sync-pending");
    assert.equal(classifyLayoutVersion({ ...common, current: "2.1.0", exactFound: true, compatible: false }), "unconfirmed");
  });
  ```

- [ ] 运行 `npm run build`，确认新增测试因模块/函数缺失失败，并保存失败原因；新增模块后，定向运行 `node --test dist/tests-ts/desktop-layout-profile.test.js`。
- [x] 用现有 Ajv 严格校验 schema，逐字段拒绝未知内容；增加索引条目类型，包含原始 profile 身份、修订、路径、SHA-256、字节数、发布/撤销状态及精确适用版本列表。索引按平台/渠道记录 `latest_verified_version`、`recommended_version`、可选 `min_supported_version`。
- [x] 实现候选排序：当前版本曾成功使用的未撤销配置、维护者声明适用的配置、最近的已验证配置；同等条件按修订号及哈希稳定排序，最多三个。在 `controls.ts` 用纯函数生成受限查询表达式，只能定位元素，不能包含提交行为。页面 target 和会话身份仍由插件判断。
- [x] 增加回归：`2.0.9 < 2.0.10`；千问完整构建号不被 UA 短版本覆盖；不同渠道/未知格式返回不可比较；最低支持版本不能从最早样本推导；已知精确版本失败归为回归而非升级。
- [x] 专项通过后执行 `git diff --check`，只提交本任务文件，提交说明：`新增桌面布局配置与版本兼容分类`。

## 任务 2：落实公开 FS 端口与错误分类

文件：新建 `src-ts/plugins/aun/desktop-layouts.ts`、`tests-ts/aun-desktop-layouts.test.ts`；修改 `src-ts/plugins/aun/index.ts`、`fs.ts`、`src-ts/plugin.ts` 和 `tests-ts/aun-fs.test.ts`。

- [ ] 写失败测试：另一个已连接 AID 通过公开路径读取 profile；普通授权读取成功但公开读取失败时不能算公开成功；429/503 保留 `httpStatus`、`retryAfterMs`，403 不重试。优先用现有测试的 SDK/fetch 注入方式，不能新增第二套 SDK loader。
- [x] 对外只定义宿主可见的 AUN 布局存储端口：`readPublic(publisherAid, path, maxBytes, signal)`、`publish(publisherAid, release, signal)`、`notify(diagnostic, signal)`、`queryNotification(requestId, signal)`。`release` 包含经验证的不可变 profile、索引预期修订、目标路径和哈希；`diagnostic` 仅含本计划规定的脱敏字段。它们的类型在 `profile.ts` 定义，不向桌面插件暴露 SDK 或此发布端口。
- [x] `readPublic` 校验固定前缀、AID、大小及插件条目后走 `fs.ts` 现有公开读取/重定向限制，返回完整字节；保留真实 HTTP 状态与 `Retry-After`。改造现有公开读取以支持外部 `AbortSignal`，超时须中止底层请求，不只用 Promise 超时让后台 I/O 继续占并发。
- [x] `publish` 只接受实际连接的发布身份、服务端写授权及宿主已开启的发布配置；先检查 ACL，再以不覆盖模式上传版本文件、设 `public`、公开回读，最后更新索引并回读。当前 SDK 若不能确认 ACL 或单对象原子更新能力，返回具体“不支持”并停止发布，不能假定服务端具备能力。
- [x] 为普通读取端保持 `readAunFile` 和 Peer 入口原权限不变。`notify` 要在后续任务 7 绑定实际 Provider 与固定维护 Owner；本任务只实现未授权调用拒绝及类型，不向插件开放任意收件人。
- [x] 运行 `npm run build && node --test dist/tests-ts/aun-desktop-layouts.test.js dist/tests-ts/aun-fs.test.js dist/tests-ts/aun-fs-parity.test.js`；检查旧 FS 命令错误兼容，执行 diff 检查并提交：`增加布局公开读取与受权发布端口`。

## 任务 3：持久缓存、并发合并与一小时退避

文件：新建 `src-ts/desktop-layouts/sync.ts`、`tests-ts/desktop-layout-sync.test.ts`；补充 `tests-ts/desktop-layout-profile.test.ts`。

- [x] 写失败测试，注入时钟和随机数，不在测试里真实等待一小时。`nextLayoutRetry` 接收本次失败已计入的状态，返回下一次绝对时间，剩余时间不足以按要求重试则返回 `undefined`：

  ```ts
  import assert from "node:assert/strict";
  import test from "node:test";
  import { nextLayoutRetry, type LayoutRetry } from "../src-ts/desktop-layouts/profile";

  test("重试预算不续期，Retry-After 超过剩余预算时不提前重试", () => {
    const state: LayoutRetry = { firstFailureAt: 0, deadlineAt: 3_600_000,
      nextAttemptAt: 0, attempts: 1, lastCode: "RATE_LIMITED" };
    assert.equal(nextLayoutRetry(state, 0, 0.5), 2_000);
    assert.equal(nextLayoutRetry(state, 3_599_000, 0.5, 5_000), undefined);
    assert.equal(nextLayoutRetry(state, 3_600_000, 0.5), undefined);
    assert.equal(state.deadlineAt, 3_600_000);
  });
  ```

- [x] 实现下载字节数和哈希校验、严格解析、原子落盘；本地缓存不得通过软链接或路径拼接写出专用数据目录。损坏缓存隔离并保留上一个有效 profile；被索引撤销的 profile 不继续使用。
- [x] 合并同发布者、插件、桌面版本、平台/渠道/语言的并发同步，只有一个索引/profile 下载；不同桌面 Agent 不共用串行执行队列。带明确最后错误码持久化首次失败和截止时间，重启后恢复原预算。
- [x] 把延迟请求交给可取消调度器，不在 AUN 接收消费者或同 Peer FIFO 中持有长等待。等待期间上报“同步中”；原请求仅在未取消、未超时且尚未提交时可继续，已结束请求不因后台同步成功而自动重发。
- [x] 临时失败按表中退避；403、schema/哈希错误不循环重试。索引新修订或 Owner 显式重试可建立新同步任务，普通五分钟轮询及重复用户请求不重置过期任务。
- [x] 运行 `npm run build && node --test dist/tests-ts/desktop-layout-profile.test.js dist/tests-ts/desktop-layout-sync.test.js`；覆盖重启、离线有效缓存、并发合并、取消、过期、撤销和回滚后提交：`新增布局缓存与限流退避同步`。

## 任务 4：宿主配置、生命周期与受限能力注入

文件：新建 `src-ts/desktop-layouts/service.ts`、`tests-ts/desktop-layout-service.test.ts`；修改 `src-ts/plugin.ts`、`plugin-manager.ts`、`cli.ts`、`tests-ts/plugin-manager.test.ts`、`tests-ts/control-server.test.ts`。

- [x] 写失败测试：插件只能请求自身 plugin ID 的布局，不能指定发布身份、任意路径或通知接收人；普通 Agent 未声明桌面布局能力时不注入入口；停止/重载后旧调用失效。
- [x] 在 `plugin.ts` 定义可选 `PluginContext.desktopLayouts`：`resolve(identity, signal)` 返回精确/兼容 profile 候选及同步状态，`report(diagnostic, signal)` 只接受固定诊断字段；来源插件由宿主绑定，拒绝伪造身份。不把 `publish` 注入这个对象。
- [x] 在 `Plugin` 定义可选桌面布局适配器：提供当前安装/运行版本、可支持的操作列表，以及空闲时只读 `inspect`/`probe`；业务任务和采集共用各插件已有互斥范围，不能只读到 idle 后无锁插入正在启动的任务。无 CDP 连接返回等待状态，不调用 autoStart。此项完成宿主契约，具体插件依任务 5、8 接入。
- [x] 宿主在 `stateDir/desktop-layouts/config.json` 原子保存 `layoutPublisherAid`、`layoutOwnerAid`、`publisherEnabled`；暴露读取与条件修改方法给现有认证管理路由。配置改变时使旧来源缓存引用失效、取消旧同步/通知任务，磁盘审计记录保留。
- [x] 在现有 daemon 调度和关闭流程注册布局 tick 与取消；五分钟 tick 本身不调用桌面 health/chatHeartbeat，不启动客户端，不重复轮询 busy 页面。管理状态从已记录快照读取，ABWeb 刷新不能触发 CDP 探测。
- [x] 运行 `npm run build && node --test dist/tests-ts/desktop-layout-service.test.js dist/tests-ts/plugin-manager.test.js dist/tests-ts/control-server.test.js`；核对手动停止、启动队列取消和旧插件无新能力时仍能工作，提交：`接入宿主桌面布局服务与权限边界`。

## 任务 5：先接千问，覆盖整个操作调用链

文件：修改 `src-ts/plugins/qwenwork/index.ts`、`cdp-client.ts`；扩展 `tests-ts/qwenwork-test-page.ts`、`qwenwork-native-task-state.test.ts`、`qwenwork-request-readiness.test.ts`、`qwenwork-task-abilities.test.ts`、`qwenwork-reconnect.test.ts`；新建 `tests-ts/desktop-layout-adapters.test.ts`。

- [ ] 先用 `rg -n 'inputSelector|visibleEditorExpression|taskStateExpression|taskGuard|querySelector|recoverCdpDraft' src-ts/plugins/qwenwork/cdp-client.ts` 列出定位调用，画出“准备/恢复→输入→提交→读取→弹窗/附件→草稿恢复”的依赖；同一 profile 快照必须传到这些路径，不能只替换 healthCheck 或输入框。
- [x] 用合成页面增加旧类名、新语义、新增版本只有控件变化、隐藏旧编辑器、多个候选、设置页禁用、已存在草稿、原生身份不符和已提交结果未知的失败回归。保留 `bb91d5f` 中首页预分配 ID 的所有条件，profile 不能修改 React 标记解释或 Owner scope。
- [x] 把输入框、发送/停止按钮、消息/会话容器等“定位”接入已校验 profile；原生 TRPC 方法、ID 属性解释、发送动作顺序和成功判断继续在 TS 中。新 profile 若超出现有控件描述能力，明确要求升级插件，不能执行 FS 提供的逻辑。
- [x] 千问准备会话时获取一次 profile 快照，页面变更后按当前操作重新做只读检查；已提交后最多恢复原状态读取，不换候选重发。附件上传、草稿恢复、原生任务 history 的 guards 不得丢失。
- [x] 单独验证版本分支：无精确版本但同布局可用、新版本不兼容、旧版本不可用、已知版本布局回归、FS 暂时失败；分别产生已确认设计中的具体原因，不能再返回含糊的“API 不可用”。
- [x] 执行 `npm run build && node --test dist/tests-ts/desktop-layout-adapters.test.js dist/tests-ts/qwenwork-*.test.js`，确认没有测试通过发心跳或新建真实任务；diff 检查后提交：`接入千问动态布局与兼容探测`。

## 任务 6：发布端检测、候选验收及不可变上传

文件：新建 `src-ts/desktop-layouts/publisher.ts`、`tests-ts/desktop-layout-publisher.test.ts`；修改 `service.ts`、`src-ts/plugins/desktop-launch.ts`（只复用/补必要版本元数据）、`src-ts/plugins/aun/desktop-layouts.ts`。

- [ ] 写发布状态机失败测试：首次启动发现已安装未发布版本、新安装但旧进程运行、程序未启动/CDP 关闭、忙时等待、同版本布局变化、相同内容不重复上传、失败候选不公开、重启不丢失阶段。
- [x] 检测复用各插件可执行文件查找，读取版本元数据时复用现有隐藏窗口的 Windows 执行方式，不运行 npm，不弹控制台。安装版本和运行页面版本分别记录，不能用新安装版本标记仍运行的旧页面。
- [x] 发布端在适配器空闲锁内调用只读 `inspect`；只提取允许的属性，去掉机器路径/账号/会话 ID，无法确定控件用途则标记“待验证”。只读探测本身不能产生真机验收通过标记。
- [ ] 验收脚本仅在隔离实例把本地已校验候选交给同一套桌面适配器执行，不先发布到公共索引，也不在脚本重写选择器。验收凭据采用 `LayoutVerification` 写入本地发布账本，固定候选字节哈希、实际桌面版本、已验证操作、源码提交、真实 Peer 请求号和结果时间；由任务 9 的受认证管理入口登记。登记时重新核对候选哈希、身份、操作和本地执行/回包记录，缺失证据不能把状态改为通过；候选字节变化使旧记录失效。普通读取端、聊天正文或远端 FS 字段不能自报“已验收”。
- [x] 通过验收后自动调用受权发布端口：分配未用修订路径、上传不可变文件、核查 public 和 ACL、用其他 AID/匿名入口回读，然后条件更新索引。源文件哈希变化后旧验收凭据立即失效。索引版本冲突重读合并；上传结果未知先 stat/查哈希，不重复覆盖。
- [x] 临时上传失败复用一小时退避账本，到期保留候选和最后阶段，五分钟扫描不自动重开同一失败任务。普通读取端从不请求写入；无发布身份授权时返回具体阻塞原因。
- [x] 执行 `npm run build && node --test dist/tests-ts/desktop-layout-publisher.test.js dist/tests-ts/desktop-layout-sync.test.js dist/tests-ts/aun-desktop-layouts.test.js dist/tests-ts/desktop-launch.test.js`；diff 检查后提交：`新增桌面布局版本检测与验证后发布`。

## 任务 7：新版维护通知、投递去重与具体反馈

文件：修改 `src-ts/desktop-layouts/service.ts`、`src-ts/plugins/aun/desktop-layouts.ts`、`index.ts`；扩展 `tests-ts/desktop-layout-service.test.ts`、`aun-desktop-layouts.test.ts` 和 `aun-peer-messaging.test.ts`。

- [x] 写失败测试：未知新版兼容成功也仅通知一次；不兼容新版发送适配申请；旧版无布局提示桌面升级；精确已支持版本失败发送回归诊断；FS 429 不产生旧版升级提示。
- [x] 通知由 AUN 端口核实当前桌面绑定 AID 后发送，收件人从宿主维护配置读取。Provider 解绑/改绑或配置切换立即取消旧通知；无绑定身份时展示“无法发送：没有已连接的关联 AID”，不选任意其他身份。
- [x] 复用 `AunPeerMessagingStore`，以稳定 requestId 先落账，再发送加密 text 诊断；不改 `peerConnection` 普通调用者的个人助理限制。消息中的诊断由宿主本地字段生成，不拼聊天正文，不开放任意消息 API。
- [x] 独立通知账本记录“未发送、传输确认接受、对端已送达、结果未知、失败”及去重键。SDK 的 accepted/sent 只能显示为“已提交投递”，只有可证明送达的回执显示“已送达”。结果未知查询原发送记录，不能借本轮实现放松原消息幂等策略；超过一小时停止。
- [x] 发布端接收此类系统诊断时仅归入适配待办并按插件/版本/平台/语言合并，不交给桌面模型执行，也不让消息内容直接决定 FS 文件路径、授予权限或通过验收。跨机器报告仍不得自动采集远端桌面。
- [x] 执行 `npm run build && node --test dist/tests-ts/desktop-layout-service.test.js dist/tests-ts/aun-desktop-layouts.test.js dist/tests-ts/aun-peer-messaging.test.js`，核对重启去重、无身份、失败回执和一小时边界，提交：`增加桌面新版适配通知与投递去重`。

## 任务 8：逐个接入其余桌面适配器

文件：修改下表插件的 `index.ts`、`cdp-client.ts` 和列出的调用点；扩展 `tests-ts/desktop-layout-adapters.test.ts` 及对应既有专项。每行独立执行“先失败回归→最小修改→专项通过→diff 检查→提交”，不可一次替换六个插件的所有选择器。

| 顺序 | 插件与专项入口 | 必须保留的边界 |
| --- | --- | --- |
| 1 | WorkBuddy；`tests-ts/workbuddy-*.test.ts` | 输入组件/侧栏会话身份交叉核对、准备阶段 CDP 恢复、20 分钟任务上限、完成状态未知保护，不恢复周期心跳消息 |
| 2 | 豆包；`tests-ts/doubao-*.test.ts`、`src-ts/plugins/doubao/attachments.ts` | 原生流及两个 webpack runtime 分支、图片/文档附件交付、等待用户选择的逻辑；布局不能改变流协议 |
| 3 | DSH；`tests-ts/dsh-*.test.ts`、`src-ts/plugins/dsh/native-question.ts` | 只接桌面模式，绑定 session 的原生问题回答、已呈现产物读取和网页/CLI 分流保持原样 |
| 4 | ZCode；`tests-ts/zcode-*.test.ts` | v4 workspace/session/row 身份、设置页 inert 与无可用模型检查，不能用布局绕过账户配置 |
| 5 | ChatGPT/Codex App；`tests-ts/chatgpt-*.test.ts` | 已验证 target、侧栏任务 ID、turn 完成与附件检查；没有真机样本不能声称新版本已适配 |

- [x] 每个插件提供运行版本、空闲状态、操作级只读 probe 和脱敏候选；客户端接受 profile 快照时也检查 `pluginId`，不能接受另一个桌面应用的布局。
- [ ] 每个插件分别覆盖精确布局、同布局不同版本、歧义拒绝、草稿保护、原生身份错误、提交结果未知不重发和运行中 profile 不热切换。历史/弹窗/附件没有代表性页面的操作单独标记未验证，不拿聊天成功推导全部功能成功。
- [x] 每行修改后运行 `npm run build`，再运行对应 `dist/tests-ts/<插件>-*.test.js` 和 `dist/tests-ts/desktop-layout-adapters.test.js`。先用 `rg --files tests-ts` 核对具体测试清单，不能让空 glob 被当作专项成功。
- [x] 按插件分别提交，例如 `接入 WorkBuddy 动态布局定位`。完整接入清单必须逐行有本地回归结果，不能只在通用文档登记样本就算完成。

## 任务 9：ABWeb 配置、状态与错误说明

文件：修改 `src-ts/control-server.ts`、`src-ts/plugins/abweb/public/{app.ts,index.html}`；由 `scripts/build-web.mjs` 生成 `app.js`；扩展 `tests-ts/control-server.test.ts`、`abweb-layout.test.ts`，新建 `tests-ts/abweb-desktop-layouts.test.ts`。

- [x] 先写路由回归：现有配对/登录认证覆盖 `GET /api/desktop-layouts` 和 `PATCH /api/desktop-layouts/config`；未认证访问、缺少配置版本和来源改变的过期写入均拒绝。不新增不受保护的发布 API。
- [ ] GET 返回配置、各插件实际/安装版本、profile 来源与修订、精确/兼容模式、最后同步、下次重试、固定截止时间、最后错误码、发布阶段和通知投递状态。状态来自账本，读取不操作桌面。
- [ ] PATCH 使用 `_expectedRevision` 进行条件更新，只允许发布者、维护 Owner、发布开关三个字段；显式开关由已认证本机管理操作处理，不通过普通 Peer 或模型工具自动开启。保存发布 AID 不等于具备其写权限，UI 必须展示授权检查结果。
- [x] 增加 `POST /api/desktop-layouts/candidates/:id/verification`，请求体严格为 `LayoutVerification`，仅在发布模式且通过现有管理身份校验后可调用；候选不存在返回 404，候选哈希或身份过期返回 409，缺真实执行/回包证据返回 422。UI 提供“登记验收结果”，不能用普通“保存配置”代替此操作；正常提交返回验收记录号，仍须通过 ACL/公开回读才能进入已发布状态。补充未认证、过期候选、证据缺失及正常登记四项路由回归。
- [x] 在现有管理页增加“桌面布局兼容”区域：配置一次来源后各桌面插件复用，不要求逐插件输入相同 AID。沿用结果弹窗、保存/关闭/取消行为，兼容模式是状态而非请求失败。
- [x] 同步升级提示明确区分桌面 EXE 版本与 npm 插件版本；重试中显示阶段和下次时间；消息结果未知不能写成“Owner 已收到”。Owner 发布待办保留采样、验证、授权、上传失败的具体原因。
- [x] 执行 `npm run build && node --test dist/tests-ts/abweb-desktop-layouts.test.js dist/tests-ts/abweb-layout.test.js dist/tests-ts/control-server.test.js`，确认构建生成的 `app.js` 与 TS 一并提交：`增加桌面布局来源与适配状态管理`。

## 任务 10：独立打包验证与本地总验收

文件：修改 `scripts/build-packages.mjs`、`tests-ts/bundled-package.test.ts`、`publish-packages.test.ts`、`docs/desktop-layout-compatibility.md`；检查实际受影响包清单，不先固定正式版本号。

- [x] 将独立桌面插件实际引用的共享 `controls.js` 复制到六个桌面包；宿主专用 `profile/service/sync/publisher` 随 daemon 构建，不复制到插件。AUN 对共享模型只用 type import，自身 `desktop-layouts.js` 随 AUN 插件目录打包；检查构建后的实际 require 图，确认没有缺失模块，也不把 Ajv/semver 间接带进桌面包。
- [x] 打包回归验证 `require()` 真正加载各 tarball 入口、构造插件并读取新可选能力，不仅检查路径字符串。新 schema 若作为 JSON 资源加载，要显式进入包清单；使用 TS 内嵌 schema 则不创建重复副本。
- [x] 为测试候选分配 `-test.<日期>.<序号>` 版本；读取 registry、main、`.246` 实际版本后选基线，同步 package.json、plugin.json、运行时 manifest、相关锁文件及默认总包内清单。此打包步骤不发布 npm，也不修改测试主机；后续按任务 11 分别在 `.225` 和 `.246` 的隔离测试实例部署候选。
- [x] 依次执行以下检查，保存真实输出和跳过项原因；一次通过后不无理由重复全量测试：

  ```sh
  npm test
  npm run build:packages
  npm run publish:packages
  git diff --check
  ```

  `npm run publish:packages` 不带 `--publish` 时仅预检。任何失败均停止准备部署；不能为了本任务修复其他会话未提交的无关代码。

- [x] 用 `npm pack --dry-run --json` 核对 daemon、AUN、ABWeb 和六个桌面包，必要时包含总包；实际 `npm pack` 后在临时目录 `npm install <绝对tarball路径>` 并加载入口。记录 tarball SHA-512、解包文件摘要、源码提交与 schema/依赖版本。
- [x] 更新使用说明及本计划结果；本地全部通过后先提交候选源码和对应版本，提交说明：`完成桌面布局分发候选构建与本地验收`。后续只用该提交构建的产物部署，不能把正在变化的 main 工作树再次混入已记录候选。

## 任务 11：`.225` 旧版与 `.246` 新版真机闭环，先千问后逐个桌面

2026-11-23 条件复核：原版本角色假设已经失效；`.225` 运行 `2.1.0-26111906`，`.246` 运行 `2.1.0-26111801` 且已安装较新的 `26111906`。当前只能记录这些实际版本和拒绝原因，不能勾选旧版/新版双机通信闭环。现有两个脚本分别覆盖只读采集和隔离后台生命周期，完整 Peer/公开 FS 编排仍需合法发布身份及实际可用桌面条件。

2026-11-23 11:19—11:29 通信补测：按 Owner 指定，由本机 `.239` 的 `devproj.agentid.cn` 正式发送，`.246` 千问候选通过首轮及上下文计算；`.225` 现有插件收到消息后因当前页面编辑器匹配数为 0 返回错误。完整双机布局/FS 验收仍未通过，详见 `docs/verification/2026-11-23-fs-desktop-layout-profiles-real-hosts.md`。

- [x] 完成 `.246` 独立通信补测：通过标准更新接口将千问 `1.0.40` 更新为候选 `1.0.41-test.20261120.2`，桌面 PID `9492` 未变；真实 Peer 首轮返回 `43`，同话题不带前值的加 8 续聊返回 `51`，发送回执及后台执行日志一致。
- [x] 完成 `.225` 现状通信测试并保留失败：千问插件 `1.0.40`、运行构建 `2.1.0-26111906`，AUN 投递成功，插件报“可见编辑器不唯一”；只读 CDP 进一步确认编辑器为 0 个，业务通信未通过，未升级或重启。

文件：新建 `tests-ts/desktop-layouts-real-hosts.cjs` 和实际日期的验收记录。脚本只编排 TS 入口、采集回执，不实现替代选择器或绕过线上插件。

- [ ] 编写并提交验收脚本，其必填参数是本地候选包目录、远端独立验收目录、真实发布 AID、关联 Provider AID 和 Peer AID。缺任何一个都停止，不能用假 AID 补齐。先只读连接：

  ```sh
  ssh -o BatchMode=yes -o IdentitiesOnly=yes -o ConnectTimeout=7 -o StrictHostKeyChecking=yes \
    -i ~/.ssh/id_ed25519_19216831_246_restore_20261023 molian@192.168.31.246 hostname
  ```

- [x] 分别以 `AGENTS.md` 指定的显式密钥只读连接 `.225` 与 `.246`，核对主机名；`.225` 使用 `~/.ssh/id_ed25519_19216831_225`，`.246` 使用 `~/.ssh/id_ed25519_19216831_246_restore_20261023`，均启用 `BatchMode`、`IdentitiesOnly`、`StrictHostKeyChecking`。某台连接失败时保留实际错误，不用另一台的结果代替。
- [ ] 先读取两台机器的千问安装版本、运行中进程对应版本及 CDP 页面报告版本，确认 `.225` 运行旧版、`.246` 运行新版且版本标识一致；保存原有 PID、活动任务和草稿状态。若实际版本关系与预期不符或无法可靠比较，停止双版本结论并记录证据；不升级桌面客户端、不关闭或重启桌面进程。
- [ ] 由发布端在同一公开索引中保留两个精确版本的不可变 Profile：`.225` 实际旧版一份，`.246` 实际新版一份。记录每个 Profile 的完整版本键、修订号和 SHA-256；不得覆盖旧版文件，也不得用显示版本替代不同的完整构建版本键。

- [ ] 核对两台机器当前 daemon/插件版本、AUN 绑定、千问桌面 PID、运行版本、CDP 和草稿/活动任务。从各自实际绑定读取千问 AID，`devproj.agentid.cn` 作真实 Peer；其它桌面 AID 在 `.246` 按实际绑定读取。联系准入不通过则走现有授权流程，不放宽策略冒充通过。
- [ ] 发布端需要合法的 `lihui7.agentid.cn` FS 写入授权。若 `.246` 没有授权连接，记录“发布身份授权缺失”；不拷贝用户人类身份私钥、不伪造 Owner。读取端仍可在隔离目录验证已公开的布局，完整发布闭环保持未通过。
- [ ] 在隔离目录安装并验证候选包摘要、schema、入口和运行时版本；按现有标准更新流程部署 test 候选。daemon 改动须验证正常升级、重启、健康和回滚；只进行必要的一次 daemon 生命周期操作，桌面程序保持原会话和进程，不为布局采样重启。
- [ ] 千问作为首个发布测试：先在 `.246` 的新版采集并验收新 Profile，再在 `.225` 的旧版采集并验收旧 Profile；每次核对运行版本与候选身份一致、只读控件和原生会话身份 probe 通过。分别在隔离实例中由 devproj 向两台机器关联的千问 AID 发送不同的唯一标记，核对首轮和同会话续聊回复确实来自目标桌面会话。经受认证管理入口登记各自真实验收证据，两个 Profile 都通过后才发布索引。
- [ ] 在两台机器各自清理本轮隔离缓存并重新读取公开索引，确认 `.225` 只精确应用旧版哈希、`.246` 只精确应用新版哈希；检查 profile 下载、校验、缓存和真实 Peer 往返。两边均确认桌面 PID 未变化，未触碰草稿或活动任务。
- [ ] 用 devproj 或另一已连接 AID 公开读取 `lihui7` 的索引和文件，核对 `public`、哈希及精确版本；在隔离验收目录进行一次正常写入并确认服务端拒绝，不能改动正式布局对象。读取成功与写入拒绝分别记录证据。
- [ ] 仅清理本轮独立验收缓存，触发真实下载/应用后再次 Peer 往返；确认 PID 不变、profile 哈希正确。模拟 FS 暂时限流在本地注入时钟完成，不在真实 FS 上制造大量请求。
- [ ] 验证双版本隔离：在独立的隔离测试索引分别隐藏 `.225` 与 `.246` 的精确 Profile，不改公开索引。对每个版本尝试另一个版本的布局候选，检查只读探测是否拒绝缺失/歧义控件或身份不符，并确保不输入、不点击、不提交消息；只有全部必要控件和身份检查实际通过才允许兼容运行。由于两版布局差异较大，不预设跨版本兼容成功；失败应返回具体布局不兼容/版本引导状态，不能误套选择器。若探测确实通过，仍须在隔离 Peer 会话完成真实往返后才记录兼容成功。
- [ ] 发送一条脱敏适配诊断给已配置维护 Owner，记录实际发件 AID、稳定请求号、投递状态；请 Owner 确认收到后才把“Owner 收到通知”标为通过。随后再次触发同问题，确认没有重复消息、没有写入发布者 FS。
- [ ] 千问双机测试结束后，在 `.246` 依任务 8 顺序逐个测试其余五个桌面 Agent。每个至少完成 profile 选择和真实 Peer 往返；弹窗/附件/历史等被定位变更影响的操作单独验收。模型/账号配置阻塞时保留现场和具体原因，该插件不能标为已通过或进入正式发布。
- [ ] 回滚只影响布局：索引改回先前验收版本后重新拉取，核对原任务不重发、桌面 PID 不变。恢复本轮临时配置、保留桌面及服务运行，记录最终健康；不得把清理验收目录实现成退出桌面 Agent。
- [ ] 保存实际提交、候选版本、文件完整性、绑定 AID、每轮 Peer 标记及结果、FS 权限、通知、回滚和未通过项，diff 检查后提交验收文档。真实测试失败先修本地代码、补回归、提交新候选后再测，不能只在远端改脚本掩盖插件失败。

## 完成判定与后续发布边界

- [ ] 全部功能项必须有对应回归和可审查提交，设计中的发布端/读取端、兼容探测、升级引导、通知及一小时退避均有执行证据。
- [ ] 分开标记“代码/本地测试完成”“`.225` 旧版真实通信通过”“`.246` 新版真实通信通过”“交叉布局隔离探测结果”“账号/Owner 授权阻塞”，不能用 ready 或 DOM 样本冒充通信验收。
- [ ] 用户已要求版本高于 `.246` 并保证三台主机自动更新。先完成真实验收及 AGENTS.md 发布门槛，再合入主线、重新对照 registry/main/主机最高版本发布；registry 复核后在实际构建的 main 提交打附注标签并写 `docs/releases/`，最后逐台核对自动更新版本和完整性。当前不把候选隔离安装当作正式更新成功。
- [ ] 未通过真实验收的插件不随总包冒充已验证发布。声明式布局不能修复的原生协议变化，明确回到对应插件代码修复流程。

## 设计覆盖自检

| 已确认要求 | 执行任务 |
| --- | --- |
| 发布身份 lihui7、配置可迁移、其他 AID 公开只读 | 2、4、6、11 |
| 自动检测版本、忙时不打断、候选通过后上传 | 4、6、11 |
| 新旧版本布局、有限只读兼容探测 | 1、5、8、11 |
| 旧版提示桌面升级、新版给维护 Owner 发适配消息 | 1、7、9、11 |
| 版本只变布局未变时继续运行，新版兼容成功也通知补记录 | 1、5、7、8 |
| 下载/上传/通知限流退避，总预算最多一小时且重启不重置 | 2、3、6、7 |
| profile 不含可执行代码、不改身份与草稿保护、不重发任务 | 1、4、5、8 |
| 公开文件不可变修订、哈希/ACL 校验、缓存与索引回滚 | 2、3、6、11 |
| 真正的独立包可加载、先提交、先 `.246` test 验收 | 10、11 |
| 千问旧版 `.225` 与新版 `.246` 双机布局隔离及实际兼容性 | 1、5、6、11 |
