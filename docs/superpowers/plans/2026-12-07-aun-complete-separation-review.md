# AUN 包名与身份目录完全分离实施计划

> **已由新需求取代：** 请 review [总包边界、插件按需安装与独立目录需求](../specs/2026-12-07-agent-bridge-host-on-demand-design.md)。本文保留为历史方案，下文的内置插件、版本安排和待执行步骤均不再作为执行依据；尚未 review 同意的步骤不得执行。名称按用户后续要求固定为总包 `agent-bridge-aun`、AUN 插件 `agent-bridge-auncore`，不再更名。

> **原审阅约束（历史）：** 本文当时仅记录范围、文件和验收门槛，不授权自动迁移旧身份或替换在线主机；后续执行以顶部链接的新需求及其 review 结论为准。

**目标：** 总包使用 `agent-bridge-aun`，AUN 通道插件使用 `agent-bridge-auncore`，插件内部 ID 仍为 `aun`；AUN 创建、加载和运行时文件完全使用 `~/agent-bridge` 下的独立目录，不再读取或写入 `.evolcore` 的任何 AID。

**架构：** 总包负责后台、CLI、内置插件和更新；`agent-bridge-auncore` 负责 AUN 注册、连接、通信和 AID 存储。包名、插件包名和运行时插件 ID 分开维护。身份库通过单一路径解析函数选择 `aun_path`、`AUN_HOME` 或 `~/agent-bridge/aun`，发现 `.evolcore`、符号链接或 Windows 目录联接时切换到独立目录并清除旧关联，不迁移旧密钥。

**技术：** TypeScript、Node.js 原生测试、PowerShell、Python 桥接脚本、npm registry、Windows `.246` 真机验收。

---

## 一、用户需要 review 的最终目录

身份目录必须使用以下布局：

```text
~/agent-bridge/
├── aun/                 # AUN 身份、密钥、设备标识、SQLite、SDK 缓存、锁
│   └── AIDs/<AID>/      # 每个 AID 的 aun.db 及 SQLite 附属文件
├── state/               # 后台地址、锁、会话、日志、插件配置和更新账本
│   ├── aun/             # AUN 插件配置、绑定、话题、能力账本和信任根
│   ├── npm/             # 托管插件安装树
│   └── downloads/       # 插件下载、升级暂存和备份
├── runtime/             # 本工程管理的 Node、总包和原生辅助程序
└── temporary/           # 安装、升级和桥接临时文件
```

Windows 对应根目录为 `%USERPROFILE%\agent-bridge`。显式 `aun_path` 和 `AUN_HOME` 仍可指定其它独立目录，但不能包含 `.evolcore`，也不能通过目录联接或符号链接指向 `.evolcore`。

`.evolcore` 保留原样：不删除、不复制、不读取 AID、不恢复关联。升级后的用户必须在 `agent-bridge/aun` 中重新创建 AID。当前 `.246` 真机已经验证 `aun` 子目录的身份隔离；`state`、`runtime` 和 `temporary` 是否也统一到该根目录，是本文待 review 的范围。

## 二、已经完成的变更，不重复实施

以下行为已经在源码、测试和 `.246` 隔离候选中完成：

1. 根包名为 `agent-bridge-aun`，AUN 插件包名为 `agent-bridge-auncore`，插件清单和运行时 `manifest.id` 保持 `aun`。
2. AUN 默认身份目录为 `~/agent-bridge/aun`，路径优先级为 `config.aun_path` → `AUN_HOME` → 默认目录；不再使用 `EVOLCORE_HOME` 或 `~/.evolcore` 作为回退。
3. 删除外部 AID 扫描、旧 EvolCore 接管模块和退役编译文件；管理接口只从 AUN 插件读取身份。
4. 旧路径配置会切换到独立目录，并清除旧 `created_aids`、监听、Owner 校验和绑定记录；新启动不会加载旧 `.evolcore` AID。
5. CLI、HTTP、Python 桥接、安装器和卸载器加入独立路径检查；卸载时保护 `.evolcore`，只处理本工程独立目录。
6. 总包和插件固定 tarball 已在 `.246` 隔离目录安装；CLI、HTTP 创建 AID、真实 AUN 加密请求与回执、重载恢复、后台升级回滚和逐文件完整性检查通过。

涉及的核心文件包括：

