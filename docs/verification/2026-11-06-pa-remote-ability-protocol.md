# 个人助理远端 Ability 协议修复验收

日期：2026-11-06；分支：`feat/personal-assistant-extensions`。本记录区分本地验证与真实运行结果，不把请求发出或待确认状态写成能力执行成功。

## 修复范围

- 远端 AID 无需绑定到 PA 本机；配置有效 `selfAid` 即启用远程 Ability 客户端。`abilityProviders` 缺省或空数组不额外限制，非空名单仍限制，非法名单不会被转换为空名单放行。
- 规范和兼容索引均不存在，或 FS 明确返回 `UNKNOWN_BACKEND` 时，使用既有 `protocol/discover` 在线发现；网络错误、权限拒绝、错误索引、契约不一致均不回退。在线完整定义直接校验，EvolCore 摘要按 `detail_ref` 补读 L3。
- 按真实契约校验参数、结果、来源、设备及关联字段；认证、确认和写入能力可按用户明确要求提交，由 Provider 判断权限。没有自动批准 Owner 请求的入口。
- AUN 账本接收与原请求关联、来自目标设备的待处理 `ack`；`pending`、`pending_confirmation` 等保持待处理，不能作为完成结果。只有最终有效 `result` 能证明完成。
- 本机协调工具保留原白名单和绑定校验；远端目标返回 Ability 发现引导，不建议在本机创建或绑定身份。

## 本地验证

- 最终源码 `7618ad4` 的完整 `npm test`（含 `npm run build:packages`）：1448 项，1442 通过、6 跳过、0 失败。
- 6 个跳过项为既有 Windows 专项，在当前 Linux 环境无法执行；未以此宣称 Windows 专项通过。
- PA、AUN 的 `publish:packages -- --only=…` 均仅执行打包预检并通过，没有发布 npm。
- 新回归覆盖名单语义、非法配置、认证确认契约、在线发现与拒绝、空结果与无有效回复、EvolCore 摘要、唯一设备、契约不一致和 ack 到最终结果。
- 在线摘要回归在实现补读 L3 前失败，修复后通过。未声称每个新增断言都独立完成红绿验证。
- `git diff --check` 通过。

## 真机进展

本地验证与 `.246` 候选部署完成。真实 `devproj → pa246` 已验证在线发现、按声明提交调用、收到待处理回执和查询原请求。WorkBuddy 与 `.246` DSH 的请求均进入 Provider 待确认列表；没有替 Owner 批准，也没有取得业务能力执行结果。`.239` 的 AID 当前未发布能力，在线返回空列表。各轮问题和最终证据如下。

部署前只读快照：PA `1.0.11`，AUN `1.0.47-test.20261106`；PA 使用 `claude-cli` 默认模型，`selfAid=pa246.agentid.cn`。WorkBuddy readiness 已选择，但当前 Owner 尚未验证；本轮不能替 Owner 批准。DSH `dshfor246.agentid.cn` 的 Owner 已验证，仍需逐次确认。

### 首轮候选及发现的问题

源码 `8ba165b2bf69693583226a7838f360ece4585c3b` 制作 PA `1.0.12-verify.20261106.8ba165b`、AUN `1.0.48-verify.20261106.8ba165b`，没有发布 npm。两包本地、Windows 隔离安装和入口加载通过，上传 SHA-256 及包内 49 个文件逐一匹配。通过原有升级接口切换两个插件，核心 PID `12060` 未改变，PA/AUN 配置文件摘要未改变。

真实 `devproj → pa246` 调用记录证明：

- `dsh-linux.agentid.cn` 的在线 `protocol/discover` 返回有效 `completed` 响应，`capabilities: []`，PA 报告空列表。此时 `.239` 本机控制接口也显示该 AID 的 `selected: []`、`published: false`、`ownerVerified: false`；插件有 readiness 定义不等于该 AID 已发布能力。
- WorkBuddy 与 `.246` DSH 的工具仍返回泛化错误。直接执行 `mab fs cat … --as pa246.agentid.cn --json` 复现 `UNKNOWN_BACKEND`，即 AUN 无法确认目标 FS 后端，尚未发送业务 Ability。不能据此认定目标未在线或已拒绝 Ability 权限。
- 因此该轮不作为 WorkBuddy/DSH Ability 调用通过依据。随后通过升级接口恢复 PA `1.0.11`、AUN `1.0.47-test.20261106`，只读状态确认两者 `ready`、核心仍为 PID `12060`。回滚末尾“全部旧桌面 PID 仍在”断言失败：原 ZCode 进程已退出，来源未确认；不能声称该轮所有桌面进程始终不变。没有调用 ZCode 停止或重启接口。

### FS 后端兼容补充

仅对明确的 `UNKNOWN_BACKEND` 错误增加在线发现入口，依然校验认证回包、精确契约和唯一设备；文件读取的网络错误、权限拒绝不回退。在线摘要仍需能读取 L3，不能凭摘要猜测 schema。

新增“FS 后端无法确认”测试在修复前失败，错误码为 `UNKNOWN_BACKEND`；修复后专项 34/34 通过。再次完整 `npm test`：1448 项，1442 通过、6 项既有 Windows 专项跳过、0 失败。后续重新制作唯一候选版本，并记录新的现场基线，不复用首轮过期的桌面 PID 断言。

### 人工确认窗口和并行现场变化

复核调用链发现原固定 30 秒 TTL 会在 PA 等待响应结束时耗尽，无法给人工确认留下正常窗口。增加断言先复现 `30 !== 300`，再将需要确认的调用改为 300 秒；其他调用仍为 30 秒。再次全量测试为 1448 项，1442 通过、6 跳过、0 失败。

