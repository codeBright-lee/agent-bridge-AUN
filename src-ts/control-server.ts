import { createServer, IncomingMessage, Server, ServerResponse } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { homedir } from "node:os";
import { join } from "node:path";
import { PluginManager } from "./plugin-manager";

const execFileAsync = promisify(execFile);
const AID_PATTERN = /^[a-z0-9][a-z0-9_-]{2,63}\.agentid\.cn$/;

async function runEc(args: string[]): Promise<Record<string, unknown>> {
  try {
    const { stdout } = await execFileAsync("ec", args, { timeout: 90_000, maxBuffer: 1024 * 1024 });
    return JSON.parse(stdout) as Record<string, unknown>;
  } catch (error) {
    const stdout = (error as { stdout?: string }).stdout;
    if (stdout) try { return JSON.parse(stdout) as Record<string, unknown>; } catch { /* 使用原始错误 */ }
    throw error;
  }
}

export async function createBridgeAid(aid: string, ownerAid: string, run: (args: string[]) => Promise<Record<string, unknown>> = runEc): Promise<Record<string, unknown>> {
  const name = aid.split(".")[0];
  const result = await run(["agent", "new", aid, "--initialize", "--project", join(homedir(), ".mab", "projects", aid),
    "--owner", ownerAid, "--name", name, "--description", "由 Agent Bridge 创建的 AUN 通信助手。",
    "--tags", JSON.stringify(["bridge", "aun", "assistant"]), "--wait", "60", "--format", "json"]);
  const status = result.ok === true && result.complete === true && result.usable === true && result.lifecycle === "active"
    ? "ready" : result.code === "INITIALIZE_PENDING" ? "pending" : "failed";
  return { ...result, aid, ownerAid, status };
}

export async function bridgeAidStatus(aid: string, run: (args: string[]) => Promise<Record<string, unknown>> = runEc): Promise<Record<string, unknown>> {
  const result = await run(["agent", "show", aid, "--format", "json"]);
  const initialization = result.initialization as { status?: string; complete?: boolean; code?: string; error?: string } | undefined;
  const connection = result.connection as { status?: string } | undefined;
  const status = result.ok === true && result.lifecycle === "active" && initialization?.complete === true && connection?.status === "connected"
    ? "ready" : initialization?.status === "failed" || initialization?.status === "cancelled" || result.ok === false ? "failed" : "pending";
  return { aid, status, lifecycle: result.lifecycle, initialization, connection: connection?.status };
}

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
      if (method === "POST" && url.pathname === "/api/aids") {
        const body = await this.body(req) as { aid?: unknown; ownerAid?: unknown };
        if (typeof body.aid !== "string" || !AID_PATTERN.test(body.aid) || typeof body.ownerAid !== "string" || !AID_PATTERN.test(body.ownerAid)) {
          return this.json(res, 400, { error: "需要有效的 .agentid.cn AID 和 Owner AID" });
        }
        const result = await createBridgeAid(body.aid, body.ownerAid);
        return this.json(res, result.status === "ready" ? 201 : result.status === "pending" ? 202 : 400, result);
      }
      if (method === "GET" && parts[0] === "api" && parts[1] === "aids" && parts.length === 3) {
        const aid = decodeURIComponent(parts[2]);
        if (!AID_PATTERN.test(aid)) return this.json(res, 400, { error: "AID 格式无效" });
        return this.json(res, 200, await bridgeAidStatus(aid));
      }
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
