# 其余桌面 Agent 的 Ability 接入实施计划

> 执行方式：按本计划逐项在当前 `main` 工作区完成，沿用已确认的 WorkBuddy 方案，不另建工作树。

**目标：**让豆包、千问办公、DSH、DSH Chrome、ZCode、ChatGPT 具备与 WorkBuddy 相同的能力注册、源码模板生成和 AUN 能力接入方式。

**架构：**复用 `PluginAbility`、`mab ability add`、PluginManager 和 AUN 的发布、发现、认证及逐次确认链路。每个插件维护独立的 `ability/generated` 清单，已实现的 readiness 默认注册，新增模板默认禁用；DSH Chrome 使用独立注册表，避免继承 DSH 的业务能力。命令根据所选插件的源码注册目录工作，新增符合约定的插件无需再次修改 CLI。

**技术栈：**TypeScript、Node.js 内置测试、既有 npm 打包脚本；不增加依赖。

依据：`docs/ability-open-protocol-v1.md`、`docs/superpowers/specs/2026-11-03-workbuddy-ability-skill-example.md`。本次是既有 WorkBuddy 第一阶段机制的横向扩展；聊天、图片、视频等仍走现有自然语言任务入口，不将未实现的专用 handler 声明为机器能力。

## 一、影响范围

| 位置 | 调整内容 |
|---|---|
| `src-ts/ability-command.ts`、`src-ts/cli-commands.ts` | 移除只允许 WorkBuddy 的限制并更新主帮助；校验插件 ID、源码目录及插件专属清单；保留锁、重复检测和失败回滚 |
| `src-ts/plugins/{doubao,qwenwork,dsh,zcode,chatgpt}/ability/` | 增加独立生成清单、注册模块和能力工厂，保留既有 readiness 契约 |
| 上述五个插件的 `index.ts` | 使用能力工厂，确保启用后的扩展项实际进入插件能力列表 |
| `src-ts/plugins/dsh-chrome/ability/`、`index.ts` | 复用 DSH 的 readiness，单独装配 Chrome 扩展项，不引入 DSH 扩展项 |
| `tests-ts/ability-command.test.ts` | 覆盖各插件生成、禁用、启用及执行；插件间相同 path 隔离；错误清单拒绝 |
| `tests-ts/agent-ability.test.ts` | 验证六个插件的扩展项接入实际实例；DSH Chrome 独立注册 |
| `tests-ts/bundled-package.test.ts` | 验证独立包与内置包均包含各自生成注册入口，并可加载 |
| `docs/desktop-agent-ability.md`、`README.md` | 提供命令、源码目录、能力路径、AUN 发布及 Peer 调用说明，明确未验收边界 |

## 二、先补回归测试

- [x] 将现有源码夹具扩展为可选择插件，并复用真实能力源码。
- [x] 对六个插件逐项测试 `mab ability add <plugin> agent/example/read --name 示例读取`，先断言当前实现失败。
- [x] 测试禁用草稿不进入能力列表；替换为实际返回结果的 handler 并启用后，编译并执行能力得到预期结果。
- [x] 测试两个插件可使用相同 path，清单和写锁彼此隔离；错误插件清单拒绝写入。
- [x] 对真实插件实例注入生成能力，验证工厂调用和 DSH Chrome 注册隔离。

专项命令：

```bash
npm run build
node --test dist/tests-ts/ability-command.test.js dist/tests-ts/agent-ability.test.js
```

预期：新增用例先因仅支持 WorkBuddy 或缺少注册入口失败；实施后全部通过。

## 三、最小实现

- [x] 将 `addWorkbuddyAbility` 改为接收 `plugin` 的通用内部函数，清单 schema 使用 `mab.${plugin}-abilities.v1`，继续接受原 WorkBuddy 清单，不迁移数据。
- [x] 插件 ID 必须符合 `/^[a-z][a-z0-9-]*$/`；只有源码仓库中已存在完整 `ability/generated` 注册目录时才生成，不在全局安装目录创建伪模板。
- [x] 五个现有能力模块添加与 WorkBuddy 相同的装配函数：`return [createReadinessAbility(health), ...createGeneratedAbilities()]`，插件实例使用该函数。
- [x] DSH Chrome 覆盖父类能力列表，装配自身的 generated 注册表；仅复用 DSH 的 readiness 工厂。
- [x] 每个空清单保留 `entries: []`；模板仍 `enabled = false`，实现并验证后才可启用，发布仍要求 Owner 显式选择。

## 四、文档和交付验证

- [x] 更新使用文档与 README，列出六个插件命令，解释逻辑 path、本地目录和 FS L1/L3 的关系。
- [x] 运行专项测试、`npm test`、`npm run build:packages`、`git diff --check`。
- [x] 独立目录加载各待交付包，核对 readiness 和生成注册入口；不依赖源码树加载成功。
- [x] 在验证记录中记录命令、通过/跳过数量和真机验收状态。未执行的 Peer 真机调用不能标为通过。
- [x] 仅提交本任务文件，中文 Git 提交；保留工作区原有个人助理 schema 等无关改动。

本轮不发布 npm 或变更远程桌面进程。后续发布时须单独执行 `AGENTS.md` 的版本比较、完整测试、隔离安装及指定主机的真实 Peer 闭环门槛。
