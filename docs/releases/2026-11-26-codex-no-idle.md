# Codex Tunnel 1.0.4：保留空闲终端与关窗恢复

正式包：`agent-bridge-codex-tunnel@1.0.4`，上一正式版本 `1.0.3`。仅发布 Codex Tunnel，未发布 Codex CLI 或总包。

空闲两小时不再自动关闭终端。用户手动关闭已绑定话题的终端后，在原 AUN 话题继续发言，插件按保存的 session ID 恢复原线程，并打开原生 `resume <session-id>` 终端；历史、目录和话题绑定保留，不创建替代会话。旧话题无需受管终端记录，已有终端不重复打开；`/exit` 和 `/exit force` 继续保留。

源码提交：`c15d54c820758611e1168a482ac541989216faf4`（main）；附注标签：`agent-bridge-codex-tunnel@1.0.4`。真机 test 提交：`5ea695cb4f989e479a91301dcf07506f93ff6fe2`，版本 `1.0.4-test.20261126.2`；正式包 18 个文件与 test 包逐项比较，仅三处版本字段不同。

包完整性：`sha512-DTy4GI/pdSWPUYftwlbOQZ314AkcURqKZ5Pzu1nNqGDJqTeWgSMCd9qAGJ5jPLgDJMrHihk5EI0Sk2cn7loFiA==`。registry 的版本、latest、tarball 完整性、隔离安装和入口加载均通过；18 个发布文件逐项核对。

验证：专项 70 项（69 通过、0 失败、1 跳过）；完整测试 2633 项（2607 通过、0 失败、26 跳过）。跳过项为 Windows 专项，Linux 无法运行；本轮 Codex 业务已在 Windows .246 真机验证。`npm run build:packages`、发布预检、`npm pack --dry-run`、隔离安装加载和 `git diff --check` 均通过。

.246 真机通过真实 AUN 加密消息新建话题，直接关闭本轮终端，重载插件，再从同一话题续聊；核对原 session ID 不变、新终端恢复、既有终端全部保留。验收临时实例与计划任务已清理。原始证据见 [真机报告](../verification/2026-11-26-codex-no-idle-246.json)。

部署：.246 与 .239 经标准插件更新接口升级至 1.0.4，18 文件一致、ready、原配置未变；.239 后台服务进程保持。对 .225 只读核对，已自动升级至 1.0.4、ready、入口哈希一致，未修改环境或重启。

验证边界：没有自然等待两小时；回归测试用虚拟时钟推进三小时，真机确认不注册回收计时器。未验收 ACP-APP 手机界面。恢复需要原 app-server 与原 session 数据可用，保留身份及 socket 防串线检查。
