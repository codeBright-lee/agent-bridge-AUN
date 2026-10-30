# 个人助理技能与用户习惯实现计划

> **执行要求：**使用 `subagent-driven-development` 按任务实现并复核；独立任务通过 `dispatching-parallel-agents` 在不同 worktree 工作，依赖任务顺序集成。步骤使用复选框记录结果。

**目标：**让现有个人助理按真实 AUN Peer 保存习惯、加载自定义技能，并从已完成流程中生成可复用技能。

**架构：**继续使用 `personal-assistant` / `agent-bridge-pa`，复用请求管理能力、插件数据目录和现有六轮八次工具调用循环。核心提供只读调用者身份；偏好和技能按用户哈希隔离；所有模型来源使用相同的宿主工具与资料。

**技术栈：**TypeScript、Node.js 22、现有 Ajv、Node 测试运行器；技能 YAML 使用当前已安装的 `yaml` 2.9.1，并显式声明为运行依赖。

**设计依据：**[已确认设计](../specs/2026-10-30-personal-assistant-skills-memory-design.md)。

**基线：**功能分支 `feat/personal-assistant-extensions`，设计提交 `0bcf198`；仅在该分支集成，不合回 `main`，不推送、发布或部署。

## 接口与并行边界

四个独立 worktree 从本计划提交创建。各 agent 只提交所属文件，由协调者顺序 cherry-pick；不得在主工作区或其他 agent 的 worktree 改文件。模型运行接入任务必须在存储任务集成后开始。

| 任务 | 文件归属 | 依赖 |
| --- | --- | --- |
| 一：可信调用者 | `src-ts/plugin.ts`、`src-ts/plugin-manager.ts`、`tests-ts/plugin-manager.test.ts` | 无 |
| 二：私有存储与偏好 | 新增 `personal-storage.ts`、`preference-memory.ts` 及两份专项测试 | 无 |
| 三：技能库 | 新增 `skill-store.ts`、`skill-files.ts`（需要时）及专项测试 | 二的接口；开发可按下文接口独立进行，集成后编译验证 |
| 四：网页和配置 | 两份个人助理 Schema、ABWeb 的 `app.ts`/`index.html`、`abweb-model-config.test.ts` | 无 |
| 五：运行接入 | 个人助理 `index.ts`、`model-client.ts`、`tools.ts`，新增 `learning-runtime.ts`/`learning-commands.ts` 及专项集成测试 | 一、二、三 |
| 六：分发与总验收 | 包依赖/锁文件、README、构建验证、计划状态与验收文档 | 全部 |

任务二提供的固定接口如下；若发现必须修改，先告知协调者并同步任务三和任务五，不能各自定义不同版本：

```ts
export interface PersonalCaller { channel: "aun"; peerId: string }
export class PersonalStorage {
  constructor(dataDir: string, caller: PersonalCaller, authorize: () => Promise<unknown>);
  read(path: string, maxBytes?: number): Promise<string | undefined>;
  list(path: string): Promise<Array<{ name: string; directory: boolean }>>;
  update<T>(path: string, build: (current: string | undefined) => { content: string; result: T }): Promise<T>;
  replaceDirectory<T>(path: string, build: (current: Readonly<Record<string, string>>) => { files: Record<string, string>; result: T }): Promise<T>;
}
```

`PersonalStorage` 内部定位 `users/sha256(channel + "\0" + peerId)`；所有路径必须是该目录内的相对路径。读写均重新执行 `authorize`；所有实例共享按规范数据目录键控的写入队列，排队后和发布前再次授权。只对本插件个人资料计数：最多 512 用户、256 MiB（含技能上一版）。拒绝路径穿越、符号链接跳出、超大文件和不受控递归。原子文件替换；技能目录整体暂存后发布，失败恢复旧目录，不让读者看到半份新技能。

任务二偏好接口：

```ts
export interface PreferenceEntry {
  id: string; fact: string; state: "active" | "candidate";
  evidence: string; sessionId: string; revision: number; createdAt: string; updatedAt: string;
}
export interface MemoryWriteInput {
  action: "save" | "forget"; id?: string; fact?: string; evidence?: string; revision?: number;
}
export interface PreferenceEvidence { task: string; sessionId: string; explicit?: boolean }
export class PreferenceMemory {
  constructor(storage: PersonalStorage);
  list(): Promise<PreferenceEntry[]>;
  write(input: MemoryWriteInput, evidence: PreferenceEvidence): Promise<PreferenceEntry | { removed: string }>;
  confirm(id: string): Promise<PreferenceEntry>;
  forget(id: string): Promise<{ removed: string }>;
}
```

