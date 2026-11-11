# AUN Menu 权限菜单实施计划

> 执行方式：在本会话按 executing-plans 与 test-driven-development 逐项执行；用户已确认设计并授权开始实现。

**目标：** ACP-APP / ec menu-client 可通过加密 AUN 私信读取及更新已绑定桌面 Agent 的三类联系人准入开关，普通聊天执行同一策略。

**架构：** 仅在 AUN 插件新增菜单协议处理和独立原子策略存储，复用实时归属核验、Owner 名录读取及加密连接恢复。`index.ts` 负责接入和准入；无共享核心、其他插件或外部仓库变更。

**技术栈：** TypeScript、Node.js 标准库、已有 fastaun SDK、node:test。

## 1. 基线与设计校正

- [x] 当前分支 `feat/aun-channel` 包含最新 `origin/main`（`c359578`），保持主工作区的未提交修改。
- [x] 只读追踪 ACP-APP 的请求构造、响应模型、EvolCore 的 token 与 access 更新。
- [x] 校正文档的 JSON 字符串 value、mutation resource 响应及 Owner/access 独立失败。

## 2. 协议与持久化回归（先失败，再实现）

涉及 `tests-ts/aun-menu.test.ts`、`src-ts/plugins/aun/menu.ts`、`src-ts/plugins/aun/index.ts`。

- [x] 新增真实 SDK 回调形状的最小 fixture：token → query → update → query，不进入 LLM。
- [x] 先运行 `npm run build && node --test dist/tests-ts/aun-menu.test.js`，确认缺失菜单响应的失败。
- [x] 实现六类请求识别、同 id 响应、加密发送、Owner 实时校验、目标 self 约束和与 EvolCore 一致的 30 天 idle timeout token，重启后需要重新签发。
- [x] 仅列出 connect/access；其他菜单/options/action 返回 NOT_SUPPORTED。
- [x] 策略独立保存到插件数据目录 `access-policy.json`，临时文件 + rename，串行 CAS；写盘成功才生效，失败不改变内存策略。
- [x] 更新只接受三项 resource 与 JSON 布尔字符串；返回完整 mutation 模型。重复成功请求不重复写入，旧 revision 返回 CONFLICT。

## 3. 普通聊天准入回归与实现

涉及同上文件；复用 `ownership.ts` 和 `owner-directory.ts`，不改写它们的协议。

- [x] 未保存策略保留旧行为；查询不写盘。
- [x] 显式更新后，校验 Owner/PA、内部/外部/全部联系人和名录屏蔽；allow_from 仍优先。
- [x] 名录不可读时拒绝普通 Peer，Owner 管理不依赖名录可写；Owner 变化撤销旧策略授权。
- [x] 回归并发 revision 冲突、重启持久化、无关菜单不进 LLM、无明文降级、发送失败不重放写操作。

## 4. 本地验证与提交

- [x] `npm run build:packages`（由 `npm test` 执行）。
- [x] `node --test dist/tests-ts/aun-*.test.js`，345 个 AUN 专项测试通过。
- [x] `npm test`，1,579 项、1,572 通过、7 跳过、0 失败；跳过项为与本机环境相关的既有测试。
- [x] `git diff --check`，核对所有修改均在 AUN 与文档范围。
- [x] 中文 Git 提交：`4121e5ac9758cb0f2f24808bb4f5923818b8dd50`，新增 AUN 权限菜单与联系人准入。

## 5. .246 真机验收

- [x] 按 AGENTS.md 指定密钥只读探测：daemon 在运行，AUN `1.0.54-test.20261110.1`；从未绑定的本机测试身份确认本机 Owner 私钥与签名归属。只读探测主机、版本、运行路径、绑定及忙闲状态。
- [x] 对候选包执行发布预检、pack 清单和隔离安装加载；使用隔离测试实例，避免占用现有身份及复用正式版本产物。
- [x] 提交后的候选部署到 `.246`，真实加密 token/query/update/query，验证冲突及恢复原策略。
- [x] 保存 `docs/verification/2026-11-11-aun-menu-246.md`：精确记录成功及不可执行项；不将模拟等同真机。

本轮不发布 npm，不升级其它主机。必要验收失败则停止后续部署/发布并保留证据。
