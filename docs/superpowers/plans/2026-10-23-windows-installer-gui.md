# Windows 安装器全 GUI 配置实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 将 MSI 配置向导改为全程 WinForms GUI，并支持一次选择多个 AID 与办公客户端关联。

**Architecture:** `installer/setup.ps1` 保留现有后端函数，在同一脚本中增加主窗口、AID/关联表和批量验证流程；`launch.vbs` 以隐藏 PowerShell 启动。旧函数在无 GUI 测试上下文中继续可调用。

**Tech Stack:** Windows PowerShell 5.1、WinForms、现有本地 HTTP API、Node.js 测试。

---

### Task 1: GUI 基础与隐藏入口

**Files:** `installer/setup.ps1`, `installer/launch.vbs`

- [x] 创建主窗口、步骤导航、状态区和可展开日志区。
- [x] 将输入和确认改为 WinForms 对话框。
- [x] 使用隐藏 PowerShell 启动向导，失败时用 GUI 提示日志路径。

### Task 2: AID 与客户端批量选择

**Files:** `installer/setup.ps1`

- [x] 添加 AID 勾选/新建窗口。
- [x] 添加 AID 到 Agent 的表格映射窗口。
- [x] 复用已有启动、绑定、验证调用，按表格批量执行并汇总失败项。

### Task 3: WorkBuddy 新版路径与回归

**Files:** `src-ts/plugins/workbuddy/index.ts`, `installer/setup.ps1`, `tests-ts/agent-availability.test.ts`, `tests/windows-installer.test.ps1`, `tests-ts/installer-assets.test.ts`

- [x] 识别 `WorkBuddyAI.exe` 和 `WorkBuddyAI` 安装目录。
- [x] 补回归用例并在 `.246` PowerShell 5.1 运行通过。

### Task 4: 文档和验证

**Files:** `installer/README.md`, `docs/superpowers/specs/2026-10-23-windows-installer-gui-design.md`

- [x] 更新全 GUI 使用说明。
- [x] 运行构建、Node 测试、PowerShell 回归和 `git diff --check`。
