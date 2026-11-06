# DeepSeek Harness 插件

此插件通过 CDP 操作 DSH 桌面输入框，桥接消息和模型回复会出现在 DSH 的会话历史中。安装：`npm install -g agent-bridge-dsh`。需要 `mu-agent-bridge >=1.0.71`、DSH 桌面版和 Node.js 22 及以上版本。

## 启动 DSH

先确认 DSH 没有正在执行的任务，再退出 DSH。使用原 Windows 用户和原桌面数据目录启动，并开启本地调试端口：

```powershell
& "$env:LOCALAPPDATA\Programs\DeepSeek Harness\DeepSeek Harness.exe" --remote-debugging-port=9226
```

端口只监听本机回环地址。插件不会代为启动或重启 DSH；端口未开启、连接的不是 DSH 会话页或桌面断连时，请求会明确失败，不会回退后台 CLI。

## 配置

默认调试端口为 `9226`，可在插件配置中用 `cdpPort` 修改。`timeoutMs` 默认 `240000`，表示等待回复的毫秒数。`sessionsRoot` 默认读取 `DSH_HOME/sessions`，未设置 `DSH_HOME` 时读取 `%USERPROFILE%\\.dsh\\sessions`。

普通聊天通过 CDP 发送，不使用 `executablePath` 和 `patchPath`。个人助理的独立模型入口沿用原有 headless CLI，这两个字段仅用于定位其可执行文件和隔离配置；模型映射保存在插件数据目录中，与桌面聊天会话分开。两条路径共用请求队列，普通聊天不会在 CDP 失败后回退 CLI。

## 文件和图片

普通文字会原样发送，不追加附件处理说明。收到真实文件或图片时，插件通过 DSH 原生上传控件附加到消息；文件读写仍由 DSH 当前模型、工具权限和工作区决定。对于支持附件回传的 AUN 通道，插件仅回传本轮成功 `present` 且位于临时输出目录中的文件，完成后清理临时文件。单个附件最多 32 MiB，每条最多 8 个、总计 64 MiB。

## 桌面切换与续聊

任务执行期间可以在 DSH 桌面切换会话或工作区。插件继续按原会话的持久化日志等待本轮完成，向原通道回传对应回复和文件，保持桌面选中的页面。下一条来自该通道的消息会沿用切换后的会话；选择记录在插件重载后保留。不同 Peer、话题的会话分别绑定，若桌面选中了其他通道已绑定的会话，插件拒绝发送，避免串话；可切回原会话或用 `/new` 新建。

任务被取消、执行错误或始终没有可验证的完成记录时仍会明确报错，不会重复提交。此功能依赖 DSH 桌面 v4 持久化日志，不适用于 DSH Chrome。

## 远端任务 Ability

声明 `agent/task/run`，参数为 `{"task":"需要执行的自然语言任务"}`，在独立新会话中调用现有大模型并返回 `text`。需在 AUN 中验证 Provider 的 Owner、勾选发布此能力，并逐次确认执行；升级不会自动公开。任务可能读写文件、使用工具或访问网络，按目标 Agent 的权限执行。当前 Ability 仅交付文字，图片和文件仍使用原有聊天附件入口；后端返回附件时会明确提示尚未交付。
