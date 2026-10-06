# 07 · CodeBuddy 适配器设计

> 上层：[架构设计](./架构设计.md) · [03-适配器接口规范](./03-适配器接口规范.md)
> 模块：`src/adapters/codebuddy/`
> 姊妹文档：[06-WorkBuddy适配器](./06-WorkBuddy适配器.md)

---

## 1. 定位

CodeBuddy 是腾讯云代码助手的 **CLI 工具**，通过子进程 `-p` 模式接入。这与 WorkBuddy（Electron 应用，走 CDP）完全不同——两者接入方式根本不同，是两个独立的适配器。

| | WorkBuddy | CodeBuddy |
|---|---|---|
| **本质** | Electron 桌面应用 | CLI 命令行工具 |
| **接入方式** | **CDP 注入**（`--remote-debugging-port`） | **CLI 子进程**（`-p` 模式） |
| **Transport** | `CdpTransport` | `ProcessTransport` |

### 1.1 AdapterSession

CodeBuddy CLI 支持 `--session-id` 参数保持多轮上下文，因此天然支持多个 `AdapterSession` 并发：每个 Agent（AID 身份）持有一个 `AdapterSession`，对应不同的 `--session-id`，共享同一个 `CodeBuddyAdapter` 实例（同一条 CLI 路径）。

本适配器接入的是 **官方独立 npm 版**：

| 项 | 值 |
|---|---|
| 包名 | `@tencent-ai/codebuddy-code` |
| 版本 | 2.159.0 |
| 路径 | `%APPDATA%\npm\node_modules\@tencent-ai\codebuddy-code\bin\codebuddy` |
| 数据目录 | `~/.codebuddy` |
| 登录态 | 已 `/login`，与 WorkBuddy 内嵌版**不共享** |
| 别名 | `codebuddy` / `cbc` / `codebuddy-code` |

### 1.1 与 WorkBuddyAdapter 的关系

**同源不同物**：

```
        ┌─────────────────────────────────────┐
        │  CodeBuddy CLI 代码基（腾讯）        │
        └──────────────┬──────────────────────┘
                       │
          ┌────────────┴────────────┐
          ▼                         ▼
┌──────────────────────┐  ┌──────────────────────┐
│ 内嵌版（WorkBuddy）    │  │ npm 独立版（本适配器） │
│ @genie/agent-cli     │  │ @tencent-ai/          │
│ codebuddy-lite-wb.mjs│  │   codebuddy-code      │
│ 随桌面版发布          │  │ 独立发版              │
│ 登录态已失效(2.147.0+)│  │ 登录态正常            │
└──────────────────────┘  └──────────────────────┘
          │                         │
          └────────────┬────────────┘
                       ▼
          ┌──────────────────────────┐
          │ 共享 ProcessTransport     │
          │ （传输层代码复用）         │
          └──────────────────────────┘
```

**详细的同源证据**见 [06-WorkBuddy适配器 §7](./06-WorkBuddy适配器.md)。

---

## 2. 配置结构

```ts
export interface CodeBuddyConfig {
  /** CLI 可执行文件路径 */
  binPath?: string;

  /** node 可执行文件路径 */
  nodePath?: string;

  /** 工作目录（同时作为 CLI 的项目目录） */
  cwd?: string;

  /** 模型 ID */
  model?: string;

  /** 推理强度：minimal | low | medium | high | xhigh | max */
  effort?: string;

  /** 权限模式 */
  permissionMode?: 'acceptEdits' | 'bypassPermissions' | 'default' | 'plan' | 'dontAsk' | 'auto';

  /** 会话 ID 策略 */
  sessionStrategy?: 'per-peer' | 'per-agent' | 'fixed';
  fixedSessionId?: string;

  /** 调用超时（ms） */
  timeoutMs?: number;

  /** 附加 CLI 参数 */
  extraArgs?: string[];
}
```

### 2.1 默认值

```ts
export const CODEBUDDY_DEFAULTS = {
  binPath: path.join(
    process.env.APPDATA ?? '',
    'npm', 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy'
  ),
  timeoutMs: 240_000,
  sessionStrategy: 'per-peer' as const,
  permissionMode: 'bypassPermissions' as const,   // 无头模式必需
};
```

### 2.2 ⚠️ 权限模式必须显式设置

CodeBuddy CLI 在无头（`-p`）模式下**默认会就权限询问**，导致挂起。必须显式指定：

```ts
// ❌ 不指定 → 遇到需要权限的操作会挂起直到超时
'-p', text

// ✅ 指定为跳过
'-p', text, '--permission-mode', 'bypassPermissions'
```

