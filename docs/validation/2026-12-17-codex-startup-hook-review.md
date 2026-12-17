# Codex 启动 Hook 信任菜单修复与验收

## 故障与修复

用户截图中的菜单属于 Codex TUI 启动阶段的 Hook 信任审核，出现在连接原会话之前。原插件只监听会话中的交互事件，因此没有自动选择，也未将菜单带回 AUN。Full Access 与关闭更新检查均不能处理这个菜单。

源码提交 `1ffeacce` 实现修复；`c3d5dbfd6468bf79e46b20b1823ecdbe10c405dc` 同步测试包版本及包说明。测试包为 `agent-bridge-codex-tunnel@1.0.9-test.20261217.1`。

新建话题、恢复已关闭终端时，使用官方 `hooks/list` 获取当前目录的清单，再通过 `config/batchWrite` 向 `hooks.state` 写入待审核 Hook 的当前哈希。这对应用户明确授权的第 2 项“信任全部并继续”。写入后按原标识和原哈希重新核验，不使用全局跳过信任，不给任意数字菜单盲发按键。

清单不完整、出现警告、哈希变化或配置写入失败时，保留新线程和终端，普通任务与 Goal 请求返回 `CODEX_HOOK_REVIEW_REQUIRED`、具体原因以及三个完整选项。用户可在终端处理。旧版明确返回接口未实现时保持原有启动行为。该修复针对截图中的 Hook 启动框，不代表所有未知启动菜单均可自动处理。

## 本地验证

- Codex Tunnel 专项：151 项，147 通过、0 失败、4 跳过。
- 最终 Hook、路由、关窗恢复专项：34 项全部通过。
- 完整 `npm test`：3751 项，3709 通过、0 失败、42 跳过；跳过项为既有平台或显式跳过用例，包括 Windows 文件系统路径验证。
- `npm run build:packages`、指定包发布预检、`npm pack --dry-run`、隔离 npm 安装与加载、运行时及两份清单版本核对、`git diff --check` 均通过。
- 回归测试覆盖清单异常、重复标识、未知状态、哈希变化、条目消失、旧版接口兼容，以及 Hook 检查失败后仍返回原线程标识、普通请求和 Goal 都收到选项。新增异常用例先复现失败，再通过。

测试包 SHA-256：`b2a10590273533dccec5717278e6434783f68d94f3137727a64e20d7dae85667`。

## .246 真实闭环

在 `.246` 的隔离目录安装同一测试包，使用真实 Codex app-server、真实 AUN SDK 和 AUN 话题适配器。构造的项目 Hook 只包含无害的 `echo bridge-hooks-verification`，验收前原生接口确认 `untrusted`。插件在打开终端前自动批准，验收后确认同一哈希为 `trusted`。

Peer 为 `devproj.agentid.cn`，隔离 Provider 为 `sdk31-246-100932.agentid.cn`。通过真实加密 AUN 消息新建话题并续聊，两轮均返回同一校验码，只创建一个原生线程。首条回复约 11 秒，续聊约 8 秒。

- AUN 话题：`thread-40d46514-e90d-4ea9-985f-43975ffcc396`。
- 原生线程：`01a283fc-f0db-7941-96c4-bb34bda22674`。
- 主机验收记录：`C:\Users\molian\.agent-bridge\verification\hooks-c3d5dbfd\result.json`。
- 失败分支的选项回传由本地普通任务、Goal 回归验证；未将其冒称为已完成真实故障注入。

本次未替换 `.246` 的在线 AUN 或在线 Codex Tunnel，仅使用隔离候选包验收。

## .239 现有菜单与部署状态

截图对应原生线程 `01a27e79-420f-7243-8ed1-e559181893ec`。核对其目录和 `notLoaded` 状态后，备份本机 Codex 配置，并按官方接口信任当前三个待审核 Hook；随后确认窗口标题和菜单内容，仅在该精确终端选择第 2 项。原线程从 `notLoaded` 变为 `idle`，未关闭或重启 Codex 后台及现有终端。

候选包已安装到 `.239` 的下载缓存，包清单和运行时均为 `1.0.9-test.20261217.1`。尝试走后台安全升级队列时，旧插件检查历史绑定线程 `01a23091-a046-7441-9642-c0cb1d06bd9b`，原生返回 `CODEX_RPC_-32600`，指出该线程已经归档。升级在卸载旧实例前停止，未绕过这个检查，也没有取消归档。

因此 `.239` 当前在线仍为旧运行时 `1.0.9-test.20261201.2`，AUN 和 Codex Tunnel 均为 `ready`；不能宣称最新修复包已在线加载。截图菜单本身已经解除，新增自动处理逻辑尚待解决既有升级检查阻塞后加载。升级服务已退出，没有留下自动重试任务。

- 本机解卡记录：`/home/lihui/.local/share/agent-bridge/verification/hooks-c3d5dbfd/trust-result.json`。
- 升级阻塞记录：同目录 `upgrade-result.json`。

本轮未发布 npm。
