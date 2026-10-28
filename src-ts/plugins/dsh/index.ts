import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { abortable, AgentOperationError, type AgentRequest, type AgentResponse } from "../../agent";
import type { ModelProviderRequest } from "../../plugin";
import { DshAgent } from "../../dsh-agent";
import { resolveDshPaths } from "../../dsh-paths";
import { OpenAIAdapter } from "../qwenwork/openai-adapter";
import { DshSessionHistoryProvider } from "./session-history";
import type { SessionHistoryProvider } from "../../session-history";

export const dshManifest = {
  id: "dsh",
  version: "1.0.12",
  displayName: "DeepSeek Harness",
  entry: "dist/index.js",
  apiVersion: "1",
  process: "in-process" as const,
  capabilities: ["chat", "health", "model-provider"],
  configSchema: "config.schema.json",
};

type Status = "failed" | "ready" | "degraded";

export class DshPlugin {
  readonly manifest = dshManifest;
  readonly modelProvider = { complete: (request: ModelProviderRequest) => this.completeModelProvider(request) };
  readonly attachmentInput = true;
  readonly sessionOperations = ["new"] as const;
  sessionHistory?: SessionHistoryProvider;
  private agent?: DshAgent;
  private status: Status = "failed";
  private message = "插件尚未启动";
  private adapter?: OpenAIAdapter;
  private activeRequests = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly modelSessions = new Map<string, string>();
  private modelSessionsPath?: string;
  private unregister: Array<() => void> = [];

  async activate(context: { config: Readonly<Record<string, unknown>>; dataDir?: string; logger?: { info?(message: string, fields?: Record<string, unknown>): void; error?(message: string): void }; http?: { register(route: { method: string; path: string; handler: (req: unknown, res: unknown) => Promise<void> }): (() => void) | void } }): Promise<void> {
    this.modelSessions.clear();
    this.modelSessionsPath = context.dataDir ? join(context.dataDir, "model-provider-sessions.json") : undefined;
    if (this.modelSessionsPath) {
      try {
        const saved = JSON.parse(await readFile(this.modelSessionsPath, "utf8"));
        const valid = (value: unknown) => typeof value === "string" && value.trim() && value.length <= 512 && !/[\u0000-\u001f]/.test(value);
        if (!saved || typeof saved !== "object" || Array.isArray(saved) || Object.entries(saved).some(([key, value]) => !valid(key) || !valid(value))) throw new Error("DSH 个人助理模型会话记录无效");
        for (const [key, value] of Object.entries(saved)) this.modelSessions.set(key, value as string);
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    const configured = context.config.patchPath;
    const patchPath = typeof configured === "string" && configured.trim()
      ? configured
      : resolve(__dirname, "..", "..", "headless-account.patch.yml");
    const paths = await resolveDshPaths(patchPath, typeof context.config.executablePath === "string" ? context.config.executablePath : undefined);
    this.agent = new DshAgent({ patchPath, paths });
    context.logger?.info?.("DSH 客户端路径已确认", { executablePath: paths.executable });
    this.sessionHistory = new DshSessionHistoryProvider({
      sessionsRoot: typeof context.config.sessionsRoot === "string" ? context.config.sessionsRoot : undefined,
      unavailableReason: () => this.status !== "ready" ? "DSH 插件尚未就绪" : this.activeRequests ? "DSH 正在处理任务，暂不读取持久化历史" : "",
    });
    this.adapter = new OpenAIAdapter((prompt) => this.handle({ task: prompt, timeoutMs: 240_000 }).then((result) => result.text), { model: "dsh", prefix: "/dsh/v1", onExchange: (direction, text, peer, agentAid) => context.logger?.info?.("DSH 通信", { direction, text, peer, agentAid }) });
    if (context.http) {
      for (const [method, path] of [["GET", "/dsh/v1/models"], ["POST", "/dsh/v1/chat/completions"], ["OPTIONS", "/dsh/v1/chat/completions"]] as const) {
        const dispose = context.http.register({ method, path, handler: (req, res) => this.adapter!.handle(req as never, res as never) });
        if (typeof dispose === "function") this.unregister.push(dispose);
      }
    }
    this.status = "ready";
    this.message = "";
    context.logger?.info?.("dsh plugin activated");
  }

  async deactivate(): Promise<void> {
    await this.queue;
    for (const dispose of this.unregister.splice(0)) dispose();
    await this.adapter?.close();
    this.adapter = undefined;
    this.agent = undefined;
    this.sessionHistory = undefined;
    this.status = "failed";
    this.message = "插件已停止";
  }

  async health(): Promise<{ status: Status; message?: string; details: Record<string, unknown> }> {
    return { status: this.status, ...(this.message ? { message: this.message } : {}), details: { adapter: "DshAgent" } };
  }

  async handle(request: AgentRequest): Promise<AgentResponse> {
    if (!this.agent || this.status !== "ready") throw new Error("dsh 插件未就绪");
    const run = this.queue.then(async () => {
      this.activeRequests++;
      try { return await this.agent!.send(request); }
      finally { this.activeRequests--; }
    });
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async completeModelProvider(request: ModelProviderRequest): Promise<{ text: string }> {
    let stage = "DSH 模型排队（queue）";
    try {
      request.signal.throwIfAborted();
      const run = this.queue.then(async () => {
        request.signal.throwIfAborted();
        stage = "连接 DSH 模型（connect）";
        if (!this.agent || this.status !== "ready") throw new Error("DSH 插件未就绪");
        this.activeRequests++;
        try {
          const sessionId = this.modelSessions.get(request.sessionId);
          stage = "等待 DSH 模型生成（generate）";
          const response = await this.agent.send({
            task: request.prompt,
            timeoutMs: request.timeoutMs,
            signal: request.signal,
            ...(sessionId ? { sessionId } : { newSession: true }),
          }, true);
          if (!sessionId) {
            if (!response.sessionId) throw new Error("DSH 未返回个人助理模型会话标识");
            const next = new Map(this.modelSessions).set(request.sessionId, response.sessionId);
            if (this.modelSessionsPath) {
              await mkdir(resolve(this.modelSessionsPath, ".."), { recursive: true });
              await writeFile(`${this.modelSessionsPath}.tmp`, JSON.stringify(Object.fromEntries(next)), { mode: 0o600 });
              await rename(`${this.modelSessionsPath}.tmp`, this.modelSessionsPath);
            }
            this.modelSessions.set(request.sessionId, response.sessionId);
          }
          return { text: response.text };
        } finally { this.activeRequests--; }
      });
      this.queue = run.then(() => undefined, () => undefined);
      return await abortable(run, request.signal);
    } catch (error) {
      if (error instanceof AgentOperationError) throw error;
      throw new AgentOperationError("DSH_MODEL_FAILED", stage, error);
    }
  }

}

export default DshPlugin;
