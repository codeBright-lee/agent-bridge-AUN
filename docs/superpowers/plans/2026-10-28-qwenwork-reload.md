# 千问办公重载启动 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 ABWeb 重载千问办公时结束当前同路径桌面进程，并由插件重新启动带 CDP 参数的实例。

**Architecture:** 千问插件在 `deactivate("reload")` 完成任务队列清理后调用现有 `terminateWindowsDesktop`；`PluginManager.reload` 随后复用现有激活流程，连接失败时用 `launchAndWait` 加 `--remote-debugging-port` 启动。普通停止、卸载和自动 CDP 重连保持现有行为。

**Tech Stack:** TypeScript、Node.js `child_process`/PowerShell、Node test runner、npm 插件打包与 ABWeb 控制 API。

---

### Task 1: 为重载行为写回归测试

**Files:**
- Modify: `tests-ts/qwenwork-plugin.test.ts`

- [ ] **Step 1: 添加生命周期测试**

使用已有的注入客户端和 `restartDesktop` 钩子，激活后执行 `deactivate("reload")`，断言钩子调用一次；再次激活后执行 `deactivate("stop")`，断言调用次数仍为一次。

```ts
test("千问办公仅在重载时请求结束桌面进程", async () => {
  let restarts = 0;
  const client = {
    connect: async () => undefined,
    close: () => undefined,
    connected: () => true,
    send: async () => undefined,
    direct: async () => "回复",
  };
  const plugin = new QwenworkPlugin({ client, httpPort: 0, restartDesktop: async () => { restarts++; } });
  await plugin.activate({ config: {}, dataDir: "." });
  await plugin.deactivate("reload");
  assert.equal(restarts, 1);
  await plugin.activate({ config: {}, dataDir: "." });
  await plugin.deactivate("stop");
  assert.equal(restarts, 1);
});
```

- [ ] **Step 2: 运行单测确认当前实现失败**

Run: `npm run build && node --test dist/tests-ts/qwenwork-plugin.test.js`

Expected: 新测试失败，`restarts` 仍为 `0`，其余现有测试继续通过。

### Task 2: 接入千问重载桌面清理

**Files:**
- Modify: `src-ts/plugins/qwenwork/index.ts:1-205`

- [ ] **Step 1: 保存测试钩子并引入进程清理函数**

从 `../desktop-launch` 同时引入 `terminateWindowsDesktop`；在 `QwenworkPlugin` 中保存 `options.restartDesktop`。生产路径使用新的私有方法，测试注入钩子覆盖实际进程命令。

- [ ] **Step 2: 在重载停用后清理桌面**

让 `deactivate(reason)` 记录停用前是否为真实千问桌面连接（非中继、非注入客户端），先调用现有 `cleanup()` 等待队列并关闭 CDP；当 `reason === "reload"` 且不是中继模式时，优先调用测试注入钩子，未注入钩子且是实际 Windows 桌面连接时调用生产清理方法。

生产清理方法必须：

```ts
const config = this.context?.config;
const executable = await findWindowsExecutable(
  "QwenWorkCN.exe",
  typeof config?.executablePath === "string" ? config.executablePath : undefined,
);
if (!executable) throw new Error("未找到 QwenWorkCN.exe，请配置 executablePath");
const processIds = await terminateWindowsDesktop(executable);
this.context?.logger?.info("千问办公重载前已清理旧进程，将以 CDP 模式启动", { processIds, executable });
```

当不是 Windows、插件使用中继、或客户端由调用方注入时不执行生产清理。保持 `stop` 和 `uninstall` 不清理桌面。

- [ ] **Step 3: 运行单测确认通过**

Run: `npm run build && node --test dist/tests-ts/qwenwork-plugin.test.js`

Expected: 千问插件测试全部通过，包含新增重载/停止差异测试。

### Task 3: 构建和包预检

**Files:**
- Generated: `packages/qwenwork/dist/**`, `plugins/qwenwork/dist/**`

- [ ] **Step 1: 构建所有包并运行完整测试**

Run: `npm test`

Expected: TypeScript 构建、包生成和 Node 测试完成，失败数为 0；已有与本任务无关的环境跳过项按测试输出记录。

- [ ] **Step 2: 检查差异格式和包版本**

Run: `git diff --check && node -e "const p=require('./packages/qwenwork/package.json'); if(p.version!=='1.0.25') process.exit(1)"`

Expected: 无空白错误，千问插件版本为未发布的 `1.0.25`。

### Task 4: 发布并升级 `.246` 千问插件

**Files:**
- Remote: `C:\Users\molian\AppData\Roaming\agent-bridge\state\npm\agent-bridge-qwenwork\...`（由插件管理器原子替换）

- [ ] **Step 1: 预检独立插件包**

Run: `npm run publish:packages -- --only=agent-bridge-qwenwork`

Expected: `agent-bridge-qwenwork@1.0.25` 打包预检通过；不带 `--publish` 时不上传。

- [ ] **Step 2: 发布已验证版本**

使用仓库已有 `.env` 的发布配置执行：`npm run publish:packages -- --only=agent-bridge-qwenwork --publish`。

Expected: npm registry 的 `latest` 变为 `1.0.25`，不在日志或提交中输出令牌。

- [ ] **Step 3: 通过远端管理 API 升级并重载**

在 `molian@192.168.31.246` 使用现有控制 API 对 `qwenwork` 执行插件升级/重载，先确认旧版本 `1.0.24`，再确认新版本 `1.0.25`、健康状态 `ready` 和 CDP `9228` 可连接。记录当前 `QwenWorkCN.exe` 进程树被结束，并确认新主进程命令行包含 `--remote-debugging-port=9228`。

- [ ] **Step 4: 验证远端回滚边界**

只读取 `/api/health`、`/api/plugins` 和进程信息；若升级或启动失败，确认插件管理器保留旧版本并报告错误，不手动删除状态目录或 AID 配置。
