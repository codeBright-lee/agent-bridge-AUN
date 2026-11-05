# AUN Owner 名片变更同步验收

日期：2026-11-05。代码位于 `main`，仅改动本工程的 AUN 插件；未修改 SDK 或 EvolCore。

## 改进内容

- 在 SDK 连接前订阅 `owned_agentmd.changed`，按最新验签名片和归属刷新 Owner 名录。
- 按 Owner/子 AID 持久化事件，重复完成事件不再执行；失败每 30 秒重试，重载后恢复待办。首次入队写盘失败保留内存待办，恢复后先落盘再写远端；重启前未落盘的事件仍由未获成功回执的 SDK 账本保留。
- 保留手工名称、备注、PA 权限、屏蔽项和未知字段，复用现有名录摘要及 Storage 条件写入。
- 增加 `owner_watch_aids` 显式 Owner 监听列表，默认空；独立稳定 slot 不注册普通聊天处理器。
- 资料同步账本恢复失败不阻止普通聊天；Owner 连接或 Store 关闭失败也继续清理普通连接及 HTTP 路由。日志记录处理阶段及具体原因。

## 本地验证

```bash
npm test
node --test dist/tests-ts/aun-owned-profiles.test.js dist/tests-ts/aun-directory.test.js dist/tests-ts/aun-plugin.test.js
npm run publish:packages -- --only=agent-bridge-aun
npm pack ./packages/aun --dry-run --json
git diff --check
```

完整测试包含 `npm run build:packages`：1367 项中 1362 通过、5 跳过、0 失败。AUN 专项 107/107 通过。

5 个跳过项均限 Windows 平台：桌面进程树保护、端口归属查询降级、自定义 DSH 安装目录、安装向导隔离旧后台、卸载顺序。本机为 Linux，因此没有运行这些已有平台测试。

新增回归覆盖幂等、Storage 版本冲突、备注和拒绝权限保留、屏蔽项、归属转移、损坏账本、失败重开恢复、首次写盘失败恢复、订阅顺序及 Owner 连接隔离。关闭失败、连接与关闭同时失败的诊断回归在修复前确认失败，修复后通过。

包预检通过，实际包包含 28 个预期文件。已在本机独立目录安装候选 tgz，验证编译入口可加载、包版本与插件清单一致、schema 包含 Owner 监听配置及持久账本模块可加载。

## Windows 真机闭环

主机：`molian@192.168.31.246`（`DESKTOP-HANKUMD`），Node.js `v24.22.1`。

使用已有真实关系：Owner 为 `209530905.agentid.cn`，测试子 AID 为 `sdk31-246-100932.agentid.cn`。只在候选插件的 Owner 专用连接上监听，不增加聊天关联或桌面任务。

隔离安装目录：`C:\Users\molian\mab-owned-profile-20261105\runtime-verified`。候选包版本为 `agent-bridge-aun@1.0.45-sdk0531.5`，本轮未正式发布。

本机与远端 tgz 的 SHA-256 相同：

```text
ab1bb56996d02bdbca388914932ad4b0c93c2380e6a1be2e3e03bceb102b56af
```

| 实际操作 | 验收结果 |
| --- | --- |
| SDK 上传子 AID 名片正文 | 实际收到 SDK 事件，约 1035 ms 后本地完成账本与远端名录 ETag 一致 |
| 停止隔离监听、上传后重新连接 | 离线期间提交的通知补收成功，重连后约 1060 ms 完成同步 |
| SDK 恢复原始名片正文 | 约 582 ms 完成同步，再下载核对正文一致；签名和 ETag 为新的合法提交值 |
| 再次重载隔离插件 | 已完成账本没有变化，待办数为 0 |
| 联系人字段核对 | 备注、`allow_pa_use` 保持原值；已有自动名称保持正确 |
| 服务隔离核对 | 现有 daemon PID 5680 未变，DSH、千问办公、WorkBuddy、豆包主进程 PID 均未变，插件版本和状态均未改变；一个 WorkBuddy CLI 预热子进程在两次快照间退出 |

脚本退出码为 0，结果 `success: true`。原始结果及处理事件保存在 [JSON 记录](2026-11-05-owned-profile-real.json)，复现脚本为 [真机脚本](2026-11-05-owned-profile-real.cjs)。原名片备份仅留在远端隔离数据目录，不纳入仓库。

首轮验证脚本使用 CommonJS 定位仅提供 ESM 入口的 SDK，发生在上传之前；修正为包目录加载后重跑上述闭环通过。退出隔离连接时 SDK 输出了 `stale transport worker response` 后台 RPC 警告，未导致验收失败；本轮没有修改 SDK。

## 范围与边界

本轮没有发布 npm，也未将候选包替换进 `.246` 的现有 daemon；当前活动 AUN 插件仍为 `1.0.45-sdk0531.4`。未操作 `.141`、`.225`，未重测桌面对话、文件生成或 CDP。

上传成功不等于 Owner 已处理成功，只有应用完成账本与远端名录核对后才算同步完成。尚未进入服务端持久消息链路的 SDK 发送通知，目前没有公开 flush API 可由插件补发；应用重试针对已接收到的事件。
