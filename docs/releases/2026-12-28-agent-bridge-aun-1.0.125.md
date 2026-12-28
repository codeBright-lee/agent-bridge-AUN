# 后台 1.0.125 与主命令单文本安装验收

## 发布来源

- npm 包：`agent-bridge-aun`；上一正式版本 `1.0.124`，本版 `1.0.125`，通道 `latest`。
- 实际构建源码：`main` 提交 `dc53768c3c6db1a096876536621c8b6c338fe959`（明确卸载成功后需要重启的状态）；主命令与单文本实现为 `452792384fa6ad0e8587bf992ed423976a52779b`（支持主命令安装卸载与单文本交付）。
- 正式附注标签 `agent-bridge-aun@1.0.125` 指向构建提交；提交和标签已推送至 `origin`，已回读核对。
- 发布物包含 146 个文件，归档 1,523,657 字节；SHA-256：`351564115a0c794a32b02201e3bed4cc87832e5571600273fc9417d64d0dd4d3`；npm shasum：`fe59f038ed4f37da4b1035c07f42260f93a5c3f2`。
- npm 完整性：`sha512-egyWYIFBYOvTbkmquM7jJiiVgNY59fFBUDnM+kcfdNG2icdu78QgthKaJLZ2FUYDC7foyGN8KEM5CN7PztdFNg==`。
- 发布后从官方 registry 实际安装并逐字节核对全部 146 个文件，CLI 帮助可加载；另行下载公开归档，确认与候选归档逐字节相同。发布后曾短暂出现元数据与归档传播不同步，已等到公开下载安装成功。

## 交付及行为

唯一交付物为安装 Skill 的全文文本。用户复制后，DSH 或 WorkBuddy 执行：

```text
npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- aba install --preview
npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- aba install
```

卸载使用同一主 CLI 的 `aba uninstall --preview`、`aba uninstall`，默认保留数据。主 CLI 直接加载随包安装模块，不通过 Skill 的 `scripts/install.cjs`、`scripts/uninstall.cjs`。包中保留旧入口供旧调用方兼容；验收时也移除旧 Skill/独立脚本目录，确认主 CLI 帮助入口仍可加载。安装器内部继续复用现有 Windows 卸载扫描器及任务计划机制，没有将它们作为额外交付文件交给用户。

文本 3,578 字节，SHA-256：`a832048e34223f45df60036f9c253b910c1271cf0b274e9e510597b73e2a19a5`，与本次构建提交的 [安装 Skill](../../skills/agent-bridge-install/SKILL.md) 及正式包内 Skill 完全相同。生成器只生成一个指定文本文件，不覆盖现有文件。

MSI 卸载返回 `3010` 时提示需要重启 Windows，不主动重启电脑。本轮 .193 为脚本安装形态，未在其上制造真实的 3010；该分支通过 Windows 回归及旧实现失败、新实现通过的验证。

## 发布前验证

- 定向测试：97 项，93 通过、0 失败、4 跳过。
- 完整 `npm test`：4,192 项，4,141 通过、0 失败、51 跳过。跳过项主要为 Windows/WiX 条件测试，另有既有飞书驱动跳过项；没有将 Linux 跳过算作 Windows 通过。
- `npm run build:packages`、相关包发布预检、`npm pack --dry-run`、隔离实际安装、CLI 加载及 `git diff --check` 通过。
- `.246` 真机隔离运行 `1.0.124 → 1.0.125`：健康失败回滚、再次升级、重启、健康检查均通过；实际端口 `56488`，正式后台 PID 与启动任务保持不变。
- `.246` Windows 卸载专项：3 项通过、0 失败、0 跳过；实际 `npm exec` 主 CLI 的安装、卸载预览均通过。

## .193 两端真实验收

主机 `DESKTOP-56VQH0B`。完整文本通过各客户端的真实输入框提交，安装及卸载命令由 DSH / WorkBuddy 会话执行；SSH 用于读取日志、核验包与数据，以及恢复失效的 WorkBuddy 客户端，没有通过 SSH 代替客户端执行安装。