`explicit` 只能由命令处理器设置，模型不能传入。自然语言保存时依据必须是本轮原始用户输入的真实片段；长期明确表述生效、推断或临时表述为候选；无依据则拒绝。更新携带旧修订号，精确重复去重；32 条与 2000 Unicode 字符上限，失败不覆盖旧内容。删除自然语言入口必须有用户当前明确删除表达，不能由技能或工具结果触发。

任务三技能接口：

```ts
export interface SkillSummary {
  id: string; name: string; description: string; source: "personal" | "shared";
  state: "draft" | "active" | "disabled"; revision: number; verified: boolean;
}
export interface SkillSaveInput { name: string; content: string; references?: Record<string, string>; revision?: number }
export interface SkillEvidence { sessionId: string; source: "user" | "agent"; activate: boolean; verified: boolean }
export interface SkillDocument extends SkillSummary { content: string; references: string[] }
export class SkillStore {
  constructor(storage: PersonalStorage, options: { readDirs: string[]; enabled: boolean; learnMode: "draft" | "auto" | "off" });
  list(query?: string): Promise<SkillSummary[]>;
  read(id: string, file?: string): Promise<SkillDocument>;
  save(input: SkillSaveInput, evidence: SkillEvidence): Promise<SkillSummary>;
  setEnabled(id: string, enabled: boolean): Promise<SkillSummary>;
  restore(id: string): Promise<SkillSummary>;
  reload(): Promise<void>;
}
```

技能宿主证据不接受模型传入的状态或验证布尔值。首期 `verified` 表示本次生成依据中存在真实成功工具结果，不能声称所有未来执行场景已验证；界面和说明需保持这个含义。共享技能被停用后仅影响当前用户。引用只读取 `references/` 下的 Markdown，禁止执行脚本、模板命令和依赖安装。

## 任务一：可信调用者

- [x] 在管理能力回归中增加 `getCaller()`：有效请求得到真实 Peer；传入正文里的 Peer 不能覆盖；结束、撤权、取消、重载后拒绝。现有伪通道、HTTP relay 和转交管理对象测试继续通过。

```ts
assert.deepEqual(await request.management.getCaller(), { channel: "aun", peerId: "admin.agentid.cn" });
await assert.rejects(ended.management.getCaller(), /请求已结束|撤销|取消/);
```

- [x] 运行新测试，确认实现前失败；记录失败原因而不是依赖未执行的断言。
- [x] `RequestManagement` 增加可选 `getCaller?(): Promise<{ channel: "aun"; peerId: string }>`，新核心始终提供；实现中调用原 `allowed()` 并检查请求取消信号。可选声明保留旧插件和测试替身兼容。
- [x] 运行 `npm run build && node --test dist/tests-ts/plugin-manager.test.js`，预期 0 失败；执行 `git diff --check`。
- [x] 提交：`新增管理请求可信调用者接口`。

## 任务二：私有存储与习惯保存

- [x] 先写 `tests-ts/personal-assistant-personal-storage.test.ts` 和 `tests-ts/personal-assistant-preferences.test.ts`，覆盖跨实例并发、路径隔离、取消后不落盘、写盘失败保留旧内容、损坏文件与容量上限。

```ts
const storage = new PersonalStorage(dataDir, { channel: "aun", peerId: "one.agentid.cn" }, async () => undefined);
const memory = new PreferenceMemory(storage);
const entry = await memory.write({ action: "save", fact: "用户偏好简短回复", evidence: "以后回复短一点" }, { task: "以后回复短一点", sessionId: "s1" });
assert.equal((entry as PreferenceEntry).state, "active");
assert.equal((await new PreferenceMemory(new PersonalStorage(dataDir, { channel: "aun", peerId: "two.agentid.cn" }, async () => undefined)).list()).length, 0);
```

