# 桌面巡检历史日志实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** 在现有 `.246` 桌面巡检区提供历史批次、完整详情和只读 Agent 查询，同时保持原始巡检报告、通过判定和发送互斥不变。

**Architecture:** `DesktopInspection` 直接扫描自己的 `runs` 目录，返回固定大小的历史摘要或单批预览；`DesktopMaintenance` 只转发查询，不访问 daemon，不启动 worker。Avalonia 巡检区增加分页和详情弹窗，复用通话记录已有的只读详情与复制交互。旧配置验证保持 `aids` 支持，历史查询不调用配置验证，避免旧配置损坏遮蔽可读日志。

**Tech Stack:** TypeScript、Node `fs/promises`、Node Test、Avalonia C#、xUnit 风格现有桌面自测。

---

### Task 1: 增加巡检历史查询的失败回归测试

**Files:**
- Modify: `tests-ts/installer-desktop-inspection.test.ts`
- Modify: `tests-ts/installer-desktop.test.ts`（维护 CLI 的前缀转发与严格参数）

- [x] **Step 1: 写历史列表、详情和不依赖配置的失败测试**

在现有 `fixture` 后增加测试：创建三批仅含 `report.json` 的已完成报告，另放一个损坏报告；`inspection-list` 返回新到旧摘要、状态计数、路径和分页；`inspection-read` 返回指定报告及原始路径；`inspection-status` 所需的 `config.json` 写入非法旧配置时，`inspection-list` 仍可读；未知或路径穿越编号被拒绝，损坏批次保留明确错误。

- [x] **Step 2: 先运行测试确认失败**

运行：`TMPDIR=/tmp npm run build --silent && node --test dist/tests-ts/installer-desktop-inspection.test.js dist/tests-ts/installer-desktop.test.js`

预期：因 `inspection-list`、`inspection-read` 尚未被允许或实现而失败，不能跳过失败验证。

### Task 2: 实现 TypeScript 历史摘要和详情接口

**Files:**
- Modify: `installer/node/desktop-inspection.ts`
- Modify: `installer/node/desktop.ts`

- [x] **Step 1: 扩展严格输入校验**

允许 `inspection-list` 的可选 `page`，允许 `inspection-read` 的 `runId`，拒绝其它字段；复用 `DesktopTasks.assertId` 的 UUID 约束。

- [x] **Step 2: 添加最小目录读取实现**

新增私有读取方法：读取 `runs` 目录下合法 UUID 子目录，按 `report.json` 的 `startedAt` 降序排序；单条报告错误变成该批次的 `error` 摘要，不丢掉其它批次。列表固定每页 20 批，返回 `root`、摘要、`page`、`pageSize`、`total`、`hasNext`。详情只读取指定报告，返回 `reportPath`、`workerLogPath`、进程回执路径和已有 `preview`；不读取任意路径，不调用 `chat`、`tasks.start` 或 `tasks.latest`。

- [x] **Step 3: 将查询接入维护 CLI**

在 `DesktopMaintenance.run` 中对 `inspection-list/read` 直接实例化 `DesktopInspection` 并返回结果；只有 `inspection-run/tick` 才尝试连接 daemon。这样后台离线或 `config.json` 含旧字段时，历史仍可读。

- [x] **Step 4: 运行 TypeScript 回归并确认通过**

运行上述专项命令，预期新增历史测试通过，原有巡检测试全通过。

### Task 3: 增加桌面历史列表和详情交互

**Files:**
- Modify: `desktop/AgentBridge.Desktop/MainWindow.axaml`
- Modify: `desktop/AgentBridge.Desktop/MainWindow.Service.cs`
- Modify: `desktop/AgentBridge.Desktop.Tests/DesktopTableUiTests.cs` 或新增同目录最小测试文件

- [x] **Step 1: 增加控件和状态字段**

在每日巡检结果下增加历史摘要列表、上一页/下一页、查看详情、打开日志目录按钮；状态字段只保存当前页和是否有下一页。使用现有 `InspectionRoot` 路径，不引入新依赖。

- [x] **Step 2: 接入分页和详情弹窗**

首次进入诊断页加载第一页，之后后台刷新及点击刷新保留当前历史页；分页只读 `inspection-list`；查看详情调用 `inspection-read`，弹出只读文本框显示批次级错误及每个 Agent 全部已有字段，支持复制；打开目录复用 `OpenExternal`。查询异常保留已展示内容并提示真实错误。

- [x] **Step 3: 增加桌面最小验证**

用现有测试状态注入历史列表，断言分页按钮、批次错误显示、详情调用和控件内容不变时不重建。失败时保留上一页。

- [x] **Step 4: 运行桌面测试**

运行：`dotnet run --project desktop/AgentBridge.Desktop.Tests -c Release` 与 `dotnet run --project desktop/AgentBridge.Desktop.Tests -c Release -- --ui`。

### Task 4: 更新使用文档并完成验证提交

**Files:**
- Modify: `docs/desktop-service.md`

- [x] **Step 1: 更新中文使用说明**

说明历史列表、详情、复制和原始目录；明确历史查询是只读、通过状态不重新计算；说明 `.246` 桌面报告与本机每日修复记录分开保存。

- [ ] **Step 2: 执行验证**

运行专项测试、完整 `TMPDIR=/tmp npm test`、`npm run build:packages`、相关包 `npm run publish:packages -- --only=agent-bridge-desktop-win32-x64` 预检、`npm pack --dry-run`、隔离安装检查和 `git diff --check`。若任一失败停止，不发布。

- [ ] **Step 3: 提交本轮源码**

先确认 `git status` 仅包含本轮文件，执行 `git add` 和中文提交 `增加桌面巡检历史日志查询`，记录提交号。源码提交后才考虑 `.246` 部署；不把未部署或未通过真机查看验收报告为完成。

### 交付边界

- 不重发今日巡检，不修改当前报告，不修改 EvolCore 或 ACP-APP。
- 不增加数据库、集中日志服务、自动重试或重新判定历史结果。
- 发布前还需按 `AGENTS.md` 核对版本、冻结产物、`.246` 实际当前桌面实例、registry 完整性和 `.193` 验收；任何必要验证失败都停止后续发布。

## 当前验证阶段

本地 TypeScript 专项 37 项通过，桌面界面 204 项及 CLI 26 项通过；完整 `npm test` 3902 项通过、0 失败、43 项既有平台或显式跳过，包含 `npm run build:packages`。`git diff --check` 通过。独立只读审查未发现阻断问题。

`.246` 当前进程在 `calls-e105c98e/desktop-ui-runtime` 验收目录，实际 `agent-bridge-desktop.dll` 与其 `desktop-build.json` 摘要不一致；未覆盖或退出该实例。真机部署、桌面包预检、隔离安装、正式发布及其它主机升级未完成，不能将本地验证当作上线通过。
