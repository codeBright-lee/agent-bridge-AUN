# .246 运行日志筛选与滚动追加部署

## 范围

- 测试主机：`molian@192.168.31.246`，沿用原 `26107` 管理端口和 `mab` 计划任务。
- 工作区：`fix/abweb-log-layout`，基线 `211321d` 加本次未提交修改。
- 远端核心为 `mu-agent-bridge@1.0.80`，ABWeb 为 `agent-bridge-abweb@1.0.16`。此次是指定测试主机补丁，未发布 npm、未降级核心、未创建正式发布标签。
- 原位更新 `log-store.js`、日志 API 参数所在的 `control-server.js`，以及 ABWeb 的 `index.html`、`app.js`、`style.css`。
- 控制服务以远端原文件为基础，仅替换一次日志查询调用，增加 `source`、`since`、`until` 参数。没有整文件带入本地分支额外的 `/api/shutdown` 路由。

## 部署前验证

- 完整 `npm test`（含 `build:packages`）：1244 项，1239 通过、5 项 Windows 环境专项跳过、0 失败。
- 核心与 ABWeb 发布预检均通过；ABWeb 本地 tarball 在隔离目录安装、激活、读取新增筛选控件和退出通过。
- 同一候选日志模块在 `.246` 隔离目录运行 7 项专项测试，全部通过、无跳过。
- `git diff --check` 通过。

## 部署与回退

- 备份目录：`C:\Users\molian\AppData\Roaming\agent-bridge\state\backups\abweb-log-filters-20261104-162000`。
- 目录包含五个原文件及 `targets.json`，后者记录各文件的实际目标路径。回退时停止当前 daemon，按映射恢复原文件，再运行原 `mab` 计划任务并复核健康状态。
- 第一次使用内联编码脚本因 Windows 命令行过长未执行，改为上传 UTF-8 BOM 脚本。
- 计划任务停止后 Node 子进程仍存在；现有 `mab stop` 最终停止原 daemon。部署脚本曾将空监听查询包装为一个空元素并误报失败，修正查询后确认无监听才替换文件。所有失败尝试均发生在文件替换前，原文件散列未变化。
- 最终通过原计划任务启动，未创建第二套 daemon 或新管理端口。

## 远端文件 SHA-256

| 文件 | SHA-256 |
| --- | --- |
| `log-store.js` | `0f7b7e11ca70ef1da1562368968b7903c7440162bcbd60b602e030a9e7ec4043` |
| `control-server.js` | `7296d2cc2007cca55471ad35c206b6acc120e2943e806843912391aa91ba1c1e` |
| `app.js` | `62f6122167e5d423230b40b2c8a90e8df0b9e80e10a37456e78ec87383b46d94` |
| `index.html` | `fe9c8138e30a4f92feb4ec3b6d707f56e9da76bb7071239cdd87b3e7e50bc8ca` |
| `style.css` | `fb24746646d7287058735224402ab6960c92953f19fd35039172111a8385d32a` |

## 线上验收

- 正式 `26107` 仅一个监听进程，PID `5680`，健康接口为 `ok`。
- 首页返回最近 100 条、`total: null`；部署脚本实测约 20.46ms。
- 从真实最新日志取来源和时间边界，来源与时间范围组合查询返回正确记录；无效时间参数返回 HTTP 400。
- 通过独立 SSH 转发访问实际 HTTP 服务，复核健康状态、组合筛选、无效时间校验，以及管理页 HTML、JS、CSS 均为 HTTP 200，新增控件和对应脚本存在。
- ABWeb、AUN 及其余原就绪插件恢复 ready；ChatGPT、Codex CLI 保持部署前的 failed 状态，没有新增失败插件。

## 边界

本次未做真实浏览器交互和视觉验收，未重新发送 AUN 或桌面 Agent 对话任务。补丁可能被后续正式核心或 ABWeb 更新覆盖。来源候选只汇总已加载记录，可手工输入其他来源；稀疏筛选及很深的页码仍可能扫描较多历史数据，页码分页的实时写入边界限制未在本次调整。
