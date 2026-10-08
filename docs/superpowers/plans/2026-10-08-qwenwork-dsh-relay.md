# 千问办公到 DSH 中继实施计划

> 在独立 worktree 中按测试先行顺序执行；每步完成后运行相应测试。

**目标：** `qwenwork` 配置 `relayTarget: "dsh"` 时不连接千问 CDP，将文本交给 DSH 插件，并把回复原样交给 EvolCore。

**架构：** `PluginManager` 为插件注入受限的内部调用与目标状态查询；`QwenworkPlugin` 在激活时选择 CDP 或中继路径。已有 OpenAI 适配器与 EvolCore 负责 HTTP/AUN 往返，不增加第二条 AUN 发送路径。

**技术：** TypeScript、Node.js 原生测试、现有插件生命周期。

## 任务 1：插件间调用入口

**文件：** `src-ts/plugin.ts`、`src-ts/plugin-manager.ts`、`tests-ts/plugin-manager.test.ts`

- [x] 给测试插件配置 `context.callPlugin("target", { task: "你好" })`，验证返回目标文本；验证自调用与未就绪目标被拒绝。
- [x] 运行 `npm run build && node --test dist/tests-ts/plugin-manager.test.js`，确认新测试因缺少 `callPlugin` 失败。
- [x] 在 `PluginContext` 声明 `callPlugin` 与 `pluginStatus`；`PluginManager.start` 注入闭包并拒绝调用自身，调用目标复用 `manager.handle`。
- [x] 重跑上述测试，确认通过。

## 任务 2：千问中继模式

**文件：** `src-ts/plugins/qwenwork/index.ts`、`plugins/qwenwork/config.schema.json`、`packages/qwenwork/config.schema.json`、`tests-ts/qwenwork-plugin.test.ts`

- [x] 先写测试：`relayTarget: "dsh"` 下 CDP `connect/direct` 调用次数为零、内部调用收到原任务、`handle` 返回原文本；目标失败时健康状态 `degraded`；非法目标被拒绝。
- [x] 运行 `npm run build && node --test dist/tests-ts/qwenwork-plugin.test.js`，确认测试失败。
- [x] 激活时识别唯一允许的目标 `dsh`，不创建 CDP 客户端；OpenAI 适配器和 `handle` 共用内部调用函数；健康检查读取 `pluginStatus("dsh")`。未配置时沿用现有路径。
- [x] 在两个 JSON Schema 中声明 `relayTarget` 只允许 `dsh`，运行相关测试。

## 任务 3：HTTP 闭环与验证

**文件：** `tests-ts/qwenwork-sse.test.ts`，按需补充 `README.md` 中文配置说明。

- [x] 先写 HTTP 测试：中继请求返回 DSH 文本，目标异常返回 HTTP 500；流式与非流式请求均只调用目标一次。
- [x] 运行新测试确认失败，再补足最小实现并确认通过。
- [x] 运行 `npm test`、`git diff --check`，检查变更只落在本 worktree。

真实 Windows AUN 闭环验证（192.168.31.151，AID：`qwenbg.agentid.cn`）已完成：临时实例监听 `127.0.0.1:26108`，从 `agentbridge-ui-20261008-1430.agentid.cn` 发送 `请只回复 RELAY_AUN_20261008_9E42`，DSH 返回同样文本；发送方历史确认收到且仅收到一条 `RELAY_AUN_20261008_9E42` 回复，Windows 侧 qwenwork 日志同时记录 request/reply，目标状态为 `ready`。测试后已恢复 `qwenbg.agentid.cn` 原配置 `http://127.0.0.1:26107/v1`，删除临时备份并停止 26108 实例。
