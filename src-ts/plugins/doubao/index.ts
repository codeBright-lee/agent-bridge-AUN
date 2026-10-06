import type { AgentRequest, AgentResponse } from "../../agent";

export const doubaoManifest = {
  id: "doubao",
  version: "1.0.0",
  displayName: "豆包",
  entry: "dist/index.js",
  apiVersion: "1",
  process: "in-process" as const,
  capabilities: ["chat", "health"],
  configSchema: "config.schema.json",
};

export class DoubaoPlugin {
  readonly manifest = doubaoManifest;
  private configured = false;

  async activate(context: { config: Readonly<Record<string, unknown>>; logger?: { warn?(message: string): void } }): Promise<void> {
    this.configured = typeof context.config.endpoint === "string" && context.config.endpoint.trim().length > 0;
    if (!this.configured) context.logger?.warn?.("doubao plugin is not configured; it will remain degraded");
  }

  async deactivate(): Promise<void> {
    this.configured = false;
  }

  async health(): Promise<{ status: "degraded" | "ready"; message?: string; details: Record<string, unknown> }> {
    return this.configured
      ? { status: "ready", details: { adapter: "doubao", configured: true } }
      : { status: "degraded", message: "豆包 adapter 尚未配置 endpoint", details: { adapter: "doubao", configured: false } };
  }

  async handle(_request: AgentRequest): Promise<AgentResponse> {
    throw new Error("豆包插件尚未配置 adapter");
  }
}

export default DoubaoPlugin;
