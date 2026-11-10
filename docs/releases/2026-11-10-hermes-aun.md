# Hermes 与 AUN 插件正式发布

## 范围与源码

| npm 包 | 上一正式版本 | 新版本 | 本轮变更 |
| --- | --- | --- | --- |
| `agent-bridge-hermes` | 无（首次发布） | `1.0.2` | 新增 Hermes Desktop 原生网关连接、会话、文件与图片输入及 UTF-8 中文通信 |
| `agent-bridge-aun` | `1.0.49` | `1.0.50` | 创建身份等待 Owner 确认时显示普通提醒；区分本地私钥身份与缓存公钥 |

实际构建源码为 `main` 提交 `65b53c0c9318a4f1615e055e6ec204102b40fa8d`。已合入 `fix/hermes-attachments`（包含 `feat/hermes-desktop`）和 `fix/aun-owner-pending-20261110`，并同步发布脚本的 Hermes 包登记及其回归测试。先将源码合入主线、提交，再构建和部署候选，真机通过后从该提交打出的同一 tarball 发布。未发布 daemon 或其它插件。

主目录原有未提交草稿保留在 `wip/main-local-before-hermes-aun-release`，没有混入发布物；本轮 `main` 位于 `.worktrees/hermes-release`。

## 发布前版本核对与差异

- npm 查询基线：Hermes 尚未有正式版本，AUN 为 `1.0.49`。
- 主线基线：Hermes 尚未加入，AUN 为 `1.0.49`。
- `.246` 基线：Hermes `1.0.1`，AUN `1.0.50-test.20261110.1`；`.225` 为 AUN `1.0.49`，`.141` 为 AUN `1.0.46`，两台未安装 Hermes。新版本均高于对应已核对的基线。
- AUN 已对照最近正式标签 `agent-bridge-aun@1.0.49` 及 registry 实际 tarball：包内变化仅为 README、包及插件清单、AUN 入口与管理页面脚本。Hermes 无上一正式发布标签或正式 tarball。
- AUN 独立锁文件与包、插件清单、运行时版本同步；Hermes 无独立锁文件，根锁文件未引用此独立包，故没有无关锁文件更新。

## 本地验证

- 新增发布预检回归先复现 `未知发布包：agent-bridge-hermes`，修复登记后通过；已有 Hermes 附件/中文和 AUN 等待确认回归均参与本轮验证。
- 合并结果及实际 `main` 各运行一次完整 `npm test`，主线最终 1546 项：1539 通过、7 跳过、0 失败。跳过项为 Linux 不能执行的既有 Windows 专项。
- Hermes、AUN、内置包及发布脚本专项共 330 项通过、0 失败。
- `npm run build:packages`、两个包各自的发布预检及 `git diff --check` 通过。
- `npm pack --dry-run`：Hermes 11 个文件，AUN 29 个文件，均为预期内容；候选包在隔离目录实际安装，入口、配置 schema、清单、运行时及附件能力加载验证通过。

## .246 真机验收

由主线构建的候选经标准缓存及插件升级 API 安装，Hermes `1.0.2`、AUN `1.0.50` 均为 ready。AUN 原有 7 个连接及 7 条 Agent 绑定保持不变，daemon PID 仍为 `10028`。逐文件 SHA-256 核对全部发布文件与本地 tarball 一致，远端 tarball SHA-512 同时一致。

真实链路 `devproj.agentid.cn → hms246.agentid.cn → Hermes Desktop → DeepSeek → AUN`：

1. 中文文件完整读出 `HERMES_FILE_1794283750810` 及“春风送暖，文件可读”。
2. 图片正确识别左红右蓝及 `HERMES IMAGE 2846`。
3. 中文及 emoji 原样返回“中文编码验收通过📎”。
4. 同一话题续聊能重复上一条中文请求，验证会话恢复及上下文。
5. 四次回复均来自 Hermes AID 且加密。证据见 `docs/verification/2026-11-10-hermes-aun-main-live.json` 和 `2026-11-10-hermes-aun-main-files.json`。

AUN 线上实际返回的 HTML 与 JS 取回后执行四项界面回归，等待确认显示普通提醒。等待数据由测试模拟，未将其计为真实注册闭环；真实 SDK 只读核验 Hermes 的 Owner 已达 consensus。本次未新建 AID、重发邀请或改动 Storage 权限。

## 边界

Hermes 支持文件和图片输入、文字回答，暂未实现模型生成附件回传。历史正文已经损坏为问号的内容不能靠解码恢复；保留历史，中文标题与后续消息已修复。不执行攻击性测试。此次仅升级插件，无 daemon 升级、重启或回滚演练。

## npm 发布结果与完整性

两个包发布成功，registry 精确版本及 `latest` 已复核。使用新缓存从 registry 在隔离目录安装，入口、配置 schema、包清单与运行时版本加载验证通过；下载的 registry tarball 与 `.246` 验收候选逐字节一致，因此远端已验证文件也对应正式发布物。

| 包及版本 | registry `dist.integrity` | tarball SHA-256 |
| --- | --- | --- |
| `agent-bridge-hermes@1.0.2` | `sha512-4PEpbYAqQJkcIO742JK+8jFhmF+TCzvYMHbP0pRXngZPS0aTvG8VUM/4VCp89tShB2pLAatV8Km+2pLKmiU47Q==` | `3cfbe71d76498307cb14024272161445a6047ce09dedc6beacaefa228431a8c3` |
| `agent-bridge-aun@1.0.50` | `sha512-xrnppdLbPelCrdPBwKjWcJF0As7J1b2j+v85NqdKvAgd9+72D6Q+Op2LlTyTerV6ixJHgnJswocnqG3TV1stvA==` | `d36f05768ba70122df93f894653795b86de34109f4933e97ec3a60b8efc01e7c` |

正式附注标签 `agent-bridge-hermes@1.0.2`、`agent-bridge-aun@1.0.50` 指向实际构建的主线提交 `65b53c0c9318a4f1615e055e6ec204102b40fa8d`，与主线提交一并推送到 `origin`。
