# Codex Tunnel 1.0.1 发布与安装记录

`agent-bridge-codex-tunnel` 从 `1.0.0` 升级为 `1.0.1`。修复提交为 `e16b47bf38fceea978c5a013652a0599402c49e4`，实际构建提交为 `main` 的 `1a0d627b8c4937c6d33233e2bf53d03f2c98ee8b`。

## 行为变更

- 仅对插件新开的终端传入 `check_for_update_on_startup=false`，避免 Codex 自带版本更新选择阻碍终端进入原线程；不修改全局配置，不自动升级 Codex。
- 终端识别兼容 `-a/-s` 及其长参数形式，修复 Full Access 子进程不能被 `/status` 与 `/exit` 精确识别的问题；仍按同一用户、socket、线程及进程身份核验。

包清单、内置清单与运行时四处同步版本。schema 与依赖未改变，没有新增依赖，也没有应同步的独立锁文件。正式 `1.0.1` 高于 registry、主线及本轮相关 `.239`、`.246` 安装版本；此前在线均为 `1.0.0`，真机候选为 `1.0.1-test.20261125.1`。

## 验证

两条回归在修复前失败。修复后专项 52 项，51 通过、1 项 Windows 专项跳过；完整 `TMPDIR=/tmp npm test` 为 2513 项，2488 通过、25 项 Windows 专项跳过、0 失败。构建、发布预检（含 pack dry-run）、隔离实际安装加载和 diff 检查通过。

先提交测试版本，再在 `.246` 隔离安装。真实插件新建线程 `01a210fc-03f7-7873-b0ee-0ced028a9e5e`，返回 `CODEX_NO_UPDATE_13d6db673f`；读取真实终端屏幕，确认同一口令已显示，未停在版本更新选择界面。随后 `/exit` 完整退出本轮三个匹配进程，原有线程与在线插件保留。本专项直接调用真实插件和 Codex，没有模拟；AUN 明文/加密收发、话题隔离与主话题 Goal 的真实闭环见同日 [1.0.0 发布记录](2026-11-25-codex-tunnel-1.0.0.md)，不冒称本专项又完成一次 AUN 收发验收。

正式候选与已真机验收的测试包逐文件对比，仅 package.json、plugin.json 与编译运行时的版本字面量不同。正式候选重新构建、预检、隔离加载后，通过标准插件更新接口加载到 `.246`；健康和包摘要核对通过，再发布同一 tarball。

## 发布物与 registry

17 个包文件，SHA256：`e8cdd494329b1b323fa0fd17093a202c52897cd0067d427f7e9cf8654775b8b9`。

integrity：`sha512-FLJXGufi/AKp0lWXYZaeqH0g3zx6LML6d+bPkZyu8I28eYhFO2er6qJIGavCSGPQQ++Y2w+VNLMUNnDyij7qxg==`。

shasum：`4596c7d3365c5beeb476edd49e5acb88154d531e`。

npm 发布返回成功后，公开 registry 经短暂同步延迟最终可读，`latest` 为 `1.0.1`，integrity 与 shasum 匹配。全新目录实际安装 registry 包，加载入口与清单，并复测 Full Access 终端识别和 socket 隔离。17 文件排序摘要为 `3eb6ec5794ac41b73ed0a1046372c9302279b973524d387373413a9ea1579b9d`，与 `.246` 验收后的正式候选一致。正式附注标签绑定实际构建提交，不移动 `1.0.0` 旧标签。

## 在线主机

| 主机 | Codex Tunnel | AUN | 健康 | daemon PID |
| --- | --- | --- | --- | --- |
| `.239` | `1.0.1`，从 registry 安装 | `1.0.79-test.20261125.2` | 两插件 ready，AUN connected | `236531` 保持 |
| `.246` | `1.0.1`，文件摘要与 registry 一致 | `1.0.79-test.20261125.2` | 两插件 ready，AUN connected | `7916` 保持 |

两机原 Codex 进程、配置与绑定摘要均保留，旧插件回滚缓存已核验。发布者 `m2lihui` 已被宿主识别，插件自动升级许可开启；`.246` 全局策略为 `auto-install`，`.239` 保持原有 `manual`，本轮不修改策略。隔离验收任务 `mab-codex-update-20261125` 已注销。

人工测试入口为 `codex-tunnel239.agentid.cn`。启动参数对随后新开的终端生效，不强制重开用户原终端。ACP-APP 人工界面仍待用户验收；AUN 话题修复仍为测试包，本轮不发布 AUN。

结构化证据见[发布 JSON](2026-11-25-codex-tunnel-1.0.1.json)，修复说明见[启动更新提示记录](../verification/2026-11-25-codex-startup-update.md)。
