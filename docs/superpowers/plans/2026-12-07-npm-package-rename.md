# npm 总包与 AUN 插件改名实施计划

> 执行方式：使用 executing-plans 在本会话逐项实施、验证与提交。

**目标：** 总包使用 `agent-bridge-aun`，原 AUN 插件使用 `agent-bridge-auncore`。

**方案：** 复用现有构建及按包名发布选择；插件通过 `agentBridge.id: "aun"` 保留内部身份。旧插件发现后将更新目标归一为新插件包，旧后台名称仅保留兼容识别；不移动用户数据，不修改 EvolCore，不发布 npm。

**技术：** TypeScript、Node.js 原生测试、现有 npm 构建和打包脚本。

- [x] 在 `tests-ts/daemon-identity.test.ts`、`plugin-manager.test.ts`、`core-updater.test.ts`、`publish-packages.test.ts` 增加回归：两个新名称、旧托管插件升级目标与新旧候选选择、旧后台迁移和失败回滚、发布选择唯一性。先运行并确认失败原因。
- [x] 同步根与 `packages/aun` 的清单和锁文件；增加插件显式 ID；同步其余包描述。保留插件 ID、源码目录、版本和 CLI 命令。
- [x] 修改 `src-ts/core-updater.ts`、`plugin-manager.ts`、`control-server.ts`、`ability-command.ts` 的安装、查询和更新引用；只对旧 AUN 插件做包名归一，保留不同来源冲突检查。
- [x] 同步 `installer/`、`scripts/`、`start-mab.ps1`、相关安装测试及当前使用/发布文档；旧系统清理路径和历史发布记录保留旧名称。
- [x] 运行专项回归、完整 `npm test`、两个包的发布预检与隔离安装加载、`git diff --check`。按项目规则跳过攻击性测试；本轮不新增此类测试。
- [x] 请求只读代码审查，修复实际问题后以中文提交本轮文件。
- [ ] 将已提交源码构建的两个包部署到 `.246` 的隔离目录，验证真实 Windows 安装和加载、后台启动/停止与健康；不修改在线服务或现有 AID。记录验收结果并提交，合入原工作区并保留用户原有改动。

验证命令：`npm test`、`npm run publish:packages -- --only=agent-bridge-aun`、`npm run publish:packages -- --only=agent-bridge-auncore`、`git diff --check`。两个发布命令均不传 `--publish`。
