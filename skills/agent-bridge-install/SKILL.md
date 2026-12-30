---
name: agent-bridge-install
description: 在 Windows x64 上安装、升级、核验或保留数据卸载 Agent Bridge，并处理 DSH、WorkBuddy 等桌面 Agent 时使用。
---

# Agent Bridge 安装

把本文件全文作为一次任务执行，不要要求用户创建项目、脚本、解压目录或其它交付文件。安装命令从 npm 官方源取得 `agent-bridge-aun@latest`，并通过包的 `aba` 主 CLI 执行安装器。

## 安装或升级

先检查 Windows x64、Node.js 22.16 或更高版本以及 npm。不要删除状态目录或重置身份。保留已有管理员 AID、Owner、客户端 AID、配置、会话、关联和安装进度。

先向用户展示并执行预检命令；预检通过后，再执行正式安装命令：

```text
npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- aba install --preview
npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- aba install
```

正式安装从 npm 下载并校验后台及插件，保留回滚载荷，启动后台并检查健康状态，再按保存的 AID 进度处理 DSH、WorkBuddy 等客户端。完整展示执行输出，包括 npm 命令、各阶段状态、每个客户端结果、退出码和日志路径。默认可重启需要建立调试连接的客户端；禁止重启时给正式命令加 `--no-desktop-restart`。身份选择参数沿用安装器支持的 `--aid`、`--owner`、`--create`、`--bind`、`--skip` 和 `--no-autostart`，已有进度不一致时停止并报告。

退出码 `0` 表示全部完成，`2` 表示有项目未完成，`1` 表示整体错误。部分失败时保留进度和日志，再用同一条正式命令重试；不得把部分成功报告为安装成功，不要重复发送结果不明的请求。

完成后用同一 npm CLI 检查实际后台地址和状态：

```text
npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- aba address --json
npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- aba status
```

核对返回的实际 host、port、pid，目标插件为 `ready`，并确认桌面 Agent 的 AID 关联。记录 `%LOCALAPPDATA%\agent-bridge-aun\maintenance.log` 和安装结果中的日志路径。命令启动成功或 AID 写入本身不代表安装验收通过。

## 更新已安装组件

已安装 Agent Bridge 时，在同一台 Windows 主机运行：

```text
npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- aba update --preview
npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- aba update
```

更新命令定位并核验实际安装根，更新后台和符合当前信任与插件更新策略的插件，再核验桌面 EXE 与托盘运行状态。它保留 AID、Owner、关联和会话。支持升级交接的后台会在空闲时保留办公窗口并正常退出，忙时可稍后重试。报告逐项列出版本和结果，退出码 `2` 表示至少一项未完成。桌面应用可见或运行时不能完成更新时会保留当前版本并报告失败。

根据最近一次更新报告，用同一条 `npm exec` 命令执行 `aba update --retry <组件 ID> --json`，只处理所选失败项。后台的组件 ID 为 `backend`，桌面为 `desktop`，插件使用报告中的 ID。手动重试可以安装已托管且受信任的插件。确认暂缓时改用 `aba update --skip <组件 ID> --json`，跳过只更新该项报告。

## 卸载但保留用户数据

只有用户明确要求卸载时执行。先预览，再运行默认卸载：

```text
npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- aba uninstall --preview
npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- aba uninstall
```

默认停止后台并卸载本工程程序，保留配置、会话、AID 私钥和用户数据。卸载后核对数据仍在。只有用户明确要求时才加 `--remove-data=1` 或 `--remove-bindings=1`；MSI 程序文件由 Windows Installer 卸载。

若输出 Windows Installer 状态 `3010`，应报告“卸载成功，需要重启 Windows 完成清理”，不要主动重启电脑。

## 限制

- 文本以外无需复制其它文件；所有维护功能由 npm 包主 CLI 提供。
- 不直接编辑已安装的 JS/TS，不手工修改端口，不创建 PowerShell 启动脚本或独立项目目录。
- 若客户端安全策略拦截安装器创建的一次性 Windows 任务，报告具体拦截程序和日志；不要尝试绕过安全策略。
- 后台健康、插件状态、AID 关联或日志无法核实，必须报告未通过并保留现场。
