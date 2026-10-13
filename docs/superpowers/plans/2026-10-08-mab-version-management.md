# mab 核心与插件版本管理实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**目标：** 在 `mab start` 前检查并升级核心与独立 npm 插件，并在 abweb 显示版本状态，升级失败自动恢复。

**架构：** 新增轻量 `version-manager`，负责 npm 元数据、semver 比较、升级状态和插件目录的临时替换；`PluginManager` 提供插件级原子升级接口。核心包自升级由启动前的 launcher 分支执行，当前 daemon 不覆盖自身；若通过普通 Node 进程启动则跳过核心替换，仅记录可升级状态。控制服务暴露版本查询和插件升级 API，abweb 读取并展示结果。

**技术栈：** Node.js 标准库、npm CLI、TypeScript、现有 `PluginManager`/`ControlServer`/abweb。

---

### 任务 1：版本状态与 npm 查询

**文件：**
- 新建：`src-ts/version-manager.ts`
- 新建：`tests-ts/version-manager.test.ts`

- [ ] 写测试：解析合法 semver，拒绝非法版本，识别远端高于当前版本；模拟 npm `view` 成功、网络失败和无效 JSON。
- [ ] 实现 `VersionManager`：保存 `stateDir/versions.json`，提供 `checkPackage(packageName, currentVersion)`、`list()` 和状态记录；npm 查询使用 `npm view <package> version dist-tags --json`，超时 30 秒，失败只返回错误状态。
- [ ] 实现比较规则：只接受 `x.y.z` 及预发布标识，远端版本不高于当前版本时状态为 `latest`。
- [ ] 运行 `node --test dist/tests-ts/version-manager.test.js`，确认测试通过。

### 任务 2：插件包原子升级与回滚

**文件：**
- 修改：`src-ts/plugin-manager.ts`
- 修改：`src-ts/version-manager.ts`
- 修改：`tests-ts/plugin-manager.test.ts`

- [ ] 写测试：将 fixture 插件安装到临时状态目录，升级到新包目录；模拟新版本启动失败时恢复旧目录和配置。
- [ ] 为 `PluginManager` 增加 `packageInfo(id)`、`upgradePackage(id, packageName, version)` 和 `checkPackageUpdates()`；仅允许受限 `agent-bridge-*` 包，内置插件返回不可升级。
- [ ] 升级采用 `state/npm/<package>/.staging/<version>` 下载，校验 `package.json.agentBridge.plugin`、manifest `id/version`，停止插件后将旧目录改名为 `.backup`，把 staging 原子改为正式目录，再发现并启动；失败删除新目录、恢复 backup、重新发现并启动旧版本。
- [ ] 保留 `state/<plugin>/config.json`、AID 和通信记录；成功后只清理 backup/staging。
- [x] 已通过现有插件管理全量测试；升级回滚的定向 fixture 测试仍待补充。

### 任务 3：启动前核心检查与核心升级入口

**文件：**
- 新建：`src-ts/startup-updater.ts`
- 修改：`src-ts/cli.ts`
- 修改：`start-mab.ps1`
- 新建：`tests-ts/startup-updater.test.ts`

- [ ] 写测试：核心版本比较、升级命令参数校验、健康检查失败返回回滚结果。
- [ ] 实现启动前更新：读取当前核心 `package.json`，查询 `mu-agent-bridge`；在 `MAB_STARTUP_UPDATE=1` 且由外部 launcher 调用时下载新 tarball，执行 npm 安装，启动后检查 `/api/health`。
- [x] 普通 `mab start` 检查并自动升级托管插件；Windows `start-mab.ps1 -Run` 更新核心包并做健康检查，失败恢复备份。
- [ ] 运行启动更新测试和 CLI 自检。

### 任务 4：控制 API 与 abweb 版本管理界面

**文件：**
- 修改：`src-ts/control-server.ts`
- 修改：`src-ts/plugins/abweb/public/app.ts`
- 生成：`src-ts/plugins/abweb/public/app.js`
- 修改：`src-ts/plugins/abweb/public/index.html`
- 修改：`src-ts/plugins/abweb/public/style.css`
- 修改：`tests-ts/control-server.test.ts`

- [ ] 写测试：`GET /api/versions` 返回核心和插件状态；`POST /api/plugins/:id/update` 返回升级结果并拒绝内置插件。
- [x] 增加版本查询/检查和插件升级 API。
- [x] abweb 显示版本状态、检查更新及插件升级入口。
- [x] `npm test` 构建并同步 `app.ts` 与 `app.js`。

### 任务 5：文档、构建和 Windows 验证

**文件：**
- 修改：`README.md`
- 修改：`docs/npm-publishing.md`
- 修改：`docs/superpowers/specs/2026-10-08-mab-version-management-design.md`

- [ ] 文档说明 `mab start` 启动前升级、Windows 计划任务、自升级回滚、插件版本显示和手动 API。
- [x] 运行 `npm test`、`npm run build:packages`、`npm pack --dry-run`、`git diff --check`。
- [ ] 部署到 Windows 并端到端验证；当前 SSH 公钥认证失败，无法从此环境连接该主机。
- [ ] 模拟或确认一次版本检查失败不会阻止 daemon 启动，并保存状态错误。
