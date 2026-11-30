# AUN 忙碌身份确认解绑实施计划

目标：让 ABWeb 用户确认提示后立即解除忙碌 AID 的关联。

- [x] 在 tests-ts/aun-unbind.test.ts 增加 HTTP 忙碌提示、force 解绑、旧队列及回传、重绑隔离验证；在 tests-ts/aun-ability-ui.test.ts 验证确认及取消，先运行并确认失败。
- [x] 修改 src-ts/plugins/aun/index.ts 的局部解绑实现和旧消息连接校验；修改 public/app.js，首次忙碌后确认重试，取消刷新恢复原选择；保留现有身份及能力撤销校验。
- [x] 更新 AUN 中文说明，运行 npm run build、专项 node --test、git diff --check 并提交。
- [x] 核对 registry、main 和相关测试主机版本，递增 AUN 包清单与运行时清单，构建并核对锁文件；运行完整 npm test、build:packages、发布预检、隔离安装。
- [ ] 提交并合入 main，用同一提交的包在 .246 做真实 AUN 通信和忙碌解绑闭环；通过后发布 npm、核对 registry 完整性并从 registry 隔离安装复测。
- [ ] 创建源码附注标签并推送，升级 .225，确认在线 AUN 版本及文件完整性，保存并提交发布记录。
