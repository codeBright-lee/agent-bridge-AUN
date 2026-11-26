# Claude Linux 新话题启动及 .239 部署验收

问题发生在附件传输之前：Linux 全局 `claude` 入口指向 `bin/claude.exe` 占位脚本，执行时报告 `native binary not installed`，新话题没有对应 Claude 进程，因此附件无法进入该话题。

修复在 Linux 新话题终端启动器：解析 PATH 中的 Claude 包入口；发现同包官方 `cli-wrapper.cjs` 时通过 Node 启动 wrapper，并保留原有 `--session-id`。其他 Claude 命令仍沿用系统 PATH。

源码提交：`197280dd06fa9ad30018bb581574b5a9206bed82`。`.239` 已部署 cc-tunnel `1.0.4-test.20261125.3`，AUN `1.0.79-test.20261125.6` 保持不变；后台 PID、Claude 插件配置、两条原有 Claude 进程均未变化，两个插件健康状态为 ready，回滚备份校验通过。包完整性：`sha512-Pz42hXdrOUYMO6Kr9fbzX9DJBUZXipN85ZHXARp+NdcW0gIm6ypif5OZIioDHUnbD9MdxhQSHRLZVvGCWdjZ1w==`。未发布 npm。

附件和会话隔离闭环在 Windows 测试机 .246 使用相同源码提交及新包通过；其中 Linux 专属启动器另外通过本机回归测试和 Claude CLI wrapper 版本检查。未在 .239 的生产 AUN 身份上另建测试话题，手机 UI 未验收。完整部署和真机数据见同名 JSON。
