# 个人助理技能与用户习惯验证记录

验证日期：2026-10-30；本轮复查日期：2026-11-02。运行环境：Node.js v22.22.2、npm。本记录对应分支 `feat/personal-assistant-extensions`，核心版本 `1.0.76`、个人助理插件包 `agent-bridge-pa@1.0.5`。

本分支按[实现计划](../superpowers/plans/2026-10-30-personal-assistant-skills-memory.md)由多子 agent 并行实现后顺序集成。原协调进程在任务五集成前中断；本次接续将任务五提交 `4a0c919`（运行接入）和技能分支收尾 `4eb7623`（引用路径深度限制）cherry-pick 回集成分支，并补齐任务六的分发验证与本记录。两个 cherry-pick 均无冲突，集成分支未混入主工作区改动。

## 自动化验证

| 命令 | 结果 |
| --- | --- |
| `npm run build` | TypeScript 编译通过 |
| 专项测试：`node --test` 依次运行 `personal-assistant-learning`、`personal-assistant-personal-storage`、`personal-assistant-preferences`、`personal-assistant-skills`、`personal-assistant-extensions`、`personal-assistant-coordination`、`plugin-manager`、`personal-assistant` | 当前复查：168 项通过（含复查回归）、0 失败 |
| `npm test`（含完整构建） | 当前复查：931 项，927 通过、4 跳过、0 失败 |
| `npm run build:packages` | 插件包构建通过 |
| `npm pack`（`packages/personal-assistant`，在隔离临时目录） | `agent-bridge-pa-1.0.5.tgz`，21 个文件；包含 `learning-commands.js`、`learning-runtime.js`、`personal-storage.js`、`preference-memory.js`、`skill-files.js`、`skill-store.js` 等新增模块及 manifest、schema、README；无本地配置或 `node_modules` |
| 隔离目录安装加载（`/tmp` 独立工程 `npm install` 本地 tgz） | 入口正常加载，`PersonalAssistantPlugin`、`learning-commands`、`learning-runtime`、`PersonalStorage`、`PreferenceMemory`、`SkillStore` 均可访问；manifest 版本 `1.0.5` 与包一致；schema 含 `skills`（enabled/learnMode/readDirs）与 `memory`（mode）；依赖声明 `yaml@2.9.1` |
| 无模型命令冒烟（安装产物直接调用） | `memory set` 路径写入并读出 active 条目；`skill save` 生成 `personal/daily-summary` 草稿，`enable` 后 `read` 内容一致 |
| `git diff --check` | 通过 |

`npm test` 的 4 个跳过项均为仓库既有的 Windows 专用测试，当前 Linux 环境按原设计跳过。

## 代码复查修复

只读复查发现 4 项行为问题，已修复并补充回归测试；复审后第二轮继续修复 3 项缺口，第三轮修复模型删除与容量判断两个边界问题：

**第一轮：**

1. 按 ID 把偏好改成另一条记录的既有事实时，原先静默返回已有记录而旧记录仍生效；现在明确报错“已存在相同内容的偏好记录”，由用户改为更新或删除该记录。
2. 相反的长期偏好并存：第一轮仅通过系统提示和工具说明引导模型更新原记录（行为引导，非系统保证）。
3. 同一共享目录内同名技能从列表静默消失：现在诊断会报告冲突（含完整 ID 与数量）并说明需管理员删除或重命名；读取被隐藏技能时错误提示同名冲突并指向 warnings。
4. `learnMode: "auto"` 的成功执行依据收窄：仅 `agents_call` 真实调用白名单 Agent 并取得结果计入；只读查询（`sessions_today`、`sessions_command`、`ability_call`）与异步派活（`coordination_dispatch` 返回 pending 不代表完成）均不计入。`coordination_dispatch` 依赖 EvolCore CLI，属参考工程，不能作为执行验证依据，也未新增任何对其 CLI 的直接调用。
5. 设计文档状态更新为已实现并链接验收记录；“当前版本不能直接使用”“不新增解析依赖”“ABWeb 后续增加”等过时表述已按实际实现修订。

**第二轮（复审缺口）：**

6. 相反偏好改为存储层硬保证：保存生效偏好时按保守反义词表（回复长度、语言、格式、组织顺序、语气风格五个维度）检测与既有生效偏好的语义冲突，模型路径直接拒绝并提示更新原记录；用户明确命令（`/assistant memory set`）视为当场修正，自动更新同维度原记录而不新增相反条目。词表保守，未覆盖的表述仍依赖模型提示引导与人工确认。
7. 技能 `verified` 的含义收窄并在工具说明、学习提示和文档中写明：仅代表保存该技能的请求中曾成功调用白名单 Agent（`agents_call` 取得结果），不代表技能流程已按正文完整执行验证。标记是请求级的，一次成功 Agent 调用后保存的另一技能也会携带该标记；因此 `learnMode: "auto"` 的自动启用也应理解为弱证据。
8. `memory_write` 的 forget 分支补充修订号校验：模型删除路径携带读取时的 `revision`，并发更新后旧请求的过期修订号删除被拒绝；明确命令入口（`/assistant memory forget`）不带修订号，直接删除。回归测试覆盖过期修订号拒绝与当前修订号成功删除。

**第三轮（2026-11-02）：**

9. 模型删除路径缺少 `revision` 时明确拒绝，不能绕过修订号校验；明确命令入口仍允许不带修订号删除。回归测试同时覆盖缺少、过期和有效修订号，以及明确命令删除。
10. 偏好达到 32 条时，明确命令修正同一反义维度仍替换原记录；容量检查移动到确定替换目标之后，普通新增仍按 32 条上限拒绝。回归测试覆盖满容量下保留原 `id`、修订号递增且总条数不变。

## 覆盖的个人助理路径

- 请求级可信调用者：有效 AUN 请求返回真实 Peer，正文伪造 Peer 无效；请求结束、撤权、取消、重载后拒绝。
- 私有存储：按 Peer 哈希隔离用户目录，跨实例写队列、路径穿越与符号链接拒绝、容量上限、损坏文件固定中文错误、取消后不落盘、失败保留旧内容。
- 偏好保存：明确表述直接生效、推断为候选，修订号并发控制，候选确认与忘记，跨用户互不可见。
- 技能库：YAML frontmatter 校验、引用路径限制（含深度 5 段限制）、共享目录只读扫描、跨用户停用、上一版保存与恢复、`draft/auto/off` 学习模式。
- 运行接入：五个新模型工具（`skills_list`、`skill_read`、`skill_save`、`memory_read`、`memory_write`）复用原六轮八次循环；工具参数拒绝指定用户、路径根和验证状态；`/assistant memory`、`/assistant skill` 确定性命令无需模型；`/new`、重载、更换模型来源后资料保留。
- ABWeb 配置：原配置对话框新增“技能与习惯”字段，PATCH 仅提交改变项，不回传脱敏密钥。

## 未执行

未连接真实 AUN Gateway、真实模型服务或 `skills.readDirs` 指向的真实共享目录；未在 Windows 或指定测试主机运行；未发布 npm 包，未部署 `.246`，未合并到 `main`，未推送远程。`learnMode: "auto"` 的真实执行验证依赖实际工具成功结果，目前仅由本地可控模型测试覆盖。
