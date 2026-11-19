# AUN Bridge 发现 `.246` 隔离测试

日期：2026-11-19（北京时间）。本轮按要求只测试带 `-test` 的 AUN 插件包，不发布 npm，不替换 `.246` 在线 daemon 或在线插件。

## 候选与本地验证

- 源码提交：`f39f5797e6bee39d7c84f5355930aa274fd3a85b`
- 候选：`agent-bridge-aun@1.0.76-test.20261118.1`
- tarball SHA-256：`ccac014c7e9db7bcab93d50014c2835868cc870a7cfb671d2806f87c779b9c73`
- `npm run build:packages`：通过
- `npm test`：2261 项，2242 通过、19 跳过、0 失败
- `git diff --check`：通过

包内 `package.json`、`plugin.json`、运行时 manifest 和 Bridge 解析器入口版本一致；隔离包安装及真实 `@agentunion/fastaun` 加载通过。

## `.246` 测试

主机为 `molian@192.168.31.246`，主机名 `DESKTOP-HANKUMD`。候选包安装到独立目录并使用独立插件数据目录与 SDK slot `mab-bridge-246-test-20261119`。测试身份是未在线绑定的 `sdk31-246-100932.agentid.cn`，并另外使用其 Owner 身份 `209530905.agentid.cn` 做权限对照。没有接管在线身份、发送普通聊天、调用桌面 Agent 或执行 WorkBuddy 任务。

候选插件两次真实激活均为 `ready`，`mab aun` 命令路由包含 `bridge`、`directory`、`agentmd`、`message`、`ability` 和 `fs`。执行只读命令：

```text
mab aun bridge resolve --host 246 --self sdk31-246-100932.agentid.cn --json
→ DIRECTORY_READ_FAILED，sdkCode=EACCES（测试子身份无 Owner Storage 读取权限）

mab aun bridge resolve --host 246 --self 209530905.agentid.cn --json
→ DIRECTORY_INVALID（Owner 名录摘要校验失败，未覆盖远端数据）
```

第二次调用的实时 Owner 共识为 `lihui7.agentid.cn`。使用正确 Owner Storage 读取到 74 个联系人、2 个群组，远端字节前后 SHA-256 均为 `5c43af6570cf57da7b58d9d2631b972fb34f06bf2a928299507d08f58b287a10`；但声明摘要为 `a77ed99a8e53a01673ffad5e5707662a1e22e421cebd7e153340e33008d71184`，按当前协议重算为 `2655e9a1ffa48d2ebb2e01533cd7ba603e62116beab80921accde42da0104417`。候选按严格摘要校验停止，未猜测 `bridge246.agentid.cn`，未群发探测，也未继续调用桌面 Agent。

## 线上保护与结论

测试前后 `.246` 均为 daemon `ok`、PID `11076`、AUN `1.0.76-test.20261118.1` 且 `ready`，配置修订号 `dc6dbb52c31443ecd7ba2ac913878002f59f0441ae242cba7f7239a7d0f66e64` 和在线绑定未变化。隔离目录已删除，npm 发布为否。

本轮验证确认候选包能够在没有 EvolCore 的独立环境中加载并提供 `mab aun` 命令；Bridge 到 WorkBuddy 的真实闭环仍被 Owner 名录权限/摘要问题阻断。需先修复或重新生成 Owner Storage 的 `contacts.json` 摘要，再重新执行定向解析和 WorkBuddy 只读调用。

机器可读证据见同名 JSON 文件。

## 解绑并删除旧技能后的复测

Owner 于 16:48 告知：原 Bridge 已解绑，两个桌面 AI 管家 AID 的旧技能已删除。技能删除按 Owner 的说明记录，本轮没有访问这些外部 Agent 的技能目录，也没有恢复旧绑定或登记新技能。

16:49 的 `.246` 只读核对确认，`devproj.agentid.cn` 的最新绑定为 `revoked`，撤销时间为 16:45:52.969；该 Caller 没有 `bound`、`pending` 或 `applying` 记录。当前管理身份为 `bridge246-verify-1116-v2.agentid.cn`，不是方案中作为示例的 `bridge246.agentid.cn`，实际发现不能硬编码示例 AID。线上 AUN 版本仍为 `1.0.76-test.20261118.1`，但其命令清单尚不含新的 `bridge`、`message`、`ability`，不能仅凭版本号认定线上已经部署本轮候选代码。

16:51:29–16:51:33 使用与前次 SHA-256 完全相同的候选 tarball，在新的独立目录重新安装并运行原只读验收脚本：

- 两个隔离实例均为 `ready`，命令路由包含新增的 `bridge`、`message`、`ability`。
- `sdk31-246-100932.agentid.cn` 仍返回 `DIRECTORY_READ_FAILED/EACCES`，退出码为 2。
- `209530905.agentid.cn` 仍返回 `DIRECTORY_INVALID`，提示 Owner 名录摘要校验失败，退出码为 2。
- 桌面调用次数为 0；测试前后的在线绑定、配置修订号、插件入口和清单摘要一致。隔离实例已关闭，16:52 再次核对 `devproj` 的有效绑定数为 0，并删除本轮远端隔离目录。

本次结果说明解绑和旧技能清理未消除名录读取与摘要校验阻断。尚未取得新的 Bridge 路由或外部管家到 WorkBuddy 的闭环，不能把旧绑定或旧技能作为本轮成功证据。后续需核对名录生成方和读取方的摘要契约及真实 Storage 权限，校验通过后再登记当前实际 Bridge 的路由并重新验收。
