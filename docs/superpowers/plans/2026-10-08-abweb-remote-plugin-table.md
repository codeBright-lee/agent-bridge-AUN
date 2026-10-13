# ABWeb 远程插件表格实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将 ABWeb 的远程 npm 插件目录改成包含名称、版本、类型、描述和操作列的表格，并让每行按钮复用现有安装接口。

**Architecture:** 保留 `/api/plugins/catalog` 和 `/api/plugins/install`，只调整 ABWeb 静态页面。`app.ts` 负责创建表头、数据行和行内安装按钮，按钮安装成功后刷新本地插件列表和远程目录；`app.js` 是当前运行时使用的编译产物，同步更新。CSS 为表格提供横向滚动和紧凑操作布局。

**Tech Stack:** TypeScript、原生 DOM API、HTML、CSS、Node.js 测试脚本。

---

### Task 1: 调整 ABWeb 远程插件区域结构

**Files:**
- Modify: `src-ts/plugins/abweb/public/index.html`

- [ ] **Step 1: 移除远程插件下拉选择和独立安装按钮**

删除 `#package-name` 下拉框、`#install-package` 按钮及“按包名安装”表单，保留搜索框、刷新按钮和 `#catalog` 容器。容器改为表格宿主：

```html
<div id="catalog" class="catalog" aria-live="polite"></div>
```

- [ ] **Step 2: 检查结构**

运行：

```bash
git diff --check
```

预期：无输出且退出码为 0。

### Task 2: 用表格渲染远程插件并提供行内安装

**Files:**
- Modify: `src-ts/plugins/abweb/public/app.ts`
- Modify: `src-ts/plugins/abweb/public/app.js`

- [ ] **Step 1: 修改 DOM 引用和目录类型**

删除 `packageNode` 引用，将目录项类型保留为 `{ name, version, description, type }`，并增加安装状态集合：

```ts
const installingPackages = new Set<string>();
```

JavaScript 产物使用等价的 `const installingPackages = new Set();`。

- [ ] **Step 2: 替换 `loadCatalog` 的下拉框逻辑**

用原生 DOM 创建 `table`、`thead` 和 `tbody`。表头依次为“名称、版本、类型、描述、操作”；每个插件创建一行，名称和描述使用 `textContent`，类型显示中文：`agent` 为“Agent”、`channel` 为“通道”、`management` 为“管理”。

每行操作按钮调用：

```ts
await request("/api/plugins/install", "POST", { packageName: plugin.name });
await load();
await loadCatalog();
```

请求期间按钮禁用并显示“安装中…”，完成或失败后清理 `installingPackages`；失败继续交给现有 `error` 提示。按钮标题包含包名，便于键盘和辅助技术识别。

- [ ] **Step 3: 删除旧的下拉安装处理器**

删除 `#install-package` 的点击处理器和 `#install-name-form` 的提交处理器，避免页面访问已移除的元素。

- [ ] **Step 4: 同步运行时 JavaScript**

将 TypeScript 的同等逻辑写入 `src-ts/plugins/abweb/public/app.js`，保持当前项目静态文件加载方式可用。

### Task 3: 添加表格样式并验证

**Files:**
- Modify: `src-ts/plugins/abweb/public/style.css`

- [ ] **Step 1: 添加远程目录表格样式**

增加 `.catalog-table`、`.catalog-table th`、`.catalog-table td`、`.catalog-action` 和 `.catalog-empty` 样式，复用现有颜色、边框和响应式滚动规则；移动端允许表格横向滚动。

- [ ] **Step 2: 运行项目验证**

运行：

```bash
npm test
npm run build
git diff --check
```

预期：测试全部通过、构建退出码为 0、差异检查无输出。

- [ ] **Step 3: 提交变更**

```bash
git add src-ts/plugins/abweb/public/index.html src-ts/plugins/abweb/public/app.ts src-ts/plugins/abweb/public/app.js src-ts/plugins/abweb/public/style.css
git commit -m "改进ABWeb远程插件表格"
```
