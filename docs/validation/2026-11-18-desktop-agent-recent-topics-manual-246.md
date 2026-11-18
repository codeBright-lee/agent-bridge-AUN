# 桌面最近话题：.246 人工测试候选部署

日期：2026-11-18（北京时间）。本次按用户要求在 `main` 准备并部署 AUN 测试候选，供 APP 人工验收；不是 npm 正式发布，也不代表 WorkBuddy 完整续聊验收已经通过。

## 部署结果

- 主机：`molian@192.168.31.246`，`DESKTOP-HANKUMD`。
- 构建源码：`c04079ce02fe385c0a63a988f1d115e3db028623`，包含已合并的桌面最近话题功能。
- AUN：`1.0.75` → `1.0.76-test.20261118.1`，状态 `ready`，连接正常，9 条身份绑定保留，绑定账本 `ready`。
- WorkBuddy `1.1.47`、豆包 `1.0.53` 的版本保持不变，插件和健康接口均为 `ready`。
- AUN 配置文件 SHA256 与升级前一致；daemon PID 保持不变，健康接口为 `ok`，插件数 15。
- 只更新 AUN 包，没有升级 daemon 或桌面插件，没有修改 ACP-APP、EvolCore，没有发布 npm 或创建正式发布标签。

机器可读证据：[部署和线上菜单检查](desktop-agent-recent-topics/2026-11-18-manual-246.json)。最终状态采集于北京时间 16:51:36。

## 构建与本地验证

主工作区有其他任务的未提交变更。本次从已提交源码生成隔离快照，只叠加本次 5 份版本和运行时清单的修改。main 随后新增的两个安装器文件变更也纳入源码快照；逐个 Git blob 核对快照与构建提交完全一致，未把其他任务的未提交代码装入包。

| 检查 | 实际结果 |
| --- | --- |
| 完整 `npm test`，含 `npm run build:packages` | 2137 项，2126 通过、0 失败、11 跳过；提交一致快照重跑结果相同 |
| `node --test dist/tests-ts/aun-native-*.test.js` | 28 通过、0 失败、0 跳过 |
| `node scripts/publish-packages.mjs --only=agent-bridge-aun` | 通过，仅预检，未使用 `--publish` |
| AUN `npm pack --dry-run --json` 和实际打包 | 44 个预期发布文件，158398 字节 |
| tarball 隔离安装、入口实例化、运行时版本、schema 编译 | 通过，44 个包文件均与构建目录逐文件一致 |
| `.246` 隔离缓存安装 | 包与依赖共 1670 个文件，全部内容摘要与本地隔离安装一致 |
| 最终线上目录核对 | 包与依赖内容摘要仍一致 |
| `git diff --check` | 通过 |

11 个跳过项均为 Linux 不能运行的 Windows 桌面进程、迁移回滚、向导、卸载或自动安装用例。本轮没有发送桌面任务，没有进行攻击性测试。

```text
候选包：agent-bridge-aun-1.0.76-test.20261118.1.tgz
tarball SHA256：228c9e54ec5ff5ea5578ee58e2f9405c221efc897ae4a9d1da589d151dea2bf1
npm integrity：sha512-Nd3wrt9movmuI3jzShPTktpVvRzkaqazzqw/xU8eu8MXB1ErQtMFe1bxEpZpgxBDC8jyScrdryVK0oycYKRLSg==
包及依赖文件清单 SHA256：d8a5a4cd591e63813f126ccff06e7ccfc8f80ff719084337181731925371c239
```

## 在线检查及未完成项

通过标准下载缓存和 `POST /api/plugins/aun/update` 更新，不直接覆盖运行中文件。更新前备份整个旧 AUN npm 安装前缀和配置；更新后重新读取版本、健康、内容摘要、配置和 daemon PID。

生产宿主上的真实 AUN 加密只读检查：

- 豆包 `doubao-0976f9f132da.agentid.cn`：用本机已持有的真实 Owner 身份核验共识后，请求 token 和 `topic` 目录，返回 50 个带原生会话 ID 的话题；两条详情与目录的 `agentSessionId` 一致。没有保存私人标题或历史正文。
- WorkBuddy `workbuddy246.agentid.cn`：已验证签名名片，但其真实 Owner 的私钥不在本机。没有借用其他 Owner、导入私钥或发送冒名请求；线上菜单交由用户在 APP 的已绑定 Owner 账号下人工验收。
- 没有发送 `agent/task/switch` 或 `agent/task/run`，未将只读目录检查记为点击续聊通过。此前隔离 WorkBuddy 甲乙甲验证的第三次切换被忙状态检查拒绝，限制仍在，详见[原始验收记录](2026-11-18-desktop-agent-recent-topics.md)。

初次更新后检查在“其他插件版本不变”断言处停止。只读诊断发现：原先启动失败的内置 ChatGPT `1.0.18` 记录，在更新流程的插件重新发现中变成了既有托管副本 `1.0.17`，状态为 `discovered`。发现日志记录了此次候选选择；两个副本的文件时间均早于本轮部署。没有重新安装、修改或启动 ChatGPT，不把这项记录变化表述为“所有其他插件状态不变”。查清原因后，独立只读断言确认其余插件记录不变，以及 AUN 产物、回滚缓存、配置、进程和桌面健康符合本次测试要求；没有再次调用更新接口。

## APP 人工测试步骤

1. 使用 WorkBuddy 当前已绑定的 Owner 账号进入 `workbuddy246.agentid.cn` 的聊天。
2. 打开聊天中的“话题”列表并刷新，检查是否出现 WorkBuddy 桌面当前可见的最近会话。
3. 选中一个已有话题发送一句可识别的短消息，观察桌面 WorkBuddy 是否进入对应原生会话，APP 回复是否留在同一个话题。
4. 切换另一个已有话题，再切回第一个；若出现忙状态拒绝，先等待桌面空闲，不自动重发任务或确认桌面操作。

APP 首页“最近”由客户端本地消息索引生成，不等于本次提供的桌面话题目录；不能承诺部署后首页自动补齐所有桌面历史。WorkBuddy 原生目录目前只保证返回桌面当前可见、已渲染的任务，不保证全部历史。APP 和 Windows EvolAi 的 UI 点击结果仍待人工反馈。

## 回滚准备

旧包完整备份、候选包及本轮检查结果保留在测试机：

```text
C:\Users\molian\AppData\Local\Temp\aun-manual-20261118-1
```

另已将旧版包及依赖完整复制到持久标准回滚缓存，并核对 1669 个文件的内容摘要与升级前一致：

```text
C:\Users\molian\AppData\Roaming\agent-bridge\state\downloads\agent-bridge-aun\1.0.75
```

必要时在 `.246` 通过标准管理接口回滚插件；下面命令已记录，**本轮没有执行回滚**：

```powershell
Invoke-RestMethod -Method Post `
  -Uri 'http://127.0.0.1:26107/api/plugins/aun/update' `
  -ContentType 'application/json' `
  -Body '{"packageName":"agent-bridge-aun","version":"1.0.75"}'
```

回滚后须复查实际 AUN 版本、健康、连接和绑定。不要直接恢复整个数据目录覆盖人工测试期间的新消息或话题；本轮只验证回滚包完整性，没有实际来回切换线上版本。正式 npm 发布仍需 WorkBuddy 完整续聊及 APP/Windows UI 验收通过。
