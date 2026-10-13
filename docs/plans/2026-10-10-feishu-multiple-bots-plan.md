# 飞书多机器人与跨通道会话实施计划

**目标：** 多个飞书机器人可分别连接和关联本地 Agent；AUN 与飞书可以关联同一个 Agent，且不同来源的会话互不串扰并能在重启后续接。

**实施位置：** 当前工程 `/home/lihui/dev-lih/agent_bridge` 的 `doubao` 分支。保留旧的顶层飞书 `app_id/app_secret` 配置和单机器人接口响应，升级时原有凭据无需重新输入。

**技术栈：** TypeScript、Node.js 文件存储、飞书官方 SDK、现有插件 HTTP 路由及 `node:test`。

## 阶段一：飞书多机器人与关联

**文件：** `src-ts/plugins/feishu/index.ts`、`plugins/feishu/config.schema.json`、`packages/feishu/config.schema.json`、`tests-ts/feishu-plugin.test.ts`。

- [x] 添加失败测试：旧配置作为一条机器人保留；提交第二个 App ID 不覆盖第一条；状态接口列出两个机器人且不返回 Secret。
- [x] 添加失败测试：两个客户端分别接收消息，按 App ID 选择对应 Agent 和回复客户端；一个连接失败不影响另一个。
- [x] 添加失败测试：按 App ID 绑定和解除绑定；绑定记录及时间持久化，错误写日志。
- [x] 实现 `bots` 配置的读取、校验与旧配置兼容；客户端按 App ID 保存，停用时全部关闭。
- [x] 运行 `npm run build` 和 `node --test dist/tests-ts/feishu-plugin.test.js`，通过后提交。

## 阶段二：插件页面

**文件：** `src-ts/plugins/feishu/public/index.html`、`app.js`、`style.css`、`tests-ts/feishu-page.test.ts`。

- [x] 添加失败测试：页面渲染多机器人关联表、按最近关联时间排序；每行绑定或解除绑定时提交该 App ID。
- [x] 添加失败测试：手动保存和扫码完成后刷新表格，已有 Secret 保留密码掩码；定时刷新不覆盖正在编辑的输入。
- [x] 将原单机器人摘要和绑定表单改成表格，加入连接状态、关联 Agent、最近关联时间及行操作。
- [x] 运行页面测试及 `git diff --check`，通过后提交。

## 阶段三：跨通道会话

**文件：** `src-ts/channel.ts`、`src-ts/plugin-manager.ts`、`src-ts/plugins/aun/index.ts`、`src-ts/plugins/feishu/index.ts`、`tests-ts/plugin-manager.test.ts`。

- [x] 添加失败测试：AUN 与飞书、两个机器人、两个群成员和线程即使共用一个 Agent，也获得不同会话键。
- [x] 添加失败测试：同一来源的连续消息使用 Agent 返回的 `sessionId`；重建 PluginManager 后恢复映射；切换 Agent 后不复用旧会话。
- [x] 添加失败测试：同一来源的并发请求顺序处理，不同来源可并行；处理失败不写入错误会话。
- [x] 扩展通道消息来源字段，按结构化键持久化会话映射；保持旧 Agent `sessionId` 入参兼容。
- [x] 运行完整 `npm test`、`git diff --check`，通过后提交。

## 最终检查

- [x] 对照设计文档核查旧配置迁移、凭据脱敏、跨通道隔离及错误提示。
- [x] 确认根目录与飞书插件版本一致，验证打包内容；按现有 npm 流程发布新版本。
- [x] 在 Windows 主机升级并查看 `/api/plugins`、飞书状态接口和插件页面。核心 1.0.13、AUN 1.0.4、飞书 1.0.3、ABWeb 1.0.4、豆包 1.0.3 均已运行；飞书原凭据返回 `app_id or app_secret is invalid`，需要重新授权或核对密钥。
