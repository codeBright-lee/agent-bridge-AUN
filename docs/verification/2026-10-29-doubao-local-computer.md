# 豆包默认本地电脑模式修复验收

## 根因

旧桥接直接发送 `/chat/completion`，在 option、aggregate_params 和 ext 中固定纯聊天模式 `agent_mode=2`；运行环境为 `runtime_type=0`，伙伴列表固定为空，因而不能沿用桌面端本地电脑的工具运行链。`local_permissions` 也由桥接自行构造，不能据此推断文件系统已经授权。

2026-10-29 在指定测试主机 `.246` 只读核对：当前 Doubao.exe 根进程带 `--remote-debugging-port=9227`，没有 `--user-data-dir`；本轮使用默认登录态，登录态副本不是该主机当前故障的唯一原因。原生运行环境查询显示 READY，且提供本地环境标识。

## 实现

- 客户端及插件默认 `mode=local-computer`，需要纯聊天时显式配置 `mode=chat`；不复用其他 peer 的人工会话。
- 从已加载的原生模块读取任务模式枚举、模式配置、工作区、沙箱环境、授权快照及飞书伙伴设置。通过原生 MessageService 发送消息，复用原生沙箱准备和工具生命周期。
- 未安装本地运行环境、账号未提供任务模式、工作区或授权不可读时拒绝发送，不扩大授权，也不自动降为纯聊天。
- 下载地址解析继续复用现有图片、视频、文件处理；异步媒体通过原生消息接口按会话和本轮消息引用读取，不依赖人工当前打开的页面。
- 原生中止及错误终态明确报错；结果与异步产物读取器均绑定请求标识，旧请求迟到不得覆盖新请求。

## 真实主机验收

第一阶段在本机运行工程编译后的 DoubaoCdpClient，通过已有 SSH 转发访问 `.246` 的 CDP；该阶段没有部署、替换主机的插件包，没有改系统环境、登录配置或安装 CLI，也未访问 `.225`。

1. 新建独立本地电脑任务会话 `38450239943815682`：实际执行 PowerShell `$env:COMPUTERNAME; [DateTime]::UtcNow.ToString("yyyyMMddHHmmss")`。
2. 检查原生消息中的文件操作块：`file_type=shell`，真实输出 `DESKTOP-HANKUMD`、`20261029110223`，`exit_code=0`；原生回复包含 `agent_mode=1`、`runtime_type=2`、实际 sandbox_id，授权类型继承客户端值。
3. 创建纯聊天会话 `38450122871300098`，再在同一会话使用默认客户端发送本地电脑任务；实际返回 `DESKTOP-HANKUMD`、`20261029110341`，会话 ID 保持不变，验证已有纯聊会话能够转为本地电脑。
4. 最终版本会话 `38450240255837698` 再次运行同样的只读终端验收，原生 shell 块返回 `DESKTOP-HANKUMD`、`20261029113251`，`exit_code=0`，终态为 Success；`agent_mode=1`、`runtime_type=2`，存在真实 sandbox_id，`sandbox_auth_type=1`。直接调用本轮原生产物读取器返回 `{artifacts:[],pending:false}`，同时核对了原生消息查询签名和返回结构。

## 自动化验证

- 回归覆盖原生模式/工作区/授权/伙伴继承、环境不可用时拒绝、新建独立会话、错误及中止终态、迟到结果及迟到读取器隔离、异步视频、文件 URI/视频 VID 和图片解析。
- 既有纯聊天、附件、CDP 恢复、718013001 重试边界及桥接会话隔离测试继续执行。
- 最终 `npm test`：834 项，830 通过、0 失败、4 个 Windows 专项在 Linux 跳过；包含 `npm run build:packages`。另已独立执行包构建、两份配置 schema 一致性检查和 `git diff --check`，并加载编译后的豆包包入口，确认包内包含原生任务模块。

## 范围与限制

本次没有发布 npm；后续按用户授权在 `.246` 部署测试候选，过程及真实 AUN 验收见下一节。没有验证飞书 CLI 的具体安装位置或真实飞书业务指令；本地任务依赖当前桌面登录态已经可用的本地电脑能力。桌面端原生模块属于内部接口，客户端升级后须重新验收，接口不兼容时明确报错。新默认模式下图片、视频和普通文件已做协议回归，本轮未重新跑完整 AUN 真实媒体回传闭环。

## `.246` 插件部署与真实 AUN CLI 闭环

2026-10-29 20:02 至 20:06（北京时间），使用用户指定的 `devproj.agentid.cn`，向 `.246` 现有 `doubao246.agentid.cn` 发送两轮任务。本节对应 `doubao` 分支 `d85275b` 的构建，不是 npm registry 发布物。结构化证据见 [CLI 真机证据](2026-10-29-doubao-cli-246-evidence.json)。