或使用 `-y` / `--dangerously-skip-permissions`：

```ts
'-p', text, '-y'
```

> ⚠️ **安全提示**：`bypassPermissions` 意味着 CLI 可以执行任意工具（包括 shell 命令、文件修改）。本项目应该在文档和 UI 中明确警示这个配置的风险，并建议：
> - 设置 `cwd` 到一个隔离的目录
> - 或用 `--tools ""` 禁用全部工具（只做纯对话）
> - 或用 `--allowedTools` 白名单

---

## 3. CLI 选项参考

来自官方文档（`codebuddy-cli-完整参考.md`）的完整选项，本项目会用到的：

### 3.1 模式与执行控制

| 选项 | 说明 | 本项目 |
|---|---|---|
| `-p, --print` | 非交互模式 | ✅ 使用 |
| `-c, --continue` | 继续最近的对话 | 不用（我们用显式 session-id） |
| `-r, --resume [sessionId]` | 恢复指定会话 | 备用 |
| `--session-id <uuid>` | 指定会话 ID | ✅ 使用 |
| `--fork-session` | 恢复时创建新 session ID | 不用 |
| `--no-session-persistence` | 不落盘 | 不用 |
| `--max-turns <n>` | 限制最大轮次 | 可选 |
| `--output-format text\|json\|stream-json` | 输出格式 | ✅ `text` |

### 3.2 模型相关

| 选项 | 说明 |
|---|---|
| `--model <id>` | 模型 ID（见下方支持列表） |
| `--fallback-model <id>` | 过载时自动切换 |
| `--effort <level>` | `minimal/low/medium/high/xhigh/max` |
| `--autocompact <auto\|tokens>` | 上下文压缩窗口 |

**支持的模型**：

```
auto, hy4-preview-f, hy3, hy3-x, deepseek-v4.1-flash,
glm-5.3, glm-5.3-flash, glm-5.2, glm-5.1,
glm-5v-turbo, minimax-m3,
kimi-k3-1, kimi-k2.8-preview, kimi-k2.7, kimi-k2.6,
deepseek-v4-pro, hy4-preview
```

> 💡 **`auto` 是默认值**。原脚本验证过默认模型是 `auto`，并可切换为 `hy4-preview`（混元）。

### 3.3 权限与工具控制

| 选项 | 说明 | 本项目 |
|---|---|---|
| `-y, --dangerously-skip-permissions` | 跳过权限提示 | ✅ 等价方案 |
| `--permission-mode <mode>` | 权限模式 | ✅ 使用 |
| `--tools <value>` | 内置工具白名单（`""` 全禁、`default` 全开） | ✅ 推荐用 `""` |
| `--allowedTools <tools...>` | 追加允许的工具 | 可选 |
| `--disallowedTools <tools...>` | 追加禁止的工具 | 可选 |
| `--add-dir <dirs...>` | 额外允许访问的目录 | 可选 |

### 3.4 服务模式（v2 方向）

| 选项 | 说明 |
|---|---|
| `--serve` | HTTP 服务（Web UI + REST API + ACP over SSE） |
| `--acp` | ACP over stdio NDJSON |
| `--a2a` | A2A JSON-RPC over stdio |
| `--bg, --background` | 后台运行 |
| `--name <name>` | 后台会话命名 |

---

## 4. 命令构造

```ts
function buildArgs(text: string, sessionId: string, config: CodeBuddyConfig): string[] {
  const args = [
    '-p', text,
    '--session-id', sessionId,
    '--output-format', 'text',
  ];

  // 权限模式（必须显式指定，否则无头模式会挂起）
  if (config.permissionMode) {
    args.push('--permission-mode', config.permissionMode);
  }

  if (config.model) {
    args.push('--model', config.model);
  }

  if (config.effort) {
    args.push('--effort', config.effort);
  }

  if (config.extraArgs?.length) {
    args.push(...config.extraArgs);
  }

  return args;
}
```

### 4.1 纯对话模式（推荐默认）

若只要对话能力、不要文件操作：

```ts
const args = [
  '-p', text,
  '--session-id', sessionId,
  '--output-format', 'text',
  '--tools', '',                    // ← 禁用全部内置工具
  '--permission-mode', 'bypassPermissions',
];
```

**收益**：
- 安全（不能执行 shell、不能改文件）
- 快（无工具调用往返）
- 回复可预期（纯模型输出）

**代价**：失去 CodeBuddy 的核心价值（读代码、改文件、跑命令）。

