import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { X509Certificate } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import type { AgentRequest, AgentResponse } from "../../agent";
import type { ChannelIngress, ChannelMessage } from "../../channel";
import type { ChannelIdentity, Plugin, PluginContext, PluginHealth, PluginHttpHandler } from "../../plugin";
import type { PluginManifest } from "../../plugin-manifest";
import { DuplicateTracker, normalizeAunMessage } from "./messages";
import { configureAidForPlugin } from "./evolcore";

export interface AunSdk {
  AIDStore: new (options: Record<string, unknown>) => {
    register(aid: string): Promise<{ ok: boolean; data?: Record<string, unknown>; error?: { code?: string; message?: string } }>;
    load(aid: string): { ok: boolean; data?: { aid: unknown }; error?: { message?: string } };
    list(): { ok: boolean; data?: { identities?: Array<{ aid: string }> }; error?: { message?: string } };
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
  id: "aun", version: "1.0.20", type: "channel", displayName: "AUN 通道",
  entry: "dist/src-ts/plugins/aun/index.js", apiVersion: "1", process: "in-process",
  capabilities: ["channel", "channel.identity.create", "channel.receive", "channel.send", "health"],
  configSchema: "config.schema.json",
  managementPage: "/abweb/channels/aun",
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
const aunRootFingerprint = "DD:09:E9:FD:31:6C:42:DC:7D:F3:5C:98:9C:2C:76:3A:A1:88:D8:4C:9C:C9:FC:D4:2E:A3:10:A2:62:1E:C5:45";

export class AunPlugin implements Plugin {
  readonly manifest = manifest;
  private context?: PluginContext;
  private sdk?: AunSdk;
  private store?: InstanceType<AunSdk["AIDStore"]>;
  private readonly clients = new Map<string, { client: InstanceType<AunSdk["AUNClient"]>; subscription?: { unsubscribe(): void } }>();
  private readonly identities = new Set<string>();
  private readonly legacyCreatedAids = new Set<string>();
  private bindings: Record<string, string> = {};
  private bindingTimes: Record<string, string> = {};
  private creating = false;
  private unregister: Array<() => void> = [];
  private ingress?: ChannelIngress;
  private aid = "";
  private config: Record<string, unknown> = {};
  private status: PluginHealth["status"] = "degraded";
  private healthMessage = "尚未配置 AID";
  private readonly seen = new DuplicateTracker();

  constructor(private readonly options: { sdk?: AunSdk; ingress?: ChannelIngress } = {}) { this.sdk = options.sdk; this.ingress = options.ingress; }

  readonly identity: ChannelIdentity = {
    list: async () => {
      const connected = [...this.clients.keys()];
      return {
        evolcore: connected.filter((aid) => !this.identities.has(aid) && !this.legacyCreatedAids.has(aid)).sort(),
        muAgentBridge: connected.filter((aid) => this.identities.has(aid) || this.legacyCreatedAids.has(aid)).sort(),
        localMuAgentBridge: [...this.identities].filter((aid) => !this.clients.has(aid)).sort(),
      };
    },
    create: async (aid, owner) => {
      if (!aidPattern.test(aid) || !aidPattern.test(owner)) throw new Error("需要有效的 AID 和 Owner AID");
      if (this.creating) throw new Error("正在创建身份，请稍后再试");
      this.creating = true;
      try {
        if (!this.identities.has(aid)) {
          // Owner AID 是本地归属配置；身份签发沿用 EvolCore 的兼容注册流程。
          await this.prepareTrustRoots(aid);
          const result = await this.store!.register(aid);
          if (!result.ok) throw new Error(redact(result.error?.message ?? result.error?.code ?? "AID 注册失败"));
          const loaded = this.store!.load(aid);
          if (!loaded.ok || !loaded.data) throw new Error(loaded.error?.message ?? "注册后未能加载本地身份");
          this.identities.add(aid);
          this.config.aid = this.aid = aid;
          this.config.owner_aid = owner;
          this.config.aun_path = this.path();
          await this.persist();
          this.context?.logger.info("AUN 身份已创建", { aid, owner });
        }
        const connectionError = !this.clients.has(aid) ? await this.connectAid(aid) : undefined;
        return { aid, status: "已创建", connection: this.clients.has(aid) ? "ready" : "degraded", ...(connectionError ? { connectionError } : {}) };
      } finally { this.creating = false; }
    },
    bind: async (pluginId, aid, port) => {
      if (pluginId === "aun" || pluginId === "abweb") throw new Error("只能关联 Agent 插件");
      const previous = this.bindings;
      const previousTimes = this.bindingTimes;
      this.bindings = { ...previous };
      this.bindingTimes = { ...previousTimes };
      try {
      if (aid) {
        if (!aidPattern.test(aid)) throw new Error("AID 格式无效");
        if (this.context?.pluginStatus(pluginId) !== "ready") throw new Error("目标 Agent 插件未启动");
        if (this.identities.has(aid) || this.legacyCreatedAids.has(aid)) {
          if (!this.clients.has(aid)) await this.connectAid(aid);
          if (!this.clients.has(aid)) throw new Error("AID 当前未连接");
          for (const [identity, target] of Object.entries(this.bindings)) if (target === pluginId) { delete this.bindings[identity]; delete this.bindingTimes[identity]; }
          this.bindings[aid] = pluginId;
        } else {
          const connected = await this.identity.list();
          if (![...connected.evolcore, ...connected.muAgentBridge].includes(aid)) throw new Error("AID 当前未连接");
          await configureAidForPlugin(pluginId, aid, port);
          for (const [identity, target] of Object.entries(this.bindings)) if (target === pluginId) { delete this.bindings[identity]; delete this.bindingTimes[identity]; }
        }
      } else {
        for (const [identity, target] of Object.entries(this.bindings)) if (target === pluginId) { delete this.bindings[identity]; delete this.bindingTimes[identity]; }
      }
      if (aid) this.bindingTimes[aid] = new Date().toISOString();
      await this.persist();
      } catch (error) { this.bindings = previous; this.bindingTimes = previousTimes; this.config.bindings = previous; this.config.binding_times = previousTimes; this.context?.logger.error("AUN 身份关联失败", { aid, pluginId, error: safeError(error) }); throw error; }
      this.context?.logger.info("AUN 身份关联已更新", { aid, pluginId });
    },
  };

  private async persist(): Promise<void> {
    this.config.identities = [...this.identities].sort();
    this.config.bindings = this.bindings;
    this.config.binding_times = this.bindingTimes;
    await writeFile(join(this.context!.dataDir, "config.json"), `${JSON.stringify(this.config, null, 2)}\n`, { mode: 0o600 });
  }

  async activate(context: PluginContext): Promise<void> {
    this.context = context;
    this.config = { ...context.config };
    this.legacyCreatedAids.clear();
    try {
      const created = JSON.parse(await readFile(join(context.dataDir, "..", "created-aids.json"), "utf8"));
      if (Array.isArray(created)) for (const aid of created) if (typeof aid === "string" && aidPattern.test(aid)) this.legacyCreatedAids.add(aid);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") context.logger.warn("读取旧版身份创建记录失败", { error: safeError(error) });
    }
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
    for (const [method, path, handler] of [
      ["POST", "/api/plugins/aun/aid", this.createAid],
      ["GET", "/api/plugins/aun/identities", this.listIdentities],
      ["POST", "/api/plugins/aun/bind", this.bindAgent],
      ["POST", "/api/plugins/aun/settings", this.saveSettings],
      ...(["", "/app.js", "/style.css"].map((suffix) => ["GET", `/abweb/channels/aun${suffix}`, this.servePage] as const)),
    ] as const) { const dispose = context.http.register({ method, path, handler }); if (typeof dispose === "function") this.unregister.push(dispose); }
    this.aid = typeof this.config.aid === "string" ? this.config.aid.trim() : "";
    this.bindings = this.config.bindings && typeof this.config.bindings === "object" && !Array.isArray(this.config.bindings) ? { ...this.config.bindings as Record<string, string> } : {};
    this.bindingTimes = this.config.binding_times && typeof this.config.binding_times === "object" && !Array.isArray(this.config.binding_times) ? { ...this.config.binding_times as Record<string, string> } : {};
    for (const aid of Array.isArray(this.config.identities) ? this.config.identities : []) {
      if (typeof aid === "string" && aidPattern.test(aid)) this.identities.add(aid);
    }
    if (this.aid) this.identities.add(this.aid);
    for (const aid of this.identities) await this.connectAid(aid);
    // AUN 插件直接连接本地密钥库中的所有 AID，不依赖 ec 进程或 CLI。
    for (const aid of this.listStoreAids()) if (!this.clients.has(aid)) await this.connectAid(aid);
  }

  private async connectAid(aid: string): Promise<string | undefined> {
    try {
      await this.prepareTrustRoots(aid);
      const loaded = this.store!.load(aid);
      if (!loaded.ok || !loaded.data) throw new Error(loaded.error?.message ?? "本地密钥库中不存在该 AID");
      const client = new this.sdk!.AUNClient(loaded.data.aid);
      const subscription = this.identities.has(aid) || this.legacyCreatedAids.has(aid)
        ? client.on("message.received", (payload) => this.onMessage(payload, aid))
        : undefined;
      try { await client.connect(); }
      catch (error) { subscription?.unsubscribe(); await client.close(); throw error; }
      this.clients.set(aid, { client, subscription });
      this.status = "ready";
      this.healthMessage = "已连接";
    } catch (error) {
      this.status = "degraded";
      this.healthMessage = safeError(error);
      this.context?.logger.warn("AUN 通道连接失败", { aid, error: this.healthMessage });
      return this.healthMessage;
    }
  }

  async deactivate(_reason: "stop" | "reload" | "uninstall"): Promise<void> {
    this.status = "degraded";
    for (const { client, subscription } of this.clients.values()) { subscription?.unsubscribe(); await client.close(); }
    this.clients.clear();
    await this.store?.close();
    this.store = undefined;
    for (const dispose of this.unregister.splice(0)) dispose();
    this.context?.http.unregister("aun");
    this.context = undefined;
  }

  async health(): Promise<PluginHealth> {
    return { status: this.clients.size ? "ready" : this.status, message: this.healthMessage, details: { aid: this.aid || undefined, connected: this.clients.size > 0, aids: [...this.clients.keys()], identities: [...this.identities], bindings: this.bindings } };
  }

  async handle(_request: AgentRequest): Promise<AgentResponse> { throw new Error("AUN 是入站通道插件"); }

  private path(): string {
    const configured = this.config.aun_path;
    if (typeof configured === "string" && configured.trim()) return configured;
    return resolve(process.env.AUN_HOME ?? process.env.EVOLCORE_HOME ?? join(homedir(), ".evolcore"));
  }

  private newStore(): InstanceType<AunSdk["AIDStore"]> {
    const rootCaPath = this.rootCaPath();
    return new this.sdk!.AIDStore({ aunPath: this.path(), encryptionSeed: typeof this.config.encryption_seed === "string" && this.config.encryption_seed ? this.config.encryption_seed : "evol", verifySsl: typeof this.config.verify_ssl === "boolean" ? this.config.verify_ssl : true, rootCaPath: existsSync(rootCaPath) ? rootCaPath : undefined });
  }

  private rootCaPath(): string {
    return typeof this.config.root_ca_path === "string" && this.config.root_ca_path
      ? this.config.root_ca_path
      : join(this.context!.dataDir, "CA", "root", "root.crt");
  }

  private async prepareTrustRoots(aid: string): Promise<void> {
    const rootCaPath = this.rootCaPath();
    const customPath = typeof this.config.root_ca_path === "string" && this.config.root_ca_path.trim();
    if (existsSync(rootCaPath)) {
      if (customPath) return;
      const existing = new X509Certificate(await readFile(rootCaPath, "utf8"));
      if (existing.fingerprint256 !== aunRootFingerprint) throw new Error("AUN 插件根证书指纹校验失败");
      return;
    }
    if (customPath) throw new Error("配置的 AUN 根证书文件不存在");
    try {
      const cert = new X509Certificate(await readFile(join(__dirname, "certs", "root.crt"), "utf8"));
      if (cert.fingerprint256 !== aunRootFingerprint) throw new Error("内置 AUN 根证书指纹校验失败");
      await mkdir(dirname(rootCaPath), { recursive: true });
      await writeFile(rootCaPath, cert.toString(), { mode: 0o600, flag: "wx" });
      const oldStore = this.store;
      const newStore = this.newStore();
      this.store = newStore;
      try { await oldStore?.close(); }
      catch (error) { this.context?.logger.warn("关闭旧 AUN Store 失败", { error: safeError(error) }); }
      this.context?.logger.info("AUN 固定信任根证书已安装", { aid });
    } catch (error) {
      this.context?.logger.warn("AUN Gateway 信任根证书初始化失败", { aid, error: safeError(error) });
      throw new Error(`AUN Gateway 信任根证书初始化失败：${safeError(error)}`);
    }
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
    try {
      const body = input as Record<string, unknown>;
      const requestedOwner = body.owner_aid ?? body.ownerAid;
      const owner = typeof requestedOwner === "string" && requestedOwner.trim()
        ? requestedOwner.trim()
        : typeof this.config.owner_aid === "string" ? this.config.owner_aid.trim() : "";
      if (!owner) return this.json(response, 400, { error: "创建 AID 时必须提供 Owner AID" });
      if (!aidPattern.test(owner)) return this.json(response, 400, { error: "Owner AID 格式无效" });
      const result = await this.identity.create(aid, owner);
      return this.json(response, result.status === "等待 Owner 确认" ? 202 : 201, result);
    } catch (error) {
      this.context?.logger.warn("AUN AID 注册失败", { error: safeError(error) });
      return this.json(response, 502, { error: safeError(error) });
    }
  };

  private listStoreAids(): string[] {
    const result = this.store?.list();
    if (!result?.ok || !Array.isArray(result.data?.identities)) return [];
    return [...new Set(result.data.identities.filter((item) => item && typeof item.aid === "string" && aidPattern.test(item.aid)).map((item) => item.aid))].sort();
  }

  private listIdentities: PluginHttpHandler = async (_request, response) => {
    const groups = await this.identity.list();
    const connected = new Set([...groups.evolcore, ...groups.muAgentBridge]);
    const localAids = this.listStoreAids().filter((aid) => !connected.has(aid));
    this.json(response, 200, { groups, localAids, bindings: this.bindings, bindingTimes: this.bindingTimes });
  };

  private saveSettings: PluginHttpHandler = async (request, response) => {
    try {
      let raw = ""; for await (const chunk of request) { raw += chunk; if (raw.length > 65536) throw new Error("请求内容过大"); }
      const body = JSON.parse(raw || "{}");
      for (const key of ["agent_plugin", "allow_from", "aun_path"]) if (typeof body[key] !== "string") return this.json(response, 400, { error: `${key} 必须是字符串` });
      if (body.encryption_seed !== undefined && typeof body.encryption_seed !== "string") return this.json(response, 400, { error: "encryption_seed 必须是字符串" });
      this.config = { ...this.config, agent_plugin: body.agent_plugin, allow_from: body.allow_from, aun_path: body.aun_path, ...(body.encryption_seed ? { encryption_seed: body.encryption_seed } : {}) };
      await this.persist(); this.context?.logger.info("AUN 通道配置已保存"); this.json(response, 200, { ok: true });
    } catch (error) { this.context?.logger.warn("AUN 通道配置失败", { error: safeError(error) }); this.json(response, 400, { error: safeError(error) }); }
  };

  private bindAgent: PluginHttpHandler = async (request, response) => {
    try {
      let raw = ""; for await (const chunk of request) { raw += chunk; if (raw.length > 65536) throw new Error("请求内容过大"); }
      const body = JSON.parse(raw || "{}");
      const aid = typeof body.aid === "string" ? body.aid.trim() : "";
      const pluginId = typeof body.pluginId === "string" ? body.pluginId.trim() : "";
      const port = Number(body.port);
      if (!aidPattern.test(aid) || !/^[a-z][a-z0-9-]{1,63}$/.test(pluginId) || !Number.isInteger(port) || port < 1 || port > 65535) return this.json(response, 400, { error: "关联参数无效" });
      await this.identity.bind(pluginId, aid, port);
      this.json(response, 200, { ok: true });
    } catch (error) { this.json(response, 400, { error: safeError(error) }); }
  };

  private servePage: PluginHttpHandler = async (request, response) => {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    const file = path.endsWith("/app.js") ? "app.js" : path.endsWith("/style.css") ? "style.css" : "index.html";
    try {
      const content = await readFile(join(__dirname, "public", file));
      response.statusCode = 200; response.setHeader("content-type", file.endsWith(".js") ? "text/javascript; charset=utf-8" : file.endsWith(".css") ? "text/css; charset=utf-8" : "text/html; charset=utf-8");
      response.setHeader("cache-control", "no-store"); response.end(content);
    } catch { this.json(response, 503, { error: "AUN 设置页面资源不可用" }); }
  };

  private async onMessage(payload: unknown, aid: string): Promise<void> {
    const message = normalizeAunMessage(payload, aid, typeof this.config.allow_from === "string" ? this.config.allow_from : undefined);
    if (!message || !this.seen.add(message.messageId ? `${aid}:${message.messageId}` : "")) return;
    const channelMessage: ChannelMessage = {
      channel: "aun", recipientId: aid, peerId: message.peerId, messageId: message.messageId, text: message.text, threadId: message.threadId,
      agentPlugin: this.bindings[aid] || (typeof this.config.agent_plugin === "string" && this.config.agent_plugin.trim() ? this.config.agent_plugin.trim() : "qwenwork"),
      reply: async (text) => {
        if (!text.trim()) return;
        const payload: Record<string, unknown> = { type: "text", text };
        if (message.threadId) payload.thread_id = message.threadId;
        const params = { to: message.peerId, payload, encrypt: true };
        try { await this.clients.get(aid)!.client.call("message.send", params); }
        catch (error) {
          if (!this.isE2eeError(error)) throw error;
          await this.clients.get(aid)!.client.call("message.send", { ...params, encrypt: false });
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
