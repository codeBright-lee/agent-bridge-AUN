---
name: agent-bridge-install
description: 在 Windows x64 上安装、升级、核验或保留数据卸载 Agent Bridge，并处理 DSH、WorkBuddy 等桌面 Agent 时使用。
---

# Agent Bridge 安装

把本文件的全部内容作为一次任务执行。不要要求用户创建脚本、项目副本或独立工作区；安装工具由 `agent-bridge-aun` npm 包自带，命令运行在当前 Windows 用户会话中。

## 安装或升级

1. 先核对 Windows x64、Node.js `22.16.0` 或更高版本、npm 可用，以及当前是否已有 Agent Bridge。已有安装要保留管理员 AID、Owner、客户端 AID、配置、会话和安装进度，不手工删除状态目录。

2. 使用 npm 官方 registry 下载 `latest`，先向用户显示实际完整命令。以下是一条可复制命令：npm 在自己的缓存中取得包，不在当前项目创建安装目录；Node 通过 npm 暴露的 `aba` shim 定位包内入口。先预检，再以同一命令正式执行：

   ```text
   npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- node -e "const fs=require('node:fs'),path=require('node:path'),dirs=process.env.PATH.split(path.delimiter),shim=dirs.map(d=>path.join(d,'aba.cmd')).find(fs.existsSync)||dirs.map(d=>path.join(d,'aba')).find(fs.existsSync);if(!shim)throw Error('npm 包的 aba 入口不存在');const entry=path.resolve(path.dirname(shim),'..','agent-bridge-aun','dist','skills','agent-bridge-install','scripts',process.argv[1]+'.cjs');if(!fs.existsSync(entry))throw Error('npm 包内 Skill 入口不存在：'+entry);process.argv=[process.execPath,entry,...process.argv.slice(2)];require(entry)" -- install --preview
   npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- node -e "const fs=require('node:fs'),path=require('node:path'),dirs=process.env.PATH.split(path.delimiter),shim=dirs.map(d=>path.join(d,'aba.cmd')).find(fs.existsSync)||dirs.map(d=>path.join(d,'aba')).find(fs.existsSync);if(!shim)throw Error('npm 包的 aba 入口不存在');const entry=path.resolve(path.dirname(shim),'..','agent-bridge-aun','dist','skills','agent-bridge-install','scripts',process.argv[1]+'.cjs');if(!fs.existsSync(entry))throw Error('npm 包内 Skill 入口不存在：'+entry);process.argv=[process.execPath,entry,...process.argv.slice(2)];require(entry)" -- install
   ```

   预检不能替代正式安装。正式入口会下载并校验后台、保留可回滚载荷、启动后台、核对实际健康状态、安装默认插件、检查 npm 最新插件，并按保存的 AID 进度处理 DSH、WorkBuddy 等桌面 Agent。它会输出实际执行的 npm 下载命令、后台版本、安装阶段、每个客户端结果、退出码和日志路径；完整保留这些输出。

3. 安装默认允许建立调试连接所需的客户端重启，重启前先保存工作。明确不能重启客户端时，正式命令加 `--no-desktop-restart`。已有安装的身份和选择由安装进度复用，不要重新生成或改绑 AID。

4. 以最终退出码和 JSON 结果判断安装：`0` 是全部完成，`2` 是部分项目失败或未完成，`1` 是整体错误。逐项失败要保留错误和日志，继续报告其它项目；不要把部分成功报告成全部成功，也不要重复发送结果未知的请求。命令行入口没有 MSI 图形界面的逐项按钮，失败后使用相同完整命令重试，安装器会复用已保存进度。

5. 安装完成后，使用安装目录中可用的 `aba` CLI 核对实际后台地址和状态：

   ```text
   aba address --json
   aba status
   ```

   `aba address --json` 必须返回健康后台的实际 `host`、`port` 和 `pid`；不要假定端口永远是 `26107`。再核对插件清单中的目标插件为 `ready`、桌面 Agent 的 AID 关联正确，并记录 `%LOCALAPPDATA%\\agent-bridge-aun\\maintenance.log` 及安装结果中的日志路径。只看到命令成功启动、请求已投递或 AID 已写入，不能算安装验证通过。

## 卸载但保留用户数据

只有用户明确要求卸载时才执行。先预览，再执行默认卸载：

```text
   npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- node -e "const fs=require('node:fs'),path=require('node:path'),dirs=process.env.PATH.split(path.delimiter),shim=dirs.map(d=>path.join(d,'aba.cmd')).find(fs.existsSync)||dirs.map(d=>path.join(d,'aba')).find(fs.existsSync);if(!shim)throw Error('npm 包的 aba 入口不存在');const entry=path.resolve(path.dirname(shim),'..','agent-bridge-aun','dist','skills','agent-bridge-install','scripts',process.argv[1]+'.cjs');if(!fs.existsSync(entry))throw Error('npm 包内 Skill 入口不存在：'+entry);process.argv=[process.execPath,entry,...process.argv.slice(2)];require(entry)" -- uninstall --preview
   npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- node -e "const fs=require('node:fs'),path=require('node:path'),dirs=process.env.PATH.split(path.delimiter),shim=dirs.map(d=>path.join(d,'aba.cmd')).find(fs.existsSync)||dirs.map(d=>path.join(d,'aba')).find(fs.existsSync);if(!shim)throw Error('npm 包的 aba 入口不存在');const entry=path.resolve(path.dirname(shim),'..','agent-bridge-aun','dist','skills','agent-bridge-install','scripts',process.argv[1]+'.cjs');if(!fs.existsSync(entry))throw Error('npm 包内 Skill 入口不存在：'+entry);process.argv=[process.execPath,entry,...process.argv.slice(2)];require(entry)" -- uninstall
```

默认卸载停止后台、移除本工程程序和启动入口，并保留配置、会话、AID 私钥及用户数据。卸载后核对这些数据仍在；不要添加 `--remove-data=1` 或 `--remove-bindings=1`，除非用户明确要求清除数据或解除关联。MSI 程序由 Windows Installer 处理，不手工删除安装目录。

## 限制

- 不直接编辑已安装的 JS/TS，不手工改端口，不写新的 PowerShell 启动脚本。
- 不创建独立项目目录或复制后台载荷来规避安装器；npm 下载目录由安装流程管理并清理。
- 任何后台健康、插件 `ready`、AID 关联或日志无法核实时，报告未通过并保留现场。
