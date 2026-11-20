# AUN Bridge 发现 `.246` 隔离测试

日期：2026-11-19（北京时间）。本轮按要求只测试带 `-test` 的 AUN 插件包，不发布 npm，不替换 `.246` 在线 daemon 或在线插件。

## 候选与本地验证

- 源码提交：`bd2033bd91c645c0e46f54559d3b7f4e4021f980`
- 候选：`agent-bridge-aun@1.0.76-test.20261119.2`
- tarball SHA-256：`ad2439ecda0e92a41546619e475c00ed6d642cf662cb25310d9419a7870a4b75`
- `npm run build:packages`：通过
- `npm test`：2288 项，2264 通过、24 跳过、0 失败
- `git diff --check`：通过

包内 `package.json`、`plugin.json`、运行时 manifest 和 Bridge 解析器入口版本一致；隔离包安装及真实 `@agentunion/fastaun` 加载通过。

## `.246` 测试

主机为 `molian@192.168.31.246`，主机名 `DESKTOP-HANKUMD`。候选包安装到独立目录并使用独立插件数据目录与 SDK slot `mab-bridge-246-test-20261119-bd2033b`。测试身份是未在线绑定的 `sdk31-246-100932.agentid.cn`，并另外使用其 Owner 身份 `209530905.agentid.cn` 做权限对照。没有接管在线身份、发送普通聊天、调用桌面 Agent 或执行 WorkBuddy 任务。

候选插件两次真实激活均为 `ready`，`mab aun` 命令路由包含 `bridge`、`directory`、`agentmd`、`message`、`ability` 和 `fs`。执行只读命令：

```text
mab aun bridge resolve --host 246 --self sdk31-246-100932.agentid.cn --json
→ DIRECTORY_READ_FAILED，sdkCode=EACCES（测试子身份无 Owner Storage 读取权限）

mab aun bridge resolve --host 246 --self 209530905.agentid.cn --json
→ BRIDGE_NOT_REGISTERED（Owner 名录可读取，但 246 尚未登记有效 Bridge 路由）
```

第二次调用的实时 Owner 共识为 `lihui7.agentid.cn`，读取到 78 个联系人、2 个群组。名录中有 `bridge246.agentid.cn`，其 `owner_aid` 为 `lihui7.agentid.cn`，但 `exttype` 为空、`bridge_route.host_aliases` 为空；因此没有把它猜成 246 桥接目标。名录中另有 `bridge246-verify-1116-v2.agentid.cn`，其归属为 `bridge246.agentid.cn`，也不属于当前 Owner 路由候选。候选读取并验签了两个名片，但没有发送聊天或调用桌面。

## 线上保护与结论

测试前后 `.246` 均为 daemon `ok`、PID `11076`、线上 AUN `1.0.76-test.20261118.1` 且 `ready`，配置修订号 `dc6dbb52c31443ecd7ba2ac913878002f59f0441ae242cba7f7239a7d0f66e64` 和在线绑定未变化。候选包与清单、运行时版本均为 `1.0.76-test.20261119.2`；隔离实例已关闭，npm 发布为否。

本轮验证确认候选包能够在没有 EvolCore 的独立环境中加载并提供 `mab aun` 命令；Owner 名录读取和摘要兼容已通过。Bridge 到 WorkBuddy 的真实闭环尚未执行，下一步需由 Bridge 自己发布已验签的 `exttype: desktop-bridge` 名片资料，并由 Owner 身份执行 `mab aun bridge register bridge246.agentid.cn --alias 246 --self <Owner AID> --json`，再重新只读解析。该步骤不绑定调用方、不修改 `allowedPeers`，也不应由测试脚本代发消息。

机器可读证据见同名 JSON 文件。

## 解绑并删除旧技能后的复测

Owner 于 16:48 告知：原 Bridge 已解绑，两个桌面 AI 管家 AID 的旧技能已删除。技能删除按 Owner 的说明记录，本轮没有访问这些外部 Agent 的技能目录，也没有恢复旧绑定或登记新技能。

16:49 的 `.246` 只读核对确认，`devproj.agentid.cn` 的最新绑定为 `revoked`，撤销时间为 16:45:52.969；该 Caller 没有 `bound`、`pending` 或 `applying` 记录。当前管理身份为 `bridge246-verify-1116-v2.agentid.cn`，不是方案中作为示例的 `bridge246.agentid.cn`，实际发现不能硬编码示例 AID。线上 AUN 版本仍为 `1.0.76-test.20261118.1`，但其命令清单尚不含新的 `bridge`、`message`、`ability`，不能仅凭版本号认定线上已经部署本轮候选代码。

22:16:15–22:16:20 使用 `bd2033b` 对应的干净源码构建包，在新的独立目录重新安装并运行只读验收脚本：

- 两个隔离实例均为 `ready`，命令路由包含 `bridge`、`directory`、`agentmd`、`message`、`ability` 和 `fs`。
- `sdk31-246-100932.agentid.cn` 返回 `DIRECTORY_READ_FAILED/EACCES`，退出码为 2。
- `209530905.agentid.cn` 返回 `BRIDGE_NOT_REGISTERED`，退出码为 2；名录中的 `bridge246.agentid.cn` 尚无用途和主机别名。
- 桌面调用次数为 0；测试前后的线上绑定、配置修订号、插件入口和清单摘要一致。隔离实例已关闭，npm 未发布。

本次结果说明解绑和旧技能清理未登记新的 Bridge 路由；名录读取已经可用，但外部管家到 WorkBuddy 的闭环仍未验收。不能把旧绑定或旧技能作为本轮成功证据。后续应先确认当前实际管理 AID，再由 Bridge 自己的 Owner 管理入口登记用途和 `246` 别名，之后重新验证定向解析和一次 WorkBuddy 只读调用。