> **建议**：控制台提供两个预设：
> - **「纯对话」** —— `--tools ''`，安全
> - **「完整能力」** —— `bypassPermissions` + `cwd` 限制，功能全但有风险

---

## 5. CodeBuddyAdapter 实现

**大量逻辑与 `WorkBuddyAdapter` 相同**，差异集中在配置默认值与能力声明。

```ts
export class CodeBuddyAdapter extends BaseAdapter {
  readonly kind = 'codebuddy' as const;
  readonly capabilities = CODEBUDDY_CAPABILITIES;

  private transport: ProcessTransport;
  private config: CodeBuddyConfig;
  private nodePath!: string;

  constructor(config: CodeBuddyConfig, ctx: AdapterContext) {
    super(ctx);
    this.config = { ...CODEBUDDY_DEFAULTS, ...config };
  }

  async validateConfig(config: unknown): Promise<void> {
    const c = config as Partial<CodeBuddyConfig>;

    const binPath = c.binPath ?? CODEBUDDY_DEFAULTS.binPath;
    if (!existsSync(binPath)) {
      throw new AdapterError('CONFIG_INVALID',
        `CodeBuddy CLI 不存在：${binPath}\n`
        + `安装命令：npm i -g @tencent-ai/codebuddy-code\n`
        + `登录命令：codebuddy /login`,
        this.kind, false);
    }

    if (c.permissionMode && !['acceptEdits', 'bypassPermissions', 'default',
                              'plan', 'dontAsk', 'auto'].includes(c.permissionMode)) {
      throw new AdapterError('CONFIG_INVALID',
        `permissionMode 取值不合法：${c.permissionMode}`, this.kind, false);
    }

    if (c.effort && !['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(c.effort)) {
      throw new AdapterError('CONFIG_INVALID',
        `effort 取值不合法：${c.effort}`, this.kind, false);
    }
  }

  async connect(): Promise<void> {
    this.nodePath = resolveNodePath(this.config);
    const binPath = this.config.binPath ?? CODEBUDDY_DEFAULTS.binPath;
    this.config.binPath = binPath;

    this.transport = new ProcessTransport({
      binPath,
      nodePath: this.nodePath,
      invokeViaNode: true,
      cwd: this.config.cwd,
      defaultTimeoutMs: this.config.timeoutMs,
    }, { logger: this.ctx.logger });

    await this.transport.open();

    const probe = await this.transport.probe();
    if (!probe.ok) {
      throw new AdapterError('CLIENT_NOT_RUNNING',
        `CodeBuddy CLI 不可用：${probe.error}\n`
        + `请确认已登录：codebuddy /login`,
        this.kind, false);
    }

    // ⚠️ 登录态预检：跑一次轻量调用
    const loginCheck = await this.checkLogin();
    if (!loginCheck.ok) {
      throw new AdapterError('CLIENT_NOT_RUNNING',
        `CodeBuddy 未登录或登录态失效。\n`
        + `请在终端执行：codebuddy /login\n`
        + `详情：${loginCheck.error}`,
        this.kind, false);
    }

    this.connected = true;
    this.setHealth({
      status: 'healthy', connected: true, lastSuccessAt: new Date(),
      metrics: { binPath, version: probe.version, loginChecked: true },
    });
    this.emit('connected');
    this.ctx.logger.info(`[CodeBuddy] 已就绪，版本 ${probe.version ?? '未知'}`);
  }

  /** 登录态预检：起一个最小的 CLI 调用，看是否报 Authentication required */
  private async checkLogin(): Promise<{ ok: boolean; error?: string }> {
    try {
      const res = await this.transport.run(
        ['-p', 'ok', '--output-format', 'text', '--tools', ''],
        { timeoutMs: 60_000 }
      );
      const combined = res.stdout + '\n' + res.stderr;
      if (/Authentication required|not logged in|请先登录|未登录/i.test(combined)) {
        return { ok: false, error: combined.slice(-300) };
      }
      if (res.exitCode !== 0 && !res.stdout.trim()) {
        return { ok: false, error: res.stderr.slice(-300) || 'unknown' };
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  }

  async send(input: AdapterInput, opts?: SendOptions): Promise<AdapterReply> {
    if (!this.connected) {
      throw new AdapterError('NOT_CONNECTED', 'CodeBuddy 适配器未连接', this.kind, true);
    }
    if (input.kind !== 'text' && input.kind !== 'file') {
      throw new AdapterError('CAPABILITY_UNSUPPORTED',
        `CodeBuddy 适配器 v1 只支持文本和文件，收到 ${input.kind}`, this.kind, false);
    }

    const started = Date.now();

    let prompt: string;
    if (input.kind === 'text') {
      prompt = input.text;
    } else {
      const fileList = input.files
        .map(f => f.localPath ? `- ${f.localPath}` : `- ${f.remoteUrl}`)
        .join('\n');
      prompt = `${input.text ?? '请分析以下文件：'}\n\n${fileList}`;
    }

    const sessionId = opts?.sessionId
      ?? this.exportBinding()?.sessionId
      ?? deriveSessionId(this.config.sessionStrategy!, {
           agentId: this.ctx.agentId ?? 'default',
           peerAid: opts?.peerAid,
         });

    const args = buildArgs(prompt, sessionId, this.config);

    const result = await this.transport.run(args, {
      timeoutMs: opts?.timeoutMs ?? this.config.timeoutMs!,
      signal: opts?.signal,
      cwd: this.config.cwd,
    });

    if (result.timedOut) {
      throw new AdapterError('SEND_TIMEOUT',
        `CodeBuddy 调用超时（>${(opts?.timeoutMs ?? this.config.timeoutMs)! / 1000}s）`,
        this.kind, false);
    }

    const stdout = filterCliNoise(result.stdout.trim());
    if (!stdout) {
      const stderr = result.stderr.trim();
      if (/Authentication required/i.test(stderr)) {
        throw new AdapterError('CLIENT_NOT_RUNNING',
          `登录态失效，请重新登录：codebuddy /login`, this.kind, false);
      }
      throw new AdapterError('EMPTY_REPLY',
        `CodeBuddy 无输出（exit=${result.exitCode}）。stderr: ${stderr.slice(-300)}`,
        this.kind, result.exitCode === 0);
    }

    this.setHealth({ status: 'healthy', connected: true, lastSuccessAt: new Date() });

    return {
      parts: [{ kind: 'text', text: stdout, format: 'markdown' }],
      durationMs: Date.now() - started,
    };
  }

  async listSessions(): Promise<SessionInfo[]> { /* 同 WorkBuddy，读 ~/.codebuddy/sessions */ }
  async newSession(opts?: NewSessionOptions): Promise<SessionInfo> { /* 惰性创建 */ }
}
```

