# Agent Ability 能力上报实现计划

> 状态：待实施；本次仅整理和提交文档，不执行下列代码变更。
> 执行时使用 `executing-plans` 按任务逐项验证，复选框只在对应验证通过后勾选。

**目标：** 让各桌面 Agent 插件声明自己的 readiness 能力，由 AUN 在获得明确发布授权后完成索引发布、在线发现及 readiness 调用闭环。

**架构：** 以[开放协议](../../ability-open-protocol-v1.md)和[项目设计](../specs/2026-11-02-agent-ability-reporting-design.md)为依据，在核心 `Plugin` 接口增加可选 `abilities`，每项包含协议定义及 handler。各 Agent 在自己的 `ability/index.ts` 导出定义，handler 复用现有 health；AUN 复用当前连接和 storage，实现规范 L1/L3 发布及专用 Ability 入站分流。旧插件没有声明时返回空列表。

**技术栈：** TypeScript、Node.js `node:test`、现有 AUN storage、npm 打包脚本。

---

### 任务 1：增加核心 Ability 类型和插件上下文读取接口

**文件：**

- 修改：`src-ts/plugin.ts`
- 修改：`src-ts/plugin-manager.ts`
- 测试：`tests-ts/plugin-manager.test.ts`

- [ ] **步骤 1：先写失败测试**

新增一个最小测试插件，设置 `abilities`，在管理器启动后通过注入的 `PluginContext.listPluginAbilities("sample")` 读取能力元数据，通过 `PluginContext.callPluginAbility` 精确调用对应 handler；没有该属性的旧插件返回空数组。

- [ ] **步骤 2：运行测试确认失败**

```bash
npm run build --silent && node --test dist/tests-ts/plugin-manager.test.js
```

预期：TypeScript 类型或测试行为失败，因为上下文尚无能力读取函数。

- [ ] **步骤 3：实现最小接口**

在 `src-ts/plugin.ts` 增加 `PluginAbility` 类型、`Plugin.abilities?`、`PluginContext.listPluginAbilities?` 和 `PluginContext.callPluginAbility?`。在 `PluginManager.startWithDependencies` 注入元数据读取和精确 handler 调用，只允许 AUN 访问绑定 Agent 的能力；元数据返回深拷贝，不暴露函数或插件内部对象。旧插件不要求实现这些可选属性。

- [ ] **步骤 4：运行测试确认通过**

```bash
npm run build --silent && node --test dist/tests-ts/plugin-manager.test.js
```

- [ ] **步骤 5：提交**

```bash
git add src-ts/plugin.ts src-ts/plugin-manager.ts tests-ts/plugin-manager.test.ts
git commit -m "增加插件 Ability 能力声明接口"
```

### 任务 2：为六个 Agent 增加 ability 定义和 readiness handler

**文件：**

- 创建：`src-ts/plugins/workbuddy/ability/index.ts`
- 创建：`src-ts/plugins/qwenwork/ability/index.ts`
- 创建：`src-ts/plugins/doubao/ability/index.ts`
- 创建：`src-ts/plugins/zcode/ability/index.ts`
- 创建：`src-ts/plugins/dsh/ability/index.ts`
- 创建：`src-ts/plugins/chatgpt/ability/index.ts`
- 修改：对应六个 `index.ts`
- 测试：`tests-ts/agent-ability.test.ts`

- [ ] **步骤 1：先写失败测试**

检查六个实例均有 `abilities`，只声明 `agent/status/readiness`，handler 调用现有 `health()` 并将结果限制为协议允许的状态字段；参数 schema 不接受未知字段，定义和结果均不包含端口、路径或凭据。

- [ ] **步骤 2：运行测试确认失败**

```bash
npm run build --silent && node --test dist/tests-ts/agent-ability.test.js
```

- [ ] **步骤 3：实现最小声明**

每个 `ability/index.ts` 导出同一结构的 readiness 定义；插件模板不填写 `definition_id`、Provider AID 或发布引用，这些由宿主按协议生成。插件实例通过 `abilities` 暴露定义及 handler；handler 复用健康检查，只返回 `ready`、`degraded` 或 `failed`。按协议填全 effects、授权、确认、幂等和 schema 字段；不把尚未实现的聊天能力放入声明。

- [ ] **步骤 4：运行专项测试**

```bash
npm run build --silent && node --test dist/tests-ts/agent-ability.test.js
```

