# Codex 原生目标命令验收

源码提交：`580dbd5e98cb1766f8c5eeaecdc87f544ebfbb15`，main。本轮只更新 AUN、Codex Tunnel 的 test 包，未发布 npm、未打正式发布标签。

| 插件 | 旧测试版本 | 已验收并安装版本 |
| --- | --- | --- |
| AUN | 1.0.78-test.20261124.2 | 1.0.78-test.20261124.3 |
| Codex Tunnel | 1.0.0-test.20261124.3 | 1.0.0-test.20261124.4 |

## 本地验证

新增测试先验证失败：AUN 原先将 `/goal` 当成普通聊天，Codex 未声明目标控制能力。实现后专项测试 45/45 通过；完整 `npm test` 共 2478 项，2453 通过、25 项 Windows 专用测试在 Linux 跳过，0 失败、0 取消。

`npm run build:packages`、两个相关包的 `scripts/publish-packages.mjs --only=<包名>` 预检及 `git diff --check` 通过。实际打包并在隔离目录安装、加载；包清单、运行时版本、配置 schema 和编译入口一致。AUN 52 个文件、Codex Tunnel 17 个文件逐一核对 SHA-256；完整 tarball 的 SHA-512 见同名 JSON。

回归覆盖 Owner、明文接收与加密回传、当前话题映射、绑定变化、无附件、参数限制、长任务期间暂停不排队、旧版不支持的具体原因、返回线程身份、写超时不重发。暂停和恢复只提交 status，非零用量保留由本地回归验证，模型入口拒绝执行 `/goal`。

## .246 真机闭环

以普通交互用户运行候选包，真实认证 Peer `209530905.agentid.cn` 向隔离 Provider `sdk31-246-100932.agentid.cn` 发送 AUN 消息。测试身份已有 Owner 共识，没有冒用 devproj 或 lihui7。接收与发送均为真实 AUN SDK，桌面执行为真实 Codex app-server；宿主 Ability 路由使用隔离上下文直调真实 handler，未替换原生返回。

新建独立验收话题，首轮取得真实模型口令后，依次发送：

```text
/goal
/goal 协议验收目标：不调用工具，不读写文件，不联网，等待后续消息
/goal pause
/goal resume
/goal edit 协议验收目标（已修改）：不调用工具，不读写文件，不联网
/goal pause
/goal clear
/goal
```

8 次操作全部加密回到原话题，实际耗时 1040–1342 毫秒；每次均另读 `thread/goal/get`，核对线程 ID、目标正文、active/paused 状态或清除后的 null。原始结果保存在同名 JSON。

清除目标不代表当前已开始的原生任务立即停止。首次验收的清理 `/exit` 因 CODEX_BUSY 被正确拒绝；只对本轮新建线程改用 `/exit force`，清理旧验收线程后完整重验通过。其它用户终端及会话保留，临时计划任务已删除。

## 部署核对

先完成上述 .246 闭环，再通过后台插件升级接口加载候选包，随后更新 .239。两台主机实际安装文件与已验收 tarball 全部匹配，AUN 和 Codex Tunnel 均为 ready，`/api/health` 为 ok。本机 .239 的 `mab.service` 为 active；没有停止或重启 daemon，也没有关闭用户已有 Codex 终端。

现在可由已确认 Owner 在 `codex-tunnel239.agentid.cn` 的已关联话题中发送上述命令。目标超过 4000 字符、缺少映射或权限、旧版接口不支持时会返回具体错误，不转成普通聊天。`/goal edit` 后必须携带新目标正文。

## 尚未验证与边界

未操作 Android/Windows ACP-APP 界面，.239 尚待用户从客户端手动走一次完整 AUN 命令链；本轮真实网络闭环在 .246 完成。不提供任意斜杠命令、任意 RPC 或 shell 透传，不修改 ACP-APP、EvolCore。`/goal pause` 控制原生目标的后续继续执行，不能替代当前工具的中断。
