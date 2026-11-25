# Codex 话题归属隔离与主话题 Goal 验证

日期：2026-11-25（北京时间）。源码提交：`b94be5a20bc1fa3435bd58cb1e8e725923710035`，分支 `main`。

## 原因与修复

共享 Codex 服务的最近线程原先会自动投影到每个 AID 与 Peer 的话题目录，缺少该关系实际使用的证据。现在仅同步当前关系新建、绑定或实际使用过的 Codex 线程；不再导入无关全局线程。历史空投影仅隐藏，保留原始数据。菜单列表、详情、CLI 列表与历史命令、消息续聊均执行相应隔离检查。

默认主话题没有线上 `thread_id`，旧命令入口只能查到独立话题，因此 `/goal` 返回 `NOT_FOUND`。现在主话题首次发送 `/goal <目标正文>` 时，复用现有新建终端与持久绑定逻辑；后续命令及聊天复用同一终端。空主话题的查询给出创建方式；文字和附件回包不会携带内部 `main:` 标识。

生产代码仅修改本工程 AUN 插件，没有修改 Codex Tunnel、EvolCore 或 ACP-APP。

## 本地验证

- 新增回归覆盖多 AID、多 Peer、未绑定线程、历史空投影、旧实际对话、命令及消息绕过、主话题 Goal 创建与复用、重载后映射保留及主话题附件回包。
- 话题专项：102 项通过，0 失败。
- 最终完整 `TMPDIR=/tmp npm test`：2510 项，2485 通过，25 跳过，0 失败。跳过项为 Linux 环境不能执行的 Windows 测试。
- `npm run build:packages`、AUN 打包预检、`npm pack --dry-run`、隔离安装加载、入口与清单版本核对、`git diff --check` 均通过。

测试包：`agent-bridge-aun@1.0.79-test.20261125.2`，52 个包文件。

- tarball SHA256：`cf43865dd77e8027310c4fb74de676142e4f6c7761d572723bb4ef4b2be89b30`
- integrity：`sha512-vLjHO05KIRpUvjm2saElOGPpfTxlboetLV2hGrGG/RcIOon9Xkj6Ifzr67w952OSQ/qdjgFSw0N4TvVJc1VaSQ==`
- 安装文件排序后摘要 SHA256：`f8a208daea9da0af23c9523aa995603ef94e482544d228e2a26ec457ad585f50`

## .246 实际验证

先提交源码，再经标准 `/api/plugins/aun/update` 热更新测试包，由 `1.0.79-test.20261125.1` 升级到 `.2`。包内文件摘要与本地隔离安装一致；旧版回滚缓存核验通过。

- 后台 PID 保持 `7916`，AUN 与 Codex 均为 `ready`，12 个 AID 连接保持。
- AUN 配置摘要及已有 Codex 进程集合保持不变，没有重启 daemon 或关闭用户终端。
- `codex-tunnel246-1120.agentid.cn` 与 `lihui7.agentid.cn` 的存储中原有 17 条话题，其中 16 条为空投影。实际 CLI 查询只返回 1 条有归属的独立话题，空投影均未返回。
- 用户此前真实创建的 `thread-1795572070008-5988-0f19` 保留；原生线程映射仍为 `01a2106f-90f5-7b80-85c2-d00b1fb8eec8`。上一轮真实 `/goal` 已收到正文；该验收 Goal 已暂停，保留终端及历史。

远程部署证据目录：`C:\Users\molian\AppData\Local\Temp\agent-bridge-aun-scope-20261125`。

## 后续真实闭环与本机安装

随后使用 `.246` 真实测试 Peer `209530905.agentid.cn` 与测试 Provider `sdk31-246-100932.agentid.cn`，在隔离 AUN 上下文调用正式候选 Codex 插件，完成两个明文新话题、交叉续聊、加密收发、独立目录和主话题 Goal 的真实验收。主话题实际返回 `MAIN_TOPIC_OK`；17 个原生线程中仅返回本关系两个话题。没有代替 lihui7 签名或宣称 ACP-APP 人工界面已验证。

本机 `.239` 随后经标准插件接口加载 AUN `1.0.79-test.20261125.2` 和 registry 正式 Codex Tunnel `1.0.0`。两插件 ready，后台 PID 保持 `236531`；原有 Codex 进程、配置和绑定保留，安装文件摘要与候选一致，旧版回滚缓存核验通过。

本轮 AUN 未发布 npm，Codex Tunnel 的正式发布证据见[发布记录](../releases/2026-11-25-codex-tunnel-1.0.0.md)。未操作 `.225` 或 `.141`。Codex 原生终端启动更新提示由用户在发布后补充报告，正在另行核对，不包含在本轮 AUN 话题修复范围内。
