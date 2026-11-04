# AUN 名录与旧身份归属修复验收

## 范围

- 2026-11-04，在 `main` 基线 `85f963f` 上实施已确认设计。
- 新增 `mab directory list/show/info` 快捷入口，以及 AUN 插件的 `directory`、`repair-owner` 动态命令。
- 仅参考 Evolcore/Kite；没有修改其代码，没有调用 ec CLI。身份仍使用现有密钥库，Bridge 自己的绑定和会话不迁移。
- 真机：`molian@192.168.31.246`；候选 `agent-bridge-aun@1.0.45-sdk0531.4`，SDK 精确 `0.5.31`。没有发布 npm，没有操作其他测试主机。

## 发现并修正的问题

1. 同 Owner 子身份调用普通 `storage.fs.stat` 被服务端拒绝。名录读取改为复用现有 FS 的 `storage.get_object` / `consistency: authoritative`，验证对象引用、版本、大小、哈希及名录摘要；不借 Owner 私钥查询、不回退本地缓存。
2. 同路径替换 SDK 后，daemon 仍缓存旧版 ESM 子模块，磁盘 0.5.31 与实际客户端能力不一致。默认加载器使用 Node 内置解析钩子，为 SDK 包内部 JS 依赖图增加路径与版本命名空间。已用同路径 0.5.25→0.5.31 的多模块回归复现旧实现失败；不复制 SDK，不重启 daemon。
3. 根身份与 entries 重复会遮盖联系人名称、备注及 `allow_pa_use:false`。现以联系人条目为准，校验 PA 身份、联系人文本、权限等已知字段；正确摘要不能掩盖损坏字段。

## 真机命令与归属

通过后台正常插件更新接口热加载 `.4` 后，直接调用运行中插件，而非注入替代 SDK：

| 操作 | 实际结果 |
| --- | --- |
| `directory list --self 209530905.agentid.cn --limit 2` | 成功，Owner 为 `lihui7.agentid.cn`，共 23 项 |
| `directory show 915539436.agentid.cn --self 209530905.agentid.cn` | 成功，返回真实联系人 |
| `repair-owner sdk31-246-100932.agentid.cn --owner 209530905.agentid.cn` | `repaired`，fresh 共识为 `consensus`，`directorySync: synced` |
| 将 WorkBuddy 身份修复到不同 Owner | 明确拒绝，`OWNERSHIP_CONFLICT` |

测试 AID 在此前 SDK 注册验收中为 `single_sided`；本轮隔离命令首次实际调用 SDK `bindLocalSubaid` 后达成双边共识，随后运行中 `.4` 命令复核及重复执行均成功。没有重新注册、换密钥或变更 Agent 绑定。

还通过 SSH 本地转发运行本轮编译的 `runAunDirectoryCommand`，完整验证 `--format json` 的 CLI→HTTP→AUN→SDK 调用链。远端现有全局 CLI 未升级，因此新增的顶层快捷入口须随之后核心版本部署才可直接使用；AUN 动态命令已经在运行中插件可用。

证据：`2026-11-04-aun-directory-command-real.json`。配置中的 Owner 不是归属事实；`qw246.agentid.cn` 和 `dshfor246.agentid.cn` 查询时为未绑定，本轮没有擅自变更其 Owner。

## devproj 真实聊天与续聊

从本机真实密钥库加载 `devproj.agentid.cn`，SDK 0.5.31，通过正式 AUN 加密消息向 `.246` 发送。每个身份使用独立话题，第一次要求记住验收码，第二次要求回忆该码；8 次都收到包含正确正文的加密回包。没有把 `delivered` 当成业务成功。

| Agent / 身份 | AID | 两次回包的验收码 |
| --- | --- | --- |
| WorkBuddy | `209530905.agentid.cn` | `MAB_WORKBUDDY_1793791784542` |
| 千问办公 | `qw246.agentid.cn` | `MAB_QWENWORK_1793791795926` |
| DSH | `dshfor246.agentid.cn` | `MAB_DSH_1793791830011` |
| 已修复测试身份（WorkBuddy） | `sdk31-246-100932.agentid.cn` | `MAB_REPAIRED_AID_1793791836580` |

证据：`2026-11-04-aun-directory-peer-real.json`。复用 `2026-11-04-sdk0531-peer-real.cjs`，通过环境变量指定上述四个真实 AID 及结果路径。

## 构建与完整性

- 新增专项包含坏摘要/超限、未验签/单边归属、不同 Owner、只读权限、管理授权、显式权限保留及 SDK 热加载。关键回归均先验证旧实现失败，再验证修正通过。
- 最终专项：145 项全部通过。
- 完整 `npm test`（包含 `npm run build:packages`）：1346 项，1341 通过、5 跳过、0 失败。
- 5 个跳过项为 Linux 无法执行的 Windows 桌面进程清理、端口归属及安装/卸载向导测试。本轮未执行攻击性测试。
- `npm run publish:packages -- --only=agent-bridge-aun` 仅发布预检通过，未使用 `--publish`。
- `npm pack --dry-run` 仅包含预期配置、清单、README 和编译文件；新名录、归属及 SDK 加载器入口齐全。隔离目录实际安装、插件入口及默认 SDK 加载通过。
- 候选 tarball SHA-512 与远端上传文件一致；远端最终安装的 27 个文件 SHA-256 全部与隔离验证包一致。包/运行清单版本均为 `.4`，安装的 SDK 为 0.5.31。
- 升级前后 PID 保持：daemon `5680`，WorkBuddy `4336`，千问办公 `12856`，DSH `12440`。只热重载 AUN；没有重启 daemon 或桌面程序。
- `git diff --check` 通过。包完整性与进程证据：`2026-11-04-aun-directory-artifact.json`、`2026-11-04-aun-directory-integrity-real.json`。

## 限制

未发布 npm、未升级全局核心、未验收 daemon 升级/回滚。SDK 在 devproj 连接时仍报告一次既有 Ownership 后台任务恢复警告，本轮八次聊天均成功；没有修改 SDK 内部恢复逻辑。服务端可能对 64–128 KiB 对象有更小内联上限，此时明确返回错误，不提供缓存替代。未知字段仍原样保留，用户显式拒绝 PA 权限不会被自动打开。
