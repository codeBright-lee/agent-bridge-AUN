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
- [ ] Owner 在 ABWeb 对两条申请逐次批准后，核对真实加密结果及终态重投。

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
| doubao246.agentid.cn | 豆包 1.0.44 | 255ca6f4-9b16-4fe9-930a-7fa096f5e82c | Discover、加密 pending、通知 delivered，等待逐次批准 |
| dshfor246.agentid.cn | DSH 1.0.22 | 81938f14-48ac-43d2-a097-002e7b3c9cc8 | Discover、加密 pending、通知 delivered，等待逐次批准 |

两条真实申请均核对审批截止为创建后 12 小时、业务截止为发起后 1 小时。重传后仍各有一条待审批记录，指纹与审批截止不变。

`.246` 本地保存的 devproj 身份加载后私钥不可用，最初尝试未发送调用；随后使用本机真实 devproj 身份，通过 SSH 隧道访问 `.246` 管理接口，AUN 通信由本机 SDK 直接完成。没有复制私钥，也没有调用 `ec` 命令。

本轮只重载 AUN 插件，daemon PID 12060 未改变；未重启桌面 Agent，也没有执行桌面心跳或生成任务。readiness 仅验证实际插件的就绪能力处理和协议回包，不代表图片、视频或文档生成验收。

可复用脚本：[2026-11-06-aun-approval-peer-246.cjs](2026-11-06-aun-approval-peer-246.cjs)。脚本只发送真实调用、等待人工批准并验证结果，不自动批准操作。

尚未等待真实 12 小时；到期边界由可控时钟回归覆盖。SDK 在本机 Peer 连接时另报 ownership 后台任务数据库恢复不可用的警告，本次 Discover 和 pending 收发已成功；最终结果以实际批准后的回包记录为准。
