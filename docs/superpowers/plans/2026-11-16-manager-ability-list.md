# 管理员桌面能力目录实施计划

目标：让用户和 devproj 在派任务前看见桌面插件真实声明的 Ability，区分生图、视频等具体能力。

设计：复用宿主现有 `abilityDefinitions` 校验，只在已认证管理员的 `listAgents()` 中补充只读能力摘要（path、name、summary）和读取状态。`/ablist` 默认输出中文表格；`/ablist --json` 保留结构化目录。不执行能力处理器，不新增中继命令或自动选桌面。

影响范围：`src-ts/plugin.ts`、`src-ts/plugin-manager.ts`、`src-ts/plugins/manager/{index,commands}.ts`、管理员 README、两组管理员测试、core/manager 版本清单。保留其他管理插件返回格式、来源授权与桌面白名单。

- [x] 先在 `tests-ts/manager.test.ts`、`tests-ts/manager-ingress.test.ts` 增加表格、JSON、真实能力及无声明/读取失败/未就绪回归，运行并确认旧实现失败。
- [x] 添加兼容可选字段，复用声明校验，更新命令帮助和 README。图片选择必须同时满足 callable、已读取及 `agent/image/generate`，不得从 chat 或桌面名字推断。
- [x] 运行专项、完整 `npm test`、`npm run build:packages`、core/manager 打包预检及 `git diff --check`；完成审查并提交本轮相关文件。
- [ ] 在隔离目录实际安装加载候选包，核对清单/版本/完整性，然后部署对应提交到 `.246`，验证后台回滚、升级、重启和健康。
- [ ] 用原生 AUN SDK 从 devproj 向 bridge246 发两种目录命令，核对表格和真实能力；更新 bridge 名片的发现指引，保存验收证据并提交。仅部署测试包，不发布 npm 或升级其他主机。
