# Bridge 多管家绑定实施计划

目标：已有绑定时继续新增，完整显示有效管家并逐条解绑；npm 发布保持暂停。

架构：复用 AUN 插件 pair 命令、账本和 manager.allowedPeers，仅调整绑定页呈现和提交检查，并增加页面与协议回归。按本会话已授权的 main 集成与 .246 验收执行。

## 任务一：测试与实现

- [x] 修改 `tests-ts/aun-bridge-page.test.ts`：有效绑定列表、数量、新增第二个目标、重复拒绝、说明不被其它绑定清除、定向解绑和旧轮询保护。先运行 `npm run build && node --test dist/tests-ts/aun-bridge-page.test.js`，观察新增行为断言失败。
- [x] 修改 `src-ts/plugins/aun/public/app.js`：boundRecord 改为 boundRecords；按记录生成解绑按钮，`unbindBinding(binding)` 定向执行；新增只检查相同 callerAid；邀请只在自身目标 bound 时清除。
- [x] 修改 `src-ts/plugins/aun/public/index.html` 与 `style.css`：有效绑定列表及每行解绑；新增表单始终可见，沿用三域名选项和手机布局。
- [x] 在 `tests-ts/aun-bridge-protocol.test.ts` 增加两个不同认证 Peer 依次绑定、白名单累积、单独解绑后剩余 Peer 仍可派发的回归。
- [x] 运行专项测试、`npm test`、`git diff --check`，自查差异并提交本轮相关文件。源码提交 `65de402`，全量 2097 项、2088 通过、9 项 Windows 平台跳过、0 失败；专项 122 项通过。

## 任务二：真机验收

- [x] 核对 .246 原 daemon 启动任务并恢复原后台，记录真实版本与状态。
- [x] 备份当前 AUN 三个静态文件，部署已提交源码对应文件并验证文件和 HTTP SHA256。
- [x] 本轮后端协议未修改，多管家绑定和定向解绑由协议回归验证；.246 浏览器只读核对有效绑定与新增入口，用户真实绑定保持不变，未额外发起真实绑定。
- [x] 保存 `docs/verification/2026-11-18-bridge-multiple-stewards.md` 和同名 JSON，提交后同步 main；npm 保持暂停。

## 任务三：按用户截图改为表格

- [x] 增加表格三列和新增表单顺序的回归，观察旧 div 布局失败，再修改为表格行；表格只显示当前有效绑定。
- [x] 表格列为“上级管家 AID / 绑定状态 / 操作”，已绑定行提供定向解绑；“绑定新的管家”表单位于下方。
- [x] 构建、页面与协议专项 123 项、`git diff --check` 通过，源码提交 `4ff20eb`；.246 三文件与 HTTP SHA256 一致，真实浏览器验证表格、上下顺序和 390 像素窄屏布局；未操作真实绑定，当前 manager 白名单及关联与验收前一致。
