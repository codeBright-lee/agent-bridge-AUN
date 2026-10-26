# 本地 CLI Agent 插件实施计划

> 按已确认设计在当前会话逐项实施；不发布 npm、不部署正式环境。

**目标：** 新增独立的 Codex CLI、Claude Code CLI 插件，支持 abweb 配置与通道关联。

**架构：** 两个插件共享进程执行及原子会话存储，分别组装官方参数、解析结构化响应。保持现有 Agent 和 ChannelSessions 接口，返回稳定逻辑会话 ID，插件内部保存原生 ID。

**技术：** TypeScript、Node.js child_process、node:test，无新增依赖。

## 一、进程与会话

文件：`src-ts/plugins/local-cli/agent.ts`、`src-ts/plugins/codex-cli/index.ts`、`src-ts/plugins/claude-cli/index.ts`、`tests-ts/local-cli.test.ts`。

- [x] 编写真实子进程夹具测试：stdin 原样传递、默认模型、不绕过权限、精确恢复、双会话隔离、重载续聊、/new。
- [x] 执行 `npm run build`，确认新增模块缺失导致验证失败。
- [x] 实现 PATH/指定路径查找；Windows npm 包装映射到 Node 入口，禁止 shell 拼接。
- [x] 实现启动探测、超时及停止时终止自有进程树、诊断脱敏；验证目录和输出大小。
- [x] 实现原子持久化、每会话串行及两个 CLI 的参数与输出解析。恢复响应 ID 不一致时拒绝，不覆盖旧绑定。
- [x] 运行 `node --test dist/tests-ts/local-cli.test.js`，覆盖退出码、权限、登录、超时、缺失会话 ID、附件拒绝。

## 二、清单及界面

文件：`src-ts/plugin-manifest.ts`、`src-ts/plugins/abweb/public/app.ts`、`tests-ts/local-cli.test.ts`。

- [x] 测试 executionMode 的白名单与旧清单兼容。
- [x] 添加可选 executionMode 字段，abweb Agent 类型旁显示 CLI/CDP/未声明，不把管理命令 cli 能力当成运行方式。
- [x] 使用现有配置 schema 和 availableAgents，不增加通道关联特判。

## 三、独立包与默认集成

文件：`packages/{codex-cli,claude-cli}/`、`plugins/{codex-cli,claude-cli}/`、`scripts/build-packages.mjs`、`scripts/publish-packages.mjs`、`docs/local-cli-agents.md`。

- [x] 新建 1.0.0 独立清单、包描述、中文配置 schema 和使用说明。cwd 必填，提供 executablePath、timeoutMs、aid。
- [x] 构建脚本复制共享执行模块；发布预检和核心默认插件列表加入两个 ID。
- [x] `npm run build:packages` 后对两个包执行 `npm pack --dry-run --json`，校验入口可 require。

## 四、整体验证与提交

- [x] 执行 `npm test`，记录任何已有失败与新增问题。
- [x] 本机真实 CLI 最小问答与续聊；无法登录时明确记录，不冒充模型成功。
- [x] 尝试 .141 SSH；无法访问或未安装 CLI 时记录限制，不修改桌面进程。
- [x] 运行 `git diff --check`，只暂存本任务文件，以中文提交，保留其它未提交修改。

## 验证记录

- `npm test`：532 项，529 通过，3 跳过，无失败。包含原有桌面、通道、插件管理和默认打包测试。
- Codex CLI 0.163.0 与 Claude Code 2.1.302 本机真实首轮问答、指定会话续聊均返回正确标记，未传模型覆盖。
- 两个独立 npm 包及核心默认包通过 `npm pack --dry-run --json` 检查，入口与共享模块完整、可加载。
- `git diff --check` 通过。独立代码审查发现的本地 npm 包装路径、诊断 URL 路径泄密均已补失败测试并修复；Codex 可恢复错误之后的最终成功事件也有回归覆盖。
- `m2lih@192.168.31.141` SSH 连接超时，未部署、未验证 Windows 真机及其 CLI 登录。Windows npm 路径解析以夹具覆盖，不等同真机通过。
- 未发布 npm，未修改正式主机；当前仅文本，不支持附件传输。
