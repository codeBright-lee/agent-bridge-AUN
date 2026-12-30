---
name: agent-bridge-install
description: 由具备终端执行权限的 Windows 桌面 Agent 安装、更新、核验或保留数据卸载 Agent Bridge。
---

# Agent Bridge 安装

把本文作为安装任务交给桌面 Agent 时，执行安装与核验；按用户要求执行更新或卸载。使用当前登录的 Windows 用户，先检查 Windows x64、Node.js 22.16 或更高版本及 npm。通过下列命令直接运行 `aba`，保留已有 AID、Owner、配置、会话、关联和进度。

## 安装

先执行第一条预检，通过后才执行第二条。默认允许重启需要建立调试连接的客户端，请先保存工作。需要禁止重启时，在正式命令末尾加 `--no-desktop-restart`。

```text
npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- aba install --preview
npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- aba install
```

如客户端重启导致终端断开，继续查看原任务的日志和 `result.json`，确认最终结果后再决定是否重试。安装退出码 `0` 为完成，`2` 为部分未完成，`1` 为错误。进度冲突或安全策略拦截时，保留现场并报告原因。

## 核验和报告

```text
npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- aba address --json
npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- aba status
```

核对后台健康、实际地址和 PID、所需插件的 `ready` 状态及 AID 关联。报告执行命令、实际版本、各客户端结果、退出码和日志路径。失败或无法核验时，报告未完成项并保留进度及 `%LOCALAPPDATA%\agent-bridge-aun\maintenance.log`；重试沿用原参数，结果未知的请求只查询原回执。

## 更新已安装组件

统一更新需要 `agent-bridge-aun` 1.0.129 或更高版本。先确认 npm `latest` 满足要求，再预览安装目标，最后更新。

```text
npm view agent-bridge-aun@latest version --registry=https://registry.npmjs.org
npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- aba update --preview
npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- aba update --json
```

按 JSON 报告汇报后台、插件和桌面的逐项结果。失败项可通过同一 `npm exec` 前缀执行 `aba update --retry <组件 ID> --json` 重试，或用 `aba update --skip <组件 ID> --json` 标记暂缓。

## 卸载但保留用户数据

仅在用户要求卸载时执行。先预览范围，再运行默认卸载。

```text
npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- aba uninstall --preview
npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- aba uninstall
```

卸载后核对程序已移除，配置、会话、绑定和 AID 数据仍在。Windows Installer 报告 `3010` 时，告知用户需重启 Windows 完成清理，由用户安排重启。保留数据重装时，确认卸载完成后再执行安装。
