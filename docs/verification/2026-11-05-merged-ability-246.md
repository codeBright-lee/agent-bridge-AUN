# 合并插件 `.246` 真机验证

日期：2026-11-05。首批八个候选的源码提交：`f8ba788e6b69c35b314ab128b37c10f978a042b3`；AUN 正式包构建提交：`393db16`；ABWeb 与 CLI 后续合并源码：`a3bd32f`。

## 合并与本地检查

- `fix/abweb-log-layout` 已合并，合并提交 `fc8140b`。
- `feature/dsh-ts-bridge` 已合并，合并提交 `f8ba788`。
- 首批候选及 AUN 正式构建的干净快照完整 `npm test`：1386 项，1381 通过、5 个 Windows 专项跳过、0 失败；AUN 专项另有 261 项通过。主工作树包含另一个终端未提交的两个千问测试，1388 项的结果不作为本次正式包的源码验收。
- 后续完整合入 ABWeb 分支时增加 CLI 模型测试；`a3bd32f` 干净快照完整 `npm test`：1387 项，1382 通过、5 个 Windows 专项跳过、0 失败。后台、CLI 专项 22 项通过，三个相关包预检通过。
- 插件发布预检、实际 tarball 隔离安装、入口加载和 `git diff --check` 通过。

## `.246` 热升级结果

候选包只安装到测试缓存，再通过现有插件更新接口加载；没有停止 daemon，也没有重启桌面主进程。八个候选中七个就绪：

| 插件 | 测试版本 | 结果 |
| --- | --- | --- |
| dsh | `1.0.20-verify.20261105.1793863800325` | ready，摘要一致 |
| qwenwork | `1.0.32-verify.20261105.1793863800325` | ready，摘要一致 |
| doubao | `1.0.43-verify.20261105.1793863800325` | ready，摘要一致 |
| zcode | `1.0.14-verify.20261105.1793863800325` | ready，摘要一致 |
| dsh-chrome | `1.0.3-verify.20261105.1793863800325` | ready，摘要一致 |
| agent-bridge-pa | `1.0.10-verify.20261105.1793863800325` | ready，摘要一致 |
| abweb | `1.0.19-verify.20261105.1793863800325` | ready，摘要一致 |
| chatgpt | `1.0.15-verify.20261105.1793863800325` | 已安装但 failed |
| aun | `1.0.46` | ready，已连接 7 个 AID |

ChatGPT 的失败原因为 `.246` 没有 `ChatGPT.exe/Codex.exe`，并且 `127.0.0.1:9230` 无 CDP 服务；没有用其它 Agent 冒充通过。daemon 健康检查为 `ok`，WorkBuddy、豆包、千问、DSH、ZCode 的桌面进程仍在运行。

DSH 本轮使用与部署包一致的真实插件重新验证：新建独立会话取得第一轮回复，切回原会话并折叠新会话所在工作区，再以同一会话 ID 续聊取得第二轮回复；两条消息各提交一次，无重复。测试结束已恢复原会话与展开状态，未重启进程。见 [DSH 真机证据](2026-11-05-dsh-merged-recovery-246.json) 与 [截图](2026-11-05-dsh-merged-recovery-246.png)。

## AUN 往返

使用真实 `devproj.agentid.cn`、SDK `0.5.31`，依次对以下 `.246` AID 发送两轮独立加密消息并收到预期标记：

- `doubao246.agentid.cn`：`MAB_DOUBAO_246_1793864715020`
- `qw246.agentid.cn`：`MAB_QWENWORK_246_1793864732350`
- `dshfor246.agentid.cn`：`MAB_DSH_246_1793864780454`
- `zcode246.agentid.cn`：`MAB_ZCODE_246_1793864788038`

四项发送状态均为 `delivered`，连续追问均返回同一标记，完整证据见 [peer JSON](2026-11-05-merged-ability-peer-246.json)。

