# AUNCore 1.0.113 发布记录

`agent-bridge-auncore@1.0.113` 已发布，registry latest 为 `1.0.113`。.246 已通过正式插件管理接口升级，原历史完整迁移到 SQLite，WorkBuddy 真实 AUN—CDP 往返通过。每日自动巡检仍关闭。

## 故障与改动

原 `THREAD_STORE_WRITE_BUSY` 发生在公共 AUNCore 收件登记话题阶段：Windows 拒绝替换 `threads.json`，请求尚未提交 CDP。WorkBuddy 和其他桌面本来共用该存储；具体文件占用者未确证。1.0.112 延长等待仅作缓解，本次移除日常整体 JSON 替换路径。

- 使用 Node.js 内置 SQLite，话题元数据、消息、摘要、命令凭证分表保存；仅更新变化行，事务提交失败保留上一提交。
- 首次严格迁移 JSON 并保留原件；迁移标记阻止数据库丢失后重新导入过期 JSON。损坏不回退空库。
- WAL 模式；写锁异步等待约五秒，取得锁前不执行业务回调，不重新提交桌面任务。
- 主库上限 64 MiB；WAL 16 MiB 为写入前压力门槛，不是整个目录的绝对容量上限。
- 增加 `thread storage show/clean/compact`：清理先预览，仅明确执行时清除七天以前、已结束且未运行的话题正文，保留映射、摘要、墓碑、消息身份和幂等凭证。容量触顶后仍能先释放旧正文页再保存去重编号。
- 只读参考 ACP-APP 最新远端版本 `8b671372d9b91f31fb5cbaf0650de2345f5904e8`：其轻量话题目录仍用 JSON，消息及会话摘要使用 SQLite WAL。本次未修改 ACP-APP 或 EvolCore。

## 来源与发布物

- 上一正式版本：`1.0.112`，本次：`1.0.113`。
- `main / 883e8fdc`：将 AUN 公共话题迁移到 SQLite 并增加历史维护。
- `main / 2d96b456`：保证话题库容量触顶后仍可清理正文。
- 实际构建源码 `main / 0243ac58d5fafaa190444d4f7c339678ad406c9b`：同步 AUN SQLite 版本的内置清单与说明。使用已提交的干净源码快照，未包含并行工作区改动。
- 附注标签 `agent-bridge-auncore@1.0.113` 指向实际构建提交。
- SHA256：`dc4b7f043ef34ecdca677d6a9d72a1905e730de8d8c21553cc4a1c66d6b2cc0f`。
- npm integrity：`sha512-LlnmlEueDPLpHoUG40YEqzjxDCwnrI4ZXnuRHwj8fFessl1k8GkQkDad/nkExB2cH/GlfyI/DL1Ztj8tibyGKw==`。
- shasum：`a5e538d834c1f9c765a676bad300dcc21f009c1d`；包内 63 个文件，相对 registry 1.0.112 只有 8 个文件变化，详见同名 JSON。

## 验证

- AUN 专项：1233 项，1232 通过、0 失败、1 项跨文件系统场景因当前 TMPDIR 限制跳过；最后容量清理补充回归单独通过。
- 最终提交完整 `npm test`：4230 项，4177 通过、0 失败、53 跳过。跳过包括 Linux 上无法运行的 Windows 测试、既有飞书驱动跳过项及受 TMPDIR 限制的跨文件系统测试。
- 首次完整测试的 ACP 用例曾在删除临时目录时遇到 `ENOTEMPTY`；该用例单独复测和最终完整测试均通过。未修改该并行任务代码。
- `npm run build:packages`、选定包发布预检、pack dry-run、配置 schema、入口与清单一致性、隔离安装加载和 `git diff --check` 通过。
- .246 Node `v24.24.0` / SQLite `3.54.1`；Windows 专项 35 项，34 通过、0 失败、1 项因无独立临时文件系统跳过。覆盖真实多进程并发、占锁恢复及超时、异常退出、容量触顶清理、墓碑和去重保留。
- 对 .246 正式历史副本持有真实 Windows 共享读取锁，逐项迁移核对 4026 个话题、1502 条消息、1 项命令凭证；旧 JSON 哈希不变，SQLite 提交成功且回调执行一次，`integrity_check=ok`。
- 正式升级后再次核对全部原话题、消息正文、摘要、会话映射、墓碑、代次和命令凭证；均保留。身份关联及其他插件版本未变，后台 ok、AUN ready、WorkBuddy CDP ready/62941。63 个实际安装文件与候选包一致。

## 真实对话与 registry 复核

- 手动单项批次 `7924f406-45cd-4b3a-a749-400fe3dafe21`，北京时间 17:06:44.613–17:07:15.483，30870 毫秒。
- `bridge246.agentid.cn → workbuddy246.agentid.cn`，话题 `thread-1798535209523-7599-ff83`。
- 聊天批次 `d69e2401-6501-46ee-b67d-93d1966e33ab`，请求 `task-5931d6c8-4bb4-4005-a7ed-fbf03900f872`。
- 问题 `86+35`，预期和实际均为 `ACC-2011ce610cc8f546 121`；原始请求投递状态 delivered，正文及终态均收到。只发送一次，后续只查询原请求。
- 对话后旧数据仍完整，当前库为 4028 个话题、1504 条消息，完整性检查通过。
- npm 接收发布后短暂返回 404，待版本可读后完成 tarball SHA256、integrity、shasum 核验，与冻结包完全一致；registry 包隔离安装、加载、迁移、提交、回滚、重新打开及压缩复测通过。

## 边界与恢复

SQLite 仍依赖正常磁盘与权限，不能承诺任何故障下都写入成功；容量或永久锁冲突会明确失败并保留旧提交。迁移后旧 JSON 不再更新，不能直接降回仅识别 JSON 的旧版本；备份、停写、恢复及清理方法见 AUN 插件 README。用户报告的 WorkBuddy 白屏尚无证据与本存储故障关联，本次未将白屏列为修复结果。

机器可读证据见[同名 JSON](2026-12-29-agent-bridge-auncore-1.0.113.json)。
