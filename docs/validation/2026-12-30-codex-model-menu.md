# Codex 模型菜单修复验收

## 源码与范围

- 实现提交：`main` 分支 `c2c46cd924e846add02cd49d510bd16e05f209c3`，说明：补齐 Codex 模型菜单协议。
- 真机脚本：`tests-ts/codex-tunnel-model-246.cjs`；脚本提交为 `ba013d55` 和 `95ddeffe`。
- 修复位于 AUN Menu 协议适配及 Codex Tunnel 原生能力，没有修改 ACP-APP 或 EvolCore。
- 服务商、模型目录、当前模型和推理强度来自 Codex。模型与强度选择按 Agent AID 保存，原线程投递前更新并回读核验；已有线程不能更换服务商，需要新建话题。
- `AGENTS.md` 已记录外部只读参考仓库须先成功执行 `git pull --ff-only` 的规则。

## 本地验证

- 从实现提交用 `git archive` 导出源码快照，使用现有依赖执行 `npm run build:packages`，退出码为 0；快照未包含工作区其他未提交改动。
- 快照运行 `node --test dist/tests-ts/codex-tunnel-*.test.js dist/tests-ts/aun-menu.test.js dist/tests-ts/aun-runtime-menu.test.js dist/tests-ts/aun-native-contract.test.js dist/tests-ts/aun-native-topics.test.js`：395 项，391 项通过，0 失败，4 项 Windows 平台相关测试在 Linux 跳过。
- 本轮模型、客户端和菜单专项回归：118 项通过，0 失败。
- `git diff --check` 及真机脚本 `node --check` 通过。
- 工作区全仓检查曾受其他未提交改动的 `plugin-manager.ts` 类型错误阻断；没有修改或提交这些无关文件，提交快照已单独完整构建验证。

## .246 真机验证

在 `.246` 普通桌面用户权限下运行隔离候选插件。SSH 管理员会话触发原有 `CODEX_PEER_IDENTITY_MISMATCH` 校验，因此通过本轮临时任务以普通桌面权限执行，未修改安全校验。

- 当前在线 Codex Tunnel 配置指向旧测试 socket `C:\Users\molian\.codex-md-test\control.sock`，连接被拒绝。
- 隔离候选使用正常运行的原生后台 socket `C:\Users\molian\.codex\app-server-control\app-server-control.sock`；没有改写在线插件配置。
- 原生目录返回 2 个服务商 `evol`、`openai` 和 11 个模型，当前选择为 `gpt-6.1-sol / xhigh`。
- 隔离保存及回读一致。
- 新建本轮独立原生线程，`gpt-6.2-sol / low` 取得真实纯文本口令回复；随后保存 `gpt-6.1-sol / xhigh` 并重载插件，在同一原生线程续聊，回读模型和强度正确，且能复述原口令。
- `nativeVerified` 为 `true`；原生新任务与切换后回复的 SHA256 均为 `a6f03b2596ed395474cec178624c4c093ac146f721bd2a6a9f52ce26f271e501`。
- 所有本轮隔离连接和测试终端已清理，在线 Codex 与 AUN 配置完整性检查通过；本轮两项临时计划任务已删除。

## 未通过的验收与交付状态

真实 AUN 加密菜单仍未通过：独立身份库无法加载测试 Owner `209530905.agentid.cn`，报告为“无法加载测试 Owner，false !== true”。未从外部身份库复制或迁移身份，未伪造 Owner。测试报告总体 `ok` 为 `false`，不能将原生通过称为端到端菜单通过。

真机报告位于 `.246` 的 `C:\Users\molian\.agent-bridge\verification\codex-model-isolated\codex-model-result.json`。候选包只安装在隔离验收目录，未覆盖在线插件，未发布 npm，未创建正式发布标签。

隔离候选由实现提交构建，沿用现有版本号作为本地测试包，不能作为正式发布物重复发布：

| 测试包 | SHA256 |
| --- | --- |
| `agent-bridge-auncore-1.0.114.tgz` | `5a344921e0cc4684a24f61a4e85046126b02a6cccfdf67da95ed7a4bbe15005c` |
| `agent-bridge-codex-tunnel-1.0.9.tgz` | `f3dc8e8465f1b806719774a8a9cd6263ea3eec090508beee27a29aefc23543ff` |

后续交付必须先完成真实 Owner 的加密菜单闭环，再按发布门槛执行完整测试、版本核对、预检及 registry 验证。当前用户使用的在线插件不会自动获得源码修复。
