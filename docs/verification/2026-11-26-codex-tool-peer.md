# devproj 自动验收 Codex 工具调用回传

2026 年 11 月 26 日，使用真实 `devproj.agentid.cn` 向 `.239` 的 `codex-tunnel239.agentid.cn` 独立话题发送消息；接收加密 AUN 卡片，同时旁观同一 Codex 线程原生通知。插件源码提交为 `1b2e229640fb97dbfa23ee162dee725ca70fd81a`，实际运行 AUN `1.0.80-test.20261126.4`、Codex Tunnel `1.0.3-test.20261126.2`。

## 实际提示词

先用无工具口令准备独立话题并取得真实线程 ID，再通过 AUN 发送以下正文：

```text
这是 tool call 端到端验收。请真实调用一次 shell 工具，不要用文字模拟。仅执行以下命令：
printf 'AUN_TOOL_BEGIN\n'; sleep 12; printf 'AUN_TOOL_END\n'
工作目录沿用当前会话，不读取或修改文件，不访问网络，不调用其它工具。工具完成后只回复 AUN_TOOL_OK_ffdcd553。
```

脚本每轮生成新话题和随机校验码，避免把旧消息当作本轮结果。

## 最终验收

所有时间均为北京时间，原始 JSON 使用 UTC 时间戳。

| 阶段 | 时间 | 验证 |
| --- | --- | --- |
| 发出工具请求 | 18:19:13.168 | AUN receipt 为 delivered |
| 原生工具开始 | 18:19:17.596 | 真实 item/started |
| AUN 收到开始 | 18:19:17.631 | 传输间隔 35 毫秒，原生状态 active |
| 原生工具完成 | 18:19:29.455 | 成功，exitCode 0 |
| AUN 收到完成 | 18:19:29.494 | 传输间隔 39 毫秒，与开始 call_id 一致 |
| 原生最终正文完成 | 18:19:42.360 | 完整口令 |
| 原生轮次结束 | 18:19:45.545 | 收到 turn/completed |
| AUN 收到完整正文 | 18:19:45.584 | 轮次结束后 39 毫秒送达 |

从工具请求至开始卡片为 4.463 秒，真实工具执行 11.859 秒，总计 32.416 秒收到完整正文。正文出现后 Codex 仍用了 3.185 秒结束原生轮次；通道沿用约定，轮次完成后聚合发送一次。

开始和完成均包含可解析的 `arguments`，验证有 `command`、`cwd`，命令包含两个 printf 标记及 `sleep 12`，目录为 `/home/lihui/dev-lih/agent_bridge`。参数在开始、完成间保持一致；完成 `ok: true`、`exit_code: 0`，两卡片 `terminal: false`。报告保留原始参数及 call_id。

真实话题和原生线程映射保持一致；最终验收及前两轮测试终端均已精确清理，历史保留。再次枚举确认三个测试线程均无对应终端进程。mab.service 保持 active/running，MainPID 2705996 与启动时间不变。

## 自动复测

```sh
node scripts/verify-codex-tool-calls.cjs   /home/lihui/.local/share/agent-bridge/codex-state   /tmp/codex-tool-calls-result.json
```

脚本复用已安装 AUN SDK 和 Codex 插件，以本机已有 devproj 签名身份发消息；不要求用户发送测试消息。不输出密钥，不占用用户原话题。校验真实开始/完成事件、命令及目录、运行时状态、call_id、完整正文与时序；只清理本轮精确线程，运行中的线程先等待，不强制结束。命令针对 `.239` Linux 环境。

首轮误把“执行前说明 + 完整口令”判为超时，已修正脚本的正文判断；第二轮发现 devproj 的其它在线客户端自动追加回复，造成清理瞬间终端重开，已增加等待空闲及退出复核。最终新话题复测全部通过，早期状态保存在同名 JSON，未篡改为成功。

本轮改动为自动验收脚本与证据，未变更运行插件、发布 npm 或修改外部参考工程。SDK 曾提示 ownership task database recovery 不可用，本轮真实聊天、加密卡片收发与签名均通过。

ACP-APP 界面未操作，结论覆盖实际 AUN 收包、参数及事件顺序；完成后客户端合并卡片属于已有显示方式。后续由自动测试先完成链路验收，再进行可选的人工界面确认。
