# 本地 CLI 插件真实通信验证

时间：2026-10-26。环境：本机 Linux，使用已登录的 Codex CLI 0.163.0、Claude Code 2.1.302。

## 结果

两个独立包各通过 5 轮真实模型对话，总计 10 轮。路径为：本机 HTTP → ControlServer → PluginManager → 独立插件包 → 真实 CLI → HTTP 助手回复。

| 插件 | 首轮问答 | 双 peer 隔离 | 后台重建后续聊 | 新会话隔离 | 错误日志 |
| --- | --- | --- | --- | --- | --- |
| codex-cli 1.0.0 | 通过 | 通过 | 通过 | 通过 | 0 |
| claude-cli 1.0.0 | 通过 | 通过 | 通过 | 通过 | 0 |

两个 peer 使用相同外部会话标识，分别记住随机标记；重建管理器和 HTTP 服务后，均只返回自己记住的标记。新会话返回 NEW_SESSION。各插件的三条映射对应三个不同的原生 CLI 会话 ID。

单轮耗时：Codex 5.6～9.9 秒；Claude 5.7～11.3 秒。每轮均校验 HTTP 200、助手回复完整且与预期一致，不把非空错误文本算成功。

## 复现

先安装并登录两种 CLI，再在工程根目录运行：

```bash
npm run build:packages
node scripts/verify-local-cli-dialogue.mjs
```

脚本使用临时插件目录、临时数据和随机本机端口，不占用现有 daemon 的端口；结束只停止自己启动的测试任务。沿用当前用户的默认模型及权限，不传模型覆盖或跳过审批参数。会产生真实 CLI 模型调用，原生 CLI 会话历史按 CLI 自身规则保留。

详细逐轮回复和耗时见 [JSON 记录](2026-10-26-local-cli-dialogue.json)。相关插件、网页配置、打包自动化测试共 16 项全部通过；`git diff --check` 通过。

本次未验证远程 Windows 主机，也未连接真实 AUN/飞书网络；peer 字段通过本机 HTTP 兼容入口传入。未发布 npm。
