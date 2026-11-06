# AUN 能力申请通知与 12 小时审批验证

## 已确认的规则

用户选择：审批申请保留 12 小时；原调用过期后需要重新发起，继续遵守 `ability-open-protocol-v1.md` 的协议。

- `protocol/discover` 只发现公开能力，不创建审批申请，也不通知 Owner。
- 有效能力调用先持久保存申请，向 Peer 返回加密 pending 回执，再向配置的 Owner 发送加密通知。重复 operation 不重复通知或延长截止时间。
- 通知包含调用方、Provider、能力路径、操作号、审批截止、最晚启动时间，以及 ABWeb 的逐次审批入口。
- 审批记录自接收后保留 12 小时；`sent_at + ttl` 仍是最晚启动时间，业务 TTL 上限保持 3600 秒。超过最晚启动时间不能批准执行，但审批期内仍可查看、拒绝。
- Owner 身份验证通知最长等待 12 小时，同时受发起管理会话剩余有效期限制。已持久验证的 Owner 不因普通重载重新验证。
- 旧账本缺少新字段时沿用原截止时间，不延长或复活旧请求。通知失败保留待审批记录，并记录具体阶段。

## 实施与验证步骤

- [x] 扩展操作账本的审批截止和旧记录迁移，保留原业务 TTL 检查。
- [x] 复用 AUN 的加密发送及恢复逻辑，新增调用申请通知；先给 Peer 回执。
- [x] AUN 管理页显示两种截止时间，过期后禁止执行；补充专项回归测试。
- [x] 运行完整测试、独立插件构建、隔离安装及源码包内容核对。
- [x] 在 `.246` 重载 AUN 测试包，验证 Owner 真实“确认”、真实 Peer Discover、pending 和通知投递。
- [x] 用户明确批准两条指定申请后，经已认证管理接口逐项提交，核对真实加密结果及终态重投。
- [ ] ABWeb 页面点击批准的独立验收：用户反馈已点击，但后台记录仍待确认，具体界面原因尚未查明。

## 本地结果

当前恢复后的源码重新运行：

- `npm test`：1409 项，1403 通过、6 跳过、0 失败；其中包含 `npm run build:packages`。
- AUN 操作账本、通知确认、Owner、管理界面专项：73 项全部通过。
- 6 项跳过均是 Linux 无法运行的 Windows 测试：WorkBuddy/Qwen 进程清理、Windows 端口归属、自定义 DSH 安装路径、隔离旧后台、Windows 卸载。
- 构建包的 24 个运行文件逐字节匹配 `.246` 已部署测试 tarball。
- 测试包已完成 dry-run、隔离安装和入口加载；未发布 npm。

## 真机环境与进行中的记录

测试主机：`molian@192.168.31.246`，管理端口 `26107`。

AUN 测试包：`agent-bridge-aun@1.0.47-test.20261106`。

包完整性：`sha512-XlI/Q06t+QWhq2AjVuP5fQgAvXKP34poR9xXdrnbQxDcGJhwBfpProovTHxbIh/ClNbJhyZLrtEjUiaDdtyJag==`。

真实 Owner：`lihui7.agentid.cn`；真实 Peer：`devproj.agentid.cn`。

| Provider | 插件版本 | operation_id | 当前结果 |
| --- | --- | --- | --- |
| doubao246.agentid.cn | 豆包 1.0.44 | 255ca6f4-9b16-4fe9-930a-7fa096f5e82c | 首轮调用在 13:58 超过业务 TTL，未收到最终结果 |
| dshfor246.agentid.cn | DSH 1.0.22 | 81938f14-48ac-43d2-a097-002e7b3c9cc8 | 首轮调用在 13:58 超过业务 TTL，未收到最终结果 |

两条真实申请均核对审批截止为创建后 12 小时、业务截止为发起后 1 小时。重传后仍各有一条待审批记录，指纹与审批截止不变。

## 14:13 重新发起

用户回复已批准后，14:11 只读核对发现首轮账本仍为 `pending_confirmation`，日志只有申请投递记录，没有成功批准记录。Peer 测试在 13:58 超时退出，不能据此报告闭环成功。此时 DSH 已由其他升级流程更新为 1.0.23，旧申请的执行目标版本也不再一致；本轮没有为继续旧调用而修改时间、账本或目标校验。

14:13 重新发送两项相同的只读 readiness 调用，沿用已持久验证的 Owner，不重复身份挑战：

| Provider | 当前插件版本 | 新 operation_id | 业务截止（北京时间） | 状态 |
| --- | --- | --- | --- | --- |
| doubao246.agentid.cn | 1.0.44 | d0b9c0e4-77fd-42a2-a45b-2f3024492d9f | 2026-11-06 15:13:26 | 已批准执行，真实加密结果与终态重投通过 |
| dshfor246.agentid.cn | 1.0.23 | a0d0b525-e7b1-4bce-aec1-8e180c57212b | 2026-11-06 15:13:29 | 已批准执行，真实加密结果与终态重投通过 |

此轮管理端口仍只监听 `127.0.0.1:26107`，daemon PID 仍为 12060。首轮没有批准成功的具体界面原因未取得证据，不能推断为发送失败或 Owner 验证失败。

## 14:18 最终结果

用户在本轮对话明确回复“已批准这两条新申请”后，后台账本仍为待确认状态。助理据此仅对上述两个具体 operation_id，经已有认证管理会话提交 `approved: true`，未自动批准其它请求，也没有将用户批准伪称为已经观察到的页面点击。

两个管理请求均返回 HTTP 200、`state: succeeded`、`delivered: true`。真实 devproj SDK 连接随后收到两条加密 Ability result，逐一核对 Provider 身份、`call_id`、`operation_id`、能力路径、契约指纹和结果：

```json
{"ok": true, "execution_state": "completed", "result": {"status": "ready"}}
```

脚本再次发送同一 operation、不同 call_id 后，收到相同终态结果；整个脚本于北京时间 14:18:55 正常退出，`ok: true`。这证明真实发现、申请、通知、用户批准、实际 readiness handler、加密回包及结果重投链路通过。ABWeb 页面按钮的提交路径仍未完成独立验收，不能将管理 API 成功作为该按钮已修复的证据。

保存的真实结果与批准来源见 [2026-11-06-aun-approval-peer-246-result.json](2026-11-06-aun-approval-peer-246-result.json)。

`.246` 本地保存的 devproj 身份加载后私钥不可用，最初尝试未发送调用；随后使用本机真实 devproj 身份，通过 SSH 隧道访问 `.246` 管理接口，AUN 通信由本机 SDK 直接完成。没有复制私钥，也没有调用 `ec` 命令。

本轮只重载 AUN 插件，daemon PID 12060 未改变；未重启桌面 Agent，也没有执行桌面心跳或生成任务。readiness 仅验证实际插件的就绪能力处理和协议回包，不代表图片、视频或文档生成验收。

可复用脚本：[2026-11-06-aun-approval-peer-246.cjs](2026-11-06-aun-approval-peer-246.cjs)。脚本只发送真实调用、等待人工批准并验证结果，不自动批准操作。

尚未等待真实 12 小时；到期边界由可控时钟回归覆盖。SDK 在本机 Peer 连接时另报 ownership 后台任务数据库恢复不可用的警告，本次 Discover、pending、最终结果及重投均已实际收发成功；未在本轮修改 SDK 或外部仓库。
