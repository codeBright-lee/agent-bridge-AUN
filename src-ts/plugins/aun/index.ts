import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentRequest, AgentResponse } from "../../agent";
import type { ChannelIngress, ChannelMessage } from "../../channel";
import type { Plugin, PluginContext, PluginHealth, PluginHttpHandler } from "../../plugin";
import type { PluginManifest } from "../../plugin-manifest";
import { DuplicateTracker, normalizeAunMessage } from "./messages";

export interface AunSdk {
  AIDStore: new (options: Record<string, unknown>) => {
    register(params: { aid: string; type: string; owner: string }): Promise<{ ok: boolean; data?: Record<string, unknown>; error?: { code?: string; message?: string } }>;
    load(aid: string): { ok: boolean; data?: { aid: unknown }; error?: { message?: string } };
    close(): void | Promise<void>;
  };
  AUNClient: new (aid: unknown) => {
    on(event: string, handler: (payload: unknown) => void | Promise<void>): { unsubscribe(): void };
    connect(options?: Record<string, unknown>): Promise<void>;
    close(): void | Promise<void>;
    call(method: string, params: Record<string, unknown>): Promise<unknown>;
  };
  E2EEError?: new (...args: never[]) => Error;
  E2EEDecryptFailedError?: new (...args: never[]) => Error;
  E2EEDegradedError?: new (...args: never[]) => Error;
}

