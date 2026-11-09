# dsh-linux 目录与代码测试进展

## 当前结论

执行端已真实完成切换会话目录、写入并运行 Python。远程 Ability 尚未完成：`devproj.agentid.cn` 的真实发现返回空能力，当前 Provider 未发布任务接口，脚本已按预期停止，未改用普通聊天充当远程能力成功。

## 已提交产物

- [计划及复跑命令](../superpowers/plans/2026-11-09-dsh-linux-remote-smoke.md)。
- [独立远程验收脚本](../../scripts/verify-remote-code.mjs)，复用现有 Ability 客户端和加密消息账本。
- [结果校验测试](../../tests-ts/remote-code-verification.test.ts)，包括待确认、错误标记、错误 cwd、错误文件位置和错误输出不能通过。
- `npm run build`、33 项专项测试、脚本语法和帮助入口、`git diff --check` 通过。只增加独立验收脚本，无运行时包更新，未发布或部署插件。

## 真实本地执行预检

路径为 `本机管理 HTTP → PluginManager → DSH Chrome → 真实 DSH 模型和工具`，并非远程 AUN Ability，不能替代后者验收。

DSH 会话：`session-6e8c2376-0c24-4479-9ab1-40b7c50171e6`。其真实 v4 持久日志中：

| 事件序号 | 证据 |
| --- | --- |
| 54–57 | `working_directory` 工具成功，并记录 `working-directory/change`：`/home/lihui/dev-lih/agent_bridge/mab-remote-code-4VXfEhdxf9` |
| 65–66 | `write` 工具在上述目录创建 `sum_demo.py` |
| 70–73 | `bash` 工具执行 `pwd; python3 sum_demo.py`，输出同一 cwd、`42`、`exit=0`，工具元数据 cwd 也一致 |
| 77–80 | `read` 重新读取 12 行代码，`working_directory` 再次确认当前目录 |
| 86 | `turn/end`，结束状态 `completed` |

已独立检查真实文件内容并重新运行，输出 `42`。目录按测试要求保留，不纳入 Git 提交。

预检发现系统 `/tmp` 在各次沙箱工具调用间不保留。DSH 改为使用工作区内新建临时目录后完成，脚本提示也同步限定使用可写工作区下的新目录。网页代码块的复制文本带 `json` 语言前缀，已增加回归并兼容；不接受普通“已经完成”文字作为结果。

## 远程调用阻塞证据

独立 Peer：`devproj.agentid.cn`；目标：`dsh-linux.agentid.cn`。脚本真实结果保存在 `/tmp/mab-ability-evidence-Uik7pW/result.json` 和同目录 `requests.json`：两个 FS 索引不存在，在线发现合法回包但无能力，最终退出码 1，错误为“目标尚未发布 agent/task/run”。尚无业务调用 operation ID，没有执行远程代码任务。

当前 Provider 已注册 `agent/status/readiness`、`agent/task/run`，但 `selected: []`、`published: false`、`ownerVerified: false`。已于本次会话通过正式 API 重新向 `lihui7.agentid.cn` 发出 Owner 验证通知；仍等待真实 Owner 回复后，由管理 API 明确发布并批准本次小型测试。

不能通过手改验证记录、代替 Owner 发回复或改发聊天绕过这个阻塞。后续须取得同一次 AUN 任务的最终成功回包，并核对该次任务的 cwd 变化、实际代码文件和工具执行，再将远程验收标为完成。
