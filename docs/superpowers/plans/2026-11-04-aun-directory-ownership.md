# AUN 名录与旧身份修复实施计划

> 执行要求：使用 executing-plans 按任务执行；用户已授权直接在 main 工作并完成后提交。

**目标：** 增加 `mab directory list/show` 和 `mab aun repair-owner`，复用 SDK 0.5.31，明确区分归属共识、名录同步与聊天连通。

**架构：** CLI 复用插件动态命令，名录与归属业务留在 AUN 插件。复用现有名录校验、Storage 有界权威读取及 SDK 正式绑定流程，不引入依赖。

**技术：** TypeScript、node:test、@agentunion/fastaun 0.5.31。

依据：`docs/superpowers/specs/2026-11-04-aun-directory-ownership-design.md`。

## 任务一：CLI 快捷入口

文件：`src-ts/cli-commands.ts`、`src-ts/cli.ts`、`tests-ts/cli-commands.test.ts`。

- [x] 先增加路由测试：`runAunDirectoryCommand(["show","test001.agentid.cn","--self","agentrouter.agentid.cn","--format","json"], port)`，断言 POST argv 为 `directory show ... --self ...`，stdout 是 JSON。
- [x] 执行 `npm run build && node --test dist/tests-ts/cli-commands.test.js`，确认新入口缺失导致失败。
- [x] 参照 FS 快捷入口增加 `runAunDirectoryCommand`，将 directory 加到保留命令和帮助；只对 AUN 的 directory/repair-owner 支持格式别名，保持其他插件参数语义。

```ts
return runPluginCommand("aun", ["directory", ...args], port, options);
```

- [x] 再运行该专项测试，确认成功与错误的 JSON、缺少 AUN 插件时提示正常。

## 任务二：只读名录

文件：`src-ts/plugins/aun/owner-directory.ts`、新增 `src-ts/plugins/aun/directory.ts`、`src-ts/plugins/aun/ownership.ts`、`src-ts/plugins/aun/index.ts`；新增 `tests-ts/aun-directory.test.ts`。

- [x] 先写 fixture 和失败测试：真实插件 HTTP 命令链；一个/多个连接，未验签材料，pending，远端拒绝读取；名录构造复用 `addOwnerContact`。
- [x] 运行 `npm run build && node --test dist/tests-ts/aun-directory.test.js`，确认当前命令不存在。
- [x] 扩展 AunSdk 可选接口以兼容原有测试和旧插件注入；用 `resolve(aid,{forceRefresh:true,ownership:client,ownershipTtlMs:0})` 读取一致快照并限制 agent.md 大小及 YAML 别名。
- [x] 增加有界只读读取，复用从 FS cat 提取的 `readAuthoritativeAunFsBytes(...,{owner,maxBytes:128*1024})` 与既有 `validate`；解析 list/show/info 和分页，保留用户权限字段。
- [x] 插件清单注册 directory；管理身份检查覆盖目录与关系写入命令。错误沿用结构化 commandResult 并给出阶段及错误码。
- [x] 回归断言：查询不写入、不连接其他身份；坏摘要、超限、版本变化和屏蔽项都不被悄悄忽略。

## 任务三：旧关系显式修复

文件：`src-ts/plugins/aun/index.ts`、`src-ts/plugins/aun/ownership.ts`、`tests-ts/aun-directory.test.ts`。

- [x] 先加测试：同 Owner 已绑定幂等、不同 Owner 拒绝、本地私钥双方绑定、无 Owner 私钥 pending、SDK completed 但无共识仍 pending；不注册、不重启、不改 Agent 绑定。
- [x] 运行专项测试并看到修复命令尚未实现的失败。
- [x] `repair-owner <aid> --owner <aid>` 严格校验参数与原有签名声明；有本地 Owner 用 SDK `bindLocalSubaid(subClient)`，否则 `subClient.bindOwneraid(ownerAid)`。
- [x] 再次 fresh resolve 后仅 consensus 报 repaired；调用已有 `syncOwnerDirectory` 返回独立 directorySync；只清理本次临时客户端。
- [x] 对同步/绑定失败给出具体阶段、SDK 错误码和已知结果，避免不确定写入被盲重试。

