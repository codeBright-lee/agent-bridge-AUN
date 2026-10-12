import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { toDataURL } from "qrcode";
import type { AgentRequest, AgentResponse } from "../../agent";
import type { ChannelIngress, ChannelMessage } from "../../channel";
import type { ChannelIdentity, Plugin, PluginContext, PluginHealth, PluginHttpHandler } from "../../plugin";
import type { PluginManifest } from "../../plugin-manifest";
import { FeishuClient, type FeishuConfig, type FeishuEvent } from "./client";

const manifest: PluginManifest = { id: "feishu", version: "1.0.4", type: "channel", displayName: "飞书通道", entry: "dist/src-ts/plugins/feishu/index.js", apiVersion: "1", process: "in-process", capabilities: ["channel", "channel.bot.setup", "channel.receive", "channel.send", "health"], configSchema: "config.schema.json", managementPage: "/abweb/channels/feishu" };

export interface FeishuPluginOptions { client?: FeishuClient; clientFactory?: (config: FeishuConfig) => FeishuClient; ingress?: ChannelIngress; }

export class FeishuPlugin implements Plugin {
  readonly manifest = manifest;
  private context?: PluginContext; private ingress?: ChannelIngress; private config: Record<string, any> = {};
  private bindings: Record<string, string> = {}; private status: PluginHealth["status"] = "degraded"; private message = "尚未配置飞书机器人"; private unregister: Array<() => void> = [];
  private bots: FeishuConfig[] = [];
  private readonly clients = new Map<string, FeishuClient>();
  private readonly botStates = new Map<string, { status: string; message: string }>();
  private bindingTimes: Record<string, string> = {};
  private readonly seen = new Set<string>();
  constructor(private readonly options: FeishuPluginOptions = {}) { this.ingress = options.ingress; }

  readonly identity: ChannelIdentity = {
    list: async () => ({ evolcore: [], muAgentBridge: this.bots.filter((bot) => this.botStates.get(bot.app_id)?.status === "ready").map((bot) => bot.app_id), localMuAgentBridge: [] }),
    create: async (aid) => { if (!aid.trim()) throw new Error("机器人标识不能为空"); return { aid, status: "请通过配置接口提供 app_id 和 app_secret" }; },
    bind: async (pluginId, aid) => { await this.bindBot(aid || String(this.config.app_id || ""), aid ? pluginId : ""); },
  };

  async activate(context: PluginContext): Promise<void> {
    this.context = context; this.config = { ...context.config }; this.ingress ??= context.ingress; if (!this.ingress) throw new Error("运行时未提供通道消息入口");
    for (const [method, path, handler] of [
      ["POST", "/api/plugins/feishu/bot", this.configureBot],
      ["POST", "/api/plugins/feishu/settings", this.configureSettings],
      ["POST", "/api/plugins/feishu/setup/begin", this.setupBegin],
      ["POST", "/api/plugins/feishu/setup/poll", this.setupPoll],
      ["POST", "/api/plugins/feishu/bind", this.bindAgent],
      ["GET", "/api/plugins/feishu/setup/status", this.setupStatus],
      ...(["", "/app.js", "/style.css"].map((suffix) => ["GET", `/abweb/channels/feishu${suffix}`, this.servePage] as const)),
    ] as const) {
      const route = context.http.register({ method, path, handler }); if (typeof route === "function") this.unregister.push(route);
    }
    this.validate(); this.bindings = this.config.bindings && typeof this.config.bindings === "object" ? { ...this.config.bindings } : {};
    this.bots = Array.isArray(this.config.bots) ? this.config.bots.map((bot: FeishuConfig) => ({ ...bot })) : [];
    if (this.config.app_id && this.config.app_secret && !this.bots.some((bot) => bot.app_id === this.config.app_id)) this.bots.unshift({ app_id: this.config.app_id, app_secret: this.config.app_secret });
    const ids = new Set<string>();
    for (const bot of this.bots) { if (!bot || typeof bot.app_id !== "string" || !bot.app_id.trim() || typeof bot.app_secret !== "string" || !bot.app_secret.trim() || ids.has(bot.app_id)) throw new Error("机器人凭据无效或 App ID 重复"); ids.add(bot.app_id); }
    this.bindingTimes = { ...(this.config.binding_times || {}) };
    this.botStates.clear();
    await Promise.all(this.bots.map(async (bot) => {
      const client = this.options.clientFactory?.(bot) ?? this.options.client ?? new FeishuClient({ ...this.config, ...bot });
      this.clients.set(bot.app_id, client);
      try { await client.start((event) => this.onMessage(event, bot.app_id)); this.botStates.set(bot.app_id, { status: "ready", message: "已连接" }); }
      catch (error) { const message = error instanceof Error ? error.message : String(error); client.close(); this.botStates.set(bot.app_id, { status: "degraded", message }); context.logger.warn("飞书通道连接失败", { appId: bot.app_id, error: message }); }
    }));
    this.status = this.bots.length && this.bots.every((bot) => this.botStates.get(bot.app_id)?.status === "ready") ? "ready" : "degraded";
    this.message = this.status === "ready" ? "已连接" : [...this.botStates.values()].find((state) => state.status !== "ready")?.message || "尚未配置飞书机器人";
  }

