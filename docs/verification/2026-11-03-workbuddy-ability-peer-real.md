# WorkBuddy Ability 真实 Peer 验收记录

日期：2026-11-03

## 验收结论

本次完成了一个真实 AUN Peer 的在线闭环，证明能力不是只在本地加载：

- 真实 Peer：`devproj.agentid.cn`
- 隔离测试 Provider：`mabability-13a1b962.agentid.cn`
- WorkBuddy 健康状态：`ready`，传输方式为 CDP
- 能力：`agent/status/readiness`
- `definition_id`：`1f3606051f876716610e65d42eee7a83b1dd315055f8d03c479d94d680f641d6`
- Discover `call_id`：`ba49a422-c391-400a-a7f4-fd8b340ae99b`
- Discover `operation_id`：`79f4f7e9-7fe7-49cc-b176-7de7b9abde15`
- 调用 `call_id`：`4908a5cd-24b7-40e6-b42c-8ec0c7ffa77b`
- 调用 `operation_id`：`aa6975a6-e895-4f60-892d-3d8953514d91`
- Peer 收到的加密结果：`{"status":"ready"}`

## 实际步骤

1. Provider 通过真实 Owner 会话完成加密挑战和证明。
2. Provider 发布能力后，Peer 匿名读取规范 FS L1：`/.well-known/ability/index.json`。
3. Peer 按 `detail_ref` 读取不可变 L3，并核对 `publisher`、`path`、`definition_id` 和授权字段。
4. Peer 在线发送 `protocol/discover`，收到能力目录回投。
5. Peer 发起加密 readiness 调用；Owner 在管理接口逐次确认。
6. Provider 执行实际 WorkBuddy readiness handler，并向 Peer 回投加密 `execution_state=completed` 结果。
7. 验收结束后撤销测试能力，FS 索引已确认不再包含该能力。

## 环境边界

- 使用 `.246` 的 WorkBuddy 健康接口 `http://127.0.0.1:26108/api/plugins/workbuddy/health`，返回 `ready`；没有重启正式 daemon 或桌面进程。
- `.246` 当前绑定 WorkBuddy 的正式 AID 为 `209530905.agentid.cn`，插件版本为 `1.1.36`。对其规范 L1 地址 `https://209530905.agentid.cn/.well-known/ability/index.json` 的只读请求返回 `404 ability_index_unavailable`（request id `trace-42899f9e527aa9440cce01f965bd7b15`）；其当前管理端 `/api/plugins/aun/abilities` 和 `/api/plugins/aun/abilities/pending` 也返回 `404 not found`。
- Provider 使用隔离 AUN 身份和临时数据目录，不修改正式 AID、生产配置或桌面进程。
- `lihui7.agentid.cn` 本机只有公开证书，没有对应私钥，因此无法作为真实 Peer 完成加密闭环。
- 正式 `.246` WorkBuddy AID 尚未发布公开 Ability 索引；本记录不能替代正式 Provider AID 验收。
- 因此 `result.ok=true` 只表示本次单 Peer 技术闭环成功，不能表示计划要求的 `lihui7` 与 `devproj` 两个 Peer 全部完成；`phaseAccepted=false`。
- 当前真机阻塞点是 `.246` 正式 Provider 尚未提供 Ability 管理 API，公开 L1 也不可用；因此外部 Peer 无法通过正式 WorkBuddy AID 发现能力。需要将包含 AUN Ability 管理接口的新版 daemon/AUN 部署到 `.246` 后，才能对该正式 AID 做最终 Peer 验收。

## 验证文件

原始脚本：`docs/verification/2026-11-03-workbuddy-ability-peer-real.cjs`

脱敏结果：`docs/verification/2026-11-03-workbuddy-ability-peer-real.json`

清理错误：无；测试脚本已结束。临时目录中的身份私钥和 AUN 状态已删除，仅保留脱敏结果；`.246` WorkBuddy 保持运行。

## 本地回归

- Ability、PluginManager 和包加载专项：71 通过、0 失败。
- `npm test`（含 `npm run build:packages`）：1179 项，1175 通过、4 跳过、0 失败。
- 4 项跳过为 Linux 无法执行的 Windows 专项：桌面进程清理、DSH 安装向导、旧后台隔离和卸载停止流程。
- `git diff --check`：通过。