const manifest: PluginManifest = require("../../../../plugins/aun/plugin.json");
const importModule = new Function("specifier", "return import(specifier)") as (specifier: string) => Promise<AunSdk>;
const aidPattern = /^[a-z0-9][a-z0-9_-]{2,63}\.[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;

export class AunPlugin implements Plugin {
  readonly manifest = manifest;
  private context?: PluginContext;
  private sdk?: AunSdk;
  private store?: InstanceType<AunSdk["AIDStore"]>;
  private client?: InstanceType<AunSdk["AUNClient"]>;
  private subscription?: { unsubscribe(): void };
  private unregister: Array<() => void> = [];
  private ingress?: ChannelIngress;
  private aid = "";
  private config: Record<string, unknown> = {};
  private status: PluginHealth["status"] = "degraded";
  private healthMessage = "AID is not configured";
  private readonly seen = new DuplicateTracker();

  constructor(options: { sdk?: AunSdk; ingress?: ChannelIngress } = {}) {
    this.sdk = options.sdk;
    this.ingress = options.ingress;
  }

  async activate(context: PluginContext): Promise<void> {
    this.context = context;
    this.config = { ...context.config };
    for (const key of ["aid", "owner_aid", "aun_path", "encryption_seed", "root_ca_path", "allow_from"]) {
      if (this.config[key] !== undefined && typeof this.config[key] !== "string") throw new Error(`${key} must be a string`);
    }
    if (this.config.verify_ssl !== undefined && typeof this.config.verify_ssl !== "boolean") throw new Error("verify_ssl must be a boolean");
    if (this.config.delivery_mode !== undefined && !["fanout", "queue"].includes(String(this.config.delivery_mode))) throw new Error("delivery_mode must be fanout or queue");
    if (this.config.aid && !aidPattern.test(String(this.config.aid))) throw new Error("aid format is invalid");
    if (this.config.owner_aid && !aidPattern.test(String(this.config.owner_aid))) throw new Error("owner_aid format is invalid");
    this.ingress ??= context.ingress;
    this.sdk ??= await importModule("@agentunion/fastaun");
    const aunPath = this.path();
    await mkdir(aunPath, { recursive: true });
    this.store = this.newStore();
    this.registerRoutes(context);
    this.aid = typeof this.config.aid === "string" ? this.config.aid.trim() : "";
    if (!this.aid) return;
    await this.connectAid(this.aid);
  }

  private async connectAid(aid: string): Promise<void> {
    try {
      const loaded = this.store!.load(aid);
      if (!loaded.ok || !loaded.data) throw new Error(loaded.error?.message ?? "AID is not available in the local keystore");
      this.client = new this.sdk!.AUNClient(loaded.data.aid);
      this.subscription = this.client.on("message.received", (payload) => this.onMessage(payload));
      await this.client.connect();
      this.status = "ready";
      this.healthMessage = "connected";
    } catch (error) {
      this.status = "degraded";
      this.healthMessage = safeError(error);
      this.context?.logger.warn("AUN channel could not connect", { error: this.healthMessage });
      await this.closeClient();
    }
  }

  async deactivate(_reason: "stop" | "reload" | "uninstall"): Promise<void> {
    this.status = "degraded";
    this.subscription?.unsubscribe();
    this.subscription = undefined;
    await this.closeClient();
    await this.store?.close();
    this.store = undefined;
    for (const unregister of this.unregister.splice(0)) unregister();
    this.context?.http.unregister("aun");
    this.context = undefined;
  }

  async health(): Promise<PluginHealth> {
    return { status: this.status, message: this.healthMessage, details: { aid: this.aid || undefined, connected: this.status === "ready" } };
  }

  async handle(_request: AgentRequest): Promise<AgentResponse> {
    throw new Error("AUN is an inbound channel plugin");
  }

  private path(): string {
    const configured = this.config.aun_path;
    return typeof configured === "string" && configured.trim() ? configured : join(this.context!.dataDir, "aun");
  }

  private newStore(): InstanceType<AunSdk["AIDStore"]> {
    return new this.sdk!.AIDStore({ aunPath: this.path(), encryptionSeed: typeof this.config.encryption_seed === "string" ? this.config.encryption_seed : "", verifySsl: typeof this.config.verify_ssl === "boolean" ? this.config.verify_ssl : true, rootCaPath: this.config.root_ca_path });
  }

  private registerRoutes(context: PluginContext): void {
    const disposer = context.http.register({ method: "POST", path: "/api/plugins/aun/aid", handler: this.createAid as PluginHttpHandler });
    if (typeof disposer === "function") this.unregister.push(disposer);
  }

  private createAid: PluginHttpHandler = async (request, response) => {
    let input: unknown;
    try {
      let body = "";
      for await (const chunk of request) {
        body += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
        if (body.length > 65536) throw new Error("request body too large");
      }
      input = JSON.parse(body);
    } catch (error) {
      return json(response, 400, { error: error instanceof Error && error.message === "request body too large" ? "request body too large" : "invalid JSON body" });
    }
    const aid = input && typeof input === "object" && typeof (input as Record<string, unknown>).aid === "string" ? ((input as Record<string, unknown>).aid as string).trim() : "";
    if (!aidPattern.test(aid)) return json(response, 400, { error: "aid format is invalid" });
    if (this.aid && aid !== this.aid) return json(response, 409, { error: "stop the configured AID before creating another identity" });
    if (aid === this.aid) return json(response, 200, { aid, status: "existing", connection: this.status });
    try {
      const owner = typeof this.config.owner_aid === "string" && this.config.owner_aid.trim() ? this.config.owner_aid.trim() : "lihui7.agentid.cn";
      if (!aidPattern.test(owner)) return json(response, 400, { error: "owner AID format is invalid" });
      const result = await this.store!.register({ aid, type: "agent", owner });
      if (!result.ok) return json(response, 502, { error: result.error?.code ?? "registration_failed", message: redact(result.error?.message ?? "AID registration failed") });
      if (result.data?.ownership_status !== "active") {
        return json(response, 202, { aid, owner, status: "owner_confirmation_required", operation_id: result.data?.operation_id });
      }
      this.config.aid = aid;
      this.config.owner_aid = owner;
      this.config.aun_path = this.path();
      await mkdir(this.context!.dataDir, { recursive: true });
      await writeFile(join(this.context!.dataDir, "config.json"), `${JSON.stringify(this.config, null, 2)}\n`, { mode: 0o600 });
      this.aid = aid;
      await this.connectAid(aid);
      return json(response, 201, { aid, status: "created", connection: this.status });
    } catch (error) {
      this.context?.logger.warn("AUN AID registration failed", { error: safeError(error) });
      return json(response, 502, { error: safeError(error) });
    }
  };

  private async onMessage(payload: unknown): Promise<void> {
    const message = normalizeAunMessage(payload, this.aid, typeof this.config.allow_from === "string" ? this.config.allow_from : undefined);
    if (!message || !this.seen.add(message.messageId ?? "")) return;
    const channelMessage: ChannelMessage = {
      channel: "aun", peerId: message.peerId, messageId: message.messageId, text: message.text, threadId: message.threadId,
      reply: async (text) => {
        if (!text.trim()) return;
        const payload: Record<string, unknown> = { type: "text", text };
        if (message.threadId) payload.thread_id = message.threadId;
        const params = { to: message.peerId, payload, encrypt: true };
        try { await this.client!.call("message.send", params); }
        catch (error) {
          if (!this.isE2eeError(error)) throw error;
          await this.client!.call("message.send", { ...params, encrypt: false });
        }
      },
    };
    try { await this.ingress?.publish(channelMessage); }
    catch (error) { this.context?.logger.warn("AUN inbound message delivery failed", { error: safeError(error) }); }
  }

  private isE2eeError(error: unknown): boolean {
    const sdk = this.sdk!;
    return [sdk.E2EEError, sdk.E2EEDecryptFailedError, sdk.E2EEDegradedError].some((type) => !!type && error instanceof type)
      || (error instanceof Error && /^(E2EE|E2EE[A-Za-z]+Error)/.test(error.name));
  }

  private async closeClient(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    if (client) await client.close();
  }
}

export default AunPlugin;

function json(response: import("node:http").ServerResponse, status: number, value: Record<string, unknown>): void {
  response.statusCode = status;
  response.setHeader("content-type", "application/json; charset=utf-8");
  response.end(JSON.stringify(value));
}

function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return redact(message).slice(0, 240);
}

function redact(message: string): string {
  return message.replace(/(private[_ -]?key|seed|token|certificate)\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]");
}
