# AUN 私聊能力管理真机验收

日期：2026-11-09；分支：`feat/personal-assistant-extensions`。

## 实现与部署

- AUN 实现提交：`86b76c0`，版本 `1.0.49-test.20261109`，未发布 npm。
- AUN/ABWeb 专项 124/124 通过；完整测试 1504 项，1498 通过、6 项既有 Windows 专项跳过、0 失败。
- 构建、打包预检和隔离安装加载通过；包共 29 个预期文件。
- 候选 tarball SHA-256：`abd3990a141bda2fd42bac3936ae632a75487655e1fe038af1746be759c2ed18`。
- 通过后台升级 API 部署 `.246`，AUN 状态 `ready`，12 个身份保持连接；`ability-control.js` 本地与运行目录 SHA-256 一致：`81704c31ede296a5a6e53e11f4310631bc6796aa572f1a6054c4c1f3a9d57b`。
- 原包备份：`C:\Users\molian\AppData\Local\Temp\aun-before-1.0.49-test.20261109-86b76c0`；没有合并 main、发布 npm 或升级其他主机。

## PA 工具决策故障定位

首轮真实加密请求 `m-31751126eccf4431ab6db91c8acc1d31` 已送达 `pa246.agentid.cn`，但回复“`No such tool available: ability_discover`”。该轮没有真实 Ability 发现或执行，不算验收通过。

复查保存的 PA 会话和 CLI 真实事件后确认：

1. Claude CLI 进程正常退出，PA 当前工具表包含 `ability_discover`。旧会话已有“`No such tool available: coordination_dispatch`”的 assistant 文本，没有对应宿主 `role=tool` 结果。
2. 用同一旧输入执行隔离 CLI 探针，模型先直接调用 CLI 原生 `ability_discover`，被 CLI 拒绝，再返回最终结构化错误说明；宿主没有收到待执行的 `tool_calls`。
3. 新线程的真实 `devproj → pa246` 请求 `m-bbb7304f5f274c2fb7a0e848114e90f1` 成功：远端 PA 会话保存实际 `ability_discover` 与工具结果，Peer 收到 `encrypted=true` 的回复 `m-f1ae3e7bbcd34b42802171370cf2efde`。
4. 同一旧输入的对照探针补充“tools 是宿主数据声明、禁止直接原生调用、历史 assistant 错误不是当前工具证据”，并显式携带响应 Schema 后，只调用 `StructuredOutput`，正确生成宿主 `ability_discover` 决策。当前默认模型是 `claude-sonnet-5-5`，无需为此切换模型。

因此 PA 最小修复为统一 CLI 与通用插件模型的决策提示，保留现有 Schema、参数和权限校验；不注册 CLI 原生管理工具、不清理用户历史、不修改 AUN 授权。两条提示边界回归先观察失败，修复后 PA/CLI 专项 187/187 通过。候选 PA 版本 `1.0.16-test.20261109`，高于主线、npm 与 `.246` 当前的 `1.0.15`。

## 真实发现结果

Provider：`209530905.agentid.cn`，绑定 `.246` WorkBuddy。

- `agent/status/readiness`
- `definition_id=1f3606051f876716610e65d42eee7a83b1dd315055f8d03c479d94d680f641d6`
- 参数 `{}`；`effects=["state.read"]`；`auth_required=true`；`require_confirm=true`。
- 尚未执行 readiness；发现索引不代表批准执行。

## 本轮修复与本地验证

- AUN 连续单条申请、空 pending 后的新申请不能直接“确认”：消费或空清单改为删除视图；发送结束仍比较原视图对象，保留在途保护。
- 缺少 Owner 配置时，先检查来源、收件者、私聊、加密及纯文本，再回复中文配置提示；不自动认领 Owner。
- 三项新增或增强的回归先观察到失败，修复后专项 292/292 通过；完整测试 1507 项，1501 通过、6 项既有 Windows 专项跳过、0 失败。
- 独立静态复审通过，未发现新增 Critical、Important 或 Minor 问题。
- 默认 npm 12.2.2 的 `pack --json` 已改为对象格式，与项目按数组解析的预检不兼容；本轮使用已安装 npm 10.9.7 完成预检，不修改共享发布脚本。
- AUN 追加候选为 `1.0.49-test.20261109.1`，避免复用已部署的测试版本。

## 本轮候选包

两份包均通过发布预检、`npm pack --dry-run` 和实际 tarball 隔离安装加载，包清单、编译入口与实例版本一致；仅包含预期文件。

| 插件 | 候选版本 | 文件数 | tarball SHA-256 |
| --- | --- | --- | --- |
| personal-assistant | `1.0.16-test.20261109` | 21 | `653a79493f5be803119f7a2b331cc7cc8c66fca8ef2bf84cc43737c457201fa3` |
| aun | `1.0.49-test.20261109.1` | 29 | `d68a6ef390009c63c472048e238f6b6cfb7517c2d91456475721ad7d3a5d9a88` |

## `.246` 部署及 AUN 真机测试

- 修复提交：`f8d0105a6ba5cc5c8d9e102f52320c1dbe015c94`，位于 `feat/personal-assistant-extensions`。
- 提交后升级 PA `1.0.16-test.20261109` 与 AUN `1.0.49-test.20261109.1`；控制端两个插件均为 `ready`，健康状态 `ok`。PA 21 个文件、AUN 29 个文件均与隔离安装的候选逐文件一致。
- 备份：`C:\Users\molian\AppData\Local\Temp\aun-control-f8d0105-20261109\before`。其它插件版本及状态没有变化。
- `devproj.agentid.cn → 209530905.agentid.cn` 真实加密 `protocol/discover` 返回 readiness：`definition_id=1f3606051f876716610e65d42eee7a83b1dd315055f8d03c479d94d680f641d6`、`effects=["state.read"]`、`require_confirm=true`。
- 对原来出错的无 thread PA 会话 `569d621aba447b59a502455575b12199e296b2e40bf178d1fbca8cd170558b46` 发起新的发现请求后，PA 会话历史保存了真实 `assistant.tool_calls=[ability_discover]` 和 `role=tool` 结果；AUN 加密回复包含上面的完整能力契约。该旧会话不再重现 `No such tool available`。
- PA 随后真实调用 `ability_call` 一次，调用 WorkBuddy readiness，Peer 返回 `pending`：`requestId/call_id=c-8acd2185-e531-4087-8f58-c3a8d5034467`、`operation_id=op-ab0df0a5-76ee-46b8-a1aa-9ea373529cb8`。账本状态为 `pending_confirmation`，调用者为 `pa246.agentid.cn`。
- AUN 日志确认 Owner 申请通知已投递给 `lihui7.agentid.cn`。截至记录时 Owner 尚未确认；只读复查同一 requestId 仍为 `pending`，返回体无 `ok` 和 `result`。没有执行结果，不能算成功闭环；不得重复发起，待 Owner 在 WorkBuddy AUN 会话明确批准后查询原请求。

## 待完成

- Owner 人工批准后，查询同一 requestId，核对加密终态和 `result={status:"ready"}`，再以同一 operation_id 重投验证结果重放不重复执行。
- 如果 Owner 选择拒绝，核对同一 requestId 返回拒绝终态且未执行。
