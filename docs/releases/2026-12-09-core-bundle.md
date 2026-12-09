# 四核心总包、安装与迁移脚本发布

日期：2026-12-09（北京时间）

实际构建提交：`83f203d2dd47577902fe36c68aee80f63f0a45b8`。所有发布包均从该干净提交构建并直接上传预先验收的 tarball，没有在发布时重建。

## 发布内容

`agent-bridge-aun` 总包现一次安装后台、AUN Core、ABWeb 和 Manager 四个核心组件。它包含两个可直接交给 WorkBuddy、DSH 等桌面 Agent 的 Skill：安装/升级与迁移；同时包含中文安装、迁移、卸载说明。总包内脚本实际调用后台安装及迁移实现，不需要另找 SQL 文件。

| npm 包 | registry 原版本 | `.246` 已装版本 | 本次版本 | SHA-512 integrity |
| --- | --- | --- | --- | --- |
| `agent-bridge-aun`（总包） | `1.0.106` | `1.0.107` | `1.0.108` | `sha512-6MXBx7hp69k3gVa+g6Vt2NOsLv/2cICVO4XZh8WzASZxRJLq6AZrVHROr1FWy/QfkXVPFHmvF+vKiN+OG1d31g==` |
| `agent-bridge-auncore`（AUN Core） | `1.0.87` | `1.0.88` | `1.0.89` | `sha512-9pl2fBkmHBUkQgj5JxkytcBuKTmqLwqSoFuGUlU7x2g+kCxykNbpgBItdzYMPQZxeEfNV580jWiSil3ZFDpSaA==` |
| `agent-bridge-abweb`（网页管理） | `1.0.31` | `1.0.32` | `1.0.33` | `sha512-HGrlDhr11fC8e+US0F5GL1SeWI8L4sERKD2CKqivc2C7BJdHkz4TrSEu/14tBMofsrW9UACPBAaBKPbRbbmVfw==` |
| `agent-bridge-manager`（桌面管理员） | `1.0.6` | `1.0.6` | `1.0.7` | `sha512-vFcvI+Rnkw2y4zoxcXc5G2YfbMvh9s8sZh+1c8naeyv8vOV19rYguF1BI7Vho746KiJbWg9ZEZq7AS4cXzXA7Q==` |

四包均已发布到 npm `latest`。发布后逐包核对版本、SHA-512、shasum，并从 registry 下载、安装四个正式版本；详细结构化清单见[同名 JSON](2026-12-09-core-bundle.json)。

在 `.246` 的桌面已放置可直接转交的文件夹 `C:\Users\molian\Desktop\AgentBridge安装迁移`，并提供压缩包 `C:\Users\molian\Desktop\AgentBridge安装迁移.zip`。文件夹的 15 个文件均通过交付清单的 SHA-256 校验；压缩包 SHA-256 为 `2f2c8aa13f4268200df334030494863f0cb4b240e373a6cca0cccc9f92c63e78`。保留整个目录即可，不要单独抽走入口脚本。

在 WorkBuddy/DSH 中让 Agent 读取《安装升级迁移卸载.md》并执行对应 Skill；包内 `先读我.md` 有可直接粘贴的短指令。常规安装需联网、Windows x64、Node.js 22.16 或更高版本及 npm；首次安装还需用户提供 Owner AID 并由本人批准。迁移遇到正在使用的旧目录时只暂缓该目录，后台每五分钟或下次启动重试；其它更新继续执行。`.246` 上 WorkBuddy 仍占用的旧目录在 `--preview` 中被正确标为暂缓，本轮没有实际迁移该目录。

## 验证

- 完整 `TMPDIR=/tmp npm test`：3160 项，3128 通过、0 失败、32 跳过。32 项均要求 Windows 环境（包括飞书驱动保留编号列表正文）；本轮 Linux 测试没有将其计为通过。
- 发布专项 82/82 通过；四个包的发布预检、`npm run build:packages`、`npm pack --dry-run`、包入口、清单、schema、运行时版本和 `git diff --check` 通过。
- 四个最终候选从 registry 实际隔离安装，package-lock 完整性与发布候选一致；AUN Core、ABWeb、Manager 入口实例化成功；总包构建来源为本提交且 `dirty:false`，安装 Skill、迁移 Skill、中文说明及原生辅助程序哈希通过。
- `.246` 以独立目录安装四个固定候选包，验证后台启动、正常退出、重启、升级成功及健康检查失败后的回滚；在线正式后台仍健康、原有桌面进程和 AID 未触碰。升级测试中的 npm 版本查询和健康回调受控，因此这项不代表公网升级服务故障时的端到端验收。
- `.246` 随后直接从 npm registry 安装四个正式版本，锁文件、integrity、插件加载、构建提交和 Skill 入口通过。临时隔离安装目录已清理，报告保留在本机临时发布目录。
- `.246` 桌面交付文件夹 15 个文件哈希、安装 `--help`、安装 `--preview` 和迁移 `--preview` 均通过；未进行真实 Owner 安装、批准或本轮实际数据迁移。

上一正式来源标签及实际 registry tarball 的文件差异，以及包 integrity、shasum、文件大小、`.246` 运行结果和交付 ZIP 摘要，记录在[结构化发布清单](2026-12-09-core-bundle.json)。

本轮没有重启正式桌面 Agent，没有清理仍被 WorkBuddy 占用的旧目录，也没有实际改变 `.246` 正式后台或 AID。新用户安装、Owner 本人批准和真实目录迁移仍须由用户在桌面 Agent 上按说明执行。
