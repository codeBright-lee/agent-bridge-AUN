# 个人助理模型来源本地验证记录

## 验证范围

个人助理通过可选的插件模型入口调用 WorkBuddy、千问办公、豆包、DSH、ChatGPT、Claude CLI 和 Codex CLI，并保留 OpenAI 兼容接口。源码和包目录继续使用 `personal-assistant`；npm 包名为 `agent-bridge-pa`，运行时插件 ID 为 `personal-assistant`。

ABWeb 通过已认证的只读接口发现模型来源；模型请求不携带 Bridge 管理对象、通道回调或附件。个人助理继续执行既有的工具校验和白名单。桌面模型请求使用独立会话并复用原插件队列，不为模型调用重启桌面进程。

## 本地结果

- `npm test`：678 项，674 项通过，4 项跳过，0 项失败。测试覆盖动态发现、配置保存、模型路由、会话映射、队列、取消、错误脱敏和打包等行为；桌面客户端使用模拟对象。
- `node scripts/publish-packages.mjs`：核心与 11 个插件打包预检通过；该命令未发布 npm。
- `git diff --check`：通过。
- 核心版本为 `1.0.72`；个人助理包为 `agent-bridge-pa@1.0.1`，要求核心版本至少为 `1.0.72`。
- Codex CLI 的命令参数和模拟调用检查见 [单项记录](2026-10-28-codex-cli-model-provider.md)。

## 合并后复验

2026-10-28，按用户要求将 `feat/personal-assistant-model-providers` 快进合并到本地 `main`。在主工作目录 `/home/lihui/dev-lih/agent_bridge` 重新运行 `npm test`：678 项，674 项通过，4 项跳过，0 项失败，退出码为 0。`git diff --check` 通过。原有未跟踪的 `.claude/` 和三个 `.tgz` 文件保留。

## 尚未验收

- 尚未在 Windows 真机上逐一验证五个桌面来源的真实模型回复、AUN 往返、会话隔离和取消行为；插件就绪和本地模拟测试不能替代真实回包。
- 桌面客户端自身的原生工具权限没有统一关闭接口，当前实现沿用客户端已有权限，与设计中的严格禁用要求不同；不能把 Bridge 管理工具白名单理解为桌面客户端权限隔离。
- 尚未发布 npm 或部署远程主机，也未验证 npm 上的新包发现和升级。
