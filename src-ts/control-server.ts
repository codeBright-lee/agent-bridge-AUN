import { createServer, IncomingMessage, Server, ServerResponse } from "node:http";
import { PluginManager } from "./plugin-manager";

export interface ControlServerOptions { manager: PluginManager; host?: string; port?: number; token?: string; }
export interface ControlAddress { host: string; port: number; }
export class ControlServer {
  private readonly server: Server;
  private address?: ControlAddress;
  constructor(private readonly options: ControlServerOptions) { this.server = createServer((req, res) => { void this.handle(req, res); }); }
  async start(): Promise<ControlAddress> { return new Promise((resolve, reject) => { const host = this.options.host ?? "127.0.0.1"; this.server.once("error", reject); this.server.listen(this.options.port ?? 0, host, () => { this.server.removeListener("error", reject); const info = this.server.address(); if (!info || typeof info === "string") return reject(new Error("failed to bind control server")); this.address = { host, port: info.port }; resolve(this.address); }); }); }
  async stop(): Promise<void> { if (!this.server.listening) return; await new Promise<void>((resolve, reject) => this.server.close((error) => error ? reject(error) : resolve())); }
  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (this.options.token && req.headers.authorization !== `Bearer ${this.options.token}`) return this.json(res, 401, { error: "unauthorized" });
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`); const method = req.method ?? "GET"; const parts = url.pathname.split("/").filter(Boolean);
      if (method === "GET" && url.pathname === "/api/health") return this.json(res, 200, { status: "ok", plugins: this.options.manager.list().length });
      if (method === "GET" && url.pathname === "/api/plugins") return this.json(res, 200, { ok: true, plugins: this.options.manager.list() });
      if (method === "GET" && url.pathname === "/api/routes") return this.json(res, 200, []);
      if (parts[0] === "api" && parts[1] === "plugins" && parts[2]) {
        const id = decodeURIComponent(parts[2]);
        if (method === "POST" && parts[3] === "start") { await this.options.manager.start(id); return this.json(res, 200, { ok: true }); }
        if (method === "POST" && parts[3] === "stop") { await this.options.manager.stop(id); return this.json(res, 200, { ok: true }); }
        if (method === "POST" && parts[3] === "reload") { await this.options.manager.reload(id); return this.json(res, 200, { ok: true }); }
        if (method === "DELETE" && parts.length === 3) { await this.options.manager.uninstall(id); return this.json(res, 200, { ok: true }); }
        if (method === "GET" && parts[3] === "config") return this.json(res, 200, maskSecrets(await this.options.manager.config(id)));
        if (method === "PATCH" && parts[3] === "config") { await this.options.manager.saveConfig(id, await this.body(req)); return this.json(res, 200, { ok: true }); }
        if (method === "GET" && parts[3] === "health") return this.json(res, 200, await this.options.manager.health(id));
        if (method === "GET" && parts[3] === "logs") return this.json(res, 200, { logs: [] });
      }
      if (method === "POST" && url.pathname === "/api/plugins/install") { const body = await this.body(req) as { source?: string }; if (!body.source) return this.json(res, 400, { error: "source is required" }); return this.json(res, 201, await this.options.manager.install(body.source)); }
      if (await this.options.manager.dispatchHttp(req, res)) return;
      return this.json(res, 404, { error: "not found" });
    } catch (error) { const status = (error as { statusCode?: number }).statusCode ?? 400; return this.json(res, status, { error: error instanceof Error ? error.message : String(error) }); }
  }
  private async body(req: IncomingMessage): Promise<any> { let raw = ""; for await (const chunk of req) raw += chunk; if (!raw) return {}; try { return JSON.parse(raw); } catch { throw new Error("invalid JSON body"); } }
  private json(res: ServerResponse, status: number, value: unknown): void { res.statusCode = status; res.setHeader("content-type", "application/json; charset=utf-8"); res.end(JSON.stringify(value)); }
}

function maskSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(maskSecrets);
  if (!value || typeof value !== "object") return value;
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) result[key] = /token|secret|password|passwd|api[-_]?key/i.test(key) ? "******" : maskSecrets(item);
  return result;
}
