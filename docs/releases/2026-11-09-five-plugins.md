# 五个插件发布记录（2026-11-09 第二批）

## 范围与版本

| npm 包 | 插件 ID | 上一正式版 | 本次版本 | 显示名变化 |
| --- | --- | --- | --- | --- |
| `agent-bridge-abweb` | `abweb` | `1.0.21` | `1.0.22` | 无 |
| `agent-bridge-aun` | `aun` | `1.0.48` | `1.0.49` | 无 |
| `agent-bridge-dsh` | `dsh` | `1.0.29`（registry）/ `1.0.32`（main） | `1.0.33` | 无 |
| `agent-bridge-dsh-chrome` | `dsh-chrome` | `1.0.0` | `1.0.6` | 无 |
| `agent-bridge-pa` | `personal-assistant` | `1.0.15` | `1.0.16` | 个人助理 → 桌面AI管家 |

- 实际构建源码：`main` 的 `9e670cdfb6be4b90b497c6aebfe6238dfc2b57ef`。
- 发布前版本基线：npm registry（见上表）、`main`（同上）、`.246`（abweb `1.0.21`、aun `1.0.49-test.20261109.2`、dsh `1.0.32`、dsh-chrome `1.0.5`、personal-assistant `1.0.16-test.20261109`）、`.225`（abweb `1.0.21`、aun `1.0.48`、dsh `1.0.30`、dsh-chrome `1.0.5`、personal-assistant `1.0.15`）。五个新版本均高于对应包的三个基线。
- 本轮只发布上述五个包，不发布 daemon 合集；`chatgpt`、`claude-cli`、`codex-cli`、`doubao`、`qwenwork`、`workbuddy`、`zcode` 当日也有代码改动，仍留在下一批，版本号未改。

## 变更

1. `personal-assistant` 插件显示名由“个人助理”改为“桌面AI管家”，只改插件清单、运行时清单和 ABWeb 配置界面文案；插件 ID `personal-assistant`、npm 包名 `agent-bridge-pa`、目录和配置项均未变。
2. ABWeb 配置入口按钮标题、配置对话框标题和保存提示同步改为“桌面AI管家”，`app.js` 由 `app.ts` 重新构建生成。
3. `agent-bridge-aun` 带入任务能力相关改动；`agent-bridge-dsh` 带入动态端口切换改动；`agent-bridge-dsh-chrome` 带入任务能力与 CDP 修复；`agent-bridge-abweb` 带入管理页改动。
4. 发布预检脚本兼容 npm 12 的 `pack --dry-run --json` 对象输出（npm 11 为数组），本地 npm 12.2.2 下不再报 `Cannot read properties of undefined (reading 'files')`。

已对照各包最近发布标签与 registry 实际 tarball 核对差异，发布文件中未混入测试脚本、凭据或其它 tarball。

## 发布物

| npm 包 | SHA-512（registry `dist.integrity`） | tarball SHA-256 |
| --- | --- | --- |
| `agent-bridge-abweb@1.0.22` | `sha512-qCemKqZRl245Qpy+rUMeDx9TPcoBVa1SfEyNvZYMnA5t5ViBZhe4777HhKZaVIxkRBBYCL2tSu4/D60R/tcH0g==` | `cf291b977cb0bc0ab09c632d27d1ff33dda4f8a89e8f3e62e5bc4be6a7c63813` |
| `agent-bridge-aun@1.0.49` | `sha512-3CwKEhWfS4hjLOiWmZ4gUDAzBLrM3GHZ0Sr7P+UihJ9mrZnJr40AKfajPHkrsWcDU5XW6pEdnjmo9Fb2A5AcWg==` | `e3510960f662d9423a374a116985cfc719361b2888fab41a0bfecbb94465405e` |
| `agent-bridge-dsh@1.0.33` | `sha512-+szbWsU/QSlGXFKryEZuh3TnfftqLorOdRnSxetn/YVAq8gRm5sZGLFWRMht47Dn8Z5nVooy0oL45RHKrJNovg==` | `c8ea4e595153112b921a965113cc3f5d939b038dcbfdcb11ffc807c833a02040` |
| `agent-bridge-dsh-chrome@1.0.6` | `sha512-/5EHPmYOcmtimO5/ks5XqK21VswonWmw7eInHYDw3Yg/JHOzHHnm0rAZMv11/ZxJyzVy4SzqQg7f23NsAlP9Wg==` | `0372e5f830fb89d3f8df3de122c5c393dbfb0dbbaed68a89f500e0d6a13a8603` |
| `agent-bridge-pa@1.0.16` | `sha512-g9WtH4qkAuAliWr456peIA5QD9n138khh57qn24Z8Fm2wV9nAAIGBik+QCVoLkSQKI1qrJso2N0K9xGDxg/5qQ==` | `15b802ec5ca6a9b033f8f2414fa815d2ff7fa99e49d903e0404a9350f9dbe600` |

五个本地候选 tarball 的 SHA-512 与 registry `dist.integrity` 逐字节一致，`.246` 验收使用同一批 tarball。

