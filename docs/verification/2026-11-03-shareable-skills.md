# 共享技能方案 A 验收记录

验证日期：2026-11-03。分支：`feat/personal-assistant-extensions`；基线提交：`13adcc4`，本轮工作区尚未提交。环境：Linux、Node.js `v22.22.2`、npm `10.9.7`。本地验证包为 `agent-bridge-pa@1.0.5` 与 `agent-bridge-doubao@1.0.32`，未作为正式发布物发布。

对应[设计](../superpowers/specs/2026-11-03-shareable-skills-design.md)与[计划](../superpowers/plans/2026-11-03-shareable-skills.md)。

## 已实现范围

- 个人助理新增固定管理员分享目录 `skills.shareDir`，ABWeb 可回填、保存和清空，保留其他技能配置；两份 Schema 与运行时校验同步。
- `/assistant skill share <id>` 无需模型，将本用户个人技能的当前 `SKILL.md` 和 Markdown 引用导出为独立目录；不导出元数据、历史修订、用户习惯及会话。其他 Peer 可通过原有 `skills.readDirs` 读取。
- 同名目标拒绝覆盖，只读共享技能不能再次分享；读取完成后核对修订号，分享前后重新授权，失败清理本次创建的目录；引用先写、正文最后发布。
- 豆包新增 `skillDirs` 和普通任务命令 `/skill run <name> <任务>`；显式加载技能及引用，缺失、同名歧义、格式错误、损坏内容和不可读引用时拒绝发送。普通消息原样传递，个人助理的豆包模型来源入口不经过此命令。
- 豆包独立包包含共享读取模块并声明已有版本的 `yaml` 运行依赖；没有新增技能脚本执行器、在线分发服务或客户端安装器。
- 个人助理、豆包和 Claude CLI README 已说明配置及客户端发现边界。Claude Code 的个人/项目目录按官方技能文档核对；其他客户端由管理员按其规则安装，本轮未承诺自动发现或跨客户端工具兼容。

## 自动化验证

| 命令或检查 | 结果 |
| --- | --- |
| `npm run build` | 通过 |
| 新增定向回归：分享期间修订变化、豆包无效/损坏共享技能 | 2 项通过；修复前已分别确认失败 |
| `npm run build:packages` | 通过，独立包及内置副本重新构建 |
| `node --test` 运行 `personal-assistant-skills`、`personal-assistant-learning`、`personal-assistant-preferences`、`abweb-model-config`、`doubao-plugin`、`bundled-package` 六份编译测试 | 130 项通过、0 失败、0 跳过 |
| `npm test`（包含完整包构建） | 940 项：936 通过、4 跳过、0 失败；跳过均为既有 Windows 专用测试 |
| 两个包分别 `npm pack --dry-run --json` | PA 21 文件、豆包 14 文件；仅预期编译模块、清单、Schema、README 和 package.json，无本地配置、用户目录或 node_modules |
| 两包重新打包并隔离安装 | 在 `/tmp/agent-bridge-shareable-final-kjkiD1/install` 安装本地 tgz；两个实际入口可加载，PA Schema 含分享目录，豆包包可直接加载共享读取模块及 YAML 依赖 |
| 安装产物最小闭环 | PA 包的存储及技能库保存正文/引用后分享；豆包包读取同一标准技能；豆包插件通过注入客户端接收带正文、引用和任务的提示，普通任务保持原文 |
| 独立代码复核 | 并发分享问题已修复；复核当前修复未发现新的确定问题，全量验证由主流程完成 |
| `git diff --check` | 通过 |

完整测试日志：`/tmp/agent-bridge-shareable-skills-full-test.log`；专项日志：`/tmp/agent-bridge-shareable-skills-focused-test.log`。临时日志和安装目录不提交到仓库。

## 使用路径

1. 管理员在 daemon 主机创建分享目录，在 ABWeb 个人助理配置中设置“技能分享目录”。
2. 用户发送 `/assistant skill share personal/daily-summary`；仅发布自己的该项技能。
3. 其他个人助理配置 `skills.readDirs`，豆包配置 `skillDirs` 指向分享根目录；豆包发送 `/skill run daily-summary 整理今天工作`。
4. Claude Code 普通聊天将单个技能目录复制到 daemon 用户的 `~/.claude/skills/` 或插件工作目录的 `.claude/skills/`，按客户端规则加载；个人助理选 Claude CLI 作模型来源时，继续由个人助理负责读取并传入技能上下文。

Claude Code 发现位置参考：[官方技能文档](https://code.claude.com/docs/en/skills)，核对日期 2026-11-03。

## 验证边界

本轮没有连接 `.246`、真实 AUN、真实豆包或 Claude CLI，也没有做 Windows 真机、客户端原生发现、npm 发布或远程部署验收；没有提交、推送或合并到 main。本地注入客户端只验证桥接收到的提示，不证明真实模型遵循了技能。

分享格式兼容不等于各客户端工具环境一致；技能正文与引用可能含有用户主动写入的个人信息，分享前须由用户检查。默认导出权限仅面向 daemon 用户，跨系统用户访问需要管理员配置。更新个人技能不会自动同步已分享副本，同名目标需管理员处理；强制结束进程可能留下未完成目录。宿主不执行技能脚本，外部客户端的原生工具权限仍由其自身控制。
