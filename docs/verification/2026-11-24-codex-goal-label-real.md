# Codex Goal 话题标记真机验收

日期：2026-11-24（北京时间）
源码提交：`6e6eba62e4a28519e7ae4580d3234d4ebbdf1d4c`

## 改动

AUN 话题目录在同步 Codex 原生会话时保存 Goal 状态，并将状态放在标题最前面：`【Goal进行中】`、`【Goal已暂停】`、`【Goal已完成】` 等。人工标题和工作目录仍单独保存，Goal 状态变化只更新目录名称版本，不改变 AUN 的 `active/closed/archived` 状态。新建话题和已有原生投影都覆盖。

ACP-APP 与 EvolCore 只做只读参考，没有修改。ACP-APP 当前会读取 Menu 返回的 `label` 和 `nameUpdatedAt`；因此通过刷新话题目录即可看到前缀。截图中原有的“进行中”是 AUN 话题业务状态，不是 Goal 状态。

## 本地验证

- 完整 `npm test`：2504 项，2479 通过、0 失败、25 项 Windows 专用测试跳过。
- AUN 话题专项：93 项通过、0 失败。
- AUN、Codex 发布预检和隔离安装加载通过；AUN 候选包 52 个文件，Codex 候选包 17 个文件。
- `git diff --check` 通过。

## .246 真机

- 主机：`molian@192.168.31.246`（`DESKTOP-HANKUMD`）。
- 真实 AUN Owner、真实 Codex app-server，隔离话题；不是模拟 handler。
- 9 项 Goal 操作全部通过；4 次话题目录核对通过：
  - `【Goal进行中】...`
  - `【Goal已暂停】...`
  - `【Goal已完成】...`
  - 清除 Goal 后不再有 Goal 前缀。
- 每次目录回包同时保留 `workingDirectory`，消息返回原 AUN 话题。
- 实际加载版本：
  - `agent-bridge-codex-tunnel@1.0.0-test.20261124.9`，17/17 文件一致，`ready`。
  - `agent-bridge-aun@1.0.79-test.20261124.4`，52/52 文件一致，`ready`。
- 配置摘要未改变；旧版本已保留在标准下载缓存，未重启用户 Codex 终端。

## .239

- `mab.service`：`active`，主 PID `236531` 未改变。
- `agent-bridge-codex-tunnel@1.0.0-test.20261124.9`：`ready`。
- `agent-bridge-aun@1.0.79-test.20261124.4`：`ready`。
- `/api/health`：`ok`。

## 未覆盖

本轮没有人工操作 Android/Windows ACP-APP 界面，也没有发布 npm；正式发布仍需按发布门槛重新核对版本、registry 和人工 UI 验收。
