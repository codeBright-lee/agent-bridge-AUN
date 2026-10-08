import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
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

const manifest: PluginManifest = {
  id: "aun", version: "1.0.0", type: "channel", displayName: "AUN 通道",
  entry: "dist/src-ts/plugins/aun/index.js", apiVersion: "1", process: "in-process",
  capabilities: ["channel", "channel.identity.create", "channel.receive", "channel.send", "health"],
  configSchema: "config.schema.json",
};
async function loadSdk(): Promise<AunSdk> {
  const resolver = createRequire(__filename);
  const dynamicImport = new Function("url", "return import(url)") as (url: string) => Promise<AunSdk>;
  for (const modules of resolver.resolve.paths("@agentunion/fastaun") ?? []) {
    const packageRoot = join(modules, "@agentunion", "fastaun");
    try {
      const metadata = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8")) as {
        main?: string;
        exports?: { "."?: { import?: string } | string };
      };
      const entry = typeof metadata.exports?.["."] === "object" ? metadata.exports["."]?.import : metadata.exports?.["."];
      return await dynamicImport(pathToFileURL(join(packageRoot, entry ?? metadata.main ?? "index.js")).href);
    } catch { /* 继续查找上一级 node_modules */ }
  }
  throw new Error("未找到 @agentunion/fastaun，请确认 AUN 插件依赖已安装");
}
const aidPattern = /^[a-z0-9][a-z0-9_-]{2,63}\.[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;

export class AunPlugin implements Plugin {
  readonly manifest = manifest;
  private context?: PluginContext;
  private sdk?: AunSdk;
  private store?: InstanceType<AunSdk["AIDStore"]>;
  private client?: InstanceType<AunSdk["AUNClient"]>;
  private subscription?: { unsubscribe(): void };
  private unregister?: () => void;
  private ingress?: ChannelIngress;
  private aid = "";
  private config: Record<string, unknown> = {};
  private status: PluginHealth["status"] = "degraded";
  private healthMessage = "尚未配置 AID";
  private readonly seen = new DuplicateTracker();

  constructor(options: { sdk?: AunSdk; ingress?: ChannelIngress } = {}) { this.sdk = options.sdk; this.ingress = options.ingress; }

  async activate(context: PluginContext): Promise<void> {
    this.context = context;
    this.config = { ...context.config };
    for (const key of ["aid", "owner_aid", "aun_path", "encryption_seed", "root_ca_path", "allow_from", "agent_plugin"]) {
      if (this.config[key] !== undefined && typeof this.config[key] !== "string") throw new Error(`${key} 必须是字符串`);
    }
    if (this.config.verify_ssl !== undefined && typeof this.config.verify_ssl !== "boolean") throw new Error("verify_ssl 必须是布尔值");
    if (this.config.delivery_mode !== undefined && !["fanout", "queue"].includes(String(this.config.delivery_mode))) throw new Error("delivery_mode 只能是 fanout 或 queue");
    if (this.config.aid && !aidPattern.test(String(this.config.aid))) throw new Error("AID 格式无效");
    if (this.config.owner_aid && !aidPattern.test(String(this.config.owner_aid))) throw new Error("Owner AID 格式无效");
    this.ingress ??= context.ingress;
    if (!this.ingress) throw new Error("运行时未提供通道消息入口");
    this.sdk ??= await loadSdk();
    await mkdir(this.path(), { recursive: true });
    this.store = this.newStore();
    const disposer = context.http.register({ method: "POST", path: "/api/plugins/aun/aid", handler: this.createAid });
    if (typeof disposer === "function") this.unregister = disposer;
    this.aid = typeof this.config.aid === "string" ? this.config.aid.trim() : "";
    if (this.aid) await this.connectAid(this.aid);
  }

  private async connectAid(aid: string): Promise<void> {
    try {
      const loaded = this.store!.load(aid);
      if (!loaded.ok || !loaded.data) throw new Error(loaded.error?.message ?? "本地密钥库中不存在该 AID");
      this.client = new this.sdk!.AUNClient(loaded.data.aid);
      this.subscription = this.client.on("message.received", (payload) => this.onMessage(payload));
      await this.client.connect();
      this.status = "ready";
      this.healthMessage = "已连接";
    } catch (error) {
      this.status = "degraded";
      this.healthMessage = safeError(error);
      this.context?.logger.warn("AUN 通道连接失败", { error: this.healthMessage });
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
    this.unregister?.();
    this.unregister = undefined;
    this.context?.http.unregister("aun");
    this.context = undefined;
  }

  async health(): Promise<PluginHealth> {
    return { status: this.status, message: this.healthMessage, details: { aid: this.aid || undefined, connected: this.status === "ready" } };
  }

  async handle(_request: AgentRequest): Promise<AgentResponse> { throw new Error("AUN 是入站通道插件"); }

  private path(): string {
    const configured = this.config.aun_path;
    return typeof configured === "string" && configured.trim() ? configured : join(this.context!.dataDir, "aun");
  }

  private newStore(): InstanceType<AunSdk["AIDStore"]> {
    return new this.sdk!.AIDStore({ aunPath: this.path(), encryptionSeed: typeof this.config.encryption_seed === "string" ? this.config.encryption_seed : "", verifySsl: typeof this.config.verify_ssl === "boolean" ? this.config.verify_ssl : true, rootCaPath: this.config.root_ca_path });
  }

  private createAid: PluginHttpHandler = async (request, response) => {
    let input: unknown;
    try {
      let body = "";
      for await (const chunk of request) {
        body += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
        if (body.length > 65536) throw new Error("请求内容过大");
      }
      input = JSON.parse(body);
    } catch (error) {
      return this.json(response, 400, { error: error instanceof Error && error.message === "请求内容过大" ? error.message : "JSON 请求格式无效" });
    }
    const aid = input && typeof input === "object" && typeof (input as Record<string, unknown>).aid === "string" ? ((input as Record<string, unknown>).aid as string).trim() : "";
    if (!aidPattern.test(aid)) return this.json(response, 400, { error: "AID 格式无效" });
    if (this.aid && aid !== this.aid) return this.json(response, 409, { error: "创建其他身份前请先停止当前 AID" });
    if (aid === this.aid) return this.json(response, 200, { aid, status: "existing", connection: this.status });
    try {
      const body = input as Record<string, unknown>;
      const owner = typeof body.owner_aid === "string" && body.owner_aid.trim()
        ? body.owner_aid.trim()
        : typeof this.config.owner_aid === "string" ? this.config.owner_aid.trim() : "";
      if (!owner) return this.json(response, 400, { error: "创建 AID 时必须提供 Owner AID" });
      if (!aidPattern.test(owner)) return this.json(response, 400, { error: "Owner AID 格式无效" });
      const result = await this.store!.register({ aid, type: "agent", owner });
      if (!result.ok) return this.json(response, 502, { error: result.error?.code ?? "注册失败", message: redact(result.error?.message ?? "AID 注册失败") });
      if (result.data?.ownership_status !== "active") return this.json(response, 202, { aid, owner, status: "等待 Owner 确认", operation_id: result.data?.operation_id });
      this.config.aid = aid;
      this.config.owner_aid = owner;
      this.config.aun_path = this.path();
      await mkdir(this.context!.dataDir, { recursive: true });
      await writeFile(join(this.context!.dataDir, "config.json"), `${JSON.stringify(this.config, null, 2)}\n`, { mode: 0o600 });
      this.aid = aid;
      await this.connectAid(aid);
      return this.json(response, 201, { aid, status: "已创建", connection: this.status });
    } catch (error) {
      this.context?.logger.warn("AUN AID 注册失败", { error: safeError(error) });
      return this.json(response, 502, { error: safeError(error) });
    }
  };

  private async onMessage(payload: unknown): Promise<void> {
    const message = normalizeAunMessage(payload, this.aid, typeof this.config.allow_from === "string" ? this.config.allow_from : undefined);
    if (!message || !this.seen.add(message.messageId ?? "")) return;
    const channelMessage: ChannelMessage = {
      channel: "aun", peerId: message.peerId, messageId: message.messageId, text: message.text, threadId: message.threadId,
      agentPlugin: typeof this.config.agent_plugin === "string" && this.config.agent_plugin.trim() ? this.config.agent_plugin.trim() : "qwenwork",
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
    try { await this.ingress!.publish(channelMessage); }
    catch (error) { this.context?.logger.warn("AUN 消息处理失败", { error: safeError(error) }); }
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

  private json(response: import("node:http").ServerResponse, status: number, value: Record<string, unknown>): void {
    response.statusCode = status;
    response.setHeader("content-type", "application/json; charset=utf-8");
    response.end(JSON.stringify(value));
  }
}

export default AunPlugin;

function safeError(error: unknown): string {
  return redact(error instanceof Error ? error.message : String(error)).slice(0, 240);
}

function redact(message: string): string {
  return message.replace(/(private[_ -]?key|seed|token|certificate)\s*[:=]\s*[^\s,;]+/gi, "$1=[已隐藏]");
}