- [x] 运行专项测试确认缺失模块导致失败，再实现前文固定接口。`memory.json` 使用版本化对象及条目，未知额外字段不进入模型；损坏内容只返回固定中文错误，不回显原始内容。
- [x] 更新时修订号匹配、保留创建时间；`confirm` 只提升本人候选；明确命令可直接设置，推断不会自动覆盖原 active 记录。模型证据检查不能仅依赖模型自报 `state`。
- [x] 存储保证：目录 0700、文件 0600（Windows 使用平台支持方式），临时文件独占创建；技能上一版保存在技能目录内部，不误算进原会话历史。
- [x] 运行 `npm run build && node --test dist/tests-ts/personal-assistant-personal-storage.test.js dist/tests-ts/personal-assistant-preferences.test.js`，预期 0 失败；`git diff --check`。
- [x] 提交：`新增个人助理私有偏好存储`。

## 任务三：技能文件与加载

- [x] 写 `tests-ts/personal-assistant-skills.test.ts`，覆盖标准 YAML、中文描述、畸形元数据、名称冲突、受控共享扫描、跨用户停用、引用越界与符号链接。

```ts
const content = '---\nname: daily-summary\ndescription: 整理当日工作。\n---\n# 每日小结\n调用 sessions_today 后根据真实结果作答。\n';
const saved = await skills.save({ name: "daily-summary", content }, { source: "agent", sessionId: "s1", activate: false, verified: false });
assert.equal(saved.state, "draft");
assert.equal((await skills.setEnabled(saved.id, true)).state, "active");
assert.equal((await skills.read(saved.id)).content, content);
```

- [x] 在任务二接口尚未存在时可用临时类型检查定位依赖，但不能把测试替身当最终验证；集成后运行真实存储测试。
- [x] 实现固定 API，使用 `yaml` 解析 frontmatter；个人技能 `personal/<name>`，共享技能 `shared/<规范目录哈希>/<name>`，裸名称歧义明确拒绝。共享技能的文件只读，不做模板预处理。
- [x] 实现 50 技能/用户、16 KiB 正文、32 KiB/引用、8 引用、256 KiB/技能、8 共享目录、512 技能/目录、8 MiB 共享元数据限制；损坏技能单独标记或报告，不阻塞其他条目和聊天。
- [x] 更新检查 `revision`，保存上一版；整目录发布并可恢复。自动来源按 `draft/auto/off` 决定最终状态，共享目录不能写。
- [x] `npm run build && node --test dist/tests-ts/personal-assistant-skills.test.js`，预期 0 失败；`git diff --check`。
- [x] 提交：`新增个人助理技能目录与版本保存`。

## 任务四：配置与 ABWeb

- [x] 先扩展 `abweb-model-config.test.ts`，模拟开启/关闭技能、切换学习模式、编辑只读目录和习惯保存模式，断言 PATCH 只包含改变的配置；原密钥与模型选择测试不变。
- [x] 两份 Schema 增加 `skills.enabled`、`skills.learnMode`、`skills.readDirs`、`memory.mode`，使用设计中的默认值，`additionalProperties: false`，最多 8 路径且不允许空路径。跨平台规范绝对路径最终由插件运行校验，不用只支持 POSIX 的正则误拒 Windows。
- [x] 在原个人助理配置对话框增加中文“技能与习惯”字段；不创建新页面。保留原对象未知字段，不提交脱敏密钥，不因为打开表单就覆盖旧配置。
- [x] 运行 `npm run build && node --test dist/tests-ts/abweb-model-config.test.js dist/tests-ts/abweb-cli.test.js`，预期 0 失败；提交生成的 `app.js` 与源码一致版本。
- [x] `git diff --check`，提交：`新增个人助理技能与习惯网页设置`。

## 任务五：命令、工具与模型接入

- [x] 新增专项 `tests-ts/personal-assistant-learning.test.ts`，用可控模型响应测试真实插件入口，不只测工具函数；先跑出失败。
- [x] 在 `learning-commands.ts` 确定性解析并执行设计中的所有 skill/memory 命令；无模型可 list/read/reload/enable/disable/restore/set/confirm/forget。`learn/run` 进入原模型路径，当前用户原始请求保留作为依据，不能把拼接的技能提示当成用户原话。
- [x] 在 `learning-runtime.ts` 组合每请求的 `PersonalStorage`、`PreferenceMemory`、`SkillStore`，调用 `getCaller` 重新授权；不修改插件级“当前用户”。旧核心或没有 dataDir 时只关闭新增功能，输出明确能力提示，不创建全局空间。
- [x] 工具表增加五个名称，参数禁止指定用户/路径根/验证状态；`responseSchema` 从同一工具名表派生，直接 API、Claude 与通用插件都使用同一工具定义。

