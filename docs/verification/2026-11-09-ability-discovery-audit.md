# Ability 发现互通复核（2026-11-09）

## 范围和结论

本次完成参考仓库更新、源码对照、匿名 FS 读取、通用 Peer 的真实加密发现，以及最新 EvolCore 解析器对真机数据的兼容检查。**尚未修改运行时代码，以下发现不是修复完成声明。**

用户提出的三层划分成立：名录负责找 AID，Ability 负责发现契约和结构化调用，消息负责普通派活。知道目标 AID 后，调用方不应要求它绑定在本机，也不应要求先获得整个 Owner 名录才能读取目标主动公开的契约。发现入口按 AID 寻址；真正执行时，再从在线发现结果选择设备，避免一项任务在多个设备重复执行。

`dsh-linux.agentid.cn` 当前通信正常、能力尚未发布；除此之外，MAB 与最新 EvolCore 还存在可复现的路径、索引解析、在线回包和 schema 兼容问题。因此，之前仅用“等待 Owner 验证”解释整个互通问题不完整。

## 参考版本

两个参考仓库均已实际执行 `git pull --ff-only`，保留原有未跟踪文件：

| 仓库 | 分支 | 更新结果 | 核查提交 |
| --- | --- | --- | --- |
| `~/dev-lih/kite` | `master_1.0.0` | 从 `2df73267` 快进到最新；SDK 为 `@agentunion/fastaun` 0.5.34 | `fc31bfd810080b6e6027718d6273c79eeafd1f25` |
| `~/dev-lih/evolcore` | `main` | 已为最新 | `c2bbad46f2f69ca678a3a346fb143c272ddad615` |
| MAB | `feat/personal-assistant-extensions` | 本次核查起点，未合并其它工作区改动 | `9f3b46c97078028cad6e5092a5db0e56b8807468` |

Kite 中 SDK 的实际目录是 `aun-sdk-core/ts`，不是独立 Git 仓库。SDK 提供加密消息、设备元数据、FS 读写和 ACL，并不自动为大模型注册、发布业务 Ability。仅升级 SDK 不能修复本次业务协议差异。本分支当前依赖仍为 SDK 0.5.31，本次没有更改依赖。

## 真机只读结果

匿名 HTTPS 检查两个索引入口；另以 `devproj.agentid.cn` 发送真实加密 `protocol/discover`，不指定物理主机或目标设备，不调用业务 handler：

| Provider AID | `/ability/index.json` | `/.well-known/ability/index.json` | 在线发现 |
| --- | --- | --- | --- |
| `dsh-linux.agentid.cn` | 404 | 404 | 加密成功回包，`capabilities: []` |
| `dshfor246.agentid.cn` | 404 | 200，列出 readiness 和 task | 加密成功回包，仅 readiness |
| `209530905.agentid.cn`（WorkBuddy） | 404 | 200，仅 readiness | 加密成功回包，仅 readiness |

原始发现回包及关联 ID 见[验证数据](2026-11-09-ability-discovery-audit.json)。三个请求均为 `delivered`，各收到匹配 Provider 的加密结构化结果；这证明通用 Peer 到这些 AID 的发现通信可达，不能将空能力列表归因于跨主机不通。

## 已确认问题

### 1. 发布入口与参考实现不同

MAB [发布器](../../src-ts/plugins/aun/ability-publication.ts) 固定写 `/.well-known/ability/index.json`。最新 EvolCore 的 `src/ability/application-service.ts` 和 `src/ability/publication.ts` 固定发布 `/ability/index.json`，使用相同的 `aun.ability.index.v1` schema。

所以按用户描述直接读 `<AID>:/ability/index.json` 时，当前已发布的 MAB Provider 也返回 404。这与主机位置、聊天权限无关。

### 2. PA 按路径误判索引格式

PA [远端客户端](../../src-ts/plugins/personal-assistant/remote-ability.ts) 先读 `/.well-known`，缺失后读 `/ability/index.json`，但后者被无条件视为旧格式，只接受 `abilities`。

将真机读取到的合法 v1 索引放到 EvolCore 使用的入口交给当前 PA，复现错误：`能力索引缺少 abilities 列表`。最新 EvolCore 在该入口使用 `capabilities`，不能把路径等同于格式版本。

### 3. 在线发现回包仅与 MAB 自身兼容

MAB [AUN Provider](../../src-ts/plugins/aun/index.ts) 当前回包为 `result: {spec_version, capabilities}`，条目包含完整 schema，但不包含 `release_id`、`detail_ref`。

最新 EvolCore 的 `src/ability/interop-v1.ts` 中，`AbilityDiscoveryAccumulator` 要求 `result.protocol.spec_version`，并校验条目的 `release_id`、`detail_ref`。用该解析器直接读取本次三个真机回包，均返回 `false`，不能得到发现结果。MAB 的 PA 同时接受两种 protocol 位置，因此自身测试成功不足以证明跨实现互通。