- [ ] **步骤 5：提交**

```bash
git add src-ts/plugins/{workbuddy,qwenwork,doubao,zcode,dsh,chatgpt} tests-ts/agent-ability.test.ts
git commit -m "为桌面 Agent 增加 readiness 能力声明"
```

### 任务 3：AUN 发布规范 L1/L3 能力资料

**文件：**

- 创建：`src-ts/plugins/aun/ability-publication.ts`
- 修改：`src-ts/plugin.ts`
- 修改：`src-ts/plugins/aun/index.ts`
- 修改：`plugins/aun/config.schema.json`
- 同步：`packages/aun/config.schema.json`
- 修改：`src-ts/plugins/aun/public/app.js`
- 修改：`src-ts/plugins/aun/public/index.html`
- 修改：`src-ts/plugins/aun/public/style.css`
- 测试：`tests-ts/aun-plugin.test.ts`

- [ ] **步骤 1：先写失败测试**

测试 AID 默认没有发布项，Owner 只发布在 AUN 设置页明确选择的 path；撤销后不再接受该能力调用。使用现有 AUN SDK 测试 storage，断言先写 `/ability/definitions/...`，最后更新 `/.well-known/ability/index.json`；另加既有索引保留、path 冲突、内容不同的 L3 冲突和 storage 写入失败用例，确认失败时旧索引不变。

- [ ] **步骤 2：运行测试确认失败**

```bash
npm run build --silent && node --test dist/tests-ts/aun-plugin.test.js
```

预期：测试失败，因为 AUN 还未读取插件能力或写入能力资料。

- [ ] **步骤 3：实现发布器**

在 `AunManagement`、AUN 配置 schema 和设置页增加按 AID、path 发布/撤销的明确操作，默认不发布，并持久化 Owner 选择。按协议生成 L3 和 `aun.ability.index.v1` L1。L3 使用 `public: true`、`overwrite: false`；相同内容跳过，内容不同返回冲突。维护本地发布账本；L1 更新前读取并校验已有索引，只修改账本拥有的条目并保留其它有效条目。按 AID 串行化发布，全部 L3 成功后才写规范位置 L1，写后读回核对。用规范化契约和插件内部修订号稳定生成 `definition_id`，每次目标清单变化递增 `catalog_revision`，并生成新的发布快照 `release_id`。连接 AID 后复用当前身份和绑定，不建立额外 AUN 连接。

- [ ] **步骤 4：运行专项测试**

```bash
npm run build --silent && node --test dist/tests-ts/aun-plugin.test.js
```

- [ ] **步骤 5：提交**

```bash
git add src-ts/plugin.ts src-ts/plugins/aun/ability-publication.ts plugins/aun/config.schema.json packages/aun/config.schema.json src-ts/plugins/aun/index.ts src-ts/plugins/aun/public/app.js src-ts/plugins/aun/public/index.html src-ts/plugins/aun/public/style.css tests-ts/aun-plugin.test.ts
git commit -m "让 AUN 发布插件 Ability 能力索引"
```

### 任务 4：AUN Ability 入站分流与在线发现

**文件：**

- 修改：`src-ts/plugins/aun/index.ts`
- 修改：`src-ts/plugins/aun/messages.ts`
- 创建：`src-ts/plugins/aun/ability-operations.ts`
- 修改：`src-ts/plugin.ts`
- 修改：`src-ts/plugin-manager.ts`
- 修改：`src-ts/plugins/aun/public/app.js`
- 修改：`src-ts/plugins/aun/public/index.html`
- 修改：`src-ts/plugins/aun/public/style.css`
- 测试：`tests-ts/aun-plugin.test.ts`

- [ ] **步骤 1：先写失败测试**

构造 AUN SDK 收到的协议消息，验证 `protocol/discover` 和 `type=ability` 不会进入普通聊天队列；Discover 只返回当前 AID 绑定且 ready 的能力。Ability call 按精确 path 找 handler，拒绝 payload 自报 Caller、未知 path、未授权来源、未确认调用、schema 不匹配和插件未就绪；返回值包含并保持 `call_id`、`operation_id`、`definition_id` 等关联字段。重复 `operation_id` 不重复执行 handler。

- [ ] **步骤 2：运行测试确认失败**

```bash
npm run build --silent && node --test dist/tests-ts/aun-plugin.test.js
```

预期：测试失败，因为当前 AUN 入站只支持聊天消息，核心未提供能力 handler 调用入口。

