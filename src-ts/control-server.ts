import { createServer, IncomingMessage, Server, ServerResponse } from "node:http";
import { readdir, access } from "node:fs/promises";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes, randomInt } from "node:crypto";
import { PluginManager } from "./plugin-manager";

const execFileAsync = promisify(execFile);
const AID_PATTERN = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?){2,}$/;

async function runEc(args: string[]): Promise<any> {
  const command = process.platform === "win32" ? process.env.ComSpec ?? "cmd.exe" : "ec";
  const argv = process.platform === "win32" ? ["/d", "/s", "/c", `ec ${args.join(" ")}`] : args;
  try {
    const { stdout } = await execFileAsync(command, argv, { timeout: 120_000, maxBuffer: 1024 * 1024 });
    return JSON.parse(stdout);
  } catch (error) {
    const stdout = (error as { stdout?: string }).stdout;
    if (stdout) {
      try { return JSON.parse(stdout); } catch { /* 保留原始命令错误 */ }
    }
    throw error;
  }
}

export async function configureAidForPlugin(pluginId: string, aid: string, port: number, run: (args: string[]) => Promise<any> = runEc): Promise<void> {
  if (!aid || (pluginId !== "dsh" && pluginId !== "qwenwork")) return;
  const model = pluginId === "dsh" ? "dsh" : "qwenwork";
  const path = pluginId === "dsh" ? "/dsh/v1" : "/v1";
  const settings = [
    ["baseagents.ecagent.baseUrl", `http://127.0.0.1:${port}${path}`],
    ["baseagents.ecagent.apiKey", "mab-local"],
    ["baseagents.ecagent.model", model],
    ["active_baseagent", "ecagent"],
  ];
  for (const [key, value] of settings) {
    const result = await run(["agent", "set", aid, key, value, "--format", "json"]);
    if (!result?.ok) throw new Error(`配置 AID ${aid} 失败：${key}`);
  }
  const reloaded = await run(["agent", "reload", aid, "--format", "json"]);
  if (!reloaded?.ok) throw new Error(`重载 AID ${aid} 失败：${reloaded?.error ?? reloaded?.code ?? "未知错误"}`);
}