| 阶段 | 结果及证据 |
| --- | --- |
| DSH 预检和安装升级 | 两者退出 `0`；由原 `1.0.124` 升到 `1.0.125`。任务 `AgentBridge-Install-60a730d8-6da8-4679-afc1-e2a5668ca3d0` 返回 `{"code":0}`，安装结果 `completed:true`、`failures:[]`。 |
| DSH 安装核验 | 实际地址 `127.0.0.1:26107`，PID `23752`；健康 `ok`，6 个插件全部 `ready`，146 个包文件与 registry 发布物一致。原 4 项绑定及关联时间、Owner、98 个基线文件、10 个私钥文件保留。 |
| DSH 默认保留数据卸载 | 预览和实际卸载均退出 `0`；后台停止，`aba` / `mab` 任务不存在，后台、Node 和命令入口载荷移除。98 个基线文件全部存在，10 个私钥文件大小不变，Owner、绑定及绑定时间不变。 |
| WorkBuddy 会话恢复 | 前两次发送全文时客户端明确报告“WorkBuddy 协作宿主连接已失效”“发送失败，未送达”，未执行安装命令。新建任务仍失败；普通关闭未结束进程树，结束已核验的 WorkBuddy 进程树并通过既有交互启动器重开，等待其历史、模型及完全访问设置加载后，重新提交同一文本。未改 WorkBuddy 代码、配置或安全策略。 |
| WorkBuddy 预检和正式重装 | 预检退出 `0`；正式安装已移交独立任务后，发起端工具调用返回 `1`，未重复发起；继续等待同一独立安装任务，其最终退出 `0`。仅启动一次任务 `AgentBridge-Install-46033b7c-d95c-4f91-b06b-6baf6b4a6d6c`，返回 `{"code":0}`，结果 `completed:true`、`failures:[]`。安装命令实际运行于 WorkBuddy 的 Node `22.23.4`、npm `10.9.9` 环境。 |
| WorkBuddy 安装核验 | 后台 `1.0.125`，实际地址 `127.0.0.1:26107`、PID `21140`，健康 `ok`，6 个插件全部 `ready`，5 个 AID 在线；全部 146 个包文件与发布物一致，源码为构建提交。原 Owner、4 项绑定及绑定时间、98 个基线文件、10 个私钥文件均保留。`aba` 登录任务存在，本次独立安装任务已自行移除。 |

本轮恢复 WorkBuddy 时产生的一次临时启动任务，以及此前两条已结束的本轮启动尝试任务，均已核验归属后删除；未结束重装后的客户端或后台，也未清理其它任务。

发起端工具调用的 `1` 没有当作安装成功；验收依据是同一独立任务的 `result.json`、`completed:true`、实际健康与插件状态及包完整性。没有通过重跑安装覆盖该次结果。

安装流程复用了与当前绑定时间一致的历史消息测试记录；本轮不将这些记录当作新发聊天消息验收。6 个插件 ready、真实安装/卸载、公开包完整性与数据保留分别核验。

原 `.193` Owner 为 `lihui7.agentid.cn`，Bridge 为 `bridge-u6t3ro.agentid.cn`。客户端绑定为 `doubao-b1svb4.agentid.cn → doubao`、`dsh-yr733l.agentid.cn → dsh`、`workbuddy-nau61m.agentid.cn → workbuddy`，管理绑定为 Bridge → manager；另有原移动端 AID 在线。

证据日志位于 `.193` 的 `%LOCALAPPDATA%\Temp\ab-cli125-193\`：`dsh-install.log`、`dsh-uninstall.log`、`workbuddy-install.log`、`dsh-after.json`、`uninstall-after.json`、`workbuddy-after.json`。构建与取回证据位于构建机 `/tmp/ab-cli125/`。

未覆盖没有 Node/npm 的全新机器或其它主机的全部安装组合。客户端本身无法执行任务时仍需先恢复客户端；计划任务依赖及客户端安全策略边界维持现有实现。
