# 默认包内置全部插件实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 `npm install -g mu-agent-bridge@latest` 一次安装并自动发现 abweb、AUN、千问办公、DSH、豆包、飞书和 WorkBuddy 七个默认插件，同时保留插件独立 npm 包。

**Architecture:** 构建脚本先生成各独立包的运行目录，再把这些已构建目录和清单复制到根包 `plugins/<id>/`。内置目录不携带 `package.json`，因此继续被插件管理器视为内置插件，不参与托管 npm 自动升级；独立包仍通过现有状态目录安装和升级流程管理。

**Tech Stack:** TypeScript、Node.js `fs/promises`、npm 打包清单、Node Test Runner。

---

### Task 1：锁定核心包内容

**Files:**
- Create: `tests-ts/bundled-package.test.ts`
- Modify: `package.json`

- [x] 写测试，断言根包声明 `plugins/`，并且七个插件的清单、配置 schema 和清单入口文件都存在。
- [x] 运行 `npm test`，确认测试因根包 `files` 未包含 `plugins/` 而失败。
- [x] 将根包 `files` 改为包含完整 `plugins/`，加入 AUN 运行时依赖，并把 Node 最低版本对齐到 AUN SDK 的 `22.16.0`。

### Task 2：组装核心插件目录

**Files:**
- Modify: `scripts/build-packages.mjs`
- Modify: `plugins/*/plugin.json`
- Modify: `plugins/*/config.schema.json`

- [x] 在构建独立包后清理每个根包插件的旧 `dist`，并复制独立包运行文件。
- [x] 从 `packages/<id>` 复制 `plugin.json` 和构建后的 `dist`，保留 `plugins/<id>` 中的配置 schema，不复制 `package.json`。
- [x] 使用独立包版本和入口清单，保证每个入口相对插件目录可加载。
- [x] 运行 `npm run build:packages`，确认七个入口实际生成。

### Task 3：更新发布预检

**Files:**
- Modify: `scripts/publish-packages.mjs`

- [x] 核心包预检检查七个插件的清单、schema 和入口。
- [x] 删除禁止内置 DSH、豆包的旧检查。
- [x] 运行 `npm run publish:packages`，确认核心及独立包预检通过。

### Task 4：同步中文文档

**Files:**
- Modify: `README.md`
- Modify: `docs/npm-publishing.md`

- [x] 说明默认包七个插件均已内置，并给出一条安装命令。
- [x] 保留独立插件包用于单独发布、测试和替换版本的说明。
- [x] 更新发布预检和发布包数量描述。

### Task 5：验证并提交

- [x] 运行 `npm test`、`npm run build:packages`、`npm run publish:packages` 和 `git diff --check`。
- [x] 检查 `npm pack --dry-run --json` 包含七个插件目录。
- [x] 使用中文提交说明：`默认包内置全部插件`。