仅补 `protocol` 也不够：还要补齐发布引用，确保在线摘要与同一 L3 契约、发布记录一致。

### 4. 任务契约超出参考实现的 schema 范围

最新 EvolCore 能解析 MAB 公开的 L1，也能解析 readiness 的 L3。解析 `agent/task/run` 的 L3 时，因 `params_schema.properties.task.pattern` 不在其 schema 白名单中而报 `contract_invalid: unsupported schema keyword`。

MAB 使用标准 JSON Schema 的 `pattern` 本身并非错误；问题是两端支持范围不一致。修复前需要决定采用共同子集，还是由对端扩展支持，不能宣称已有契约完全互通。若调整契约，必须保留 handler 对纯空白输入的校验、重新生成 definition ID 并重新发布，不能只手改远端 JSON。

### 5. 注册、发布和实际运行版本不一致

本机 `dsh-linux` 已由 DSH Chrome 候选版本注册 readiness、task 两项能力。当前配置为：Owner `lihui7.agentid.cn`；Ability Owner 验证记录为空；发布选择和发布账本均为空。日志可见 11 月 6 日验证请求发起记录，但本次检查未找到完成记录。因此当前两个 FS 入口都不存在、在线发现返回空列表，符合现有实现。

这并不证明用户没有回复，也不代表它没有大模型，只说明当前实例没有保存有效的 Ability Owner 控制权验证和发布记录。AID 名片声明归属、普通聊天权限与该本地发布记录是不同材料。

`.246` 当前 DSH 已运行 `1.0.30`，只声明 readiness；FS 索引仍保留 11 月 6 日候选版本的 task 条目。在线发现仅返回 readiness，说明旧索引未随当前能力集收敛。WorkBuddy 当前候选版本已注册 task，但发布选择仍仅 readiness，因此 task 不会进入远端发现。

发布状态也不能只用“账本非空”概括：需要区分当前已注册、Owner 已选择、FS 已公开、契约仍匹配、在线可执行。

## 与 Owner 名录及 ec CLI 的关系

最新 EvolCore 的 `ec ability` 主要是经 daemon 管理本地能力包、实例、发布和授权的命令；远端发现通过 FS 与 `protocol/discover` 实现。不能把本地 `ec ability list` 当作任意远端 AID 的能力查询。

参考代码仍在 `src/core/command/command-handler.ts` 对托管 `ec fs` 做当前 Agent / 当前私聊对端范围校验，仍可返回此前出现的 `Managed personal storage is limited ...`。Owner 名录准入是另外一层；名录刷新不能保证解除托管 FS 的会话范围限制。MAB 应使用自己的 AUN 端口和 SDK，不能依赖参考工程的 CLI 安装、会话或名录快照。

名录不是所有 Owner 资产的公开清单。可按已获准的名录找 AID，再读取对方主动公开的能力；已知 AID 的公开发现不需要向调用方暴露整个 Owner 名录。

## 最小修复范围与验收条件

1. 统一公开入口：支持 `/ability/index.json`，兼容 MAB 已使用的 `/.well-known`，明确主入口、迁移、冲突和撤销规则；不能用无条件覆盖破坏同一 AID 的其它发布者条目。
2. PA 按 `schema` 识别 v1，保留旧 `abilities` 的兼容；两个入口均校验 publisher、detail_ref 和 L3，权限错误和网络错误不能伪装成空列表。
3. 在线发现返回共同的 `result.protocol` 和发布摘要字段；直接用最新 EvolCore 解析器验证，不只测试 MAB 调 MAB。设备 ID 继续使用认证传输元数据，业务调用仅发往选定设备。
4. 协调 task schema 的共同支持范围，保留输入校验。运行版本变化时识别旧发布条目，收敛 FS 和在线状态；不自动增加 Owner 未选择的新能力。
5. 在真实 Owner 验证完成后，为 `dsh-linux`、WorkBuddy 明确选择发布 task；分别完成 `devproj → Provider` 和 `devproj → pa246 → Provider` 的发现、确认申请、真实批准、最终结构化结果闭环。

最后一项尚未完成，不能声称远端任务已可人工直接调用。任务接口当前只交付文字，OCR、图片输入和文档附件返回也不因大模型存在而自动具备，需使用实际声明并验证的契约。

本次未发布 npm、未重启服务、未修改生产配置、未代替 Owner 确认。SDK 临时 Peer 连接出现既有 `ownership task database recovery is unavailable` 警告，三个只读发现仍均完成加密收发；未验证 Ownership 后台恢复能力。
