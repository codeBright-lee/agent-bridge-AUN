# AUNCore 1.0.112 发布记录

`agent-bridge-auncore@1.0.112` 已正式发布，registry latest 为 `1.0.112`；.246 已运行该版本并通过 WorkBuddy 真实文本往返。此版本仅缓解短暂文件占用；后续 SQLite 改造另行验收。

## 变更和来源

- 上一正式版本：`1.0.111`；本次版本：`1.0.112`。
- 修复提交：`main / 03906473`（延长话题文件占用恢复窗口）。
- 实际构建源码：`main / 4c93bb77312013bce356a493c18490032d311466`（准备 AUN 插件 1.0.112 验收版本）。从该提交的干净快照构建，未包含工作区并行修改。
- 正式附注标签：`agent-bridge-auncore@1.0.112`，指向实际构建提交。
- 相对 registry 1.0.111，仅四个包文件变化：运行时版本、话题存储重试、包清单、插件清单。
- SHA256：`e2e796cb5f8339c41d1badcf0812c2619aca529dfd7c13e0b6be46616a65d143`。
- npm integrity：`sha512-QoRQNiH+WQA0CWfZE+Gk1hmvuZ4295ZsGUenmCnluazny7Z8ECQaWg+auMszjN4T9+kNa2YDAECmsv3HRIW9PA==`。
- npm shasum：`8346bde4afcee834c6aeaa0c5e00478b13c719ad`；共 62 个包文件。

## 故障与验证

`THREAD_STORE_WRITE_BUSY` 发生在 AUN 入站登记话题时，Windows 的原子文件替换连续返回 EPERM，尚未执行该请求的 CDP 提交。WorkBuddy、其他桌面共用 AUNCore 存储；具体占用进程没有确证。

- Windows 重试由 6 次改为 12 次，退避上限 1 秒，总等待约 6.575 秒。仅重试同一原子替换，不重复执行业务事务、不重新发送任务。
- 专项：151 项，150 通过、0 失败、1 跳过。
- 完整 `npm test`：4216 项，4163 通过、0 失败、53 跳过。跳过项由既有平台及环境条件决定：Linux 上的 Windows 测试、受 TMPDIR 限制的跨文件系统测试、既有飞书驱动跳过项，完整名称见 JSON。
- `npm run build:packages`、发布预检、pack dry-run、冻结包隔离安装加载和 `git diff --check` 通过。
- .246 隔离文件使用真实 Windows 共享锁持续 1400 毫秒：旧版 889 毫秒返回忙错误且保留旧提交，新版 1664 毫秒成功；事务各执行一次。
- .246 通过正式插件升级 API 部署冻结包，AUN ready、后台 ok、WorkBuddy CDP ready/62941；绑定和其他插件版本核对一致。

## 真实桌面闭环

- 批次：`69f901d5-77cb-4b50-b16e-46ae601af9f3`，北京时间 16:12:19.306–16:12:54.563，总计 35257 毫秒。
- 话题：`thread-1798531948690-a207-bbaf`。
- 请求：`task-af311d36-d73b-4d6e-b546-93a768a01fba`。
- 真实路由：`bridge246.agentid.cn → workbuddy246.agentid.cn`，问题 `39+76`。
- 预期与实际均为 `ACC-204620050d2f4eed 115`；最终状态 passed。
- 按原请求读取结果，仅发送一次；每日自动巡检仍为关闭。

## Registry 和边界

正式 registry 包与冻结包逐字节一致，隔离安装及入口加载复测通过；.246 安装的 62 个包文件与正式包全部一致。npm 接收发布后经历短暂处理等待，已在可下载后核验。

修复无法消除永久文件占用；持续超过等待窗口仍保留旧提交并返回错误。隔离锁测试未锁定正式话题文件。用户报告的 WorkBuddy 白屏尚无证据与本错误关联，未将白屏记为修复。

机器可读证据见 [同名 JSON](2026-12-29-agent-bridge-auncore-1.0.112.json)。
