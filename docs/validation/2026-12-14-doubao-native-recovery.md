# 豆包共享聊天原生任务状态恢复

日期：2026-12-14，北京时间。故障主机 `.193`（`DESKTOP-56VQH0B`），发生于已安装 APK 的共享聊天入口。

## 故障证据与修复

`.193` 的 `state/logs/mab.log` 与 `state/aun/threads.json` 一致：14:40:38 首次执行 `agent/task/new`，豆包返回“豆包输入框含有未发送内容，不能新建会话”。该拒绝位于 CDP 新建点击之前，没有创建会话或发送首轮请求；AUN 已将话题标为 `unknown`。14:41:04 和 16:37:07 在原话题再次请求时均被 `NATIVE_TASK_STATE_UNKNOWN` 拦截。

故障话题为 `thread-1797230436048-c189-115b`；桌面插件为 `doubao-dkzsl0.agentid.cn`，请求方为 `bridge-a1b2c3.agentid.cn`。当时实际 AUN 为 `1.0.93-test.20261214.2`，豆包为 `1.0.55`。只读 CDP 核对仍为空白页、消息数 0、输入框有 55 个字符的草稿。

修复仅在 AUN 插件内完成：豆包新建能力返回该精确拒绝时，保存 `unstarted` 并提示先处理草稿，允许在原话题重新发送；首轮或新建结果未知继续阻止重发。旧版未知话题必须有本代次首条消息之后的精确本机出站拒绝回执才恢复；后续存在其它执行结果、首条缺失、已更换关联或删除重建均不能误用旧证据。豆包调用前持久化 `attemptedAt`，防止恢复后发生断连、失败回执未落盘时再次采用旧证据。

修复源码提交 `db310729e87d591427e0cc21ad97f4a930b58ebe`。验收脚本提交 `87ec30f41768b7412eebea755391ebe57761b642`；现场发现托管依赖目录与验收脚本模块搜索路径不同，脚本修正及改走后台现有升级/回滚接口后提交 `cf4b0b472d72b1fc8795c990ba1bd4a99adad63e`。入口为 [真机验收脚本](../verification/2026-12-14-doubao-native-recovery.cjs)。

## 本地验证

- 新增故障、原话题重试、重载后续聊、未知结果不重发、旧回执恢复、恢复后二次未知以及删除重建边界回归；均先观察失败后完成修复。相关 192 项在首轮扩大测试后全部通过，后续新增的历史代次回归通过。
- 最终 `TMPDIR=/tmp/ab-doubao-193-debug/test-tmp npm test`：3361 项，3324 通过、37 项条件跳过、0 失败，包含 `npm run build:packages`。跳过项及原始日志保存在本机 `/tmp/ab-doubao-193-debug/`。
- 首次完整运行未设置测试要求的 `TMPDIR`，前置环境断言失败；设置后曾出现一次安装器测试进程通信反序列化错误，该文件单独 3 项通过，最终完整重跑通过。
- AUN 发布预检、`npm pack --dry-run`、实际打包、隔离安装、编译入口与运行时版本加载、脚本语法检查、`git diff --check` 通过。
- 用 `.193` 取回的真实故障话题账本离线检查，满足旧版明确未创建的恢复条件。

## 测试候选

候选为 `agent-bridge-auncore@1.0.93-test.20261214.3`，仅供本轮测试，未发布 npm；包清单、插件清单、运行时和锁文件已同步。

- tarball SHA-256：`b4f6f770408ef27a1bfa206df4478257b2afa79b519219f77b06c1e6407971b6`。
- npm integrity：`sha512-jaUhqUlJlKMzvznTWHVqM8QW+6xr/pGMlq9nuMhAjkPQ3l/EYEQbT+khsIFVttsG1/Zal+nRRsxn09N4Y2LpDA==`。
- 解包文件目录摘要：`cf4e88efcfe8cb7fdb4f358125f867a124dea58afd4eb02d1b5ba38bd51a3bd4`，按验收脚本的相对路径及文件 SHA-256 排序计算。

## 真机状态

`.246` 后经网段唤醒恢复 SSH，核对主机名 `DESKTOP-HANKUMD`、后台健康。豆包原进程占用了桌面配置但没有 CDP；备份关键偏好和本地存储后，通过后台停止/启动恢复 CDP。随后用已提交候选及后台原生升级路径更新 AUN，部署记录 `/tmp/ab-doubao-193-debug/246-deploy.json` 显示版本 `1.0.93-test.20261214.3`、文件摘要与候选相同，后台 PID、AUN 配置、其它插件版本/状态及依赖摘要均保持不变。

共享聊天真机验收已确认关键修复路径：有草稿时 `agent/task/new` 返回 `NATIVE_TASK_NOT_STARTED`，话题账本保存 `unstarted`；测试草稿清空后，下一次请求没有再被 `NATIVE_TASK_STATE_UNKNOWN` 拦截，而是在后续豆包调用中因本地电脑环境未就绪失败。豆包返回 `ACCOUNT_NOT_AVAILABLE`，未取得成功回复，故无法验证后续重载续聊和口令保持。验收脚本在失败后检查并恢复了原页面文档/HTML；`chat.json` 与 `draft-before.json` 保存在 `.246` 验收目录 `C:\Users\molian\ab-doubao-recovery-db310729`。用户表示已登录后再次检查，当前 CDP 页面仍有“登录”按钮，本地电脑环境 `isReady=false`、错误 `ACCOUNT_NOT_AVAILABLE`；刷新空白页后结果不变。请在该活动豆包桌面完成登录并让“本地电脑”环境就绪后，再重跑共享聊天验收。

`.193` 本轮没有执行部署。只读检查发现其 AUN 显示版本同为 `1.0.93-test.20261214.3`，但实际目录摘要为 `2d1c4aa9ca0585dbfa50f92206be6bc58eb61a0f56f96bd300d8bef73c72db91`，与本候选 `cf4e88efcfe8cb7fdb4f358125f867a124dea58afd4eb02d1b5ba38bd51a3bd4` 不同；还多出 `friends.js`，话题相关编译文件也有差异。现场来源未确认，保留原包与 55 字桌面草稿，待 `.246` 完整验收后再核对 `.193` 变更来源及升级计划。未修改 APK、外部工程或发布 npm。
