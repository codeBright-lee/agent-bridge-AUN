# Bridge 上级管家绑定验证记录

日期：2026-11-16。设计修订 `1fb0355`，实施计划 `ad73eb0`，并发与旧部署契约 `e910bb6`，菜单入口 `795bfc6`。本轮只实现本工程，不修改 EvolCore、Android App、manager 插件或桌面插件；不发布 npm，不替换在线后台。

## 本地结果

- 最新完整 `npm test`：2065 项，2057 通过、0 失败、8 跳过，耗时 71469.966803 ms。跳过的是 Linux 不适用的既有 Windows 专项。日志 `/tmp/agent-bridge-binding-full-final2.log`。
- 完整测试包含 `npm run build:packages`；单独构建、协议 30 项、账本 27 项、菜单 47 项、页面及旧 VM 25 项均通过。多子代理完成实现，并分别经规格和质量只读审查。
- 首次全量碰到页面新补充的 4 项红灯：旧邀请清除、刷新失败保留、无绑定 ID 的撤销、操作说明。冻结修复后重新执行整个套件，得到上面的零失败结果。
- AUN 与后台分别运行发布预检，仅预检，无发布选项。`npm pack --dry-run` 清单检查通过；实际 tarball 在各自隔离目录安装、加载入口，AUN 绑定模块、页面与 `qrcode` 可用；移除 `EVOLCORE_HOME` 并显式使用独立 `AUN_HOME`。包清单、完整性见 [JSON 证据](2026-11-16-bridge-steward-binding.json)。候选保留原版本，仅供隔离验收，不是正式发布物。
- 新增 `.246` 脚本 `tests-ts/aun-bridge-binding-246.cjs` 已语法检查；只通过真实 AUN 和宿主控制接口执行普通无害任务，不包含攻击性测试。`git diff --check` 通过。

## `.246` 预检

按 AGENTS.md 指定密钥显式连接，`hostname=DESKTOP-HANKUMD`。在线控制端口 26107 健康；在线 AUN `1.0.70`、manager `1.0.2`、WorkBuddy `1.1.46` 为 ready。测试专用 Bridge `sdk31-246-100932.agentid.cn` 与调用端 `209530905.agentid.cn` 不在在线 AUN 绑定；签名名片和新鲜 `cached=false` 的 Owner 共识一致。WorkBuddy 与 DSH 均无草稿、生成、待确认或附件，执行前仍再次检查。

当前未部署。实施代码提交后，在全新候选目录和 state 启动独立宿主进程，使用候选自己的配对接口产生 managementSession；验证未授权、待确认、批准、两桌面、AUN 重载、进程重启及撤销。原在线身份关联和配置不变，结束后恢复原桌面会话并检查在线健康。

## 尚未验收

调用端原生持久 skill 导入、仅当前 Agent 启用、索引刷新和新会话发现没有真实接口验收；不发送 `/bridge ready` 伪造结果。页面验证使用 VM DOM，未进行真实浏览器交互。多文件保存失败或调用结果不确定时保持失败状态，由本机重试或撤销；配置锁仅覆盖单个宿主实例的保存入口，不覆盖其他进程直接修改同一目录。
