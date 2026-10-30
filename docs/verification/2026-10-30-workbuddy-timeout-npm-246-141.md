# WorkBuddy 超时恢复版本发布与真机验收

## 发布物

- 主分支已包含 `workbuddy-tiemout-error` 的合并提交 `6cc79e5`，以及版本提交 `d656534`。
- 发布包：`agent-bridge-workbuddy@1.1.35`。
- npm registry 完整性：`sha512-IvWz5uUIzZPE6OqgNHwdFHR+3tZ23HzfZtVVhwJXT6dgTm1y3aRS9z6z/s2Jq2LiFaegWGJEdMlBbTnOXUukNQ==`。
- registry 隔离安装后，入口清单核对为 `id=workbuddy`、`version=1.1.35`。

## 本地门槛

- `npm test`：905 项，901 通过、4 跳过、0 失败。
- `npm run build:packages`：通过。
- WorkBuddy CDP 和插件专项测试：已包含在全量测试中并通过。
- `git diff --check`：通过。
- `npm run publish:packages -- --only=agent-bridge-workbuddy`：发布预检通过。

## `.246` 真机验收

- 主机：`molian@192.168.31.246`。
- daemon 端口：`26107`；WorkBuddy 版本 `1.1.35`，状态 `ready`，传输 `cdp`。
- 使用已有 AUN Peer `pa246-peer-1793243912248.agentid.cn`，向绑定 WorkBuddy 的 `209530905.agentid.cn` 发送请求。
- 真实回包：`WB_TIMEOUT_MAIN_246_EXISTING_0P3W2GXN`。
- 回包的 `from`、目标 AID 和 `thread_id` 均与本轮请求匹配，证明 AUN → WorkBuddy → AUN 闭环成功。
- 未停止或重启 WorkBuddy 桌面进程；只通过 daemon 和 AUN 客户端完成验证。

## `.141` 自动升级与真机验收

- 主机：`m2lih@192.168.31.141`。
- 后台插件列表显示 `workbuddy 1.1.35 ready`，配置仍使用 `D:\Programs\WorkBuddy\WorkBuddy.exe`。
- 后台日志记录：下载 `agent-bridge-workbuddy@1.1.35`，重载成功，随后记录“插件已升级：workbuddy”。
- 使用已有 AUN Peer `pa141-lih.agentid.cn`，向绑定 WorkBuddy 的 `workassists.agentid.cn` 发送请求。
- 真实回包：`WB_NPM_141_1_1_35_2K9XB2`。
- 回包来自目标 WorkBuddy AID，证明 `.141` 已加载发布版并完成 AUN → WorkBuddy → AUN 通信。
- 未停止桌面端进程；升级只重载 daemon 中的插件。

## 说明

首次在 `.246` 新建空白 WorkBuddy 话题时，桌面状态校验拒绝覆盖已有页面状态，返回了明确的 `WORKBUDDY_TASK_FAILED`；随后使用已有话题完成验收。该保护行为避免清空用户草稿或误切换桌面任务。