- `src-ts/plugins/aun/identity-paths.ts`
- `src-ts/plugins/aun/index.ts`
- `src-ts/cli.ts`、`src-ts/control-server.ts`、`src-ts/plugin-manager.ts`
- `installer/node/windows.ts`、`installer/uninstall.ps1`
- `src/dsh_bridge.py`、`src/llprobe-bridge.py`、`src/llprobe-qwen-bridge.py`、`src/llprobe-wb-bridge.py`
- `tests-ts/aun-home-isolation.test.ts`、`tests-ts/aun-evolcore-isolation.test.ts`、`tests-ts/aun-home-isolation-246.cjs`

## 三、待 review 后执行的全局 home 目录统一

### Task 1：统一后台路径解析

**文件：**

- 修改：`src-ts/cli.ts`
- 修改：`src-ts/plugin-manager.ts`
- 修改：`src-ts/core-updater.ts`
- 修改：`src-ts/log-store.ts`、`src-ts/channel-sessions.ts`、`src-ts/session-management.ts`
- 新增测试：`tests-ts/agent-bridge-home-layout.test.ts`

- [ ] 将默认状态根从平台回退目录统一为 `~/agent-bridge/state`；保留 `AGENT_BRIDGE_STATE_DIR` 作为显式覆盖。
- [ ] 让后台地址、锁、日志、会话、版本账本、插件信任账本、托管插件和下载缓存全部从同一个状态根派生。
- [ ] 保留旧状态目录的只读迁移提示；不自动删除旧状态，不读取旧 AID。
- [ ] 测试默认路径、环境变量覆盖、相对路径解析、旧目录不被写入以及并发锁行为。

验证命令：

```bash
node --test dist/tests-ts/agent-bridge-home-layout.test.js
```

预期：默认运行只在 `<home>/agent-bridge/state` 生成后台状态，旧 `.evolcore` 和旧平台状态目录没有新增文件。

### Task 2：统一 Windows 安装、升级和卸载路径

**文件：**

- 修改：`installer/node/common.ts`
- 修改：`installer/node/npm-install.ts`、`installer/node/windows.ts`、`installer/node/ui.ts`
- 修改：`installer/setup.ps1`、`installer/uninstall.ps1`、`installer/launcher.ps1`
- 修改：`installer/Product.wxs`、`scripts/build-installer.mjs`、`scripts/build-installer-exe.ps1`
- 修改：`start-mab.ps1`、`installer/workbuddy-install.template.mjs`
- 测试：`tests-ts/installer-node.test.ts`、`tests-ts/installer-node-windows.test.ts`、`tests/windows-installer.test.ps1`、`tests/windows-uninstall-options.test.ps1`

- [ ] 让安装器的 `runtime`、总包、原生辅助程序、状态、临时目录和维护日志都使用 `%USERPROFILE%\agent-bridge` 下的固定子目录。
- [ ] 将 `.mab` 中的 token 和路径索引迁移到 `agent-bridge/state`；旧 `.mab` 只读一次，不复制任何私钥。
- [ ] 更新计划任务、开始菜单、npm shim、修复、回滚和卸载流程，使入口指向新 runtime。
- [ ] 卸载默认保留 `aun` 身份和配置；用户勾选清理时只删除本工程目录，不删除 `.evolcore` 或其它软件数据。
- [ ] 保留旧 `mu-agent-daemon`、`mu-agent-bridge` 和旧安装目录的识别守卫，仅用于安全升级和清理；新安装不再生成这些包名或目录。

验证命令：

```bash
npm run build:installer
node --test dist/tests-ts/installer-node.test.js dist/tests-ts/installer-node-windows.test.js
```

在 `.246` 运行安装、失败回滚、重启、健康检查和三种卸载选项；逐项确认 `agent-bridge` 根目录内容及 `.evolcore` 目录名称清单。

### Task 3：同步 CLI、Python 桥接和用户文档

**文件：**

- 修改：`src/dsh_bridge.py`、`src/llprobe-bridge.py`、`src/llprobe-qwen-bridge.py`、`src/llprobe-wb-bridge.py`
- 修改：`README.md`、`使用说明.md`、`docs/aun-plugin-identities.md`
- 修改：`packages/aun/README.md`、`src-ts/plugins/aun/README.md`
- 修改：`docs/validation/2026-12-07-agent-bridge-directories.md`