### 包与部署

- 部署前重新运行完整 `npm test`：834 项，830 通过、0 失败、4 项 Windows 专项在 Linux 跳过；包含 `npm run build:packages`。部署后复跑豆包专项：66 项全部通过、无跳过；独立包发布预检通过。
- `npm pack --dry-run` 仅包含预期的 13 个文件，包括 `native-task.js`、配置 schema、清单和编译入口。在本机隔离目录实际安装 tarball，并实例化入口，核对包名、插件 ID、包/清单/运行时版本。
- 候选包为 `agent-bridge-doubao@1.0.31`，tarball SHA-256 为 `115f1d8f976f58e363e163a14b074d5e82b2b02f4420b2e20bdfeace41bf6ccd`。此版本号仅用于本轮测试候选；正式发布前必须按 `AGENTS.md` 核对版本上限并递增，不能将此同版本候选直接当成正式发布。
- `.246` 原豆包来自核心 `runtime-076-final` 的内置目录。先备份内置豆包、AUN 配置和更新策略至 `C:\Users\molian\AppData\Roaming\agent-bridge\state\backups\20261029-remote-doubao`，再将同一 tarball 安装至 `state\npm\agent-bridge-doubao`。
- 只重启原 `mab` daemon，计划任务启动入口保持不变。任务调度器停止任务后遗留原 node 子进程，复核其 PID 和完整命令行后仅停止该 daemon，再启动原任务，没有启动第二个 daemon。
- 实际加载路径为 `C:\Users\molian\AppData\Roaming\agent-bridge\state\npm\agent-bridge-doubao\node_modules\agent-bridge-doubao`。安装后全部 13 个包文件 SHA-256 与本机隔离安装完全一致，CDP 客户端 SHA-256 为 `cc136c2f6d30dc0b85bd1c7022b481e36249831598462ab852ef729ea08c2643`。
- 保留原豆包桌面 PID `11284`、默认登录目录和权限。AUN 配置及更新策略与部署前备份的文件哈希一致，豆包配置仍为空，依靠新代码默认使用本地电脑。没有安装 CLI、修改系统环境或访问 `.225`。

### 两轮执行与重载续聊

同一真实 AUN 话题为 `doubao-cli-246-0476552e-3e27-40ed-a6e5-210b62e8152d`，两轮均只发送一次，SDK 使用独立 slot，不清空其它话题。

| 验收 | AUN 请求 / 回复 | 原生结果 |
| --- | --- | --- |
| 首轮只读终端任务 | `m-9a62af4686bd400184c4206d9c96a875` / `m-71786266c0c54020b211c3fed05799e6` | shell 输出 `DESKTOP-HANKUMD` 与本轮随机标记，`exit_code=0`、终态 `Success` |
| 经 ABWeb 使用的重载 API 后同话题续聊 | `m-2a19b1a599d14c179a36ba6c2f0a0738` / `m-d5687c82cd6340e4ae0c6b3f0e3e690e` | 真正执行 `node --version` 及 PowerShell UTC 时间命令；shell 输出 `v22.23.2`、`20261029120612` 和第二轮标记，`exit_code=0`、终态 `Success` |

重载调用为 `POST /api/plugins/doubao/reload`，返回 `ok=true`；没有重启豆包桌面。第二轮提示词没有提供首轮随机标记，回复正确复述了该标记。两轮原生会话 ID 均为 `38450054160763138`，原生消息记录均为 `agent_mode=1`、`runtime_type=2`、`sandbox_auth_type=1` 且存在 sandbox。核验了实际 shell 块及退出码，不把模型自述或 AUN 投递回执当作 CLI 执行证据。

后台日志同时确认 `devproj.agentid.cn → doubao246.agentid.cn → doubao → 原话题回复` 的接收、调用和完成阶段。最终唯一 daemon 为 PID `16340`，`mab` 任务为 Running，`/api/health` 返回 `ok`、12 个插件，豆包与 AUN 均为 `ready`，AID 绑定保持 `doubao246.agentid.cn → doubao`。回退时可移出本次托管包并重启原任务，原内置目录和额外备份均保留；本轮未实际触发回退。

### 验收边界

- 本轮验证的是豆包本地任务环境中的 shell 和 Node CLI，没有验证飞书 CLI 安装位置、登录或真实飞书业务，也没有验证所有系统命令均可调用。
- SDK 在两轮回包后各记录一次 `pull invalidated` 警告；本轮精确话题已收到完整回复，且后台发送与原生执行记录相符。未将本轮结果当作该 SDK 警告或断线恢复的修复证据。
- 保留 `.246` 的测试候选，没有发布 npm、升级其它主机或重新验收图片/视频/普通文件回传。
