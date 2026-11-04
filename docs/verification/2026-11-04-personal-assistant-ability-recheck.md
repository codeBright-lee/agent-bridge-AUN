# 个人助理与 WorkBuddy Ability 真机复查

日期：2026-11-04（北京时间）。工作分支：`feat/personal-assistant-extensions`。

本次已同步远端 `origin/main` 的 `c5047c2`，再快进合入本地最新 `main` 的 `8b68df8`，没有冲突。合并没有生成额外合并提交；本记录随后单独提交到个人助理分支。主 worktree 的其他工作未修改。

## 结果

| 检查项 | 实际结果 |
| --- | --- |
| `devproj → pa246 → WorkBuddy` 普通任务 | 通过，真实加密回复包含本轮唯一标记 `PA_WB_REAL_1793759249933` |
| `devproj → 209530905` 在线 `protocol/discover` | 通过，返回 `agent/status/readiness` 的实际契约 |
| `devproj → 209530905` readiness 执行 | 通过，用户用真实 Owner `lihui7` 回复本次挑战后，管理会话核对并逐次确认该操作，收到加密 `{"status":"ready"}` |
| `devproj → pa246` 请求 `ability_discover` / `ability_call` | 未通过；模型确实调用了两个工具，宿主均拒绝，没有 readiness 执行结果 |
| 最新源码的 `mab ability call` | 未实现，退出码为 2，提示“当前仅支持 add 命令” |
| `.246` 全局 `mab ability --help` | 旧全局核心将 `ability` 当作插件，提示插件未安装；运行中的测试核心只支持 `ability add` |

**整体结论：WorkBuddy 的 AUN Ability 协议闭环通过；个人助理远程 Ability 和 `mab ability call` 尚未打通。** 不能把普通任务转交、公开目录可读或 Discover 成功当作个人助理 Ability 调用成功。

## 实际环境与执行证据

- 测试主机：`molian@192.168.31.246`，`DESKTOP-HANKUMD`，原 daemon PID `13852`，控制端口 `26107`。
- 运行核心：原测试目录中的 `1.0.80`；全局 CLI：`1.0.79`。两者不是同一个安装目录。
- 个人助理：`1.0.8 ready`，`pa246.agentid.cn → personal-assistant`，模型来源 `claude-cli`。
- AUN：`1.0.44 ready`；WorkBuddy：`1.1.40 ready`，CDP，`209530905.agentid.cn → workbuddy`。
- Peer：`devproj.agentid.cn`，使用真实有效私钥、独立 SDK slot 和独立测试话题；没有注册替代身份。
- Owner：保持 `lihui7.agentid.cn`，没有改成测试 Peer。用户于本次管理会话回复加密挑战后继续执行。
- readiness：`effects=["state.read"]`、`auth_required=true`、`require_confirm=true`；参数 `{}`。
- `definition_id`：`1f3606051f876716610e65d42eee7a83b1dd315055f8d03c479d94d680f641d6`。
- 成功调用 `call_id`：`5a7c9d74-627a-450c-83bf-19766dc88695`；以配套 JSON 中实际请求字段为准。
- 成功调用 `operation_id`：`b4d33725-9d8c-4ed7-85d4-bdda842565fa`；执行目标为实际 WorkBuddy `1.1.40`。
- 校验真实回包的加密标志、Provider、`call_id`、`operation_id`、`ability_path`、`definition_id`、`ok=true`、`execution_state=completed` 和结果 schema；调用由 AUN SDK 发起，没有用尚未实现的 `mab ability call` 冒充。

本次只读核对了个人助理入口、远程调用器、AUN 入口和 WorkBuddy Ability 模块：`.246` 的这四个编译文件 SHA-256 与当前分支本地构建一致。这个核对不代表全部安装文件均与分支一致，也不代表已把最新分支部署到 `.246`。公开 L1 保留发布时的 WorkBuddy `1.1.38` 元数据；在线执行目标和待确认记录为当前 `1.1.40`，本次没有重新发布目录。

## 个人助理路径尚缺的内容

1. `.246` 的个人助理未配置 `selfAid` 和 `abilityProviders`，`remoteAbility` 没有创建；两个工具在 Provider 白名单检查处被拒绝。模型收到的是统一错误“管理操作未能完成，请检查权限和目标状态”。读取本次独立测试会话历史，已确认两个真实工具调用及对应错误。
2. 当前 `RemoteAbilityClient` 仍依赖外部 `ec`。本机 `ec@0.0.42` 的 `fs cat` 需要操作者；调用器没有传 `--as` 或显式注入操作者，直接诊断返回 `MISSING_ACTOR`。仅对诊断进程设置 `EVOLCORE_SELF_AID=devproj.agentid.cn` 后，能够读取正式 L1/L3。
3. 读取成功后，调用器仍拒绝本次 readiness：它只接受 `effects=read`、`auth_required=false`、`require_confirm=false`。WorkBuddy 使用 `state.read` 并要求逐次确认，属于当前个人助理尚未接入的授权路径。补配置不足以解决这一点，不能关闭确认字段来绕过。
4. `mab ability` 目前是本地源码脚手架，只有 `add workbuddy <path> --name <名称>`，没有 `discover` / `call` / 请求查询子命令。当前公开 WorkBuddy Ability 也只有 readiness，尚未提供聊天任务 Ability。

上述问题本次仅定位和记录，没有扩大成新功能实现，也未临时修改远端代码或配置。

## 人工测试

使用你的 Peer 向 `pa246.agentid.cn` 发送以下命令，可以验证已经通过的普通 WorkBuddy 转交：

```text
/assistant agent call workbuddy 请只回复 PA_MANUAL_OK
```

预期收到 WorkBuddy 的实际回复 `PA_MANUAL_OK`；这是个人助理管理转交入口。

检查 Ability 时，Provider 是 `209530905.agentid.cn`，能力是 `agent/status/readiness`，参数为 `{}`。在 ABWeb 的 AUN 能力管理页，先对你当前管理会话验证 Owner `lihui7`，再逐项确认新发起的调用。本次脚本的 Owner 证明绑定其管理会话，不会自动授权你的另一个浏览器会话。

如果向 `pa246.agentid.cn` 要求使用 `ability_discover` / `ability_call`，当前预期仍是权限或目标状态错误；`mab ability call` 当前也不能作为人工调用命令。后续需要接入操作者传递、Provider 配置、逐次确认与结果查询链路后，再重新验收这两种入口。

## 本地验证与操作范围

- 合并后完整 `npm test`：1227 项，1222 通过、0 失败、5 跳过；包含 `build:packages`。
- 跳过项均为 Linux 无法执行的 Windows 专项：两项桌面进程归属与清理、DSH 安装路径、旧后台隔离、卸载停止流程。
- 完成前检查 `git diff --check` 和记录 JSON 的字段一致性。
- 本轮没有发布 npm、推送远端、部署包、重启 daemon 或桌面进程，也没有改变模型来源、名单、绑定、Owner 或已发布能力。临时 SSH 隧道在收尾关闭。

配套证据：[2026-11-04-personal-assistant-ability-recheck.json](./2026-11-04-personal-assistant-ability-recheck.json)。证据中的 `requestReplied` 只表示收到了真实回包，是否完成 Ability 执行以 `executionCompleted` / `ownerConfirmedExecution.completed` 为准。