- [ ] **步骤 3：实现最小协议分流**

在聊天消息归一化之前识别协议消息；Caller AID 只能来自 AUN SDK 已认证的事件元数据。`protocol/discover` 查询当前绑定插件的健康状态，按协议窗口返回 ready 能力。Ability call 校验关联字段、参数 schema、AUN allow-from/Owner 授权和持久幂等账本，再将绑定认证 Caller、Provider AID、path、`definition_id`、canonical params、effects、`operation_id` 及过期时间的请求送入待确认列表。Owner 在设置页明确批准后才调用绑定插件的精确 handler；拒绝、过期或没有已认证确认 UI 时返回协议错误且不执行。缺少 SDK 认证身份或授权时失败关闭，不回退成普通聊天。

- [ ] **步骤 4：运行专项测试**

```bash
npm run build --silent && node --test dist/tests-ts/aun-plugin.test.js
```

- [ ] **步骤 5：提交**

```bash
git add src-ts/plugin.ts src-ts/plugin-manager.ts src-ts/plugins/aun/index.ts src-ts/plugins/aun/messages.ts src-ts/plugins/aun/ability-operations.ts src-ts/plugins/aun/public/app.js src-ts/plugins/aun/public/index.html src-ts/plugins/aun/public/style.css tests-ts/aun-plugin.test.ts
git commit -m "增加 AUN Ability 在线发现与调用"
```

### 任务 5：个人助理索引字段兼容

**文件：**

- 修改：`src-ts/plugins/personal-assistant/remote-ability.ts`
- 修改：`tests-ts/personal-assistant-remote-ability.test.ts`

- [ ] **步骤 1：先写失败测试**

新增协议规范索引 fixture（`.well-known/ability/index.json` 中使用 `capabilities`、`detail_ref`）和旧格式 `abilities` fixture；测试规范路径优先、仅在不存在时回退旧路径，以及错误 publisher/契约引用被拒绝。

- [ ] **步骤 2：实现兼容读取**

优先读取规范 `.well-known` 索引，明确不存在时回退 `/ability/index.json`；网络失败和无效索引直接报错，不用旧索引掩盖失败。按 `detail_ref` 读取 L3 以补齐参数/结果 schema，同时兼容旧 `abilities` 条目。校验 publisher、path、definition_id、schema 及引用归属，缓存键包含 Provider AID、path、definition_id。此任务仅适配发现读取，不放宽现有调用限制；要求认证或确认的能力在缺少完整授权路径时继续拒绝调用。

- [ ] **步骤 3：运行专项测试**

```bash
npm run build --silent && node --test dist/tests-ts/personal-assistant-remote-ability.test.js
```

- [ ] **步骤 4：提交**

```bash
git add src-ts/plugins/personal-assistant/remote-ability.ts tests-ts/personal-assistant-remote-ability.test.ts
git commit -m "兼容 EvolCore Ability 能力索引字段"
```

### 任务 6：打包和完整验证

**文件：**

- 修改：`scripts/publish-packages.mjs`（仅在预检无法发现 ability 目录时）
- 测试：`tests-ts/bundled-package.test.ts`

- [ ] **步骤 1：增加打包断言**

确认六个插件的 npm 包和 bundled 插件都包含编译后的 `ability/index.js`，且清单版本与运行时版本一致；检查包内没有凭据、端口或本机路径。

- [ ] **步骤 2：运行完整门禁**

```bash
npm test
npm run build:packages
git diff --check
npm pack --dry-run
```

- [ ] **步骤 3：审查变更范围**

只检查本计划涉及文件；不回滚用户已有的 AUN、日志、WorkBuddy 或文档改动。

- [ ] **步骤 4：提交**

```bash
git add tests-ts/bundled-package.test.ts
git commit -m "补充 Agent Ability 插件打包验证"
```

## 交付边界

本计划覆盖 readiness 声明、规范资料发布、在线发现、受控 readiness 调用和个人助理发现兼容；不包含聊天、会话、附件 Ability 的远程执行或 npm 发布。实现后须在指定 Windows 测试主机完成 L1/L3 公开读取、L2 发现、readiness 结果回投和旧插件聊天兼容验证；必要真机验收未通过不得发布。任务 6 如需修改打包脚本，应另行按确切文件和差异提交，不得使用 `git add src-ts` 等宽泛命令混入已有改动。
