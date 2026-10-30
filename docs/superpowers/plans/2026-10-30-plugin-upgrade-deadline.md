# 插件升级两小时上限实施计划

> 执行方式：在当前会话按 executing-plans 逐步完成；沿用用户指定的 `main` 工作目录。

**目标：** 插件升级最多等待旧任务两小时，到期取消桥接任务，继续升级并保留回滚，不重启桌面。

**架构：** 在 `PluginManager` 的实例和调用路径复用取消信号；升级停止路径设置唯一计时器，旧实例清理及路由按实例隔离。

**技术栈：** TypeScript、Node AbortController、node:test 虚拟时钟；不新增依赖。

## 一、回归先行

文件：`tests-ts/plugin-upgrade-deadline.test.ts`。

- [x] 构造真实临时插件目录与缓存候选，使用 `VersionManager` 的既有 npm 替身，避免网络安装。
- [x] 虚拟时钟只替换 `setTimeout`。任务持有 gate，旧插件停止等待任务；推进至 `2 * 60 * 60 * 1000 - 1`，确认没有取消、没有启用新版。
- [x] 再推进一毫秒，断言旧调用收到 `PLUGIN_UPGRADE_WAIT_TIMEOUT`、新版可用、日志有截止及超时原因。旧任务之后调用 `onMessage` 必须拒绝，且不能删除新版路由。
- [x] 覆盖自然完成、模型来源、通道及插件间调用传播、不响应取消的清理、失败回滚与第二次升级重新计时。
- [x] 执行 `npm run build && node --test dist/tests-ts/plugin-upgrade-deadline.test.js`，确认新增行为在旧实现上失败。

## 二、最小实现

文件：`src-ts/plugin-manager.ts`、`src-ts/plugin.ts`、`src-ts/channel.ts`、AUN、千问、豆包及 ChatGPT 插件和对应测试。

- [x] 给每个 `Loaded` 实例增加 `AbortController`，激活前创建、升级停止完成或到期后取消，回滚重建；核心通过合并上游信号包装调用。普通停止保留在途任务的原有等待语义。
- [x] `handle` 与 `completeModelProvider` 使用 `abortable`，流式 `onMessage` 先检查信号；通道请求和插件间调用保留同一取消来源，个人助理管理调用转发父信号。
- [x] `performUpgrade` 仅在候选验证通过后启动两小时停止期限，超时使用 `AgentOperationError("PLUGIN_UPGRADE_WAIT_TIMEOUT", "等待旧插件任务结束", cause)`。在 `finally` 清理计时器，保持现有升级互斥及失败回滚。
- [x] `stop` 接受仅供升级使用的期限信号；到期先取消旧实例任务，最多额外等待五秒清理，再隔离未完成清理并继续。普通停止不改变等待上限。
- [x] HTTP 注册表保存本实例的注销函数；注销只删除相同处理器，关闭的旧注册表不能重新注册路由或删除新版路由。
- [x] 文本、附件等待支持取消，释放来源忙碌状态，拦截迟到记录与归档；AUN 上传后取消不再发送附件及降级链接。
- [x] 停止钩子增加可选 `preserveDesktop`；升级清理及失败清理不重启千问、不结束豆包与 ChatGPT；回归保留普通停止和重载原语义。
- [x] 旧插件清理抛错后恢复旧版并清除期限；新版失败回滚后第二次升级获得新信号和新计时。
- [x] 重跑新增专项及原插件管理、AUN、个人助理模型和通道会话测试。

## 三、验证与交付

文件：本计划、上述设计及 `docs/verification/2026-10-30-plugin-upgrade-deadline.md`。

- [x] 运行完整 `npm test`，记录通过、失败和跳过的真实数量。
- [x] 运行 `npm run build:packages` 与 `git diff --check`，审阅取消传播、迟到回复、清理及回滚边界。
- [x] 将实际结果和未完成的真机发布验收写入文档；本次不访问 `.225`，不发布或部署。
- [x] 只提交本次文件，使用中文说明 `限制插件升级任务等待为两小时`；不提交既有未跟踪目录及 tarball。