  async deactivate(_reason: "stop" | "reload" | "uninstall"): Promise<void> { for (const client of this.clients.values()) client.close(); this.clients.clear(); for (const dispose of this.unregister.splice(0)) dispose(); this.status = "degraded"; this.context = undefined; }
  async health(): Promise<PluginHealth> { return { status: this.status, message: this.message, details: { appId: this.config.app_id || undefined, bindings: this.bindings } }; }

  async handle(_request: AgentRequest): Promise<AgentResponse> { throw new Error("飞书是入站通道插件"); }

  private async onMessage(event: FeishuEvent, appId: string): Promise<void> {
    const allowedFrom = this.csv("allow_from"); const allowedChats = this.csv("allow_chats");
    if (allowedFrom.length && !allowedFrom.includes(event.peerId) || allowedChats.length && (!event.chatId || !allowedChats.includes(event.chatId))) return;
    const key = JSON.stringify([appId, event.messageId]); if (this.seen.has(key)) return; this.seen.add(key); if (this.seen.size > 10000) this.seen.delete(this.seen.values().next().value as string);
    const channelMessage: ChannelMessage = { channel: "feishu", recipientId: appId, chatId: event.chatId, peerId: event.peerId, messageId: event.messageId, text: event.text, threadId: event.threadId, agentPlugin: this.bindings[appId] ?? this.config.agent_plugin ?? "qwenwork", reply: async (text) => { if (text.trim()) await this.clients.get(appId)?.send(event.peerId, text, event.threadId); } };
    try { await this.ingress!.publish(channelMessage); } catch (error) { this.context?.logger.warn("飞书消息处理失败", { error: error instanceof Error ? error.message : String(error) }); }
  }

