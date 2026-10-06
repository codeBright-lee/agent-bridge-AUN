import { resolve } from "node:path";
import type { AgentRequest, AgentResponse } from "../../agent";
import { DshAgent } from "../../dsh-agent";

export const dshManifest = {
  id: "dsh",
  version: "1.0.0",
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
  private agent?: DshAgent;
  private status: Status = "failed";
  private message = "插件尚未启动";

  async activate(context: { config: Readonly<Record<string, unknown>>; logger?: { info?(message: string): void; error?(message: string): void } }): Promise<void> {
    const configured = context.config.patchPath;
    const patchPath = typeof configured === "string" && configured.trim()
      ? configured
      : resolve(process.cwd(), "src-ts", "headless-account.patch.yml");
    this.agent = new DshAgent({ patchPath });
    this.status = "ready";
    this.message = "";
    context.logger?.info?.("dsh plugin activated");
  }

  async deactivate(): Promise<void> {
    this.agent = undefined;
    this.status = "failed";
    this.message = "插件已停止";
  }

  async health(): Promise<{ status: Status; message?: string; details: Record<string, unknown> }> {
    return { status: this.status, ...(this.message ? { message: this.message } : {}), details: { adapter: "DshAgent" } };
  }

  async handle(request: AgentRequest): Promise<AgentResponse> {
    if (!this.agent || this.status !== "ready") throw new Error("dsh 插件未就绪");
    return this.agent.send(request);
  }
}

export default DshPlugin;