随后将 AUN 插件以 `1.0.46` 热升级到 `.246`，未重启 daemon 或桌面进程。升级后 AUN 状态为 `ready`，原七个绑定 AID 均在线；豆包、千问办公、DSH、ZCode 又各完成两轮真实加密 Peer 对话，详见 [升级后 peer JSON](2026-11-05-merged-ability-peer-after-aun-246.json)。本地 tarball SHA-512 为 `ibizr+eer84Pb3TPsIJ3xhxmlAOqmiz3evBw4uDtFEPOfhkmjFmhryNASgigtCjFqQjlgU3dsR3Na38M6GQ57A==`，远端离线安装、运行时入口加载和 PluginManager 热升级均通过。

## Ability 状态

四个目标 AID 的 readiness 定义均由已安装候选加载。`lihui7.agentid.cn` 在真实 AUN 客户端回复四个挑战后，完成 FS L1/L3 发布、在线 Discover、逐次确认和真实 readiness 调用；四项均返回 `{"status":"ready"}`。完整调用证据见 [Ability Peer JSON](2026-11-05-merged-ability-peer-call-246.json)，可复跑流程见 [真机脚本](2026-11-05-merged-ability-peer-call-246.cjs)。

远端准备、升级结果、候选版本和摘要分别见：

- [升级结果](2026-11-05-merged-ability-upgrade-246.json)
- [候选清单](2026-11-05-merged-ability-candidates.json)
- [准备检查](2026-11-05-merged-ability-prepared-246.json)
- [Owner 授权后的 Ability 调用证据](2026-11-05-merged-ability-peer-call-246.json) 与 [真机脚本](2026-11-05-merged-ability-peer-call-246.cjs)

## AUN 正式发布

`agent-bridge-aun@1.0.46` 已正式发布到 npm，`latest` 和完整性摘要均已复核；registry 包重新隔离安装加载通过，正式附注标签已推送。见 [发布记录](../releases/2026-11-05-aun-1.0.46.md)。其它包本轮仍是指定测试主机上的独立候选，未发布到 npm。

## ABWeb 和 CLI 模型配置后续提交

ABWeb 分支后来增加了 CLI 默认模型输入及模型参数传递，随后再次合并到 `main`，源码提交为 `a3bd32f`。正式包构建源码提交 `0b42114` 的完整 `npm test` 为 1387 项，1382 通过、5 项 Windows 专项跳过、0 失败；ABWeb/CLI 专项 22 项通过，相关包预检通过。之后的当前 `main` 另有 EvolCore v20 适配提交 `2ec7cae`，该 HEAD 的干净快照全量测试也通过（1387 项，1382 通过、5 项 Windows 专项跳过、0 失败）。

为 `.246` 生成的唯一候选版本和摘要见 [候选清单](2026-11-05-cli-model-candidates.json)。ABWeb `1.0.20-verify.20261105.1793868921135` 和 Claude CLI `1.0.4-verify.20261105.1793868921135` 已热更新并通过摘要校验；`/abweb/` 的 HTML 和脚本响应均带 `no-store`，文件摘要与 ABWeb 安装包一致，模型输入框已在实际响应中确认。见 [资源摘要](2026-11-05-cli-model-assets-246.json)。

Claude CLI 一开始使用原配置里的 `deepseek-flash 4.1` 返回 `claude-code:unrecognized_model`。该模型不被测试主机当前 Claude CLI 识别。已按升级前备份恢复 Claude 插件 `1.0.3` 和原配置，然后对候选包独立副本测试真实 Claude CLI：沿用 CLI 用户默认模型 `sonnet` 的普通对话连续两轮成功；显式指定 `sonnet` 的个人助理结构化模型调用也成功。原用户配置核对未变，插件保持 `ready`。详见 [隔离真机结果](2026-11-05-cli-model-isolated-246.json) 和 [配置恢复记录](2026-11-05-cli-model-restored-config-246.json)。

Codex CLI `1.0.4-verify.20261105.1793868921135` 已完成 Windows 隔离安装和入口加载，但 `.246` 没有 Codex CLI 可执行文件，也没有其工作目录配置，故未替换现有失败实例，真实对话尚未验收。ABWeb 和个人助理后续正式发布结果见 [发布验证记录](2026-11-05-ability-release-246.md)；桌面插件候选未发布。
