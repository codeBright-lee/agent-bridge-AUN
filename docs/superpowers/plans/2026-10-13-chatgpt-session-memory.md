# ChatGPT 会话记忆与快速切换 实施计划

> **执行方式：** 使用 executing-plans 技能在当前会话内按任务实施，以复选框记录进度。

**目标：** 为 ChatGPT 插件增加本地最近会话索引、Channel 查询和已有会话切换，使重复操作优先走本地缓存并可继续原会话。

**架构：** 使用插件 `dataDir/chatgpt-sessions.json` 保存最多 20 条会话记录。CDP 客户端提供固定 DOM 选择器的侧栏同步、当前会话读取和会话切换方法；插件处理明确切换命令、自然语言继续命令和最近任务查询，普通消息保持原有发送流程。缓存过期或匹配失败时只同步一次侧栏，成功回复后异步更新记录。

**技术栈：** TypeScript、Node.js `fs/promises`、现有 CDP Runtime.evaluate/WebSocket、Node test runner。

---

### Task 1: 会话缓存存储与匹配

**Files:**
- Create: `src-ts/plugins/chatgpt/session-store.ts`
- Test: `tests-ts/chatgpt-plugin.test.ts`

- [x] **Step 1: 写缓存读写、20 条上限和匹配的失败测试**
- [x] **Step 2: 运行 ChatGPT 测试，确认旧插件把查询和切换请求直接发送给模型而失败**
- [x] **Step 3: 实现 JSON 原子读写、版本校验、标题/最近消息匹配和格式化**
- [x] **Step 4: 运行专项测试并确认通过**

### Task 2: CDP 会话侧栏同步和切换

**Files:**
- Modify: `src-ts/plugins/chatgpt/cdp-client.ts`
- Test: `tests-ts/chatgpt-plugin.test.ts`

- [x] **Step 1: 写模拟侧栏节点、同步、点击和选中确认的失败测试**
- [x] **Step 2: 通过查询和切换入口的失败测试验证旧行为缺失**
- [x] **Step 3: 增加 `listSessions`、`activeSession`、`switchSession` 接口和固定 DOM 实现**
- [x] **Step 4: 运行专项测试确认通过**

### Task 3: ChatGPT 插件 Channel 查询和会话切换

**Files:**
- Modify: `src-ts/plugins/chatgpt/index.ts`
- Modify: `packages/chatgpt/README.md`
- Modify: `packages/chatgpt/config.schema.json`
- Test: `tests-ts/chatgpt-plugin.test.ts`

- [x] **Step 1: 写最近任务、明确切换、自然语言继续和歧义处理的失败测试**
- [x] **Step 2: 通过查询和切换入口的失败测试验证旧行为缺失**
- [x] **Step 3: 注入 dataDir，接入缓存，识别查询/切换请求，按需同步并继续发送**
- [x] **Step 4: 更新中文配置和使用说明**
- [x] **Step 5: 运行专项测试确认通过**

### Task 4: 回归验证与发布包预检

**Files:**
- Modify: `packages/chatgpt/package.json`（仅在版本需要递增时）
- Modify: `packages/chatgpt/plugin.json`（仅在版本需要递增时）

- [x] **Step 1: 运行 `npm test`（106/106 通过）**
- [x] **Step 2: 运行 `git diff --check` 和 ChatGPT 包 dry-run**
- [x] **Step 3: 核对生成包包含缓存功能代码和文档**

## 实际验证

- 远程 `100.98.44.120` 的固定 CDP 侧栏查询成功，返回 13 项当前侧栏会话。
- 重复最近任务查询为本地缓存命中，CDP 侧栏读取次数为 0。
- 通过插件按会话 ID 切换到“参考插件用 TS 实现语音”，并读取选中状态确认成功。
- 恢复原页面时当前任务已有草稿或运行中的回复，切换保护拒绝操作；保留当前页面，不丢弃草稿。
- npm 发布预检通过，版本为 1.0.1；本次仅构建和预检。
