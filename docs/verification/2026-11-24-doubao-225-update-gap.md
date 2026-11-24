# .225 豆包修复未进入在线插件的原因

核验日期：2026-11-24，北京时间。对象：`molian@192.168.31.225` 的豆包插件。用户提供截图后，通过 SSH 读取开发目录、在线管理接口、原始日志和公开 npm registry，未修改远端文件或重启服务。

## 结论

`.225` 已运行 npm 当前最新的 `agent-bridge-doubao@1.0.54`，但其中没有截图所述的 11 月 23 日新建会话修复。修复仍是该主机开发目录的未提交改动，没有进入本仓库主线、版本清单和 npm 发布物，也没有安装到后台实际加载目录。缺口发生在开发成果提交、发布与部署环节。

上一轮核验的是 WorkBuddy `1.1.49`，该插件包含会话恢复修复并已自动升级；其结论不能外推到豆包。截图涉及的豆包修复范围与 WorkBuddy 不同。

## 线上、开发目录与 registry 对照

| 位置 | 实际状态 | 是否包含截图中的修复 |
| --- | --- | --- |
| `.225` 开发目录 `D:/PA/AUN Bridge/code` | HEAD 为 `c6474363bd5338bfa655d8d76faec5958bf761ef`，提交日期 11 月 12 日；豆包源码和测试处于 `M` 状态 | 源码及 `dist` 含 `newSessionEntryScript`、`keyboard-shortcut` 和“当前路由” |
| `.225` 开发目录编译文件 | `dist/src-ts/plugins/doubao/cdp-client.js` 修改时间为 11 月 23 日 19:25:07 | 有；SHA-256 为 `d97ee112c12780e615248850f26fca4c94eb6c94843ec07c6bafa658cee076f7` |
| `.225` 在线豆包插件 | `1.0.54`，`ready`，`autoUpdate=true`，从全局包 `mu-agent-bridge/plugins/doubao` 加载 | 无 |
| npm `latest` | `1.0.54`，发布时间 11 月 20 日 19:01:59 | 无 |
| 本仓库 `main` | 豆包版本仍为 `1.0.54`，`cdp-client.ts` 与 `agent-bridge-doubao@1.0.54` 标签之间无差异 | 无 |

远端 `git diff` 确认修复包含聊天路由恢复、新建入口的多层选择和鼠标/快捷键处理；这些修改尚未提交。不能把开发目录里的构建时间当成全局后台已部署时间。

在线 daemon 地址为 `0.0.0.0:26107`，PID `10392`，健康接口 HTTP 200。实际豆包路径为：

```text
C:/Users/molian/AppData/Roaming/npm/node_modules/mu-agent-bridge/plugins/doubao
```

重新下载 npm 正式 tarball 并校验 SHA-512：

```text
sha512-osqBAqEdt/obR6D/94gBE6/SXRZabGdM9L6pvC/X9FB8H6gbQ1dNEcPhhnjj7YHtm3bPmHzpzWA5sIn061JVlg==
```

包内模块与 `.225` 实际加载文件的 SHA-256 一致：

| 模块 | SHA-256 |
| --- | --- |
| `index.js` | `7515000917bd7cb313f8c48d365ac2ed011d4f7818bad103788324fdbf8a8f3c` |
| `cdp-client.js` | `3ea2288f4901f57338fa134dcaba3b86cd6f8c6326a07d40396d6b6773263dc8` |

两份正式模块均不含截图中的三个修复标记；未把相同版本号视为文件一致性的充分依据。

## 为什么自动更新和重启没有带入修复

1. `.225` 的版本记录在 12:10:39 查询结果为 `currentVersion=1.0.54`、`latestVersion=1.0.54`、`state=latest`。公开 registry 同步核对一致，没有更高的正式豆包版本可下载。
2. `VersionManager.checkPackage` 仅在 registry 版本严格高于当前版本时返回 `update-available`，后台更新循环只升级该状态的包。自动更新不读取 Git 工作区，也不从开发目录复制 `dist`。
3. 11:51:56.277 的原始日志来自“插件发现”，内容为“插件候选已替换”：`doubao` 的旧状态目录副本 `1.0.53` 被全局内置 `1.0.54` 替代。这与按版本选择的现有规则一致。
4. 重启仍从已安装全局包发现插件；开发目录即使重新构建，也不会改变上述安装目录。重启本身无法完成这次修复的部署。

## 验证与后续范围

- npm tarball 完整性校验、线上与 registry 两个模块逐文件摘要对照均通过。
- 现有版本查询专项 6 项、插件候选版本选择专项 1 项全部通过；`git diff --check` 通过。
- 本轮只诊断原因并保存记录，没有执行新修复的完整回归、`.246` 真机验收或发布，也没有据一次飞书发送成功断言新建会话缺陷已解决。

让该修复上线需要先从 `.225` 未提交改动中提取相关源码和回归，适配当前主线并提交；按项目要求完成本地验证及 `.246` 真机验收，再递增版本发布并核验 `.225` 实际安装文件。原远端工作区及其它未提交改动保持原样。
