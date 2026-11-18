# Bridge 多管家绑定实施计划

目标：已有绑定时继续新增，完整显示有效管家并逐条解绑；npm 发布保持暂停。

架构：复用 AUN 插件 pair 命令、账本和 manager.allowedPeers，仅调整绑定页呈现和提交检查，并增加页面与协议回归。按本会话已授权的 main 集成与 .246 验收执行。

## 任务一：测试与实现

- [ ] 修改 `tests-ts/aun-bridge-page.test.ts`：有效绑定列表、数量、新增第二个目标、重复拒绝、说明不被其它绑定清除、定向解绑和旧轮询保护。先运行 `npm run build && node --test dist/tests-ts/aun-bridge-page.test.js`，观察新增行为断言失败。
- [ ] 修改 `src-ts/plugins/aun/public/app.js`：boundRecord 改为 boundRecords；按记录生成解绑按钮，`unbind(binding)` 定向执行；新增只检查相同 callerAid；邀请只在自身目标 bound 时清除。
- [ ] 修改 `src-ts/plugins/aun/public/index.html` 与 `style.css`：有效绑定列表及每行解绑；新增表单始终可见，沿用三域名选项和手机布局。
- [ ] 在 `tests-ts/aun-bridge-protocol.test.ts` 增加两个不同认证 Peer 依次绑定、白名单累积、单独解绑后剩余 Peer 仍可派发的回归。
- [ ] 运行专项测试、`npm test`、`git diff --check`，自查差异并提交本轮相关文件。

## 任务二：真机验收

- [ ] 核对 .246 原 daemon 启动任务并恢复原后台，记录真实版本与状态。
- [ ] 备份当前 AUN 三个静态文件，部署已提交源码对应文件并验证文件和 HTTP SHA256。
- [ ] 用独立验收槽位与真实 AUN 身份完成多管家绑定、定向解绑；浏览器核对多条呈现与新增入口；用户真实绑定保持不变。
- [ ] 保存并提交 `docs/verification/2026-11-18-bridge-multiple-stewards.md` 验收结果，推送 main，报告未发布 npm。
