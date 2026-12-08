# 统一数据目录迁移实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development（本轮已在 main 直接执行）或 superpowers:executing-plans。

**目标：** 将 AUN 身份、后台状态和安装器配置统一到 `~/.agent-bridge`，并在首次启动或安装时安全迁移旧目录，迁移成功后删除旧目录。

**架构：** 核心 CLI、AUN 插件和 Windows 安装器共用确定的默认路径。迁移只处理默认旧路径；显式的 `AUN_HOME`、`aun_path` 和 `AGENT_BRIDGE_STATE_DIR` 继续优先。迁移前核验目录不是链接，目标冲突时不覆盖；文件成功移动后旧目录必须为空并删除。

**技术栈：** Node.js/TypeScript、Windows PowerShell、Node `fs/promises`、现有安装器和 AUN 测试。

---

### Task 1：定义统一路径和迁移函数

**文件：**
- 新增：`src-ts/default-data-paths.ts`
- 修改：`src-ts/cli.ts`
- 修改：`src-ts/plugins/aun/identity-paths.ts`
- 修改：`src-ts/plugins/aun/index.ts`
- 测试：`tests-ts/default-data-paths.test.ts`、`tests-ts/aun-home-isolation.test.ts`

- [x] 默认状态为 `~/.agent-bridge/state`，AUN 默认身份为 `~/.agent-bridge/aun`。
- [x] 旧状态和旧 `.mab` 配置迁移前检查普通目录；同名冲突写入 `migration-conflicts`；迁移完成后删除旧目录。
- [x] 旧 AUN 默认目录只在未显式指定路径时迁移；新旧同时存在时报错并保留两边。
- [x] 旧 `aun_path` 指向 `.evolcore` 时，首次启动和 `aba migrate` 共用迁移逻辑，仅迁移本工程 `created_aids` 与旧版创建账本列出的 AID 子目录；删除成功迁移的源子目录，不删除 EvolCore 根目录、其它身份或共享数据，也不顺带迁移另一份旧默认 AUN 库。
- [x] WorkBuddy 安装 Skill 安装新版后台后，由首次启动自动完成上述迁移，无需身份选择或逐项确认；Skill 写明迁移范围和冲突行为。
- [x] CLI 增加 `aba migrate`，与首次启动和安装器共用迁移入口。
- [x] 为单目录迁移、冲突保护、AID 文件保留补充测试。

### Task 2：接入 Windows 安装、升级和卸载

**文件：**
- 修改：`installer/node/common.ts`
- 修改：`installer/node/entry.ts`
- 修改：`installer/node/windows.ts`
- 修改：`installer/setup.ps1`
- 修改：`installer/uninstall.ps1`
- 修改：`start-aba.ps1`
- 测试：`tests-ts/installer-node-windows.test.ts`、`tests/windows-uninstall-options.test.ps1`

- [x] 安装器启动时迁移 `.mab`，后台启动前迁移旧状态。
- [x] 停止旧后台后再迁移；迁移失败不覆盖旧数据。
- [x] 卸载只删除本工程文件，统一根目录中的 AUN 和其它用户数据不递归删除。
- [x] 更新 PowerShell 路径与测试，停止创建 `.mab` 和 `mab` 锁文件。

### Task 3：更新文档与验证

**文件：**
- 修改：`目录与环境变量说明.md`
- 修改：`README.md`
- 修改：`installer/README.md`
- 修改：`src-ts/plugins/aun/README.md`
- 修改：`docs/superpowers/specs/2026-12-08-aba-minimal-install-design.md`

- [x] 写明新目录、旧目录迁移、冲突副本和删除条件。
- [ ] 运行 `npx tsc --noEmit`、相关测试、`npm test`、`npm run build:packages` 和 `git diff --check`。
- [ ] 提交本轮相关改动后，在 `.246` 以迁移脚本验证旧目录内容、目标目录内容和旧目录删除结果。
