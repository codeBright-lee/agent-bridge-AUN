# 插件版本发布与 `.246` 验收

日期：2026-11-05。正式包源码提交：`0b421141752dbc24d32d31826fae772a9b04cc4c`。

## 本地发布门槛

- 干净源码完整 `npm test`：1387 项，1382 通过、5 项 Windows 专项跳过、0 失败。初次执行有一项 WorkBuddy 模拟页面测试偶发失败；专项重跑通过，随后全量重跑通过。
- 六个拟发布包的预检、包内入口/清单/schema 版本核对、dry-run 内容检查和隔离 tarball 安装/加载均通过。
- 六包版本均高于 npm 正式版本与 `.246` 已装候选版本。

## 已发布并完成闭环

| 插件 | 上一正式版本 | 新版本 | `.246` 状态 | registry |
| --- | --- | --- | --- | --- |
| ABWeb | `1.0.18` | `1.0.20` | `ready`；页面资源摘要匹配 | 版本、integrity、隔离安装通过 |
| 个人助理 | `1.0.8` | `1.0.11` | `ready`；真实 AUN 双轮对话通过 | 版本、integrity、隔离安装通过 |

ABWeb 页面实际返回 CLI 模型输入框，静态资源以 `no-store` 返回，摘要与安装包一致。个人助理使用真实 `devproj.agentid.cn` 与 `pa246.agentid.cn` 完成连续两轮对话，回复记忆标记正确。

## 尚未发布的桌面插件

拟发布版本为豆包 `1.0.44`、千问办公 `1.0.33`、DSH `1.0.21`、ZCode `1.0.15`。它们已在 `.246` 热更新并 `ready`，包摘要匹配；真实 `devproj` 对各 AID 的双轮加密聊天成功。DSH 折叠历史会话恢复测试也已通过。

更新后 AUN 的这四个 Provider 当前显示 `ownerVerified: false`。虽已发布的 Ability 索引仍在，正式版本能力调用必须先取得 `lihui7.agentid.cn` 对最新挑战的真实确认；本轮在此等待期间没有发布这四个桌面插件，也没有伪报 Ability 调用成功。现有 AUN 日志确认四个挑战已发起，但尚无此次挑战的验证成功记录。

ChatGPT 无桌面可执行程序，Codex CLI 未安装/未配置工作目录，Claude CLI 配置中的 `deepseek-flash 4.1` 被本机 Claude CLI 以 `claude-code:unrecognized_model` 拒绝；这些包未在本次发布。

## 证据

- [正式候选清单](2026-11-05-ability-release-candidates.json)
- [正式包隔离预检](2026-11-05-ability-release-prepared-246.json)
- [六个包热更新结果](2026-11-05-ability-release-upgrade-246.json)
- [五个真实 AUN 对话结果](2026-11-05-ability-release-peer-246.json)
- [ABWeb/个人助理 registry 复核](2026-11-05-ability-release-registry.json)
- [四个桌面 Provider 的 Owner 验证等待记录](2026-11-05-ability-release-calls-246.json)