## 真机发现的必要修正

- [x] 使用 `storage.get_object` 的 authoritative 读取代替普通 FS stat，验证同 Owner 权限。
- [x] SDK 同路径从 0.5.25 升级至 0.5.31 的 ESM 依赖图回归测试先失败，再修复为版本命名空间加载。
- [x] 根身份与联系人重复时保留联系人显式权限；摘要正确但字段损坏的名录拒绝返回。
- [x] 真机验证实际默认 SDK 加载器热升级，不以注入正确 SDK 代替。

## 任务四：验证、说明与提交

文件：`README.md`、`tests-ts/aun-plugin.test.ts`（命令清单断言）、`docs/verification/2026-11-04-aun-directory-ownership.md`。

- [x] 运行 `npm run build && node --test dist/tests-ts/aun-directory.test.js dist/tests-ts/cli-commands.test.js dist/tests-ts/aun-plugin.test.js`。
- [x] 运行 `npm test`（包含 build:packages）、`git diff --check`，检查生成包含新增编译入口。
- [x] 只读连接 `.246` 检查实际状态。通过隔离候选进行真实 SDK 名录/归属核验和 devproj 对桌面 AID 聊天；不重启桌面进程、不修改 `.225`，无法执行则记录证据及未通过的发布门槛。
- [x] 更新 README 命令示例、计划完成状态与验证记录，检查 `git diff --check`。
- [x] 仅暂存本任务文件，执行 `git commit -m "新增 AUN 名录查询与旧身份归属修复"`，核对仍在 main；不提交无关未跟踪文件、不发布 npm。

## 最终结果

- 完整测试：1341 通过、5 个 Windows 专属项因 Linux 跳过，0 失败。
- `.246` 的 `.4` 候选热升级、名录查询、同 Owner 修复、拒绝不同 Owner，以及 devproj 对四个 AID 的八次真实加密往返均通过；daemon 和桌面主进程保留。
- 证据见 `docs/verification/2026-11-04-aun-directory-ownership.md`。本轮不发布 npm，不升级全局核心，不操作其他主机。

## 后续任务：旧核心 CLI 授权兼容与批量修复

文件：`src-ts/plugins/aun/index.ts`、`tests-ts/aun-directory.test.ts`、`README.md`。

- [x] 先写失败测试：核心未提供 `managementActor` 时仅接受 socket 来源为 loopback 的 AUN 管理命令；远程来源拒绝；核心提供 actor 时严格服从 actor 结果。
- [x] 先写失败测试：`repair-old-aids` 只扫描当前已连接且明确绑定桌面 Agent 的 AID；每个 AID 使用新鲜签名快照中的 Owner 声明；不从 `config.owner_aid` 推测、不跨 Owner 转移。
- [x] 对可修复条目复用 `repairOwnerCommand`；同 Owner 共识只补名录，缺 Owner 私钥时逐项返回 pending 和 SDK operation ID；单项失败不阻断其他 AID。
- [x] 增加 `mab aun repair-old-aids --json` 命令，逐项返回 repaired、pending、skipped 或具体错误码；签名读取失败时提示管理员且不猜 Owner；CLI 断开后不再启动后续 AID 的修复；不重注册、不解除关联、不重启后台或桌面进程。
- [x] 更新命令帮助与中文文档，AUN 名录专项 31 项通过；完整测试、包构建、隔离安装及 `git diff --check` 已验证。
- [ ] 通过 `.141` 的插件管理/CLI 流程部署已验证 AUN 插件，再执行批量 CLI；不直接编辑远端配置或状态文件。当前 npm registry 仍为 `.4`，本机候选 `.5` 尚未发布；`.141` 只读复现及阻塞证据见 `docs/verification/2026-11-05-AUN旧AID批量修复候选验证.md`。
