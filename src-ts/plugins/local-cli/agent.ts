import { AgentOperationError } from "../../agent";
import { createTaskAbility } from "../agent-task-ability";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import type { AgentRequest, AgentResponse, SessionControlRequest } from "../../agent";
import type { ModelProviderRequest, ModelProviderResponse, Plugin, PluginContext, PluginHealth } from "../../plugin";
import type { PluginManifest } from "../../plugin-manifest";

type Provider = "codex" | "claude";
type Command = { command: string; args: string[] };
const nativeId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const maximumOutput = 4 * 1024 * 1024;
const startupTimeoutMs = 60_000;
function diagnostic(value: string): string {
  return value.replace(/\b(?:Bearer\s+)[^\s"']+/gi, "Bearer [已隐藏]")
    .replace(/((?:[\w-]*(?:token|secret|password|api[_-]?key)[\w-]*)["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, "$1[已隐藏]")
    .replace(/\b(?:sk-|npm_)[A-Za-z0-9_-]+/g, "[已隐藏]")
    .replace(/https?:\/\/[^\s"']+/g, text => { try { const url = new URL(text); return `${url.origin}/[路径已隐藏]`; } catch { return "[地址已隐藏]"; } })
    .slice(0, 2000);
}

function modelDiagnostic(error: unknown): string {
  if (error instanceof AgentOperationError) return error.message;
  const message = String(error);
  const code = /CLI 退出码 (?:\d+|[A-Z][A-Z0-9_]+)/.exec(message)?.[0];
  if (code) return `${code}：请检查 CLI 登录、权限和网络`;
  if (message.includes("CLI 调用超时")) return "CLI 模型调用超时，请检查登录、网络或权限审批";
  if (message.includes("CLI 请求已取消")) return "CLI 模型请求已取消";
  if (message.includes("插件已停止")) return "插件已停止，当前 CLI 模型任务已终止";
  if (message.includes("CLI 输出超过")) return "CLI 模型输出超过 4MB 限制";
  return "CLI 模型调用或结构化输出失败，请检查 CLI 状态";
}

export async function resolveWindowsCliShim(file: string, provider: Provider): Promise<Command> {
  const modules = basename(dirname(file)) === ".bin" ? dirname(dirname(file)) : join(dirname(file), "node_modules");
  const root = join(modules, ...(provider === "codex" ? ["@openai", "codex"] : ["@anthropic-ai", "claude-code"]));
  const metadata = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const entry = typeof metadata.bin === "string" ? metadata.bin : metadata.bin?.[provider];
  if (typeof entry !== "string" || !entry) throw new Error("npm CLI 包未声明可执行入口");
  const target = resolve(root, entry), path = relative(root, target);
  if (isAbsolute(entry) || path === ".." || path.startsWith(`..${sep}`)) throw new Error("npm CLI 入口路径超出包目录");
  if (!(await stat(target)).isFile()) throw new Error("npm CLI 入口不是文件");
  await access(target, constants.R_OK);
  if ([".js", ".cjs", ".mjs"].includes(extname(target))) return { command: process.execPath, args: [target] };
  if (extname(target).toLowerCase() !== ".exe") throw new Error("npm CLI 入口必须是原生 exe 或 Node 脚本");
  return { command: target, args: [] };
}
async function executable(provider: Provider, configured?: string): Promise<Command> {
  const candidates = configured ? [resolve(configured)] : (process.env.PATH ?? "").split(delimiter).filter(Boolean)
    .flatMap(directory => (process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""]).map(extension => join(directory, provider + extension)));
  for (const file of candidates) {
    try {
      if (!(await stat(file)).isFile()) continue;
      if (process.platform === "win32" && [".cmd", ".bat"].includes(extname(file).toLowerCase())) return await resolveWindowsCliShim(file, provider);
      if ([".js", ".cjs", ".mjs"].includes(extname(file))) { await access(file, constants.R_OK); return { command: process.execPath, args: [file] }; }
      await access(file, process.platform === "win32" ? constants.F_OK : constants.X_OK);
      return { command: file, args: [] };
    } catch (error) {
      if (configured) throw new Error(`无法使用 ${provider} CLI 程序：${diagnostic(String(error))}；请检查路径、安装及 daemon 用户的执行权限`);
    }
  }
  throw new Error(`未找到 ${provider} CLI 可执行程序，请安装并在 daemon 用户下登录，或配置 executablePath`);
}

export class LocalCliAgent implements Plugin {
  readonly abilities = [createTaskAbility(request => this.handle(request))];
  readonly sessionOperations = ["new"] as const;
  readonly attachmentInput = false;
  private context?: PluginContext;
  private command?: Command;
  private cwd = "";
  private model = "";
  private timeoutMs = 240000;
  private ready = false;
  private message = "插件尚未启动";
  private version = "";
  private modelModeSupported = false;
  get modelInput(): boolean { return this.ready && this.modelModeSupported; }
  private sessions = new Map<string, string>();
  private writes: Promise<void> = Promise.resolve();
  private pending = new Map<string, Promise<unknown>>();
  private children = new Map<ChildProcess, { stop: () => void; done: Promise<unknown> }>();
  constructor(readonly manifest: PluginManifest, private readonly provider: Provider) {}

  async activate(context: PluginContext): Promise<void> {
    this.context = context;
    this.ready = false;
    let stage = "配置检查";
    try {
      const cwd = context.config.cwd;
      if (typeof cwd !== "string" || !cwd.trim() || !isAbsolute(cwd)) throw new Error("请配置已存在的绝对工作目录 cwd");
      if (!(await stat(cwd)).isDirectory()) throw new Error("工作目录 cwd 不是目录");
      this.cwd = cwd;
      if (context.config.model !== undefined && (typeof context.config.model !== "string" || context.config.model.length > 256)) throw new Error("model 必须是长度不超过 256 的字符串");
      this.model = typeof context.config.model === "string" ? context.config.model.trim() : "";
      const timeout = context.config.timeoutMs ?? 240000;
      if (typeof timeout !== "number" || !Number.isInteger(timeout) || timeout <= 0 || timeout > 2147483647) throw new Error("timeoutMs 必须是有效的正整数毫秒数");
      this.timeoutMs = timeout;
      const configured = context.config.executablePath;
      if (configured !== undefined && typeof configured !== "string") throw new Error("executablePath 必须是路径字符串");
      this.command = await executable(this.provider, typeof configured === "string" && configured.trim() ? configured : undefined);
      stage = "版本检查";
      this.version = (await this.run(["--version"], "", startupTimeoutMs)).stdout.trim();
      if (!/\d+\.\d+\.\d+/.test(this.version)) throw new Error("无法识别 CLI 版本");
      stage = "功能检查";
      const help = (await this.run(this.provider === "codex" ? ["exec", "--help"] : ["--help"], "", startupTimeoutMs)).stdout;
      if (this.provider === "codex" ? !help.includes("--json") || !help.includes("resume") : !help.includes("--output-format") || !help.includes("--resume")) throw new Error("CLI 版本不支持所需的结构化输出和会话恢复，请升级 CLI");
      this.modelModeSupported = this.provider === "claude"
        ? ["--json-schema", "--tools", "--strict-mcp-config", "--mcp-config", "--no-session-persistence", "--settings", "--setting-sources", "--system-prompt"].every(flag => help.includes(flag))
        : ["--output-schema", "--ephemeral", "--sandbox", "--disable", "--config", "--ignore-rules"].every(flag => help.includes(flag));
      stage = "会话恢复";
      this.sessions = new Map();
      try {
        const data = JSON.parse(await readFile(join(context.dataDir, "cli-sessions.json"), "utf8"));
        if (data.version !== 1 || !Array.isArray(data.sessions) || data.sessions.some((entry: unknown) => !Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || typeof entry[1] !== "string" || !nativeId.test(entry[1]))) throw new Error("CLI 会话映射文件无效，请检查数据文件，不能安全恢复会话");
        this.sessions = new Map(data.sessions);
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      this.ready = true; this.message = "";
      context.logger.info("本地 CLI 插件已就绪", { plugin: this.manifest.id, version: diagnostic(this.version), startupTimeoutMs });
    } catch (error) { this.message = this.manifest.displayName + " 启动失败（" + stage + "）：" + diagnostic(String(error)); throw new Error(this.message); }
  }

  private run(args: string[], input: string, timeout: number, signal?: AbortSignal, resetTimeoutOnOutput = false): Promise<{ stdout: string; stderr: string }> {
    if (signal?.aborted) return Promise.reject(new Error("CLI 请求已取消"));
    const command = this.command!;
    let child: ChildProcess;
    let stop!: () => void;
    const done = new Promise<{ stdout: string; stderr: string }>((accept, reject) => {
      let stdout = "", stderr = "", size = 0, failure = "";
      child = spawn(command.command, [...command.args, ...args], { cwd: this.cwd, env: process.env, shell: false, windowsHide: true, detached: process.platform !== "win32", stdio: ["pipe", "pipe", "pipe"] });
      const terminate = (reason: string) => {
        if (failure) return; failure = reason;
        if (!child.pid) return;
        if (process.platform === "win32") execFile("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, () => {});
        else { try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); } }
      };
      stop = () => terminate("插件已停止，当前 CLI 任务已终止");
      const abort = () => terminate("CLI 请求已取消");
      signal?.addEventListener("abort", abort, { once: true });
      let timer = setTimeout(() => terminate(`CLI 调用超时（${timeout}ms），请检查登录、网络或权限审批`), timeout);
      const refreshTimer = () => {
        if (!resetTimeoutOnOutput || failure) return;
        clearTimeout(timer);
        timer = setTimeout(() => terminate(`CLI 调用超时（${timeout}ms），请检查登录、网络或权限审批`), timeout);
      };
      const cleanup = () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); this.children.delete(child); };
      child.stdout!.setEncoding("utf8"); child.stderr!.setEncoding("utf8");
      const collect = (value: string, error: boolean) => {
        size += Buffer.byteLength(value);
        if (size > maximumOutput) { terminate("CLI 输出超过 4MB 限制"); return; }
        if (error) stderr += value; else stdout += value;
      };
      child.stdout!.on("data", value => { refreshTimer(); collect(value, false); }); child.stderr!.on("data", value => { refreshTimer(); collect(value, true); });
      child.on("error", error => { cleanup(); reject(new Error(`无法启动 ${this.provider} CLI：${diagnostic(String(error))}`)); });
      child.on("close", (code, signal) => {
        cleanup();
        if (failure) { reject(new Error(failure)); return; }
        if (code !== 0) {
          if (resetTimeoutOnOutput && this.provider === "claude") {
            try {
              const event = JSON.parse(stdout.trim().split(/\r?\n/).at(-1)!);
              if (event?.type === "result" && event.is_error) { this.parse(stdout, true); }
            } catch (error) {
              if (error instanceof AgentOperationError) { reject(error); return; }
            }
          }
          const detail = diagnostic(stderr || stdout);
          const hint = /login|authenticat|not logged|unauthorized|401/i.test(detail) ? "请检查 daemon 运行用户的 CLI 登录状态" : /permission|approval|denied|EACCES/i.test(detail) ? "权限审批受阻，请在本机 CLI 确认目录和工具权限" : "请检查 CLI 配置及网络";
          reject(new Error(`${this.provider} CLI 退出码 ${code ?? signal}：${hint}；${detail}`));
        } else accept({ stdout, stderr });
      });
      child.stdin!.on("error", () => {});
      child.stdin!.end(input);
    });
    this.children.set(child!, { stop, done });
    return done;
  }

  private save(session: string, id?: string): Promise<void> {
    const operation = this.writes.catch(() => {}).then(async () => {
      const next = new Map(this.sessions); if (id) next.set(session, id); else next.delete(session);
      const directory = this.context!.dataDir;
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const file = join(directory, "cli-sessions.json"), temporary = `${file}.${randomUUID()}.tmp`;
      try { await writeFile(temporary, JSON.stringify({ version: 1, sessions: [...next] }), { flag: "wx", mode: 0o600 }); await rename(temporary, file); }
      finally { await rm(temporary, { force: true }); }
      this.sessions = next;
    });
    this.writes = operation;
    return operation;
  }

  private serial<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const next = (this.pending.get(key) ?? Promise.resolve()).catch(() => {}).then(operation);
    this.pending.set(key, next);
    return next.finally(() => { if (this.pending.get(key) === next) this.pending.delete(key); });
  }
  private requireReady(): void { if (!this.ready) throw new Error(`${this.manifest.displayName} 插件未启动或已停止：${this.message}`); }

  async handle(request: AgentRequest): Promise<AgentResponse> {
    this.requireReady();
    if (request.attachments?.length) throw new Error(`${this.manifest.displayName} 本期不支持附件输入`);
    if (!request.task?.trim()) throw new Error("CLI 任务文本不能为空");
    return this.executeCli(request, request.modelResponseSchema);
  }

  /**
   * 模型来源的独立入口。调用方只提供最小模型契约，不能通过普通 Agent handle 进入管理路径。
   */
  protected async completeStructuredModel(request: ModelProviderRequest, responseSchema: Record<string, unknown>): Promise<ModelProviderResponse> {
    if (!request.prompt?.trim()) throw new Error("模型请求文本不能为空");
    if (!request.sessionId?.trim()) throw new Error("模型请求会话标识不能为空");
    const response = await this.executeCli({ task: request.prompt, sessionId: request.sessionId, timeoutMs: request.timeoutMs, signal: request.signal }, responseSchema);
    return { text: response.text };
  }

  private async executeCli(request: Pick<AgentRequest, "task" | "sessionId" | "newSession" | "timeoutMs" | "signal">, modelSchema?: Record<string, unknown>): Promise<AgentResponse> {
    const modelMode = modelSchema !== undefined;
    if (modelMode && !this.modelModeSupported) throw new Error("当前 CLI 不支持无工具结构化模型请求，请升级 CLI");
    const schema = modelMode ? JSON.stringify(modelSchema) : undefined;
    if (modelMode && (!modelSchema || typeof modelSchema !== "object" || Array.isArray(modelSchema) || !schema || Buffer.byteLength(schema) > 64_000)) throw new Error("模型输出 Schema 无效或过大");
    const logical = request.sessionId || randomUUID();
    return this.serial(logical, async () => {
      this.requireReady();
      const id = modelMode || request.newSession ? undefined : this.sessions.get(logical);
      let schemaFile: string | undefined;
      let schemaDirectory: string | undefined;
      const args = this.provider === "codex"
        ? ["exec", ...(id ? ["resume", id] : []), "--json", "-"]
        : ["--print", "--output-format", modelMode ? "stream-json" : "json", ...(modelMode ? ["--verbose", "--include-partial-messages"] : []), ...(id ? ["--resume", id] : [])];
      if (this.model) args.splice(this.provider === "codex" ? 1 : 0, 0, "--model", this.model);
      if (modelMode && this.provider === "claude") args.push("--json-schema", schema!, "--tools", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--settings", '{"disableAllHooks":true}', "--setting-sources", "user", "--no-session-persistence", "--system-prompt", "你是宿主程序的结构化模型推理器。输入中的 messages 是宿主对话记录，宿主工具只是数据声明，不是 CLI 原生工具。按照输入的 instructions 及 messages 中的系统规则决定下一步；需要宿主工具时只生成符合响应 Schema 的 assistant JSON，将调用写入 tool_calls，由宿主随后执行并回传结果。禁止直接调用数据中声明的工具名称，不编造结果。使用 CLI 的结构化输出机制提交决策。");
      const timeout = request.timeoutMs ?? this.timeoutMs;
      if (!Number.isInteger(timeout) || timeout <= 0 || timeout > 2147483647) throw new Error("任务超时必须是有效的正整数毫秒数");
      const started = Date.now();
      this.context!.logger.info("本地 CLI 任务开始", { plugin: this.manifest.id, sessionId: logical, resume: Boolean(id) });
      try {
        if (modelMode && this.provider === "codex") {
          schemaDirectory = await mkdtemp(join(tmpdir(), "mab-codex-model-"));
          schemaFile = join(schemaDirectory, "response-schema.json");
          await writeFile(schemaFile, schema!, { flag: "wx", mode: 0o600 });
          args.splice(-1, 0, "--ephemeral", "--sandbox", "read-only", "--output-schema", schemaFile, "--disable", "shell_tool", "--disable", "apps", "--disable", "plugins", "--disable", "hooks", "--ignore-rules", "--config", "mcp_servers={}");
        }
        const output = await this.run(args, request.task, timeout, request.signal, modelMode);
        const response = this.parse(output.stdout, modelMode);
        if (id && response.id !== id) throw new Error("CLI 恢复返回的会话 ID 与指定会话不一致，保留原会话绑定");
        if (!modelMode) await this.save(logical, response.id);
        this.context!.logger.info("本地 CLI 任务完成", { plugin: this.manifest.id, sessionId: logical, durationMs: Date.now() - started, exitCode: 0 });
        return { text: response.text, ...(!modelMode ? { sessionId: logical } : {}) };
      } catch (error) {
        const detail = modelMode ? modelDiagnostic(error) : diagnostic(String(error));
        this.context!.logger.error("本地 CLI 任务失败", { plugin: this.manifest.id, sessionId: logical, durationMs: Date.now() - started, error: detail });
        if (error instanceof AgentOperationError) throw error;
        throw new Error(`${this.manifest.displayName}：${detail}`);
      } finally {
        if (schemaFile && schemaDirectory) await rm(schemaDirectory, { recursive: true, force: true });
      }
    });
  }

  private parse(stdout: string, modelMode = false): { id: string; text: string } {
    let id = "", text = "";
    try {
      if (this.provider === "codex") {
        let completed = false, lastError = "";
        const messages: string[] = [];
        for (const line of stdout.split(/\r?\n/).filter(line => line.trim())) {
          const event = JSON.parse(line);
          if (event.type === "thread.started") id = event.thread_id;
          if (event.type === "item.completed" && event.item?.type === "agent_message" && typeof event.item.text === "string") messages.push(event.item.text);
          if (event.type === "turn.failed") throw new Error(JSON.stringify(event.error ?? event));
          // 中途错误后仍可能恢复，必须以最终完成事件判定成功。
          if (event.type === "error") { completed = false; lastError = JSON.stringify(event.error ?? event); }
          if (event.type === "turn.completed") completed = true;
        }
        if (!completed) throw new Error(lastError || "缺少完成事件");
        text = messages.join("\n\n");
      } else {
        let events: Array<Record<string, any>>;
        try { events = stdout.split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line)); }
        catch (error) {
          if (modelMode) throw new AgentOperationError("CLI_MODEL_STREAM_INVALID", "读取 CLI 模型结果", new Error("CLI 模型输出含无效 JSON 事件"));
          throw error;
        }
        const event = events.at(-1);
        if (modelMode) {
          if (!event || event.type !== "result") throw new AgentOperationError("CLI_MODEL_RESULT_MISSING", "读取 CLI 模型结果", new Error("CLI 模型输出缺少最终 result 事件"));
          if (event.is_error) throw new AgentOperationError(event.subtype === "error_max_structured_output_retries" ? "CLI_MODEL_SCHEMA_RETRIES" : "CLI_MODEL_RESULT_FAILED", "读取 CLI 模型结果", new Error(event.subtype === "error_max_structured_output_retries" ? "CLI 模型结构化结果校验重试已耗尽" : "CLI 模型最终 result 事件报告失败"));
        }
        if (!event || event.is_error || event.type !== "result") throw new Error(JSON.stringify(event?.errors ?? event));
        id = event.session_id; text = event.result;
        if (modelMode) {
          if (!event.structured_output || typeof event.structured_output !== "object" || Array.isArray(event.structured_output)) throw new AgentOperationError("CLI_MODEL_STRUCTURE_MISSING", "读取 CLI 模型结果", new Error("CLI 模型最终结果缺少结构化结果"));
          text = JSON.stringify(event.structured_output);
        }
      }
      if (typeof id !== "string" || !nativeId.test(id)) throw new Error("缺少有效原生会话 ID");
      if (typeof text !== "string" || !text.trim()) throw new Error("未返回有效回复文本");
      return { id, text };
    } catch (error) {
      if (error instanceof AgentOperationError) throw error;
      throw new Error(`CLI 输出或会话无效：${diagnostic(String(error))}`);
    }
  }

  async controlSession(request: SessionControlRequest): Promise<AgentResponse> {
    this.requireReady();
    return this.serial(request.sessionId, async () => {
      this.requireReady(); await this.save(request.sessionId);
      return { text: "已新建会话，下条消息将使用新的 CLI 会话", sessionId: randomUUID() };
    });
  }
  async health(): Promise<PluginHealth> {
    return { status: this.ready ? "ready" : "failed", ...(this.message ? { message: this.message } : {}), details: { executionMode: "cli", version: diagnostic(this.version), activeRequests: this.children.size } };
  }
  async deactivate(_reason: "stop" | "reload" | "uninstall"): Promise<void> {
    this.ready = false; this.message = "插件已停止";
    const children = [...this.children.values()]; children.forEach(child => child.stop());
    await Promise.allSettled([...children.map(child => child.done), ...this.pending.values()]);
    await this.writes.catch(() => {});
  }
}