```ts
const names = toolDefinitions().map(tool => tool.function.name);
for (const name of ["skills_list", "skill_read", "skill_save", "memory_read", "memory_write"]) assert.ok(names.includes(name as never));
assert.throws(() => parseToolArguments("memory_write", '{"action":"save","fact":"偏好","peerId":"other"}'));
```

- [x] 给 `complete` 增加可选的请求级学习上下文，不把本轮 runtime 写回全局配置；每轮注入生效偏好和最多 8 KiB 技能目录，草稿不参与自动选择。技能正文必须按需读取且作为低优先级参考，不改变原白名单。
- [x] 在同一模型工具循环中记录实际成功的执行工具结果，用于技能 `verified` 与 auto 启用。单纯读技能、写偏好、模型声称成功不算执行验证；全局会话与 Owner 资料结果不用于自动提炼。保留六轮八调用上限，不新增后台请求。
- [x] 普通自然语言明确偏好通过工具保存；系统提示要求区分长期表述、临时要求与候选；状态由宿主校验。若模型未保存不能回复假成功。已忘记条目不从旧历史自动回填。
- [x] 覆盖 `/new`、重载、更换模型来源后偏好与技能保留、不同 Peer 隔离；覆盖技能 run 的真实 `agents_call` 或 `sessions_today` 调用，禁止绕过来源授权。复查修订：执行验证依据仅限 `agents_call` 真实调用白名单 Agent 并取得结果，`sessions_today` 等只读查询不作为技能执行验证。
- [x] `npm run build && node --test dist/tests-ts/personal-assistant*.test.js dist/tests-ts/platform-integration.test.js dist/tests-ts/model-provider-cancellation.test.js`，预期 0 失败；`git diff --check`。
- [x] 提交：`接入个人助理技能学习与偏好工具`。

## 任务六：分发、复核与总验收

- [x] 根包和个人助理独立包显式声明 `yaml`，更新对应锁文件；不更新无关依赖、不进行 npm 发布。保持运行清单与包版本一致，兼容性通过可选能力检测保证旧核心仍保留原功能。
- [x] README 写中文命令、默认值、数据归属、forget 的范围和共享目录可见性；设计文档标注已确认并链接计划，另写本次验收记录，区别自动化覆盖和未执行的真机验证。
- [x] 每个独立实现完成后先进行规格复核，再进行代码质量复核；发现的问题由实现者修正。所有任务集成后再进行一次端到端审查，不能仅相信 agent 汇报。
- [x] 在功能分支顺序运行专项测试、`npm test`、`npm run build:packages`；全量应 0 失败，Windows 跳过项说明运行环境原因。
- [x] `npm pack --dry-run` 检查个人助理包包含新增模块且依赖齐全；在隔离临时目录实际安装本地打包产物并加载入口，验证技能工具及偏好命令，无发布和远程连接。
- [x] `git diff --check`，检查分支无混入主工作区改动，提交最后文档与必要修复；不合并到 main、不推送。

## 执行记录

- [x] 用户确认设计并授权本分支多子 agent 实现。
- [x] 计划提交（`09fd207`，含任务拆分与固定接口）。
- [x] 任务一通过规格和质量复核（提交 `9cb348d`，已集成并随本次专项测试复核）。
- [x] 任务二通过规格和质量复核（提交 `abbc65d`，已集成并随本次专项测试复核）。
- [x] 任务三通过规格和质量复核（提交 `e29b515`，已集成并随本次专项测试复核）。
- [x] 任务四通过规格和质量复核（提交 `bb14db8`，已集成并随本次专项测试复核）。
- [x] 任务五通过规格和质量复核（提交 `4a0c919`，已集成并随本次专项测试复核）。
- [x] 全量测试、分发验证和最终复核通过（原协调进程在任务五集成前中断，本次接续集成 `4eb7623`、`4a0c919` 并补齐任务六验收，见[验证记录](../../verification/2026-10-30-personal-assistant-skills-memory.md)）。