---

## 6. 登录态管理

### 6.1 登录态存储

```
~/.codebuddy/
├── settings.json         ← 配置（含模型偏好等）
├── user-state.json       ← 用户状态
├── local_storage/        ← 本地存储（可能含 token）
├── sessions/             ← 会话
├── logs/                 ← 日志
├── traces/               ← 追踪
├── projects/             ← 项目
├── plugins/              ← 插件
├── diagnostics/          ← 诊断
├── shell-snapshots/      ← shell 快照
└── web-ui-port.json      ← --serve 模式端口
```

> ⚠️ **不要把 token 复制/备份到其他地方**。登录态与设备绑定，复制可能失效或触发风控。

### 6.2 登录流程（用户手工操作）

本项目**不代做登录**，只做检测和提示：

```bash
# 用户在终端执行
codebuddy /login
# 或
node "%APPDATA%\npm\node_modules\@tencent-ai\codebuddy-code\bin\codebuddy" /login
```

控制台提供：
- **检测按钮** —— 调用 `checkLogin()`
- **失败提示** —— 显示登录命令（可一键复制）

> ⚠️ **登录是交互式的**（可能需要在浏览器打开授权页），无法在本服务内完成。不要试图自动化。

### 6.3 登录态失效的处理

登录态可能失效（token 过期、被踢下线、换网络）。表现为：`Authentication required`。

**运行时检测**：

```ts
// send() 里
if (/Authentication required/i.test(stderr)) {
  this.setHealth({
    status: 'degraded',
    connected: false,
    detail: '登录态失效',
    lastError: { message: 'Authentication required', at: new Date(), code: 'AUTH_REQUIRED' },
  });
  this.emit('degraded', '登录态失效，需重新登录');
  throw new AdapterError('CLIENT_NOT_RUNNING', '登录态失效，请重新登录', this.kind, false);
}
```

控制台的 Agent 卡片显示醒目的警示 + 登录指引。

---

## 7. 能力声明

