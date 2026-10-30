import type { AgentRequest, AgentResponse, SessionControlRequest } from "../../agent";
import { AgentOperationError } from "../../agent";
import { resolveRuntimePort, type PluginContext, type PluginHealth } from "../../plugin";
import type { WorkbuddyClient } from "../workbuddy/cdp-client";
import { ZcodeCdpClient } from "./cdp-client";
import { WorkbuddyPlugin } from "../workbuddy";

export const zcodeManifest = {
  id: "zcode", version: "1.0.3", displayName: "ZCode", type: "agent" as const,
  entry: "dist/src-ts/plugins/zcode/index.js", apiVersion: "1", process: "in-process" as const,
  capabilities: ["chat", "health"], configSchema: "config.schema.json",
};

export interface ZcodePluginOptions { client?: WorkbuddyClient; cdpPort?: number }

export class ZcodePlugin {
  readonly manifest = zcodeManifest;
  private delegate?: WorkbuddyPlugin;

  constructor(private readonly options: ZcodePluginOptions = {}) {}

  get sessionOperations(): readonly string[] { return this.delegate?.sessionOperations ?? []; }

  async activate(context: PluginContext): Promise<void> {
    const port = resolveRuntimePort(context.config, context.runtime, "zcode", "ZCODE_CDP_PORT", this.options.cdpPort ?? 9231);
    const client = this.options.client ?? new ZcodeCdpClient({ port });
    this.delegate = new WorkbuddyPlugin({ client, expertSelection: false, replyTimeoutLimitMs: Infinity });
    await this.delegate.activate({ ...context, config: { ...context.config, transport: "cdp", cdpPort: port, autoStart: false, dailyPoints: false } });
  }

  async deactivate(reason: "stop" | "reload" | "uninstall"): Promise<void> {
    if (this.delegate) await this.delegate.deactivate(reason);
    this.delegate = undefined;
  }

  async health(): Promise<PluginHealth> {
    return this.delegate ? this.delegate.health() : { status: "failed", message: "ZCode 插件尚未激活" };
  }

  async handle(request: AgentRequest): Promise<AgentResponse> {
    if (!this.delegate) throw new Error("ZCode 插件尚未激活");
    try { return await this.delegate.handle(request); }
    catch (error) {
      if (!(error instanceof AgentOperationError) || error.code !== "WORKBUDDY_TASK_FAILED") throw error;
      const cause = error.cause;
      const detail = cause instanceof Error && cause.message.includes("WorkBuddy")
        ? Object.assign(new Error(cause.message.replaceAll("WorkBuddy", "ZCode"), { cause: cause.cause }), { code: (cause as NodeJS.ErrnoException).code }) : cause;
      throw new AgentOperationError("ZCODE_TASK_FAILED", error.stage.replaceAll("WorkBuddy", "ZCode"), detail);
    }
  }

  async controlSession(request: SessionControlRequest): Promise<AgentResponse> {
    if (!this.delegate) throw new Error("ZCode 插件尚未激活");
    return this.delegate.controlSession(request);
  }
}

export default ZcodePlugin;
