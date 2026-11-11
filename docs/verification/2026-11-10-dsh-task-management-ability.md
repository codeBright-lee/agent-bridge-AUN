# DSH 任务管理 Ability 验收记录

日期：2026-11-10；分支：`feat/personal-assistant-extensions`。

## 源码与范围

- `6762ef9`：先提交实施计划。
- `345f53f`：真实页面任务目录与正文只读入口。
- `47fcf9f`：从 AUN 认证账本透传调用者身份。
- `cd6b61d`：recent/read/switch/new、修订 2 的 run、调用者任务选择和回归测试。
- `1f5fba04967edabb4f8034c246930e54ce2ee5a6`：实际构建候选的源码提交。
- 未修改 EvolCore，未发布 npm、未合并 main。核心 `1.0.83` 仅为本次本地候选，并非已经发布。

## 本地验证

- DSH、宿主与 AUN 确认链路专项：214/214 通过；后续全量包含最终补充的取消和忙碌状态回归。
- 最终 `npm test`：1564 项，1557 通过、7 项 Windows 条件跳过、0 失败。
- `npm run build:packages`、核心/AUN/DSH/DSH Chrome 发布预检和 `npm pack --dry-run` 均通过。
- 四个 tarball 在隔离目录实际安装；核对包版本、编译入口、运行清单、配置 Schema 与六条能力的参数/结果 Schema 均通过。
- `git diff --check` 通过。
- 候选核心最初采用预发布号时，现有 semver 依赖规则拒绝了 `>=1.0.78`；改为未发布候选 `1.0.83` 后完整重跑通过，没有改变版本兼容实现。

| 包 | 候选版本 | tarball SHA256 |
| --- | --- | --- |
| `mu-agent-bridge` | `1.0.83` | `513feb6f5c8f564f0c0e1c95948b88463abebd1d796dfca8eae7d05a80874423` |
| `agent-bridge-aun` | `1.0.52-test.20261110.1` | `ed865f534437a73c5816775522b61f98cf5e86d4bf3029eccec129a546308d50` |
| `agent-bridge-dsh` | `1.0.38-test.20261110.1` | `06fb51c8ae6c405911f0d00456156794c277dbbbb582a8ef30b0405f386ced9d` |
| `agent-bridge-dsh-chrome` | `1.0.7-test.20261110.1` | `7283cf6c3eb1ae32f8342cb6c6138390eed01246a24ac2c005e88420062a03c8` |

## `.246` 真实桌面验证

先在 Windows 独立目录安装已提交候选，保持原后台不变，使用候选核心的 PluginManager 加载 DSH 并连接真实 CDP。此项验证的是桌面和能力 handler，不将其声称为 AUN Owner 审批闭环。

- 最近任务返回 15 项；读取前后当前任务相同，没有发送模型消息。
- new 返回真实新任务 `session-87170b68-27d6-4979-8d54-19197dcd502d`；run 返回该 ID 和随机口令。
- 桌面 read 使用 persisted 历史，读到真实助理回复。
- 切回原任务再切到测试任务，第二轮 run 在相同 ID 正确复述第一轮口令。
- 另一 Peer 的未选择 run 使用 `session-276886b4-4c1a-4eaa-a0e0-ae097b42b0cf`，与第一个任务不同。
- 测试结束恢复原活动任务，原后台保持运行。机器可读证据见[桌面结果](2026-11-10-dsh-task-management-246.json)。

候选目录：`C:/Users/molian/AppData/Local/Temp/mab-dsh-task-1f5fba0`。不修改原全局核心或托管插件包。

## `.239` 部署与公开发现

- 候选服务启动日志显示核心 `1.0.83`、AUN `1.0.52-test.20261110.1`、DSH Chrome `1.0.7-test.20261110.1`；健康状态均已核对。随后发现另一终端把 `.239` 磁盘上的 AUN 包元数据更新为 `1.0.52`，因此不把后续 AUN 运行状态归因于本候选包。
- 原运行包、AUN 状态和启动脚本备份在 `/tmp/mab-dsh-task-candidate-48sc89zx/239-backup`；原桌面空闲且无草稿，切换服务前没有 executing 操作。
- `.239` AUN 29 个文件、DSH Chrome 22 个文件与隔离安装候选逐一 SHA256 相同。
- 已保留验证过的 Owner `lihui7.agentid.cn`，为 `dsh-linux.agentid.cn` 发布 readiness/run/recent/read/switch/new 六项能力。run 使用新的 definition_id，旧定义没有混用。
- 独立真实 `devproj.agentid.cn` Peer 已成功读取公开索引和六项 L3 契约，在线 discover 已收到目标设备响应；六个业务操作均进入 `pending_confirmation`，操作账本明确记录 Owner 通知已投递，尚未计为执行成功。
- 真实业务调用正在等待 Owner 逐次确认；尚未把 pending 记录计为成功。最终操作 ID 与回包结果待补。

当前候选服务脚本：`/tmp/mab-dsh-task-service-1f5fba0.cjs`。既有 SDK 输出 `ownership task database recovery is unavailable` 后台警告；本次公开资料和在线发现仍已成功，不把此警告冒充业务调用失败原因。

## 人工测试

在任意支持 AUN Ability 的个人助理中发送：

```text
发现 dsh-linux.agentid.cn 的能力，调用 agent/task/recent，列出最近三个任务的真实 ID。
```

拿到 ID 后请求 `agent/task/switch`，再请求 `agent/task/read` 或 `agent/task/run`。Owner 在 dsh-linux 会话批准每次申请；多项待确认可先发 `/ability pending`，核对固定清单后回复编号（例如 `1,2,4`）批准选中项，或回复“确认”处理全部。同一 Provider 与 Peer 的后续 run 继续所选任务，插件重载后应重新选择。

网页 read 只读取当前活动任务；列表只代表已加载侧栏。new 要求新的 ID，当前空白页不能真正新建时明确报错；未选择的首次 run 可使用无人绑定的默认空白页。返回附件仍走既有聊天入口。