  private validate(): void { for (const key of ["app_id", "app_secret", "agent_plugin", "allow_from", "allow_chats", "ws_url", "api_base"]) if (this.config[key] !== undefined && typeof this.config[key] !== "string") throw new Error(`${key} 必须是字符串`); }
  private csv(key: string): string[] { return String(this.config[key] ?? "").split(",").map((value) => value.trim()).filter(Boolean); }
  private async persist(): Promise<void> { await mkdir(this.context!.dataDir, { recursive: true }); this.config.bindings = this.bindings; this.config.bots = this.bots; this.config.binding_times = this.bindingTimes; await writeFile(join(this.context!.dataDir, "config.json"), `${JSON.stringify(this.config, null, 2)}\n`, { mode: 0o600 }); }
  private setupStatus: PluginHttpHandler = async (_request, response) => { this.json(response, 200, { app_id: this.config.app_id || "", configured: Boolean(this.config.app_id && this.config.app_secret), status: this.status, message: this.message, bots: this.bots.map((bot) => ({ app_id: bot.app_id, configured: true, ...(this.botStates.get(bot.app_id) || { status: "degraded", message: "等待连接" }), pluginId: this.bindings[bot.app_id] || "", binding_time: this.bindingTimes[bot.app_id] || "" })), bindings: this.bindings, agent_plugin: this.config.agent_plugin || "", allow_from: this.config.allow_from || "", allow_chats: this.config.allow_chats || "" }); };
  private bindAgent: PluginHttpHandler = async (request, response) => {
    try {
      const body = await this.readJson(request);
      const pluginId = typeof body.pluginId === "string" ? body.pluginId.trim() : "";
      const appId = typeof body.app_id === "string" ? body.app_id.trim() : String(this.config.app_id || "");
      await this.bindBot(appId, pluginId);
      this.json(response, 200, { ok: true, app_id: appId, pluginId });
    } catch (error) { this.context?.logger.warn("飞书 Agent 关联失败", { error: error instanceof Error ? error.message : String(error) }); this.json(response, 400, { error: error instanceof Error ? error.message : String(error) }); }
  };
  private async bindBot(appId: string, pluginId: string): Promise<void> {
    if (!this.bots.some((bot) => bot.app_id === appId)) throw new Error("飞书机器人标识不存在");
    if (pluginId && (["aun", "feishu", "abweb"].includes(pluginId) || this.context?.pluginStatus(pluginId) !== "ready")) throw new Error("目标 Agent 插件未启动或类型无效");
    const previous = { ...this.bindings }; const times = { ...this.bindingTimes };
    if (pluginId) { this.bindings[appId] = pluginId; this.bindingTimes[appId] = new Date().toISOString(); } else { delete this.bindings[appId]; delete this.bindingTimes[appId]; }
    try { await this.persist(); } catch (error) { this.bindings = previous; this.bindingTimes = times; throw error; }
    this.context?.logger.info("飞书 Agent 关联已更新", { appId, pluginId });
  }
  private saveBot(appId: string, appSecret: string): void {
    const index = this.bots.findIndex((bot) => bot.app_id === appId);
    if (index < 0) this.bots.push({ app_id: appId, app_secret: appSecret }); else this.bots[index] = { ...this.bots[index], app_secret: appSecret };
    this.config = { ...this.config, app_id: appId, app_secret: appSecret };
  }
  private servePage: PluginHttpHandler = async (request, response) => {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    const file = path.endsWith("/app.js") ? "app.js" : path.endsWith("/style.css") ? "style.css" : "index.html";
    try {
      const content = await readFile(join(__dirname, "public", file));
      response.statusCode = 200; response.setHeader("content-type", file.endsWith(".js") ? "text/javascript; charset=utf-8" : file.endsWith(".css") ? "text/css; charset=utf-8" : "text/html; charset=utf-8");
      response.setHeader("cache-control", "no-store"); response.end(content);
    } catch { this.json(response, 503, { error: "飞书设置页面资源不可用" }); }
  };
  private configureBot: PluginHttpHandler = async (request, response) => {
    try {
      const body = await this.readJson(request);
      const appId = typeof body.app_id === "string" ? body.app_id.trim() : "";
      const providedSecret = typeof body.app_secret === "string" ? body.app_secret.trim() : "";
      const appSecret = providedSecret || (this.bots.find((bot) => bot.app_id === appId)?.app_secret || "");
      if (!appId || !appSecret) return this.json(response, 400, { error: "新机器人需要同时提供 App ID 和 App Secret" });
      this.saveBot(appId, appSecret);
      await this.persist();
      this.context?.logger.info("飞书机器人凭据已保存", { appId });
      this.json(response, 200, { app_id: appId, status: "已保存，重载插件后连接" });
    } catch (error) { this.json(response, 400, { error: error instanceof Error ? error.message : String(error) }); }
  };
  private configureSettings: PluginHttpHandler = async (request, response) => {
    try {
      const body = await this.readJson(request);
      for (const key of ["agent_plugin", "allow_from", "allow_chats"]) if (typeof body[key] !== "string") return this.json(response, 400, { error: `${key} 必须是字符串` });
      this.config = { ...this.config, agent_plugin: body.agent_plugin, allow_from: body.allow_from, allow_chats: body.allow_chats };
      await this.persist(); this.context?.logger.info("飞书通道配置已保存"); this.json(response, 200, { ok: true });
    } catch (error) { this.context?.logger.warn("飞书通道配置失败", { error: error instanceof Error ? error.message : String(error) }); this.json(response, 400, { error: error instanceof Error ? error.message : String(error) }); }
  };
  private setupBegin: PluginHttpHandler = async (_request, response) => {
    try {
      const init = await this.registration("init"); if (init.error) throw new Error(init.error_description ? `${init.error}: ${init.error_description}` : init.error);
      const result = await this.registration("begin", { archetype: "PersonalAgent", auth_method: "client_secret", request_user_info: "open_id" });
      if (result.error) throw new Error(result.error_description ? `${result.error}: ${result.error_description}` : result.error);
      if (typeof result.device_code !== "string" || typeof result.verification_uri_complete !== "string") throw new Error("飞书授权响应缺少设备码或授权 URL");
      const url = new URL(result.verification_uri_complete);
      if (url.protocol !== "https:") throw new Error("飞书授权 URL 必须使用 HTTPS");
      this.json(response, 200, { device_code: result.device_code, url: url.href, qr_url: url.href, qr_image: await toDataURL(url.href, { width: 256, margin: 4 }), interval: Number(result.interval ?? 5), expires_in: Number(result.expires_in ?? result.expire_in ?? 600) });
    } catch (error) { this.json(response, 502, { error: error instanceof Error ? error.message : String(error) }); }
  };
  private setupPoll: PluginHttpHandler = async (request, response) => {
    try {
      const body = await this.readJson(request); const deviceCode = typeof body.device_code === "string" ? body.device_code.trim() : ""; if (!deviceCode) return this.json(response, 400, { error: "device_code 必填" });
      const result = await this.registration("poll", { device_code: deviceCode }); const user = result.user_info as Record<string, unknown> | undefined;
      const appId = typeof result.client_id === "string" ? result.client_id : ""; const appSecret = typeof result.client_secret === "string" ? result.client_secret : "";
      if (appId && appSecret) { this.saveBot(appId, appSecret); await this.persist(); this.context?.logger.info("飞书授权凭据已自动保存", { appId }); return this.json(response, 200, { status: "completed", app_id: appId, owner_open_id: user?.open_id }); }
      const errorCode = typeof result.error === "string" ? result.error : "";
      const status = ["authorization_pending", "slow_down"].includes(errorCode) ? "pending" : errorCode === "access_denied" ? "denied" : errorCode === "expired_token" ? "expired" : "error";
      return this.json(response, 200, { status, ...(status === "error" ? { error: result.error_description || errorCode || "飞书授权响应无效" } : {}), ...(errorCode === "slow_down" ? { slow_down: true } : {}) });
    } catch (error) { this.json(response, 502, { error: error instanceof Error ? error.message : String(error) }); }
  };
  private async registration(action: string, params: Record<string, string> = {}): Promise<Record<string, any>> { const form = new URLSearchParams({ action, ...params }); const response = await fetch("https://accounts.feishu.cn/oauth/v1/app/registration", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form }); if (!response.ok) throw new Error(`飞书授权服务失败：HTTP ${response.status}`); return await response.json() as Record<string, any>; }
  private async readJson(request: import("node:http").IncomingMessage): Promise<Record<string, any>> { let raw = ""; for await (const chunk of request) raw += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk); const body = JSON.parse(raw || "{}"); return body && typeof body === "object" && !Array.isArray(body) ? body : {}; }
  private json(response: import("node:http").ServerResponse, status: number, value: Record<string, unknown>): void { response.statusCode = status; response.setHeader("content-type", "application/json; charset=utf-8"); response.end(JSON.stringify(value)); }
}

export default FeishuPlugin;
