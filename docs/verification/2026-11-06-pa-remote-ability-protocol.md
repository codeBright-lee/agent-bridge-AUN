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
