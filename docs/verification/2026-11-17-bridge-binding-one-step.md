# 管家一次执行绑定、解绑与 24 小时邀请验证

源码提交：`93eea4e994dc2063ff666b24424e4bce674d5fd8`；验收脚本等待空闲及边界说明提交：`0dc0718`。候选 `agent-bridge-aun@1.0.73` 已部署 `.246`，未发布 npm、未升级其他主机。详细证据见 [JSON](2026-11-17-bridge-binding-one-step.json)。

## 范围与行为

绑定与解绑仅发生在 Bridge AID 与上级管家 AID 之间，不对 WorkBuddy、DSH 等桌面插件进行绑定、解绑或 AID 改绑。桌面仍由 Bridge 内部管理，下述桌面任务用于验收调用链。

新邀请创建前验证管理会话，创建时明确授权目标；目标认证执行临时技能后自动保存联系人准入、manager 白名单并回读，直接返回 `bound`、`nextAction` 与三文件技能，无第二次人工允许。新邀请和新申请有效 24 小时，旧账本十分钟期限不续期，旧无预授权标记记录不自动批准。CLI 增加 `mab aun pair unbind`，网页提供“解绑”和未完成邀请的“取消邀请”。

## 本地验证

- 专项：95/95 通过。
- 完整 `npm test`：2095 项，2087 通过、8 跳过、0 失败；跳过的是 Linux 上不可执行的 Windows 专项。
- `npm run build:packages`、`npm run publish:packages -- --only=agent-bridge-aun`（仅预检）、脚本语法及 `git diff --check` 通过。
- `npm pack --dry-run` 清单检查通过，实际 tarball 包含 43 个预期文件；隔离安装并加载入口，包/清单/运行时版本及全部文件 SHA-256 一致。
- 版本门槛：registry `1.0.70`，变更前 main 与 `.246` 为 `1.0.72`；候选 `1.0.73` 高于三者。

包完整性：`sha512-UonUkwxApLtYXEWhWOj9T7i5LFR0w3sHDtXfEmEfxMUfRZF2oxPUz5PBF028FmMAOgj47LMmZNnwtfYf/yU1tw==`。

## .246 真实验收

候选使用全新 state 和独立进程，真实测试 Bridge 为 `sdk31-246-100932.agentid.cn`，上级调用端为 `209530905.agentid.cn`；不复用或批准 devproj 的旧申请。

1. 未绑定时真实加密请求不进入 manager 或桌面；生成目标 AID 的预授权邀请后，目标加密 bind 直接返回 `bound` 和三文件技能。
2. 真实 `/abhelp`、`/ablist --json` 返回 WorkBuddy、DSH 可调用目录；首次绑定后分别通过两者返回本轮唯一校验串。
3. AUN 重载后 WorkBuddy 调用通过；隔离 daemon 真实退出并以原 state 重启后 DSH 调用通过。
4. 解绑后返回 `revoked`，新任务不进入 manager 或桌面，保留其他原有 Peer。
5. 同一 AID 新邀请重新绑定；重试旧绑定的解绑清理不会破坏新授权，旧邀请保持 `revoked`。新绑定再次调用 WorkBuddy 通过。
6. 共五次桌面任务均核对 manager 与对应桌面入口各增加一次；无工具、无文件、无联网任务。结束后恢复两个桌面原会话，在线健康正常。

首轮验收已成功自动绑定并取得 WorkBuddy 实际结果，但下一步预检因 WorkBuddy 停止按钮尚未消失报“桌面仍忙碌”，故当时停止上线。随后只调整验收脚本：等待忙碌状态收敛，草稿、附件和待确认面板仍立即失败；新目录重新跑完上述全部闭环通过，未把首轮失败记为成功。

上线经现有更新接口完成，从 `1.0.72` 升级 `1.0.73`。部署回读插件 `ready`、daemon `ok`、Bridge 在线，全部 43 个文件摘要与候选一致；manager 配置和原绑定账本在部署时未改动。保留旧包备份；新账本写入预授权字段后不能直接用不识别字段的旧版本覆盖运行，也不能删除账本回退。

## 线上 CLI 与网页

实际 mab CLI 验证动态帮助包含 `--caller`、`unbind`，缺目标创建失败，生成新邀请的 TTL 是 24 小时，目标尚未认证，不提前写实际准入；测试邀请随后取消。

真实 Chrome `155.0.8059.84` 验证已有管理配对、manager 入口、必填 AID、二维码、下载新版临时 SKILL、目标与认证身份区分、取消邀请。另一次真实浏览器测试经指定测试 AID 加密 bind 直接进入 `bound`，网页没有“允许绑定”，点击“解绑”并刷新回读 `revoked`；测试授权已清理。未操作 devproj 替其完成绑定。

## 留给用户验证的 devproj 邀请

- 旧申请 `952be338-ede6-49ac-8825-378e15afee4d` 保持 `expired`，没有 bindingId。
- 新邀请 `f257a615-b96c-4454-8b38-f96e53e8037d` 已由用户于 15:40 交给 `devproj.agentid.cn` 执行并自动 `bound`，绑定编号 `c5c99b30-d823-41d5-825c-71c35b56933b`；15:40:40 已取得真实桌面目录。
- 截止：`2026-11-18T15:31:51.059000+08:00`（北京时间）；临时文件仅保存在本机受限目录，不提交凭据正文。
- SKILL：`/home/lihui/.codex/artifacts/bridge-binding/f257a615-b96c-4454-8b38-f96e53e8037d/SKILL.md`。
- 验证说明：[上级管家绑定与桌面能力验证](../bridge-steward-binding-validation.md)，包含新会话发现、最小真实任务话术和日志核对。

devproj 后续本地登记实际失败：Bridge 回包会话是 visitor/readonly，`ec skill list` 返回 `NOT_ALLOWED`；通过现有远程 Menu 的只读验证也被主机拒绝，且最新源码未公开 skill 创建/安装的 Menu 路径。长期材料已生成并在临时隔离目录验证，但未在真实管家中安装。详见 [技能登记核对](2026-11-17-devproj-skill-registration.md)。不发送伪造 `/bridge ready`，不宣称全新会话发现已通过。已有独立手工授权保留，解绑不等于撤销其历史手工权限。
