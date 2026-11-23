# Codex 话题历史命令实施计划

> 按已确认的设计在本会话逐项实施；继续在 `main` 工作，不另开分支。执行使用 executing-plans 与 TDD，复用现有历史能力和加密发送。

**目标：** 当前 Codex AUN 话题支持 `/history`、`/resume`，显示最近 20 条真实消息并向更早消息分页，不触发模型或终端创建。

**架构：** Codex 的 `agent/task/read` 返回最近一页及指向更早页的快照游标。AUN 在模型和新话题路由前截获历史命令，验证 Owner 与精确话题绑定后调用现有 `AunNativeTopics.read`，复用 Claude 历史分片加密回传。

**技术：** TypeScript、Node.js test runner、现有 Codex app-server 和 AUN SDK；无新增依赖。

## 1. Codex 历史分页

涉及 `src-ts/plugins/codex-tunnel/index.ts`、`tests-ts/codex-tunnel-routing.test.ts`。

- [x] 增加回归：四条文字历史夹杂工具记录，`limit: 2` 先返回最后两条，下一页返回最早两条；只有用户/助理文字。更新原来按正向分页的预期。
- [x] 运行 `npm run build` 及 Codex routing 专项，确认新预期失败。
- [x] 改为从末尾取最近页，使用独立前缀的快照游标，拒绝旧游标、越界游标及历史变化后的游标；保留精确线程与正文校验。
- [x] 验证空历史、无效游标、历史变化和只读行为均通过。

## 2. AUN 命令路由与回传

涉及 `src-ts/plugins/aun/index.ts`、`tests-ts/aun-native-contract.test.ts`。

- [x] 增加原生投影和 AUN 新建话题映射两种测试：`/history` 默认 20，`/resume 2` 等价，游标原样传入。
- [x] 增加拒绝条件测试：非 Owner、没有原生映射、附件、非法数量和未知参数；不得调用 `run/new/switch` 或普通 ingress。
- [x] 让上述测试先失败，再在普通执行路由前加入 Codex 专用历史入口。
- [x] 读取前后及每片发送前验证 Owner、插件生命周期、绑定版本和话题代次。使用话题运行租约处理删除/重载取消。
- [x] 把已有 Claude 历史发送方法扩展为支持 Codex 标注及向更早页的命令，不改 Claude 现有分页含义。
- [x] 回归覆盖历史为空、分片、具体读取错误、读取中改绑不得回传，以及正常聊天不受影响。

## 3. 文档、测试包与本地验证

涉及两个包的运行时版本、`package.json`、`plugin.json`、已有锁文件和 README。

- [x] 同步 Codex 测试版本 `1.0.0-test.20261123.3`、AUN `1.0.78-test.20261123.5`，更新使用说明。
- [x] 执行专项、完整 `npm test`、两个包预检、`git diff --check`，核对测试跳过原因。
- [x] `npm pack` 到隔离目录，实际安装并加载两个包，检查清单与入口版本一致。只提交本轮相关文件。

## 4. .246 真机

- [x] 显式指定已记录 SSH 密钥探测 `.246`，通过宿主安装接口加载对应 Git 提交构建的两个测试包；保留已有 Codex 进程和终端。
- [x] 使用 `.246` 已有验收 AID 与真实 Owner，选择真实 Codex 话题，经 AUN 加密发送 `/history`、`/resume` 和更早页命令；核对返回包含原生消息且没有模型新 turn。
- [x] 读取包文件哈希和运行版本，对比本地已验收产物；在 `docs/verification/` 记录实际结果并提交。
- [x] 不在 `.239` 新开测试终端；不改 ACP-APP/EvolCore；不发布正式 npm；不声称已实现点击自动显示。

## 本地验证记录

- Codex、AUN 原生话题、Claude 历史专项 73 项通过。
- 游标回归先复现错误，再增加 Codex 命令入口格式检查；Claude 原有游标与正向分页不变。
- 重连期间 Owner 变化的回归先复现历史再次投递，再在每次实际发送前复核权限与话题映射。
- 完整测试显式使用本轮独立 `TMPDIR`：2411 项，2387 通过、24 项 Windows 专用跳过、0 失败。首次未设置 `TMPDIR` 导致 91 项测试失败，该次不计为通过。
- `npm test` 包含 `npm run build:packages`；发布脚本仅预检全包通过，没有 npm 发布。

## 完成结果

源码已提交 `84eec78`。`.246` 真实 Owner 经 AUN 加密验证三种历史读取均通过，历史与线程数不变；在线 AUN 与 Codex 测试包已升级，全部 67 个包文件哈希一致。详见 `docs/verification/2026-11-23-codex-topic-history.md`。

## 5. 追加短命令与话题排序

- [x] `/hs` 及倒序分页回归先失败，再实现；共用原有 Owner、精确线程、加密回传和只读入口。
- [x] Codex 原生目录按活动时间倒序，覆盖同时间、未知时间和排序变化后旧游标失效。
- [ ] 专项、完整测试、两个包预检和隔离加载；提交 `main` 后在 `.246` 真实 AUN 验证 `/hs` 与菜单排序。
- [ ] 将同一验收测试包更新至 `.239`，核对版本、文件哈希和现有 Codex 进程保留。
- [x] 记录 ACP-APP 的本地重排和自动历史触发边界，不修改外部工程。
