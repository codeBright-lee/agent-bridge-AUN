# AUN 默认 Owner 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为 AUN 增加可持久化的默认 Owner 管理命令，并让 CLI 与 ABWeb 创建 AID 共用该值。

**Architecture:** 复用现有 AUN 配置字段 `owner_aid`，不增加新的配置结构或核心 CLI 逻辑。AUN 插件新增 `default-owner` 动态命令：查询读取当前值，设置直接更新插件配置；`create` 的显式 `--owner` 优先，否则读取同一配置。ABWeb 继续通过通用插件配置接口读取 `owner_aid`，创建表单显示该值。

**Tech Stack:** TypeScript、Node.js 内置测试、ABWeb 原生 JavaScript、JSON 配置。

---

### Task 1: AUN 默认 Owner 命令与创建回退

**Files:**
- Modify: `src-ts/plugins/aun/index.ts:56-63,397-480`
- Test: `tests-ts/aun-plugin.test.ts`

- [ ] **Step 1: 增加失败测试**

覆盖以下行为：命令清单包含 `default-owner`；`default-owner` 无参数返回当前 Owner；`default-owner set <owner-aid>` 校验格式、写入 `config.json` 并返回脱敏结果；`create <aid>` 无 `--owner` 时使用配置 Owner；没有默认值且无显式 Owner 时返回 400；显式 `--owner` 覆盖默认值。

- [ ] **Step 2: 运行 AUN 定向测试确认失败**

运行 `npm run build && node --test --test-name-pattern='AUN|默认 Owner' dist/tests-ts/aun-plugin.test.js`，预期新增断言因命令尚未实现失败。

- [ ] **Step 3: 实现最小逻辑**

在 `cliCommands` 声明 `default-owner` 的查询和设置用法；在 `executeCommand` 分派 `default-owner`；新增私有命令处理方法，使用既有 `aidPattern`、`persist()` 和 `AunCommandError`。`createCommand` 将 `--owner` 改为可选，并在缺少时读取 `this.config.owner_aid`；显式值保持优先。查询默认 Owner 时在普通消息和 `data.owner_aid` 中返回实际值，满足 CLI 查看需求；其他命令的无关输出和日志继续不记录 Owner。

- [ ] **Step 4: 运行定向测试确认通过**

运行 `npm run build && node --test --test-name-pattern='AUN|默认 Owner' dist/tests-ts/aun-plugin.test.js`，预期全部通过。

- [ ] **Step 5: 提交**

```bash
git add src-ts/plugins/aun/index.ts tests-ts/aun-plugin.test.ts
git commit -m "新增 AUN 默认 Owner 命令"
```

### Task 2: ABWeb 创建表单显示默认 Owner

**Files:**
- Modify: `src-ts/plugins/aun/public/index.html`
- Read: `src-ts/plugins/aun/public/app.js`（已有配置预填逻辑，无需修改）
- Create: `tests-ts/aun-default-owner-page.test.ts`

- [ ] **Step 1: 增加页面行为测试**

在现有 VM 页面测试中提供 `/api/plugins/aun/config` 返回 `owner_aid`，断言刷新后 `#create-form` 的 `ownerAid` 输入框显示该值；断言提交仍把当前输入值发送到 `/api/plugins/aun/aid`。

- [ ] **Step 2: 实现最小页面调整**

保留现有配置读取，更新 Owner 输入框的中文提示，明确该值来自默认 Owner；允许后端在输入为空时回退配置值，避免前端旧页面阻断回退流程。不要新增独立浏览器存储或重复配置。

- [ ] **Step 3: 运行页面和 AUN 定向测试**

运行 `npm run build && node --test dist/tests-ts/aun-default-owner-page.test.js dist/tests-ts/channel-feedback.test.js`，预期通过。

- [ ] **Step 4: 提交**

```bash
git add src-ts/plugins/aun/public/index.html tests-ts/aun-default-owner-page.test.ts
git commit -m "让 AUN 设置页显示默认 Owner"
```

### Task 3: 文档与配置契约

**Files:**
- Modify: `packages/aun/config.schema.json`
- Modify: `packages/aun/README.md`
- Modify: `src-ts/plugins/aun/README.md`
- Modify: `docs/aun-plugin-identities.md`
- Modify: `docs/superpowers/specs/2026-10-15-plugin-dynamic-cli-commands-design.md`

- [ ] **Step 1: 检查配置 schema**

确认 `owner_aid` 继续作为可选字符串字段，不引入新字段；若两个发布目录 schema 不一致，同步已有字段定义。

- [ ] **Step 2: 更新中文文档**

补充 `mab aun default-owner`、`mab aun default-owner set <owner-aid>`、显式 `--owner` 覆盖规则、无默认值时的错误行为，以及 ABWeb 共用同一配置来源的说明。保留 Owner 只是本地归属配置的语义。

- [ ] **Step 3: 检查文档和 diff**

运行 `git diff --check`，并确认所有新增用户可见说明为中文。

- [ ] **Step 4: 提交**

```bash
git add packages/aun/config.schema.json packages/aun/README.md src-ts/plugins/aun/README.md docs/aun-plugin-identities.md docs/superpowers/specs/2026-10-15-plugin-dynamic-cli-commands-design.md
git commit -m "补充 AUN 默认 Owner 文档"
```

### Task 4: 集成验证与复审

**Files:**
- No new files.

- [ ] **Step 1: 检查各任务提交和冲突**

运行 `git status --short`、`git log --oneline -5`，确认没有覆盖用户改动、敏感信息或未提交冲突。

- [ ] **Step 2: 运行完整验证**

运行 `npm run build`、`npm test` 和 `git diff --check`。AUN 默认 Owner 测试必须覆盖持久化、显式覆盖和缺省错误；既有动态 CLI 测试必须继续通过。

- [ ] **Step 3: 最终复审**

检查默认 Owner 查询可显示实际值、其他无关响应和日志不记录 Owner，配置重载后默认值仍可被 CLI 和 ABWeb 读取；确认未实现未请求的 `clear`、远端 Owner 签名或核心 CLI 专用分支。


## 实施与验收记录

- CLI 已提交 `a63f779`：查询显示实际默认 Owner，设置校验并持久化，失败恢复内存；创建支持默认回退和显式覆盖。
- 页面已提交 `ce270d2`：允许 Owner 留空并显示中文提示；已有脚本读取同一配置，因此无需修改 `app.js`。页面行为测试单独放在 `tests-ts/aun-default-owner-page.test.ts`。
- 文档已提交 `1b1abce`；两份 schema 原已一致，无需变更。显式 Owner 创建新身份后继续保存为下次默认值，保持原有行为。
- 规范和质量复审均通过；额外断言覆盖插件重新激活后的默认值恢复，以及 HTTP 空 Owner 创建回退。
- 最终 `npm test` 包含构建、独立包构建和全部 **161 项测试**，全部通过；`git diff --check` 以及基于 `fdf065e` 的完整变更检查通过。
- 未连接真实 AUN 服务或执行浏览器实机验收；未推送、发布或改动运行中配置。持久化沿用现有配置写入方式。
