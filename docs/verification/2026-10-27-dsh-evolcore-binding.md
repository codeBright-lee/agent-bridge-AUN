# DSH 安装路径与 EvolCore AID 接管验证

## 真机原因

只读检查 `molian@192.168.31.246` 最新 `setup.log`，最近一次安装在 2026-10-27 17:38:35 验证 DSH 时失败。AID 关联已保存，实际失败为后端执行不存在的 `D:\Programs\DeepSeek Harness\DeepSeek Harness.exe`，错误码为 `ENOENT`。该机快捷方式和运行进程都指向 `C:\Users\molian\AppData\Local\Programs\DeepSeek Harness\DeepSeek Harness.exe`。

该机 `209530905.agentid.cn` 的 EvolCore 配置仍为 `active_baseagent=claude`、`enabled=true`，同时 MAB 已关联到 WorkBuddy。对照 `m2lih@192.168.31.141` 的 `workassists.agentid.cn` 与 `qwenbg.agentid.cn`，正确配置均为 `active_baseagent=ecagent`、`enabled=false`，对应本地 Agent 路由。只设置 MAB 的关联不会停用 EvolCore 原 Agent，因此两侧可同时回复。

## 修改

- DSH 安装器保存实际检测到的 `executablePath`；插件与直接调用的 Agent 共用现有可执行文件查找函数。找不到时明确报错，不再回退到不存在的固定路径。独立 npm 插件包补齐共用查找模块。
- 显式关联 AID 时，如果共享目录中存在该 AID 的 EvolCore Agent 配置，优先运行 `ec agent disable <aid>`，再设置 `ecagent` 路由并重载。纯密钥库身份不调用 `ec`，其它未选择的 AID 不变。
- `ec` 不存在、命令失败或 daemon 未启动时，用临时文件加重命名更新所选 AID 的 JSON，保留其它配置。若仍有存活的 EvolCore 主进程记录，则必须成功重载，否则关联失败；仅改磁盘文件不能确认运行中的原 Agent 已停用。解绑不自动重新启用原 Agent。

## 验证与边界

- `npm run build:packages` 成功。
- DSH、AUN、控制 API、安装资源、桌面路径查找、插件管理器和独立包及 ABWeb、豆包相关测试共 189 项，185 项通过、4 项跳过、0 失败。
- `.246` 临时目录运行 `windows-installer.test.ps1`、`windows-installer-detection.test.ps1`，均通过，包含 PowerShell 语法与实际向导片段检查。
- `.246` 临时目录运行新版路径解析器，发现正确的 C 盘安装，成功执行真实 DSH 的 CLI 帮助命令。临时 JSON 夹具验证 Windows 上的替换行为、停用字段和其它 AID 不变。
- 未覆盖 `.246` 正式安装，未修改 `.141` 或 `.246` 的正式 AID 配置，未发送 AUN 验证消息，未验证 DSH 模型生成。源代码与打包测试通过不代表正式安装已更新，发布与交付记录另列。

## 整包发布准备

- 核心包版本 `1.0.71`，包含全部十个插件。
- 本轮更新 AUN `1.0.35`、DSH `1.0.11`、ABWeb `1.0.11`、豆包 `1.0.23`；其它六个插件与 npm 最新版本一致。
- 新增整包测试，校验独立包及内置插件运行时代码版本与声明版本一致。
- MSI `1.0.76` 已在 `.192` 构建，Windows 安装脚本与检测测试通过；解包确认三个安装脚本与源码逐字节一致。

## npm 发布与 MSI 交付

- 源码提交：`5b7cee3`（`main`），提交后再发布，未将令牌写入仓库。
- 已发布核心整包 `mu-agent-bridge@1.0.71`，npm 公共仓库的 `latest` 已切换到此版本。
- 同时发布独立插件 `agent-bridge-abweb@1.0.11`、`agent-bridge-aun@1.0.35`、`agent-bridge-doubao@1.0.23`、`agent-bridge-dsh@1.0.11`。
- 整包包含十个插件：ABWeb `1.0.11`、AUN `1.0.35`、ChatGPT `1.0.11`、豆包 `1.0.23`、DSH `1.0.11`、飞书 `1.0.7`、千问办公 `1.0.24`、WorkBuddy `1.1.32`、Codex CLI `1.0.1`、Claude CLI `1.0.1`，均与各插件的 npm `latest` 一致。
- 下载公开整包核对全部 228 个文件，内容与本次构建逐字节一致；十个实际发布的插件入口均可加载，运行时代码版本与声明一致。四个新发布的独立插件包也已逐文件比对。
- MSI 在 `.192` 构建，已上传到 `C:\Users\molian\Desktop\mu-agent-bridge-1.0.76.msi`（`.246`）；本地保存在 `dist/installer/mu-agent-bridge-1.0.76.msi`。
- 远端与本地 SHA-256 相同：`486D674D6C21E36218A3F7A82DCD13FFD34C6C74A58598FAD873A538C0364E53`。
- MSI 内的向导仍从 npm 下载最新整包；本次未远程启动正式安装，未进行真实 DSH 模型生成及 AUN 端到端通信验证。
