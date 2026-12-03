# WorkBuddy npm 安装 Skill 实施计划

用户已确定交付为标准 Skill，执行脚本放在技能内部，后台和插件直接从 npm 获取，不再附带旧版后台载荷。在 `.246` 保留配置和身份卸载旧安装，再由 WorkBuddy 执行一次安装。

## 实现边界

- 新增 `skills/agent-bridge-install/SKILL.md` 与 `scripts/install.cjs`；打包时加入已有安装器编译文件和 Windows 系统辅助程序。
- 新增 `installer/node/npm-install.ts`，复用 `WindowsBridge`、`AutomaticSetup` 和 `ConsoleWizard`。使用本机 Node.js/npm，先下载 `mu-agent-daemon@latest` 并校验，再切换后台。安装后用现有更新 API 获取新版插件，续装、审批和已有绑定复用原实现。
- 下载和校验失败不停止旧后台；切换后健康失败恢复旧载荷和启动入口。不清除用户配置、AID、会话或 WorkBuddy。
- Skill ZIP 不包含 Node.js、npm、后台和任何插件版本；运行时从本机复制到安装目录，避免依赖技能目录及 WorkBuddy 临时运行时长期存在。
- 现有 MSI、离线 ZIP 和卸载器继续可用；本轮不修改或发布 npm 包。

## 验证与交付

1. 增加 npm 安装入口回归，先确认缺少新功能时失败，再实现参数、Owner 检查、npm 暂存下载、载荷切换与错误处理。
2. 增加 Skill ZIP 文件清单验证，确认只有技能、执行工具及可追溯清单，不含旧后台、插件和运行时。
3. 运行相关专项、完整 `npm test`、构建和 `git diff --check`，仅提交本轮文件。
4. 在 `.246` 先做不改动旧安装的预检，备份配置及启动信息。按原安装方式保留数据卸载，确认后台和启动任务已退出。
5. 通过真实 WorkBuddy 桌面任务调用新 Skill，核对 npm 实装版本、后台健康、启动任务、AID 归属与办公绑定，补充重启和回滚路径验收。任何失败保留证据并停止交付，必要时恢复备份。
6. 保存验收记录，交付可直接导入的 Skill ZIP。
