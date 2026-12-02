# 插件升级提供者查询阻塞修复计划

目标：修复 .239 升级 AUN 时因无关豆包 npm 提供者查询永久等待而离线的问题。保留现有任务排空、信任校验及回滚，禁止通过重启或中断 Codex 任务恢复。

## 设计与取舍

采用目标包隔离及五秒查询上限：升级前完成目标版本提供者查询，换包后只发现该目标目录。查询上限覆盖 resolver 的完整 Promise，包括 HTTP 正文读取；超时删除查询缓存，下次可重试，迟到结果不能改写信任状态。失败使用 PLUGIN_PUBLISHER_LOOKUP_TIMEOUT 错误码。

只加总超时仍会扫描无关插件，增加离线等待；只隔离目录仍不能解决启动和检查时挂住的查询。两个改动均在 src-ts/plugin-manager.ts，不增加依赖、配置或公共接口。保留 npm 提供者的 registry 核验，不信任包内自报的发布者。

## 执行

- [x] 核对 performUpgrade → discoverManagedPackages → pendingPublisherLookups 与 .239 现场日志。
- [x] 专项基线：105 项通过。
- [x] tests-ts/plugin-publisher-isolation.test.ts：真实临时目录与最小插件复现无关查询阻塞、目标预检失败不卸载、超时重试及迟到结果隔离，先确认失败。
- [x] src-ts/plugin-manager.ts：lookupPublisher 使用现有 abortable 包裹五秒 deadline，finally 清理计时器；performUpgrade 预查目标 publisher，只发现目标目录。
- [ ] 运行专项、完整 npm test、build:packages、daemon 发布预检、dry-run 和隔离安装加载；只提交本轮文件。
- [ ] .246 隔离真实 daemon 验证安装、升级、重启、健康及回滚，验证真实 AUN 收发；保留在线桌面任务。
- [ ] 通过后将已验收后台改动部署 .239。先检查正在运行的任务；避免关闭或取消原生终端，现场部署与残留旧升级请求处理必须留证。
- [ ] 记录实际版本、完整性、真机结果与限制并提交，不在本轮正式发布 npm。
