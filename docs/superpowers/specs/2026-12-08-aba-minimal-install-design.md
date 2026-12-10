# ABA 统一命令与最小安装设计

用户已确定：主包为 `agent-bridge-aun`，AUN 插件为 `agent-bridge-auncore`，短命令由 `mab` 改为 `aba`。主包只发布后台和安装维护工具；AUN、ABWeb 与 `agent-bridge-manager` 作为独立包安装，不携带插件副本。桌面插件按本机实际安装情况联网下载；AUN 身份、后台状态、安装器配置和令牌统一迁入 `~/.agent-bridge`，旧 `.mab` 文件迁移并保留冲突副本。

## 交付边界

主包发布清单只包含后台运行文件和安装维护工具，排除测试、插件副本、图谱缓存及其它插件实现。AUN、ABWeb 和 manager 由普通安装流程通过现有插件 API 安装到状态目录；已有后台可以单独运行 `plugins.cjs install` 或 `plugins.cjs uninstall`。后台复用已有 WorkBuddy 路径查找逻辑，将纯路径函数放在共享模块，避免为检测而加载插件。插件仍可独立构建和测试。

在线 Skill 与离线向导使用同一桌面发现流程：查询已有插件配置与就绪情况，结合 Windows 已安装应用和文件路径探测；只为实际检测到且尚未安装的桌面 Agent 调用现有 npm 安装 API。已经安装、配置或关联的插件不删除，不重复安装。单项下载失败保留日志、继续其它客户端，安装结果标记为部分完成。DSH Chrome 不自动关联。

提供者自动发现不得绕过上述边界：缺少桌面应用的桌面插件不自动下载；非桌面可选插件由用户显式安装。已有插件的信任及升级策略保持有效。

## 命令与安装授权

新增 npm `aba` 入口，帮助、页面、发布的技能及现行文档使用 `aba`。新安装登记 `aba` 启动任务；升级核验旧 `mab` 任务归属后迁移，保留回滚及卸载清理能力。旧文件路径、协议字段、会话 ID 不因改名而改变。

Skill 首次一次性收集 Owner AID、是否允许必要的 WorkBuddy 重启及自启选择，使用完整命令执行并沿用已授权参数重试，不逐个阶段重复询问。Windows 普通用户安装优先，只有启动任务确实需要管理员权限时请求 UAC。不能承诺或绕过 WorkBuddy 自身的工具审批和系统策略；AUN Owner 的协议批准仍须真实完成。

Windows 辅助程序保持原有进程身份核验、SID、注册表和 UAC 能力，通过去除符号和体积优化缩小，不增加运行库依赖。

## EvolCore 身份目录边界

只修改本仓库，不修改 EvolCore 工程。EvolCore 的 `EVOLCORE_HOME` 默认是 `~/.evolcore`，其 AUN 身份库与其它 EvolCore 数据共用该根目录。若旧版 Agent Bridge AUN 配置把 `aun_path` 指向此处，新版本首次启动时读取 Agent Bridge 自己的 `created_aids` 和旧版 `created-aids.json` 创建账本，只迁移这些账本明确记录的 `AIDs/<AID>` 子目录；迁移成功后删除对应源子目录。EvolCore 创建或未在本工程账本记录的 AID、`.evolcore` 根目录及共享文件全部留在原处。目标冲突时停止而不覆盖。WorkBuddy 安装 Skill 升级到新后台后会在首次启动自动执行，不要求用户人工挑选身份或逐项确认。

## 验证与追溯

先增加打包文件清单、按需安装、部分失败续装、命令迁移和技能内容的回归，再实现。运行专项、完整 `npm test`、`npm run build:packages`、隔离实际安装/加载及 `git diff --check`。验证后提交源码，再在 `.246` 部署对应提交的隔离载荷验证真实 Windows helper、`aba`、基础插件和桌面探测；不替换其它主机或发布 npm。交付 Skill ZIP、版本和 SHA-256，记录仍未完成的真实审批/对话验收。
