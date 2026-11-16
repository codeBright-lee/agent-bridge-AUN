# Bridge 上级管家绑定验证记录

日期：2026-11-16。设计修订 `1fb0355`，实施计划 `ad73eb0`，并发与旧部署契约 `e910bb6`，菜单入口 `795bfc6`，产品实现 `6cbca42`，最终真机脚本 `96475b6`。本轮只实现本工程，不修改 EvolCore、Android App、manager 插件或桌面插件；不发布 npm，不替换在线后台。

## 本地结果

- 最新完整 `npm test`：2065 项，2057 通过、0 失败、8 跳过，耗时 71469.966803 ms。跳过的是 Linux 不适用的既有 Windows 专项。日志 `/tmp/agent-bridge-binding-full-final2.log`。
- 完整测试包含 `npm run build:packages`；单独构建、协议 30 项、账本 27 项、菜单 47 项、页面及旧 VM 25 项均通过。多子代理完成实现，并分别经规格和质量只读审查。
- 首次全量碰到页面新补充的 4 项红灯：旧邀请清除、刷新失败保留、无绑定 ID 的撤销、操作说明。冻结修复后重新执行整个套件，得到上面的零失败结果。
- AUN 与后台分别运行发布预检，仅预检，无发布选项。`npm pack --dry-run` 清单检查通过；实际 tarball 在各自隔离目录安装、加载入口，AUN 绑定模块、页面与 `qrcode` 可用；移除 `EVOLCORE_HOME` 并显式使用独立 `AUN_HOME`。包清单、完整性见 [JSON 证据](2026-11-16-bridge-steward-binding.json)。候选保留原版本，仅供隔离验收，不是正式发布物。
- 新增 `.246` 脚本 `tests-ts/aun-bridge-binding-246.cjs` 已语法检查；只通过真实 AUN 和宿主控制接口执行普通无害任务，不包含攻击性测试。`git diff --check` 通过。

## `.246` 真实验收

按 AGENTS.md 指定密钥显式连接，`hostname=DESKTOP-HANKUMD`。在线控制端口 26107 健康；在线 AUN `1.0.70`、manager `1.0.2`、WorkBuddy `1.1.46` 为 ready。测试专用 Bridge `sdk31-246-100932.agentid.cn` 与调用端 `209530905.agentid.cn` 不在在线 AUN 绑定；签名名片和新鲜 `cached=false` 的 Owner 共识一致。WorkBuddy 与 DSH 均无草稿、生成、待确认或附件，执行前仍再次检查。

产品提交：`6cbca4265b6f88c441f863b6ab9058ed352b444e`；脚本提交：`96475b63436f4d8346521e9b6071f17f1a9d5744`。候选安装目录 `C:\Users\molian\mab-binding-20261116-d553821`，本轮全新 state 目录 `C:\Users\molian\mab-binding-run-20261116-96475b6-2`，均位于在线 state 子树之外。AUN `1.0.70`、daemon `1.0.95` 使用本轮候选；manager `1.0.2`、WorkBuddy `1.1.46`、DSH `1.0.40-test.20261114.1` 复制自在线已验证包。两个 tarball 的上传前后 SHA-512 一致，9 个候选关键文件与本地已验包 SHA-256 一致，9 个复制插件的清单与入口也与源包一致。

北京时间 21:53:08–21:54:24，隔离宿主通过 10 项检查，SSH 执行退出码 0、stderr 为空。真实 SDK 仅隔离消息 slot、筛选本轮加密消息；鉴权、网络、PluginManager 和 ControlServer 均使用实际实现。

- 未绑定与待批准的调用端请求均未进入 manager 或桌面入口；缺少 managementSession 的本机批准返回 403。
- 加密申请先返回 `pending`；用候选自己的配对接口取得管理会话，批准后返回 `bound`。真实 `/abhelp`、`/ablist --json` 显示两桌面可调用，`/bridge skill` 返回三文件材料；调用端登记状态仍为 `not_reported`。
- 四次无害随机串任务均通过加密 AUN 返回对应结果，每次 manager 与目标桌面入口计数各增加一次：

| 阶段 | 桌面 | manager 计数 | 桌面计数 | 耗时 |
| --- | --- | --- | --- | --- |
| 首次绑定后 | WorkBuddy | 2 → 3 | 0 → 1 | 20905 ms |
| 首次绑定后 | DSH | 3 → 4 | 0 → 1 | 10456 ms |
| AUN 重载后 | WorkBuddy | 5 → 6 | 1 → 2 | 11241 ms |
| daemon 进程重启后 | DSH | 1 → 2 | 0 → 1 | 4933 ms |

daemon 真实退出后沿用同一 state 启动，PID 从 `17832` 变为 `13880`，计数重新开始。撤销后加密状态回包为 `bindingState=revoked`，新请求未增加 manager 或桌面入口计数；manager 只保留原有 `devproj.agentid.cn`，未误删独立授权。

原始报告为 `/tmp/binding-result-246-96475b6.json`，隔离日志为 `/tmp/binding-isolated-246-96475b6.log`。结构化报告、包完整性与最终复核已保存到本仓库 [JSON 证据](2026-11-16-bridge-steward-binding.json)。主代理重新核对了两个 tarball、9 个候选文件和脚本摘要、四次计数变化、两个 PID 与全部结果标志；隔离日志无 error。

结束时原桌面会话已恢复。21:55:29 额外只读复核：两候选 PID 均已退出，在线端口 26107 健康，两测试 AID 未关联在线，两桌面 ready 且空闲。在线服务、计划任务、配置和身份关联均未替换。

首轮验收停在启动阶段：脚本的 `config.cdpPort=64271` 被宿主 runtime 默认 `9229` 覆盖，尚未发送桌面任务；清理时另遇 IPC EPIPE，未落结果文件。仅修正验收脚本的 fork 环境变量与 IPC 错误回调，提交 `96475b6` 后使用全新 state 重跑得到上述通过结果，产品源码和 tarball 未变化。

## 尚未验收

调用端原生持久 skill 导入、仅当前 Agent 启用、索引刷新和新会话发现没有真实接口验收；不发送 `/bridge ready` 伪造结果。页面验证使用 VM DOM，未进行真实浏览器交互。多文件保存失败或调用结果不确定时保持失败状态，由本机重试或撤销；配置锁仅覆盖单个宿主实例的保存入口，不覆盖其他进程直接修改同一目录。
