# mab 插件信任、自动升级与日志实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans (recommended). Steps use checkbox (`- [ ]`) syntax for tracking.

**目标：** 修复 Windows 插件升级，增加可信插件自动升级、第三方插件识别、持久日志和 ABWeb 日志分页。

**架构：** 新增 JSONL 日志存储，当前文件与一个归档文件总计不超过 500MB；CLI、插件管理器和控制 API 共用结构化日志。插件元数据从 npm manifest 读取，可信包自动更新，第三方包只提示。ABWeb 通过独立日志页签分页读取控制 API。

**技术栈：** TypeScript、Node.js `fs/promises`、原生 HTTP、原生 DOM。

---

### 任务 1：修复 Windows 升级和插件信任元数据

**文件：** `src-ts/plugin-manager.ts`、`src-ts/plugin-catalog.ts`、相关测试。

- [ ] 将升级和安装统一使用 `execFileAsync("npm.cmd", args)`，不再通过 `cmd.exe /c` 拼接 `--prefix`。
- [ ] 从 `AGENT_BRIDGE_TRUSTED_PACKAGES` 解析可信包名；为插件记录提供 `packageName`、`publisher`、`trusted`、`autoUpdate` 字段。
- [ ] 升级前要求包名和插件 ID 与当前一致；可信插件才进入自动升级流程。
- [ ] 为 Windows 路径参数增加回归测试或可注入 npm 执行器测试。

### 任务 2：实现持久日志和定时插件检查

**文件：** 新建 `src-ts/log-store.ts`；修改 `src-ts/cli.ts`、`src-ts/plugin-manager.ts`、`src-ts/version-manager.ts`。

- [ ] 实现 JSONL 日志追加、最近记录读取、页码切片和 500MB 总上限轮转。
- [ ] 日志保留重复和心跳事件，不做去重；日志字段脱敏。
- [ ] CLI 启动时记录版本检查、插件安装、升级、回滚、启停和错误。
- [ ] 启动后台定时检查插件；默认 5 分钟，环境变量可调整，可信插件自动升级，第三方仅记录状态。

### 任务 3：增加日志 API

**文件：** `src-ts/control-server.ts`、控制服务测试。

- [ ] 增加 `GET /api/logs?page=1&pageSize=100`，限制每页 1-100，返回 `logs/page/pageSize/total/hasNext`。
- [ ] API 错误和管理操作写入日志，日志响应不包含 token、密码或私钥。

### 任务 4：更新 ABWeb 界面

**文件：** `src-ts/plugins/abweb/public/index.html`、`app.ts`、生成的 `app.js`、`style.css`、ABWeb 测试。

- [ ] 增加“运行日志”页签，与“通信记录”分离。
- [ ] 表格显示时间、级别、来源、消息和详细字段，每页 100 条，提供上一页/下一页。
- [ ] 显示插件发布者、信任状态和自动更新状态；保留现有通信记录和插件升级操作。

### 任务 5：验证、版本发布和部署

- [ ] 运行 `npm test`、`git diff --check`。
- [ ] 发布新核心版本，升级 Windows 计划任务并验证 `/api/logs`、插件升级和 ABWeb 页面。
- [ ] 使用中文 Git 提交说明。
