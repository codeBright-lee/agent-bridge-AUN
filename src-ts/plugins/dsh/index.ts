import { resolve } from "node:path";
import type { AgentRequest, AgentResponse } from "../../agent";
import { DshAgent } from "../../dsh-agent";
import { resolveDshPaths } from "../../dsh-paths";
import { OpenAIAdapter } from "../qwenwork/openai-adapter";
import { DshSessionHistoryProvider } from "./session-history";
import type { SessionHistoryProvider } from "../../session-history";

export const dshManifest = {
  id: "dsh",
  version: "1.0.11",
  displayName: "DeepSeek Harness",
  entry: "dist/index.js",
  apiVersion: "1",
  process: "in-process" as const,
  capabilities: ["chat", "health"],
  configSchema: "config.schema.json",
};

type Status = "failed" | "ready" | "degraded";

export class DshPlugin {
  readonly manifest = dshManifest;
  readonly attachmentInput = true;
  readonly sessionOperations = ["new"] as const;
  sessionHistory?: SessionHistoryProvider;
  private agent?: DshAgent;
  private status: Status = "failed";
  private message = "插件尚未启动";
  private adapter?: OpenAIAdapter;
  private activeRequests = 0;
  private unregister: Array<() => void> = [];

  async activate(context: { config: Readonly<Record<string, unknown>>; logger?: { info?(message: string, fields?: Record<string, unknown>): void; error?(message: string): void }; http?: { register(route: { method: string; path: string; handler: (req: unknown, res: unknown) => Promise<void> }): (() => void) | void } }): Promise<void> {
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
    this.activeRequests++;
    try { return await this.agent.send(request); }
    finally { this.activeRequests--; }
  }
}

export default DshPlugin;