- [ ] 所有用户可见安装命令统一使用 `agent-bridge-aun`；通道插件安装命令使用 `agent-bridge-auncore`。
- [ ] 所有 AUN 路径说明统一为 `~/agent-bridge/aun` 和 `AUN_HOME`；删除把 `EVOLCORE_HOME` 描述为有效回退的文字。
- [ ] 明确说明插件 ID 仍为 `aun`，总包不能作为通道插件安装。
- [ ] 明确说明旧 `.evolcore` AID 不会迁移或加载，需要重新创建。
- [ ] Python 桥接默认使用 `~/agent-bridge/aun`，并拒绝目录别名和符号链接越界。

验证命令：

```bash
rg -n 'npm install -g mu-agent|EVOLCORE_HOME.*默认|默认.*\.evolcore|ec agent (disable|set|reload)' README.md 使用说明.md docs packages src-ts/plugins/aun src
git diff --check
```

预期：当前使用文档不再把旧路径或旧接管流程当作新版行为；历史验收记录可以保留原文。

### Task 4：回归、真机和发布

**文件：**

- 修改：`tests-ts/agent-bridge-home-layout.test.ts`、`tests-ts/aun-home-isolation.test.ts`
- 修改：`tests-ts/npm-package-rename-246.cjs`、`tests-ts/aun-home-isolation-246.cjs`
- 新增或更新：`docs/releases/2026-12-07-aun-home-isolation.json`
- 新增或更新：`docs/releases/2026-12-07-aun-home-isolation.md`

- [ ] 运行专项测试、完整 `npm test`、`npm run build:packages`、两个包发布预检、`npm pack --dry-run` 和 `git diff --check`。
- [ ] 在 `.246` 使用新 tarball 验证全局 home 目录布局、后台重启、升级失败回滚、真实 AUN 加密请求与回执、旧 `.evolcore` 不变。
- [ ] 只在 registry 出现 `agent-bridge-aun@1.0.106` 且完整性等于固定 tarball 后，安装 registry 包复测并创建附注标签 `agent-bridge-aun@1.0.106`。
- [ ] 继续使用已验证的 `agent-bridge-auncore@1.0.87`，不重新发布同一版本或替换已验收 tarball。
- [ ] 将源码提交、版本、SHA-512、文件数、真机结果和未执行项写入 `docs/releases/`。

发布门槛：任一测试、构建、registry 安装、真机闭环或完整性检查失败，停止发布和部署，保留证据并修正后重新验收。

## 四、兼容与风险

| 项目 | 处理方式 |
| --- | --- |
| `.evolcore` 中已有 AID | 不迁移、不加载、不删除；新版需重新创建 AID |
| `EVOLCORE_HOME` | 不读取；旧配置指向旧路径时切换到独立默认目录 |
| `AUN_HOME` / `aun_path` | 继续支持，但必须是独立目录并通过真实路径检查 |
| 旧总包 `mu-agent-daemon`、`mu-agent-bridge` | 仅保留识别、升级回滚和卸载守卫；新安装和发布不使用 |
| AUN 插件 ID | 保持 `aun`，避免 ABWeb、管理接口和内置插件引用断裂 |
| 旧 `.mab`、平台状态目录 | 只读兼容提示；不在没有明确清理选项时删除 |
| 旧 npm 插件 `agent-bridge-aun` | 只作为旧插件迁移来源识别；新插件安装目标为 `agent-bridge-auncore` |

## 五、当前发布状态

- `agent-bridge-auncore@1.0.87`：已发布，registry 安装、52 个文件完整性、插件入口、ID `aun` 和 SDK `0.5.47` 已复核；附注标签已指向实际构建提交。
- `agent-bridge-aun@1.0.106`：已提交一次 npm 发布请求，但截至本文生成时 registry 仍为 `1.0.105`，未完成正式安装复核，也未创建该版本标签；不会重复提交同版本。
- 当前工作区中用户原有的 `AGENTS.md`、历史工作小结和 provider 计划改动保持不动。

## 六、Review 结论

请重点确认两点：

1. 是否同意把后台 `state`、托管插件、日志、runtime、临时文件和安装器配置也统一到 `~/agent-bridge/`，还是只要求 AUN 身份库使用该目录。
2. 是否保留旧 `mu-agent-daemon` / `mu-agent-bridge` 的识别和回滚守卫。保留它们可以安全升级旧安装；删除它们会缩小代码，但旧安装无法自动识别和回滚。

在你确认这两点前，不继续全局目录迁移、在线部署、npm 总包复核或创建 `agent-bridge-aun@1.0.106` 标签。