第二轮准备时，版本守卫检测到 AUN 已被其他终端改为 `1.0.47-verify.20261106.1`，在部署前停止，没有覆盖该版本。逐文件核对表明其 `peer-messaging.js` 与本次 ack 实现一致，`index.js` 另有附件正文发送修复。后续保留这份运行中的 AUN，仅部署本分支的新 PA；不得把远端 AUN 的附件改动算作本次提交内容。

### 最终候选与真实链路

- 源码提交：`7618ad43279e1556b749dc8ec4bfe09f6b58caa2`；此前修复提交为 `8ba165b`、`a6627fb`。主线合并提交为 `24db7ae`，包含当时 main 的 `6ff6eb4`。
- 仅部署 `agent-bridge-pa@1.0.14-verify.20261106.7618ad4`，没有发布 npm。包 SHA-256：`dec1e39f5d357249c84c52948f1731588ded1021c2d102be91ac40bfc5f4c771`；npm 完整性：`sha512-X6DIYz8FNOkUHH4a9tmOGvaEq/WuIs8oRqEzfat5W5nVEdkQ5eL5I5N60hAwx09CzMEiFI09Igm22xuvxnGQzg==`。
- 本地与 Windows 隔离安装、入口加载通过；最终运行目录的 21 个包文件与隔离安装结果 SHA-256 逐一匹配。
- 保留 AUN `1.0.47-verify.20261106.1`。PA 仍使用 `claude-cli` 默认模型，`selfAid=pa246.agentid.cn`，未增加 Provider 限制名单。
- 2026-11-06 18:23—18:27（北京时间），使用真实 SDK 从 `devproj.agentid.cn` 发送四个独立线程到 `pa246.agentid.cn`，四次最终回复均校验发送方、线程及 `encrypted=true`。再核对 PA 的实际工具记录、AUN 请求账本与 Provider 待确认记录，未使用 `agents_call` 或 `coordination_dispatch` 替代 Ability 调用。

| 目标与操作 | 实际协议结果 | 验收结论 |
| --- | --- | --- |
| `.239` `dsh-linux.agentid.cn` 发现 | `protocol/discover` 返回 `ok:true`、`execution_state:completed`、`capabilities:[]` | 在线发现可达，当前没有已发布能力 |
| WorkBuddy `209530905.agentid.cn` 发现 | 返回 `agent/status/readiness` 完整契约，`auth_required:true`、`require_confirm:true` | 权限声明被识别 |
| WorkBuddy readiness 调用及原请求查询 | `c-fed8838e-61a9-4e70-83cb-1e1aee83ff6c`；真实 `role:ack`、`execution_state:pending`，Provider 为 `pending_confirmation` | 申请已到达，未执行完成 |
| `.246` DSH `dshfor246.agentid.cn` readiness 调用及原请求查询 | `c-38d2e5fc-6f0f-4c57-9fd8-a716dbe6b236`；真实 `role:ack`、`execution_state:pending`，Provider 为 `pending_confirmation` | 申请已到达，未执行完成 |

两次调用均核对目标设备、`call_id`、`operation_id`、`definition_id` 与 300 秒启动 TTL；确认回执没有被转换为成功结果。上述状态是验收当时的记录，不能承诺旧请求在过期后仍可批准；人工复测应发起新的明确请求。

`.239` 本机管理接口同时显示：`dsh-linux.agentid.cn` 对应 `dsh-chrome`，插件包含 readiness 定义，但 `selected:[]`、`published:false`、`ownerVerified:false`。因此“插件具有定义”与“AID 已发布能力”必须区分；需要在 Provider 的现有管理入口验证 Owner 并选择发布，PA 不能代替该步骤。未新增远端聊天或任务执行能力。

### 最终回滚复测与运行状态

第一次回滚已恢复 PA `1.0.11/ready`，随后无关插件守卫发现 ZCode 从 `1.0.16-verify.20261106.1` 变为 `.2`，因此该轮整体检查失败并暂停。只读复核确认：唯一无关版本变化为 ZCode，PA/AUN 配置摘要、核心 PID 和其他插件版本及状态均未改变；本任务没有调用 ZCode 升级接口，也未覆盖其新版。

保留原始失败记录，以变化后的现场另建隔离基线。重新完成隔离安装与加载后，18:31:35 回滚 PA 到 `1.0.11/ready`、18:31:49 恢复最终候选，两次完整保护检查均通过。核心仍为 PID `12060`，配置摘要未变，新基线桌面进程均在，最终候选 21 个文件逐一匹配，AUN 与 ZCode 保持现场版本。

Codex CLI 与 ChatGPT 插件原本已为 `failed`，本任务未更改，也未将它们计入通过范围。没有执行待确认业务、没有发布 npm，也没有完成独立子 Agent 代码审查；完成了调用链自查和上述测试。

筛选后的真实证据见 [验收证据 JSON](2026-11-06-pa-remote-ability-protocol.json)。证据不包含密钥、配置正文或用于批准操作的确认指纹。

### 人工复测

向 `pa246.agentid.cn` 发送：“请发现 `209530905.agentid.cn` 的能力，再查询 `agent/status/readiness`；需要权限时提交申请，返回真实请求编号和状态，不要代替 Owner 批准。”

预期先报告已发布的契约，再按当前 Provider 状态返回待确认或明确错误。只有收到最终有效的 `result`，才能报告真实 `ready/degraded/failed`。