## 本地验证

- 专项：`abweb-model-config` 与 `personal-assistant` 共 55 项通过、0 失败、0 跳过；新增“显示名改为桌面AI管家”“设置对话框与工具栏使用新显示名”回归用例。
- 完整 `npm test`：1538 项，1531 通过、7 跳过、0 失败。7 项跳过仍为仅限 Windows 的进程树清理、端口归属、安装向导与 DSH 路径识别用例，Linux 无法执行，未计为通过。
- `npm run build:packages` 通过，`app.js` 已由 `app.ts` 重新生成。
- 发布预检 14 个包全部通过（`mu-agent-bridge` 与 13 个插件），`git diff --check` 通过。
- 版本一致性脚本逐包核对 `package.json`、`packages/<id>/plugin.json`、`plugins/<id>/plugin.json` 与编译后运行时清单，五包版本、ID、显示名全部一致（`personal-assistant` 显示名为“桌面AI管家”）。
- 隔离目录安装 registry 精确版本后，五个包的入口加载、清单、运行时清单与显示名复核通过。

## `.246` 真机验收

2026-11-09 20:00–20:15（北京时间），在 `molian@192.168.31.246` 完成：

1. 用本地候选 tarball 预置下载缓存，经标准插件升级 API 逐个升级：`abweb 1.0.22`、`dsh 1.0.33`、`dsh-chrome 1.0.6`、`personal-assistant 1.0.16`、`aun 1.0.49`，全部返回 `ready`，升级接口返回的记录显示 `displayName` 为“桌面AI管家”。
2. 升级后五个插件健康检查：`abweb`、`aun`、`dsh`、`personal-assistant` 为 `ready`；`dsh-chrome` 记录状态 `ready`，健康明细 `degraded / fetch failed / port 9232 connected=false`，原因是该机没有运行带扩展的 DSH 桌面，属于既有环境状态，不是本次代码问题。
3. ABWeb 实际返回的 `/abweb/index.html` 含“桌面AI管家配置”，`/abweb/app.js` 含“配置桌面AI管家模型来源”，旧文案不再出现。
4. `aun` 健康明细 `connected=true`，列出 9 个身份与 7 条绑定（含 `pa246.agentid.cn → personal-assistant`），`/api/aids` 返回 12 个 AID。
5. `personal-assistant` 健康明细 `modelConfigured=true`；通过 `/api/agents/personal-assistant/v1/chat/completions` 实际发起一次对话，返回 HTTP 200 与 OpenAI 格式回复，说明改名后的插件在真机可正常加载并发起模型调用。

预置缓存时发现：直接解包 tarball 而未安装依赖会让后台从暂存目录加载时报 `Cannot find module 'ajv'`；改用 `npm install --prefix` 完整安装后仍然复现，最终把运行依赖内嵌到包目录 `node_modules` 后升级成功。该差异只影响手工预置缓存的验证手段，不影响 registry 正常安装路径，也未修改产品代码。完整日志与命令见 [真机记录](../verification/2026-11-09-five-plugins-246.md)。

## npm 结果

五个包均已发布并复核：

- `agent-bridge-abweb`：`latest` = `1.0.22`
- `agent-bridge-aun`：`latest` = `1.0.49`
- `agent-bridge-dsh`：`latest` = `1.0.33`
- `agent-bridge-dsh-chrome`：`latest` = `1.0.6`
- `agent-bridge-pa`：`latest` = `1.0.16`

发布后 `aun`、`dsh`、`pa` 的公开查询短暂仍返回旧版本，等待后台处理后 `latest` 与 `versions` 均指向新版本，未重复上传同版本。使用新的 npm 缓存和隔离目录直接安装 registry 精确版本，入口、清单、运行时清单与显示名再次复核通过。

附注标签 `agent-bridge-abweb@1.0.22`、`agent-bridge-aun@1.0.49`、`agent-bridge-dsh@1.0.33`、`agent-bridge-dsh-chrome@1.0.6`、`agent-bridge-pa@1.0.16` 均指向实际构建提交 `9e670cdfb6be4b90b497c6aebfe6238dfc2b57ef`。

## 边界

- `dsh-chrome` 的真实 CDP 闭环依赖桌面运行带扩展的 DSH，本轮 `.246` 未运行该桌面，只验证了插件加载与记录状态，健康明细为 `degraded`。
- 验收后 `.246` 上的 `dsh` 被另一条并行工作流（未合入的 `feature/dsh-ts-bridge`，`1.0.34` 候选）升级，主机当前显示 `1.0.34`。本记录中的 `1.0.33` 验收结论对应升级当时的状态，registry 上 `1.0.33` 仍为 `latest`，产物完整性未变。
- 显示名只影响界面展示，插件 ID、npm 包名、目录名和配置项保持不变，已有安装无需迁移。
- 其余当日有改动的插件（`chatgpt`、`claude-cli`、`codex-cli`、`doubao`、`qwenwork`、`workbuddy`、`zcode`）尚未发布。
