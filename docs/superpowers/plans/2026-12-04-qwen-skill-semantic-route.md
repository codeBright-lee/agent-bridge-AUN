# 千问技能语义导航实现计划

目标：把已验证的股票、短剧链路接入 `agent/skill/open`，后续直接接收自然语义并执行 CDP，无模型导航请求。

采用本会话顺序执行，复用已有插件队列、CDP 客户端、Ability 契约及打包流程。用户已确定保存链路并按语义直接执行，本计划不增加设计审批步骤。

- [x] 在 `tests-ts/qwenwork-skill-routes.test.ts` 先增加行为回归，通过 `npx tsc` 编译并执行 `node --test dist/tests-ts/qwenwork-skill-routes.test.js`，确认缺少新能力时失败。
- [x] 新增 `src-ts/plugins/qwenwork/skill-routes.ts` 保存两条实测链路及本地匹配；新增 `skill-navigation.ts` 执行受校验的 CDP 页面操作。`cdp-client.ts` 仅新增接线方法，复用既有任务上下文和编辑器表达式。
- [x] 在 `ability/skill.ts` 声明 `agent/skill/open` 参数与返回值，`index.ts` 注册能力并复用业务队列、连接检查及空白任务绑定保护。普通任务及聊天契约不变。
- [x] 运行新增回归及全部千问专项；`npm run build:packages` 后从独立插件包加载新入口，更新 `packages/qwenwork/README.md` 的实际用法和限制。
- [x] 复核变更、运行 `git diff --check` 并提交本轮相关文件。把对应提交构建产物部署到 `.246` 独立测试目录，验证股票与短剧语义加载、重连复用和零模型发送；不发布 npm。
- [x] 在 `docs/verification/` 保存真机结果、源码提交、产物完整性及未通过项，验证后单独提交记录。

本地验证：14 项语义导航回归及相关专项合计 222 项通过，独立插件包可加载新入口，`npm run build:packages`、验收脚本语法检查及 `git diff --check` 通过。审查发现的异步挂载、跨请求焦点输入、首次点击前身份与附件变化、未知名称误匹配已增加回归并修复。

真机验收：源码 `f0c39d3c` 的干净构建包在 `.246` 隔离目录完成 6 轮调用，股票与短剧加载、重复复用、插件重载后切换均通过。模型及全局输入调用为 0，23 份包文件逐项 SHA-256 一致；结果见 `docs/verification/2026-12-04-qwen-skill-semantic-246.md`。生产 daemon 端口 26107 仍不可用，不计作后台完整接入验收。