export interface ControlServerOptions { manager: PluginManager; host?: string; port?: number; token?: string; }
export interface ControlAddress { host: string; port: number; }
export class ControlServer {
  private readonly server: Server;
  private address?: ControlAddress;
  private pairingCode = String(randomInt(0, 1_000_000)).padStart(6, "0");
  private pairingExpiresAt = Date.now() + 10 * 60 * 1000;
  private readonly pairedTokens = new Set<string>();
  private pairingUsed = false;
  private pairingFailures = 0;
  constructor(private readonly options: ControlServerOptions) { this.server = createServer((req, res) => { void this.handle(req, res); }); }
  async start(): Promise<ControlAddress> { return new Promise((resolve, reject) => { const host = this.options.host ?? "127.0.0.1"; this.server.once("error", reject); this.server.listen(this.options.port ?? 0, host, () => { this.server.removeListener("error", reject); const info = this.server.address(); if (!info || typeof info === "string") return reject(new Error("failed to bind control server")); this.address = { host, port: info.port }; resolve(this.address); }); }); }
  async stop(): Promise<void> { if (!this.server.listening) return; await new Promise<void>((resolve, reject) => this.server.close((error) => error ? reject(error) : resolve())); }
  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`); const method = req.method ?? "GET"; const parts = url.pathname.split("/").filter(Boolean);
      if (method === "GET" && url.pathname === "/api/pair-code") {
        if (!isLoopback(req.socket.remoteAddress)) return this.json(res, 403, { error: "配对码只能在本机获取" });
        if (Date.now() >= this.pairingExpiresAt || this.pairingUsed || this.pairingFailures >= 5) {
          this.pairingCode = String(randomInt(0, 1_000_000)).padStart(6, "0");
          this.pairingExpiresAt = Date.now() + 10 * 60 * 1000;
          this.pairingUsed = false;
          this.pairingFailures = 0;
        }
        return this.json(res, 200, { code: this.pairingCode, expiresAt: this.pairingExpiresAt });
      }
      if (method === "POST" && url.pathname === "/api/pair") {
        const body = await this.body(req) as { code?: unknown };
        if (this.pairingUsed || Date.now() >= this.pairingExpiresAt || this.pairingFailures >= 5) return this.json(res, 403, { ok: false, reason: "配对码无效或已过期" });
        if (body.code !== this.pairingCode) {
          this.pairingFailures++;
          return this.json(res, 403, { ok: false, reason: "配对码无效或已过期" });
        }
        this.pairingUsed = true;
        const token = randomBytes(32).toString("hex"); this.pairedTokens.add(token);
        return this.json(res, 200, { ok: true, token });
      }
      const authorization = req.headers.authorization;
      const authorized = authorization === `Bearer ${this.options.token}` || (authorization?.startsWith("Bearer ") && this.pairedTokens.has(authorization.slice(7)));
      if (this.options.token && !isLoopback(req.socket.remoteAddress) && !authorized && !(method === "GET" && url.pathname.startsWith("/abweb"))) return this.json(res, 401, { error: "unauthorized" });
      if (method === "GET" && url.pathname === "/api/health") return this.json(res, 200, { status: "ok", plugins: this.options.manager.list().length });
      if (method === "GET" && url.pathname === "/api/versions") return this.json(res, 200, { core: this.options.manager.versions.get("mu-agent-bridge") ?? null, plugins: this.options.manager.list().map((plugin) => ({ ...plugin, versionStatus: this.options.manager.versions.get(`agent-bridge-${plugin.id}`) ?? null })) });
      if (method === "POST" && url.pathname === "/api/versions/check") return this.json(res, 200, { versions: await this.options.manager.checkPackageUpdates() });
      if (method === "POST" && url.pathname === "/api/update") {
        this.options.manager.log("info", "已请求后台升级，准备重启 daemon", undefined, "后台升级");
        if (process.platform === "win32") {
          const script = "$ErrorActionPreference='Continue'; Start-Sleep -Seconds 2; schtasks.exe /End /TN mab | Out-Null; npm.cmd install -g mu-agent-bridge@latest --no-fund --no-audit; schtasks.exe /Run /TN mab | Out-Null";
          const child = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script], { detached: true, stdio: "ignore", windowsHide: true });
          child.unref();
        } else {
          return this.json(res, 501, { error: "当前平台未配置后台升级器" });
        }
        return this.json(res, 202, { ok: true, message: "后台正在升级，服务将自动重启" });
      }
      if (method === "GET" && url.pathname === "/api/messages") return this.json(res, 200, { messages: this.options.manager.recentMessages() });
      if (method === "GET" && url.pathname === "/api/logs") {
        const page = Number(url.searchParams.get("page") ?? "1");
        const pageSize = Number(url.searchParams.get("pageSize") ?? "100");
        return this.json(res, 200, await this.options.manager.logs.page(page, pageSize));
      }
      if (method === "GET" && url.pathname === "/api/aids") {
        const aids = await listConnectedAids();
        const created = new Set(await this.options.manager.createdAids?.() ?? []);
        return this.json(res, 200, { aids, groups: { evolcore: aids.filter((aid) => !created.has(aid)), muAgentBridge: aids.filter((aid) => created.has(aid)) } });
      }
      if (method === "POST" && url.pathname === "/api/aids") {
        const body = await this.body(req) as { aid?: unknown; ownerAid?: unknown };
        if (typeof body.aid !== "string" || !AID_PATTERN.test(body.aid) || typeof body.ownerAid !== "string" || !AID_PATTERN.test(body.ownerAid)) return this.json(res, 400, { error: "需要有效的 AID 和 owner AID" });
        const project = join(homedir(), ".mab", "projects", body.aid);
        const result = await runEc(["agent", "new", body.aid, "--non-interactive", "--owner", body.ownerAid, "--project", project, "--name", body.aid, "--description", `mu-agent-bridge 的 ${body.aid} Agent`, "--format", "json"]);
        if (result.ok) await this.options.manager.recordCreatedAid(body.aid);
        return this.json(res, result.ok ? 201 : 400, result);
      }
      if (method === "GET" && url.pathname === "/api/plugins") return this.json(res, 200, { ok: true, plugins: this.options.manager.list() });
      if (method === "GET" && url.pathname === "/api/plugins/catalog") return this.json(res, 200, { ok: true, plugins: await this.options.manager.searchPackages(url.searchParams.get("q") ?? "") });
      if (method === "GET" && url.pathname === "/api/routes") return this.json(res, 200, []);
      if (parts[0] === "api" && parts[1] === "plugins" && parts[2]) {
        const id = decodeURIComponent(parts[2]);
        if (method === "POST" && parts[3] === "start") { await this.options.manager.start(id); return this.json(res, 200, { ok: true }); }
        if (method === "POST" && parts[3] === "stop") { await this.options.manager.stop(id); return this.json(res, 200, { ok: true }); }
        if (method === "POST" && parts[3] === "reload") { await this.options.manager.reload(id); return this.json(res, 200, { ok: true }); }
        if (method === "POST" && parts[3] === "update") { const body = await this.body(req) as { packageName?: string; version?: string }; return this.json(res, 200, { ok: true, plugin: await this.options.manager.upgradePackage(id, body.packageName, body.version) }); }
        if (method === "DELETE" && parts.length === 3) { await this.options.manager.uninstall(id); return this.json(res, 200, { ok: true }); }
        if (method === "GET" && parts[3] === "config") return this.json(res, 200, maskSecrets(await this.options.manager.config(id)));
        if (method === "PATCH" && parts[3] === "aid") {
          const body = await this.body(req) as { aid?: unknown };
          if (typeof body.aid !== "string" || (body.aid && !(await listConnectedAids()).includes(body.aid))) return this.json(res, 400, { error: "AID 当前未连接" });
          if (body.aid && (id === "dsh" || id === "qwenwork") && this.options.manager.get(id)?.record.status !== "ready") return this.json(res, 409, { error: "插件未启动" });
          await configureAidForPlugin(id, body.aid, this.address!.port);
          await this.options.manager.setAid(id, body.aid); return this.json(res, 200, { ok: true });
        }
        if (method === "PATCH" && parts[3] === "config") { await this.options.manager.saveConfig(id, await this.body(req)); return this.json(res, 200, { ok: true }); }
        if (method === "GET" && parts[3] === "health") return this.json(res, 200, await this.options.manager.health(id));
        if (method === "GET" && parts[3] === "logs") return this.json(res, 200, { logs: this.options.manager.recentMessages(id) });
      }
      if (method === "POST" && url.pathname === "/api/plugins/install") { const body = await this.body(req) as { source?: string; packageName?: string }; if (body.packageName) return this.json(res, 201, await this.options.manager.installPackage(body.packageName)); if (body.source) return this.json(res, 201, await this.options.manager.install(body.source)); return this.json(res, 400, { error: "需要 packageName 或 source" }); }
      if (await this.options.manager.dispatchHttp(req, res)) return;
      return this.json(res, 404, { error: "not found" });
    } catch (error) { const status = (error as { statusCode?: number }).statusCode ?? 400; return this.json(res, status, { error: error instanceof Error ? error.message : String(error) }); }
  }
  private async body(req: IncomingMessage): Promise<any> { let raw = ""; for await (const chunk of req) raw += chunk; if (!raw) return {}; try { return JSON.parse(raw); } catch { throw new Error("invalid JSON body"); } }
  private json(res: ServerResponse, status: number, value: unknown): void { res.statusCode = status; res.setHeader("content-type", "application/json; charset=utf-8"); res.end(JSON.stringify(value)); }
}

function isLoopback(address: string | undefined): boolean {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

export async function listExistingAids(): Promise<string[]> {
  const root = resolve(process.env.EVOLCORE_HOME ?? join(homedir(), ".evolcore"), "AIDs");
  let names: string[];
  try { names = await readdir(root); } catch { return []; }
  const available = await Promise.all(names.filter((name) => /^[a-zA-Z0-9.-]+$/.test(name)).map(async (name) => {
    try { await access(join(root, name, "private", "key.json")); return name; } catch { return undefined; }
  }));
  return available.filter((name): name is string => Boolean(name)).sort();
}

export async function listConnectedAids(run: (args: string[]) => Promise<any> = runEc): Promise<string[]> {
  const result = await run(["agent", "list", "--format", "json"]);
  if (!result.ok || !Array.isArray(result.agents)) throw new Error("读取 EvolCore Agent 列表失败");
  const candidates = result.agents.filter((agent: any) => agent.status === "running" && typeof agent.aid === "string" && AID_PATTERN.test(agent.aid) && agent.channels?.some((channel: string) => channel.startsWith("aun#")));
  const details = await Promise.all(candidates.map((agent: any) => run(["agent", "show", agent.aid, "--format", "json"]).catch(() => null)));
  const local = new Set(await listExistingAids());
  return details.filter((detail: any) => detail?.ok && detail.status === "running" && detail.connection?.status === "connected" && local.has(detail.aid)).map((detail: any) => detail.aid).sort();
}

function maskSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(maskSecrets);
  if (!value || typeof value !== "object") return value;
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) result[key] = /token|secret|password|passwd|api[-_]?key/i.test(key) ? "******" : maskSecrets(item);
  return result;
}
