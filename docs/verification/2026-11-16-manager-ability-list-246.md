# 管理员桌面表格与能力目录真机验收

源码提交：`040dec8eec24144c72df5504eeb451a905dea795`。主机：`molian@192.168.31.246`（`DESKTOP-HANKUMD`）。本轮只部署测试候选，不发布 npm、不升级其他主机，不创建正式发布标签。

`/ablist` 默认返回中文 Markdown 表格，展示桌面 ID、名称、就绪和可调用状态、主要任务能力、绑定 AID。`/ablist --json` 返回完整 `abilities[]` 摘要（`path`、`name`、`summary`），以及 `abilityStatus` 和必要的 `abilityReason`。声明从运行中桌面插件读取并复用宿主既有校验，不调用模型或能力处理器。仅管理员接口新增字段，AI 管家原输出不变。

生图选择条件为 `callable=true`、`abilityStatus=known` 且包含 `agent/image/generate`；不能从 `chat`、通用 task 或桌面名字推断。`known` 的空数组表示未声明，`unavailable` 表示未就绪，`error` 表示读取失败。多个候选按用户偏好显式 `/abcall <桌面ID> <任务>`，管理层不自动排名。

## 实际目录

本机桌面 Agent

| 桌面ID | 名称 | 状态 | 可调用 | 声明的任务能力 | 绑定 AID | 说明 |
| --- | --- | --- | --- | --- | --- | --- |
| chatgpt | ChatGPT（Codex） | 失败 | 否 | 插件未就绪 | 未绑定 | 插件未就绪 |
| doubao | 豆包 | 就绪 | 是 | 执行大模型任务、桌面 AI 聊天、生成图片、生成视频、生成文档、其他 5 项 | dbao_bridge_owner.agentid.cn | — |
| dsh | DeepSeek Harness | 就绪 | 是 | 执行大模型任务、桌面 AI 聊天、生成文档、其他 5 项 | dshfor246.agentid.cn | — |
| dsh-chrome | DSH Chrome | 就绪 | 是 | 执行大模型任务、桌面 AI 聊天、其他 5 项 | 未绑定 | — |
| hermes | Hermes Desktop | 就绪 | 是 | 执行大模型任务、桌面 AI 聊天、其他 5 项 | hms246.agentid.cn | — |
| qwenwork | 千问办公 | 就绪 | 是 | 执行大模型任务、桌面 AI 聊天、生成图片、生成文档、其他 5 项 | qw246.agentid.cn | — |
| workbuddy | WorkBuddy | 就绪 | 是 | 执行大模型任务、桌面 AI 聊天、生成图片、生成文档、其他 5 项 | workbuddy246.agentid.cn | — |
| zcode | ZCode | 就绪 | 是 | 执行大模型任务、桌面 AI 聊天、生成图片、生成文档、其他 5 项 | zcode246.agentid.cn | — |

目录中可用于生图筛选的候选：doubao、qwenwork、workbuddy、zcode。豆包另声明 `agent/video/generate`；DSH 的生成类声明只有文档，Hermes 和 DSH Chrome 未声明生图。ChatGPT 原有启动失败明确返回 `callable=false`、`abilityStatus=unavailable`、空能力数组；原有两个失败插件不在本轮修复范围。

此前使用 WorkBuddy 是显式指定的测试目标，不是管理员比较后自动选中的桌面。此前另一组验收已验证豆包实际生图，参见 [管理员自动归属与豆包验收](2026-11-16-manager-auto-owner-246.md)。千问和 ZCode 在本轮只验证了声明发现，未据此宣称实际生成成功。

## 验证与部署

- 新增回归先在旧实现观察到失败；覆盖默认表格、JSON、真实声明、无声明、未就绪、读取失败、旧后台未知及列举不执行任务。专项 77/77 通过。
- 完整 `npm test`：1953 项，1945 通过、0 失败、8 跳过。跳过项均为 Linux 环境不适用的 Windows 进程/安装器测试。
- `npm run build:packages`、core 和 manager 各自发布预检、`npm pack --dry-run`、隔离离线安装/加载及 `git diff --check` 通过。未执行正式发布。
- core `1.0.92` 和 manager `1.0.1-test.20261116.2` 从上述提交打包；包完整性见 JSON 证据。远端分别逐文件校验 527 和 9 个发布文件。
- core 先故意使新版本健康验收失败，确认回滚至 `1.0.91` 且恢复健康，再升级到 `1.0.92`、重启并确认健康。首次遇到短暂的并发升级检查锁，未改变运行文件；该检查结束后重试完成。沿用既有升级器，没有绕过锁。
- manager 就绪，后台健康 `ok`；其他插件版本逐一与部署前对照保持一致。`lihui7.agentid.cn`、`devproj.agentid.cn` 仍在允许列表。
- 原生 AUN SDK 以 devproj 向 bridge246 分别发送 `/abstatus`、`/abhelp`、`/ablist`、`/ablist --json`，四次均获 `delivered` 和同子话题加密回复。完整 JSON 为 16883 字节，成功解析 8 个桌面，未发生截断。
- bridge246 公共名片已更新为 Agent 使用 `/ablist --json` 和能力路径筛选。签名读回 `verified`、保护字段保持一致；公开 HTTPS 名片返回 200，内容 SHA256：`63e80502bd64d73155bfc323a847e6d4f5dd585546c1a29572934a61e841681b`。

SDK 在连接/关闭附近报告既有 ownership recovery 和 delivery invalidated 警告；四条命令均已收到独立核验的实际回复，没有将警告或单独发送回执当作验收成功。

## 验证边界

本轮通过 devproj 原生 SDK 发命令并解析能力，不是 devproj 模型自主选工具的测试；没有以 lihui7 私钥身份再次发送。未重复生图或视频生成，未检查 Android/EvolCore 客户端对表格的视觉渲染，也未修改这两个工程。能力是本机插件声明，不代表 AUN 已发布或获授权，也不保证底层账号额度和每次生成成功。

结构化证据：[真机验收 JSON](2026-11-16-manager-ability-list-246.json)。
