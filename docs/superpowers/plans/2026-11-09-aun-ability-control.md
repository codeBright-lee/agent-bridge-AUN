# AUN 原生 Ability 管理实现计划

> 面向执行代理：使用 `subagent-driven-development` 或 `executing-plans` 逐项实施，完成一项核验一项。

**目标：** Owner 无需打开 ABWeb，在 AUN 私聊发布能力并逐次批准或拒绝调用。

**架构：** 提取当前发布及审批主体，供原管理 API 和新 AUN 命令共用；AUN 的鉴权只来自 SDK 加密私聊与本机配置 Owner。沿用现有操作账本、TTL 和执行前校验。

**技术栈：** TypeScript、Node.js 测试框架、现有 AUN SDK；无新增依赖。

**设计：** [AUN 原生 Ability 管理](../specs/2026-11-09-aun-ability-control-design.md)。

## 任务一：AUN 命令与共享执行链

文件：`src-ts/plugins/aun/index.ts`、`tests-ts/aun-ability-confirmation.test.ts`；若需要独立纯函数，新增 `src-ts/plugins/aun/ability-control.ts`。

- [ ] 在既有 fixture 增加 AUN Owner 命令入口；用 `setActor(false)` 证明新流程不依赖浏览器会话。
- [ ] 先写并运行失败用例：`/ability list`、发布、撤销、待审批、批准、拒绝；兼容字符串正文和信封 `from`，回执保持原线程。
- [ ] 增加信封校验和 Provider 范围回归：不一致的发送者、收件者、非私聊或非文本不能执行；缺少配置 Owner 不自动认领；完整指纹不匹配不能批准。只使用普通合成事件，不生成利用代码。
- [ ] 从 HTTP handler 提取 `setPublishedAbilities(aid, paths, authorized)` 与 `decideAbilityOperation(key, fingerprint, approved, authorized, providerAid?)`，保留原执行前复核；原 HTTP wrapper 保持状态码与鉴权。
- [ ] 在普通消息规范化之前识别 `/ability`，调用共享方法，明确回执，不投递给模型；通知中直接附逐次批准/拒绝命令和完整请求。
- [ ] 添加并验证重放只执行一次、TTL 不延长、等待期间 Owner/Provider 失效不会执行；确认旧 HTTP 回归继续通过。

验证命令：

```sh
npm run build
node --test dist/tests-ts/aun-ability-confirmation.test.js dist/tests-ts/aun-ability-operation-store.test.js dist/tests-ts/aun-ability-owner.test.js dist/tests-ts/aun-ability.test.js
```

预期：先因未处理命令失败，实现后全部通过。

## 任务二：移除 ABWeb 操作区

文件：`src-ts/plugins/aun/public/index.html`、`app.js`、`style.css`、`tests-ts/aun-ability-ui.test.ts`。

- [ ] 用运行页面脚本的回归先证明页面仍请求 `/abilities` 和 `/pending`，期望移除后失败转为通过。
- [ ] 删除发布、Owner 验证、待审批表格及相应脚本/专用样式；保留身份创建/关联/解绑和通道配置、刷新。
- [ ] 确认页面不再访问能力管理 API，原配对 token、刷新和设置行为保持可用。

验证命令：`npm run build && node --test dist/tests-ts/aun-ability-ui.test.js dist/tests-ts/abweb-plugin.test.js`。

## 任务三：文档、提交与真机验收

文件：`docs/desktop-agent-ability.md`、当前设计/计划、`docs/verification/2026-11-09-aun-ability-control.md`。

- [ ] 更新当前用户操作文档，指向 AUN 命令；历史验收保留原始事实，不回写旧日期结果。
- [ ] 执行专项、完整 `npm test`、`npm run build:packages`、`git diff --check`，检查包内容并隔离安装加载。
- [ ] 只暂存本次文件，在 `feat/personal-assistant-extensions` 用中文说明提交；不合并 main、不发布 npm。
- [ ] 提交后部署对应 AUN 测试包到 `.246`，保留原包与回滚信息；确认服务健康与运行产物匹配。
- [ ] 真 Peer 发送只读 Ability 请求，Owner 在 AUN 读取通知并回复完整批准命令；核对 Peer 加密终态、operation/call/definition ID 与结果，另验拒绝或重放；等待人工输入时继续其他不依赖该输入的验证。
- [ ] 写验收记录，说明通过项、缺项及风险，更新计划状态并提交。
