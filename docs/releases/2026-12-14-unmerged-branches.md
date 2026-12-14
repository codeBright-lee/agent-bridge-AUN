# 2026-12-14 未合入 main 的分支清单

本清单只做分支盘点，不新增代码改动。统计口径：北京时间 2026-12-14 当日，`agent_bridge` 仓库本地全部分支；远端（`origin/*`）当天没有未合入的分支。判定标准为 `git merge-base --is-ancestor <branch> main` 不成立。

## 一、今天仍有提交、且未合入 main 的分支

| 分支 | 今日提交 | 领先 main（首次父/非合并） | 内容摘要 |
| --- | --- | --- | --- |
| `fix/desktop-agent-table` | 10 | 44 / 43 | 桌面 Owner 编辑与自身归属、Bridge 自身好友待办、豆包残留草稿备份清空、托盘直接审批、安装目录改 `%LOCALAPPDATA%\agent-bridge-aun`、托盘启动后主窗口无法重开修复、桌面 `1.0.132/1.0.135/1.0.137` MSI 真机交付 |
| `fix/doubao-native-recovery-193` | 10 | 44 / 43 | 与 `fix/desktop-agent-table` **指向同一提交** `4dcdcabd`（该分支是前者祖先，两者顶端一致），豆包恢复相关改动已在其中 |

## 二、存在提交但今天没有活动的未合并分支

| 分支 | 顶端（日期） | 领先 main | 内容摘要 |
| --- | --- | --- | --- |
| `feat/desktop-intent-skill` | `322a913e`（12-02） | 99 / 95 | 桌面多版本布局作者 Skill、窗口快照采集、千问 URL 迁移修复，最老且体量最大 |
| `fix/desktop-agent-table` 的祖先链 | — | — | 见上表 |
| `feat/desktop-avalonia` | `a30aa7a8`（12-11） | 29 / 29 | 桌面托盘通知、手机共享、无黑窗修复、逐 Agent 好友白名单审批 |
| `fix/desktop-cli-json` | `3cd30242`（12-11） | 14 / 14 | 桌面维护结构化命令、自包含构建与可选 MSI 载荷、单实例与任务锁修复 |
| `feat/workbuddy-install-uninstall-193` | `ebea536f`（12-09） | 11 / 11 | `.193` 精简后台安装、豆包连接失败恢复与强制调试、安装技能包纳入卸载脚本 |
| `feat/personal-assistant-extensions` | `8452aa6f`（11-14） | 4 / 4 | 微信共享技能控制方案与豆包操作微信真机验收 |
| `fix/uninstall-preserve-desktop-193` | `9d573cdd`（12-10） | 4 / 4 | 卸载保留桌面、中断卸载后程序清理重试 |
| `feat/aba-minimal-install` | `dfb661c3`（12-08） | 2 / 1 | 仅剩“合并 main 影响与验证”记录未进主线（功能提交已由 `943a17a8` 合入） |
| `fix/codex-overload-20261210` | `83763aaf`（12-10） | 2 / 2 | Codex 目录并发限制与 `-32001` 过载重试（主线已有 `ad18bfb1` 版本） |
| `fix/workbuddy-fixed-names-193` | `d1b639f5`（12-10） | 2 / 2 | WorkBuddy 安装包固定命名与桌面卸载行为保留 |
| `doubao` | `8f683aac`（11-04） | 3 / 2 | 早期豆包 CLI 信任诊断与任务健康检查 |
| `fix/codex-stream-idle-20261126` | `b7777375`（11-26） | 1 / 1 | Codex 流输出按空闲时间判定超时 |
| `feat/dsh-media-transport` | `228aa7ad`（10-20） | 1 / 1 | DSH 正式身份三附件往返验收（内容已以 `aa86f0d6` 进主线） |
| `feat/dynamic-cli-feishu` | `5fc9b3c8`（10-16） | 1 / 1 | AUN 话题会话日志观测文档 |
| `fix/abweb-log-layout` | `0adffebb`（11-05） | 1 / 1 | CLI 模型与程序路径选择 |

## 三、分支之间的关系

- `fix/desktop-cli-json` 是 `feat/desktop-avalonia` 与 `fix/desktop-agent-table` 的共同祖先；
- `feat/desktop-avalonia` 与 `fix/desktop-agent-table` 在 `71e63a67` 处分叉，`feat/desktop-intent-skill` 与前者在 `69dab6ca` 处分叉；
- 三个桌面分支都各自改过 `desktop/AgentBridge.Desktop/*` 与 `installer/*`，合并时冲突集中在这些路径。

## 四、合并建议顺序（未执行）

1. `fix/desktop-cli-json` → `feat/desktop-avalonia` → `fix/desktop-agent-table`：按祖先链逐级合并，最后合入的桌面分支需重跑桌面与 MSI 专项；
2. `fix/doubao-native-recovery-193` 顶端与 `fix/desktop-agent-table` 相同，合入后者即可，无需单独合并；
3. `feat/desktop-intent-skill` 体量最大且最老（12-02），建议单独评估：其千问 URL 迁移修复已在主线 `6bc3a4a`，剩余为布局作者 Skill 与采集工具；
4. 其余 `.193` 相关分支（`feat/workbuddy-install-uninstall-193`、`fix/uninstall-preserve-desktop-193`、`fix/workbuddy-fixed-names-193`）可一起合并并只跑一次 `.193` 真机回归。

本清单未合并、未变基、未删除任何分支。
