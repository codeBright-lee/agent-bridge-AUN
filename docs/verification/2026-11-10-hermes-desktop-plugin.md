# Hermes 桌面插件真机验收

## 源码与产物

- 工作分支：`feat/hermes-desktop`，worktree：`.worktrees/hermes-desktop`。
- 插件源码提交：`9fdfc416b93e45f1825273e165295eb014d1605d`。
- 插件：`agent-bridge-hermes@1.0.0`，本地验收产物，未发布 npm。
- tarball SHA-512：`e99264aacab1a142db44adc5a9fe4557c26b094d960a516c4588f301eb031a0982fcd639556be935e451cdbd5c5b969a9e69904d5d9541ac12eba206610c6452`。
- 包完整性：`sha512-6ZJkqsqxoULbRK3Fqf5FV8JrCU2WClFsRYjzAesDGgmC/NY5VWvpNeRRzb1cW5aanmmQTV2VQawS66IGYQxkUg==`。

## 本地验证

- `npm test`：1543 项，1536 通过、0 失败、7 跳过。跳过项均为现有仅 Windows 执行的进程清理及安装向导测试，本机为 Linux。
- Hermes 专项及包加载测试：9 项通过，覆盖 Python 客户端入口、终态回执、错误脱敏、恢复真实会话、排队取消和健康探测。
- `npm run build:packages` 成功；`npm pack --dry-run` 检查包仅包含 README、清单、schema、必要编译模块与 Python 入口。
- 在隔离目录实际安装 tarball 并加载插件成功；没有新增 npm 运行依赖。
- `git diff --check` 通过。
- 独立代码审查发现并修复事件队列消费、继承远端 Gateway 配置和 UTF-8 跨块解码问题。

## 真机闭环

主机：`molian@192.168.31.246`。先提交源码，再传输 tarball。远端与本地 SHA-512 一致。

在测试隔离状态目录使用主机当前安装的 PluginManager 加载本次插件，连接真实 Hermes 桌面网关：

1. 首轮返回 `HERMES_BRIDGE_CHECK_OK`，分配真实会话 ID。
2. 续聊要求回忆上一轮英文，精确返回同一字符串，sessionId 保持一致。
3. 插件 reload 后凭真实 ID 恢复会话，再次正确回忆。
4. `controlSession(new)` 返回不同会话 ID；该会话回复 `HERMES_NEW_SESSION_OK`。
5. 健康检查为 `ready`。

随后通过现有 daemon 的本机管理 API 安装并启动插件：

- 插件版本 `1.0.0`、健康状态 `ready`。
- `POST /api/agents/hermes/v1/chat/completions` 真实返回 `HERMES_DAEMON_HTTP_OK`。
- 管理 API reload 后健康检查仍为 `ready`。
- 远端安装目录与解包目录所有文件 hash 一致；原 daemon PID `10028` 保持不变，没有升级其它插件或后台。
- 结构化会话验收证据保存在远端 `C:\Users\molian\AppData\Local\hermes\logs\agent-bridge-plugin-verification.json`。

## 使用边界

本次验证文本收发、新建、恢复和重载，未验证附件、AUN/飞书外部端到端收发，也未新增或修改通道身份关联。插件复用 Hermes 已配置的模型，不存储 KEY。首版不支持附件，不自动批准桌面交互；取消或超时只停止等待，已提交的任务可能继续运行。没有执行 npm 发布、正式发布标签或主线合并。