```ts
export const CODEBUDDY_CAPABILITIES: AdapterCapabilities = {
  input: {
    text: true,
    image: false,      // CLI 不支持图片输入（v1 未打通）
    file: true,        // 可通过 prompt 传文件路径
    voice: false,
    composite: false,
  },
  output: {
    text: true,
    image: false,
    file: false,       // CLI 可能改文件，但不通过 stdout 返回文件
    streaming: false,  // -p 模式只有最终文本
    thought: false,
  },
  session: {
    canList: true,     // 读 ~/.codebuddy/sessions
    canCreate: true,   // 惰性创建
    canSwitch: true,
    multiSession: true,  // 可多实例（进程独立）
  },
  constraints: {
    maxTextLength: 200_000,
  },
};
```

> ⚠️ **`multiSession: true` 是本适配器的优势**。子进程模式无端口独占问题，同一台机器可以起多个 CodeBuddyAdapter 实例服务不同 AID。这是 CDP 类适配器做不到的。

---

## 8. v2 方向

### 8.1 ACP 长连接

```ts
// v2 实现
const stream = await transport.openStream({ args: ['--acp'] });
```

**收益**：省去每次 1-3 秒进程启动、支持中断、有结构化事件。

### 8.2 `--serve` HTTP 模式

```bash
codebuddy --serve --port 0    # 端口自动分配，记录在 ~/.codebuddy/web-ui-port.json
```

可提供 REST API 与 ACP over SSE。相比 stdio 更适合本服务（HTTP 更好管理）。

> ⚠️ **端口自动分配**：`~/.codebuddy/web-ui-port.json` 记录实际端口。不是 CDP，不要混淆。

### 8.3 `--a2a` 模式

A2A（Agent-to-Agent）JSON-RPC over stdio。若 AUN 网络将来支持 A2A 协议，这可能是最自然的对接点。

---

## 9. 错误码映射

| 现象 | 错误码 | retryable | 说明 |
|---|---|---|---|
| CLI 不存在 | `CONFIG_INVALID` | ❌ | 提示安装 |
| 未登录 | `CLIENT_NOT_RUNNING` | ❌ | 提示 `codebuddy /login` |
| 登录态失效 | `CLIENT_NOT_RUNNING` | ❌ | 运行时检测，置 degraded |
| 调用超时 | `SEND_TIMEOUT` | ❌ | 不重试 |
| exit=0 无输出 | `EMPTY_REPLY` | ✅ | 可能临时故障 |
| exit≠0 无输出 | `SEND_FAILED` | ❌ | 看 stderr |
| 权限挂起（超时） | `SEND_TIMEOUT` | ❌ | **检查 permissionMode 是否设置** |
| signal 中断 | `SEND_ABORTED` | ❌ | 进程被 kill |

> ⚠️ **"权限挂起"是最容易误判的错误**：表现为超时，实际原因是没设 `--permission-mode`。错误信息里应主动提示这一点：

```ts
if (result.timedOut && !this.config.permissionMode) {
  throw new AdapterError('SEND_TIMEOUT',
    `CodeBuddy 调用超时，且未配置 permissionMode。\n`
    + `无头模式（-p）下若未指定权限模式，遇到需要授权的操作会挂起。\n`
    + `请在配置中设置 permissionMode: 'bypassPermissions'。`,
    this.kind, false);
}
```

---

## 10. 测试要点

| 测试项 | 方法 |
|---|---|
| 命令构造 | 断言 args 含 `-p` / `--session-id` / `--output-format text` |
| 权限模式必设 | 断言默认值含 `permissionMode` |
| 登录预检 | mock stderr 含 `Authentication required`，断言 connect 失败并给出登录指引 |
| 工具禁用 | 配置 `--tools ''`，断言 args 含该参数 |
| 模型/强度传递 | 断言 `--model` / `--effort` 正确拼接 |
| 权限挂起提示 | mock 超时且未配 permissionMode，断言错误信息提示配置 |
| 多实例独立 | 起 2 个实例，断言互不影响（进程独立） |
| 超时不重试 | 断言 `SEND_TIMEOUT` retryable=false |

**集成测试**（需真实 CLI）：

| 测试项 | 方法 |
|---|---|
| 单轮 | 发 `hello`，断言有回复 |
| 多轮 | 同 session-id 连发 2 条相关消息，断言第 2 条引用前文 |
| 模型切换 | `model: 'glm-5.1'`，断言生效 |
| 纯对话模式 | `extraArgs: ['--tools', '']`，断言不执行工具 |
| 超时 kill | `timeoutMs: 3000`，断言进程树被杀 |

---

## 相关文档

- [03-适配器接口规范](./03-适配器接口规范.md) —— Adapter / ProcessTransport
- [06-WorkBuddy适配器](./06-WorkBuddy适配器.md) —— 同源姊妹适配器
- [11-部署与运维](./11-部署与运维.md) —— CLI 安装与登录
