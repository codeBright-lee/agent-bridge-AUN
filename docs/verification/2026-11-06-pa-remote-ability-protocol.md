# 个人助理远端 Ability 协议修复验收

日期：2026-11-06；分支：`feat/personal-assistant-extensions`。本记录区分本地验证与真实运行结果，不把请求发出或待确认状态写成能力执行成功。

## 修复范围

- 远端 AID 无需绑定到 PA 本机；配置有效 `selfAid` 即启用远程 Ability 客户端。`abilityProviders` 缺省或空数组不额外限制，非空名单仍限制，非法名单不会被转换为空名单放行。
- 规范和兼容索引均不存在时使用既有 `protocol/discover` 在线发现；网络错误、错误索引、契约不一致均不回退。在线完整定义直接校验，EvolCore 摘要按 `detail_ref` 补读 L3。
- 按真实契约校验参数、结果、来源、设备及关联字段；认证、确认和写入能力可按用户明确要求提交，由 Provider 判断权限。没有自动批准 Owner 请求的入口。
- AUN 账本接收与原请求关联、来自目标设备的待处理 `ack`；`pending`、`pending_confirmation` 等保持待处理，不能作为完成结果。只有最终有效 `result` 能证明完成。
- 本机协调工具保留原白名单和绑定校验；远端目标返回 Ability 发现引导，不建议在本机创建或绑定身份。

## 本地验证

- 完整 `npm test`（含 `npm run build:packages`）：1446 项，1440 通过、6 跳过、0 失败。
- 6 个跳过项为既有 Windows 专项，在当前 Linux 环境无法执行；未以此宣称 Windows 专项通过。
- PA、AUN 的 `publish:packages -- --only=…` 均仅执行打包预检并通过，没有发布 npm。
- 新回归覆盖名单语义、非法配置、认证确认契约、在线发现与拒绝、空结果与无有效回复、EvolCore 摘要、唯一设备、契约不一致和 ack 到最终结果。
- 在线摘要回归在实现补读 L3 前失败，修复后通过。未声称每个新增断言都独立完成红绿验证。
- `git diff --check` 通过。

## 真机进展

本地验证完成，尚未部署本轮候选，尚未认定 `pa246 → 远端 DSH` 或 WorkBuddy Ability 执行成功。后续先提交对应源码，再制作隔离候选并核对完整性、安装与加载，最后在 `.246` 验证。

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
