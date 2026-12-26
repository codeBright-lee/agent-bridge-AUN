# agent-bridge-auncore@1.0.108 发布记录

`agent-bridge-auncore@1.0.108` 已发布到 npm，`latest` 已核对为 `1.0.108`。`.246` 最终运行 `1.0.108 / ready`，后台健康为 `ok`。

## 源码和产物

- 上一版本：`1.0.107`；新版本：`1.0.108`。
- 实际构建源码：`main / cdabfb7aead8849cba9a63223f3b2ea803ab65e3`（准备 AUN 1.0.108 发布）。从该提交导出干净源码构建，未带入工作区其他未提交修改。
- 正式标签：`agent-bridge-auncore@1.0.108`，应指向上述实际构建提交。
- SHA256：`ea3f8ab9f98383a14e86d89928d4b25727503e8963026faffd49a8b24c3d003d`。
- npm 完整性：`sha512-slCf01k2DE/WsIkq/Z/GAtXnsUKfpqcAgn4ICeqNXNEWTNwge0E3W6arVYN9ozOI2XtR3igP1cwxEv1fINKmDQ==`。
- npm shasum：`ad0e7773ac77f014f8b3de76dff5829e82d0d1fa`；包内 62 个文件；FastAUN 固定为 `0.5.47`。
- 冻结包：`/tmp/ab-aun108-artifacts-u4_hob42/agent-bridge-auncore-1.0.108.tgz`。

## 发布前验证

- AUN 群专项：61/61 通过。
- 完整 `npm test`：4180 项，4129 通过、0 失败、51 跳过。首次直接运行因未设置会话 `TMPDIR` 触发环境断言；设置独立会话临时目录后完整重跑通过，未修改测试或降低断言。
- 干净提交执行 `npm run build:packages`、AUN 发布预检、`npm pack --dry-run`；包内入口、清单、版本、schema、依赖及隔离安装加载均通过。
- `.246 / DESKTOP-HANKUMD` 使用冻结包和真实 FastAUN 完成 14/14 闭环：新群提及模式、单人 @、全体 @、无提及、普通群、话题／无话题及私聊 @ 均通过；冻结包 SHA256 已核对。

## npm registry 复核

- `1.0.108` 及 `latest` 已可见。
- 官方 tarball 与冻结包逐字节一致，SHA256、shasum 和 integrity 一致。
- registry 包在新隔离目录安装、实例化插件入口并校验 62 个文件通过。

## .246 线上复核

- 线上路径：`C:/Users/molian/.agent-bridge/state/npm/agent-bridge-auncore/node_modules/agent-bridge-auncore`。
- 最终版本：`1.0.108`；状态 `ready`；后台健康 `ok`。
- 实际运行目录 62 个文件与 registry 包一致，安装锁中的版本、下载地址和 integrity 一致。
- 配置摘要：`d98d370e37c096efd1cd72b851c542782c915ad30e30bc2ff63eb181b42b82bf`。
- 绑定摘要：`8bd5b2468173bbcb277e7a2dccf6d0d3bcfd4d3eead61b8ec86ce30114a10ccd`。
- 配置、绑定和其他插件版本／状态均保持不变；最终 AUN 错误数为 0。

机器可读证据见 [2026-12-26-agent-bridge-auncore-1.0.108.json](2026-12-26-agent-bridge-auncore-1.0.108.json)。

本轮只发布 npm，未升级 `.193`，其当前 AUN 仍为 `1.0.107`。固定 `ChannelIngress` 仅替代模型生成；未覆盖 APP 建群界面、真实桌面模型生成和群附件。该版本是 `1.0.107` 代码的补丁版本发布，未新增运行时功能。
