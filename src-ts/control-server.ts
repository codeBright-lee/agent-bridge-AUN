import { createServer, IncomingMessage, Server, ServerResponse } from "node:http";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomInt } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { configRevision, PluginManager } from "./plugin-manager";
import { OpenAIAdapter } from "./plugins/qwenwork/openai-adapter";
import { setManagementActor } from "./plugin-http-auth";
import { AID_PATTERN } from "./aid-pattern";

export interface ControlServerOptions { manager: PluginManager; host?: string; port?: number; fallbackPorts?: number[]; token?: string; sessionFile?: string; shutdown?: (preserveDesktop: boolean) => boolean | void; migrate?: () => void; }
export interface ControlAddress { host: string; port: number; }
export class ControlServer {
  private readonly server: Server;
  private address?: ControlAddress;
  private pairingCode = String(randomInt(0, 1_000_000)).padStart(6, "0");
  private pairingExpiresAt = Date.now() + 10 * 60 * 1000;
  private readonly pairedTokens = new Map<string, number>();
  private readonly localOwnerSessions = new Map<string, number>();
  private sessionWrite: Promise<void> = Promise.resolve();
  private pairingUsed = false;
  private pairingFailures = 0;
  private paused = false;
  private activeRequests = 0;
  private readonly drainWaiters = new Set<() => void>();
  constructor(private readonly options: ControlServerOptions) { this.server = createServer((req, res) => { void this.handle(req, res); }); }
  async start(): Promise<ControlAddress> {
    if (this.options.sessionFile) {
      let stored: Record<string, unknown> = {};
      try { stored = JSON.parse(await readFile(this.options.sessionFile, "utf8")); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      this.pairedTokens.clear();
      for (const [hash, expiry] of Object.entries(stored)) {
        if (/^[a-f0-9]{64}$/.test(hash) && typeof expiry === "number" && Number.isFinite(expiry) && expiry > Date.now()) this.pairedTokens.set(hash, expiry);
      }
    }
    const host = this.options.host ?? "127.0.0.1";
    const candidates = [this.options.port ?? 0, ...(this.options.fallbackPorts ?? [])];
    for (const port of candidates) {
      try {
        const address = await new Promise<ControlAddress>((resolve, reject) => {
          const onError = (error: NodeJS.ErrnoException) => { this.server.removeListener("listening", onListening); reject(error); };
          const onListening = () => {
            this.server.removeListener("error", onError);
            const info = this.server.address();
            if (!info || typeof info === "string") { reject(new Error("后台监听地址无效")); return; }
            resolve({ host: info.address, port: info.port });
          };
          this.server.once("error", onError);
          this.server.once("listening", onListening);
          this.server.listen(port, host);
        });
        this.address = address;
        return address;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || port === candidates.at(-1)) throw error;
      }
    }
    throw new Error("后台监听失败");
  }
  async stop(): Promise<void> { if (!this.server.listening) return; await new Promise<void>((resolve, reject) => this.server.close((error) => error ? reject(error) : resolve())); }
  resume(): void { this.paused = false; }
  async pauseAndDrain(): Promise<void> {
    this.paused = true;
    if (!this.activeRequests) return;
    try {
      await new Promise<void>((resolve, reject) => {
        const done = () => { if (!this.activeRequests) { clearTimeout(timer); this.drainWaiters.delete(done); resolve(); } };
        const timer = setTimeout(() => { this.drainWaiters.delete(done); reject(new Error("管理请求尚未结束，目录迁移暂缓")); }, 1000);
        this.drainWaiters.add(done);
      });
    } catch (error) { this.resume(); throw error; }
  }
  private async saveSessions(): Promise<void> {
    const file = this.options.sessionFile;
    if (!file) return;
    const pending = this.sessionWrite.catch(() => undefined).then(async () => {
      await mkdir(dirname(file), { recursive: true });
      const temporary = `${file}.${randomBytes(8).toString("hex")}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify(Object.fromEntries(this.pairedTokens)), { mode: 0o600 });
        await rename(temporary, file);
      } finally { await rm(temporary, { force: true }); }
    });
    this.sessionWrite = pending;
    await pending;
  }
  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.activeRequests++;
    try {
      if (this.paused) return this.json(res, 503, { error: "后台正在迁移目录，请稍后重试" });
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`); const method = req.method ?? "GET"; const parts = url.pathname.split("/").filter(Boolean);
      if (method === "POST" && url.pathname === "/api/migrate") {
        if (!isLoopback(req.socket.remoteAddress)) return this.json(res, 403, { error: "仅允许本机请求目录迁移" });
        if (!this.options.migrate) return this.json(res, 503, { error: "后台不支持自动目录迁移，请先升级后台" });
        this.json(res, 202, { ok: true, deferred: true });
        setImmediate(this.options.migrate);
        return;
      }
      if (method === "POST" && ["/api/shutdown", "/api/shutdown-for-update"].includes(url.pathname)) {
        if (!isLoopback(req.socket.remoteAddress)) return this.json(res, 403, { error: "仅允许本机关闭后台" });
        if (!this.options.shutdown) return this.json(res, 503, { error: "后台未配置正常关闭流程" });
        if (url.pathname === "/api/shutdown-for-update") {
          if (this.options.shutdown(true) === false) return this.json(res, 409, { error: "后台仍在执行任务，请稍后重试升级" });
        } else setImmediate(this.options.shutdown, false);
        this.json(res, 202, { ok: true });
        return;
      }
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
        const token = randomBytes(32).toString("hex");
        const expiresAt = Date.now() + 24 * 60 * 60 * 1000;
        for (const [storedToken, expiry] of this.pairedTokens) if (expiry <= Date.now()) this.pairedTokens.delete(storedToken);
        const hash = createHash("sha256").update(token).digest("hex");
        this.pairedTokens.set(hash, expiresAt);
        try { await this.saveSessions(); }
        catch (error) { this.pairedTokens.delete(hash); throw error; }
        return this.json(res, 200, { ok: true, token, expiresAt });
      }
      const authorization = req.headers.authorization;
      const authorized = (Boolean(this.options.token) && authorization === `Bearer ${this.options.token}`) || (authorization?.startsWith("Bearer ") && (this.pairedTokens.get(createHash("sha256").update(authorization.slice(7)).digest("hex")) ?? 0) > Date.now());
      let session: { id: string; expiresAt: number } | undefined;
      if (authorized) {
        const id = createHash("sha256").update(authorization!.slice(7)).digest("hex");
        session = { id, expiresAt: this.pairedTokens.get(id) ?? Date.now() + 24 * 60 * 60_000 };
      } else if (isLoopback(req.socket.remoteAddress) && url.pathname.startsWith("/api/plugins/aun/abilities")) {
        for (const [id, expiry] of this.localOwnerSessions) if (expiry <= Date.now()) this.localOwnerSessions.delete(id);
        let id = req.headers.cookie?.split(";").map(item => item.trim()).find(item => item.startsWith("mab-owner-session="))?.slice("mab-owner-session=".length);
        if (!id || !this.localOwnerSessions.has(id)) {
          id = randomBytes(32).toString("hex");
          this.localOwnerSessions.set(id, Date.now() + 24 * 60 * 60_000);
          if (this.localOwnerSessions.size > 1024) this.localOwnerSessions.delete(this.localOwnerSessions.keys().next().value!);
          res.setHeader("set-cookie", `mab-owner-session=${id}; Path=/api/plugins/aun/abilities; HttpOnly; SameSite=Strict; Max-Age=86400`);
        }
        session = { id, expiresAt: this.localOwnerSessions.get(id)! };
      }
      setManagementActor(req, authorized ? "authenticated" : isLoopback(req.socket.remoteAddress) ? "local" : undefined, session);
      if (this.options.token && !isLoopback(req.socket.remoteAddress) && !authorized && !(method === "GET" && url.pathname.startsWith("/abweb"))) return this.json(res, 401, { error: "unauthorized" });
      if (parts[0] === "api" && parts[1] === "session-history") {
        if (!isLoopback(req.socket.remoteAddress) && !authorized) return this.json(res, 401, { error: "会话归档管理仅允许本机或已认证调用方" });
        const history = this.options.manager.sessionManagement;
        const actor = authorized ? "authenticated" : "local";
        if (method === "GET" && parts.length === 3 && parts[2] === "providers") return this.json(res, 200, history.providers());
        if (method === "GET" && parts.length === 3 && parts[2] === "config") return this.json(res, 200, await history.config());
        if (method === "PATCH" && parts.length === 3 && parts[2] === "config") {
          await history.saveConfig(await this.body(req, 64 * 1024), actor);
          return this.json(res, 200, { ok: true });
        }
        if (method === "DELETE" && parts.length === 2) { await history.clear(actor); return this.json(res, 200, { ok: true }); }
        if (method === "DELETE" && parts.length === 4 && parts[2] === "sessions") {
          await history.deleteSession(decodeURIComponent(parts[3]), actor);
          return this.json(res, 200, { ok: true });
        }
        if (method === "POST" && parts.length === 3 && parts[2] === "delete-source") {
          const body = await this.body(req, 64 * 1024) as { source?: unknown };
          if (typeof body.source !== "string") return this.json(res, 400, { error: "需要有效的完整来源键" });
          await history.deleteSource(body.source, actor);
          return this.json(res, 200, { ok: true });
        }
        return this.json(res, 404, { error: "会话归档接口不存在" });
      }
      if (parts[0] === "api" && parts[1] === "agents" && parts[2] && parts[3] === "v1") {
        const id = decodeURIComponent(parts[2]);
        if (["x-evolcore-session-id", "x-aun-peer", "x-evolcore-agent-aid"].some((name) => req.headers[name] !== undefined) && !authorized && !isLoopback(req.socket.remoteAddress)) return this.json(res, 401, { error: "会话身份仅允许已认证或本机调用方使用" });
        const adapter = new OpenAIAdapter(async (task, _signal, context, onMessage) => {
          if (!context) return (await this.options.manager.handle(id, { task, ...(onMessage ? { onMessage } : {}) })).text;
          // 客户端标识只在认证调用方或本机信任范围内生效，不能直接恢复其他入口的会话。
          const caller = authorized ? createHash("sha256").update(authorization!).digest("hex") : "loopback";
          const sessionId = `openai:${createHash("sha256").update(JSON.stringify([caller, id, context.agentAid ?? "", context.peerId ?? "", context.sessionId])).digest("hex")}`;
          return (await this.options.manager.handle(id, { task, sessionId, ...(onMessage ? { onMessage } : {}) })).text;
        }, { model: id, prefix: `/api/agents/${encodeURIComponent(id)}/v1`, onExchange: (direction, text, peer, aid) => this.options.manager.recordMessage(id, direction, text, peer, aid) });
        await adapter.handle(req, res); return;
      }
      if (method === "GET" && url.pathname === "/api/health") return this.json(res, 200, { status: "ok", plugins: this.options.manager.list().length });
      if (parts[0] === "api" && parts[1] === "desktop-layouts" && !isLoopback(req.socket.remoteAddress) && !authorized) return this.json(res, 401, { error: "桌面布局管理仅允许本机或已认证调用方" });
      if (method === "GET" && url.pathname === "/api/desktop-layouts") return this.json(res, 200, await this.options.manager.desktopLayoutState());
      if (method === "PATCH" && url.pathname === "/api/desktop-layouts/config") {
        const body = await this.body(req, 64 * 1024) as { _expectedRevision?: unknown; _changes?: unknown };
        if (!body || Object.keys(body).some(key => !["_expectedRevision", "_changes"].includes(key)) || typeof body._expectedRevision !== "string" || !/^[a-f0-9]{64}$/.test(body._expectedRevision) || !body._changes || typeof body._changes !== "object" || Array.isArray(body._changes)) throw new Error("桌面布局配置条件更新需要有效版本及变更对象");
        return this.json(res, 200, { ok: true, ...(await this.options.manager.saveDesktopLayoutConfig(body._expectedRevision, body._changes)) });
      }
      if (method === "POST" && parts[0] === "api" && parts[1] === "desktop-layouts" && parts[2] === "local" && parts[3] && parts[4] === "capture" && parts.length === 5) {
        return this.json(res, 200, { ok: true, ...(await this.options.manager.desktopLayouts.captureLocal(decodeURIComponent(parts[3]))) });
      }
      if (method === "POST" && parts[0] === "api" && parts[1] === "desktop-layouts" && parts[2] === "candidates" && parts[3] && parts[4] === "verification" && parts.length === 5) {
        const verification = await this.body(req, 16 * 1024);
        const verificationRecordId = await this.options.manager.desktopLayouts.registerVerification(parts[3], verification as import("./desktop-layouts/profile").LayoutVerification);
        return this.json(res, 200, { ok: true, verificationRecordId });
      }
      if (method === "GET" && parts[0] === "api" && parts[1] === "desktop-layouts" && parts[2] === "candidates" && parts[3] && parts.length === 4) {
        return this.json(res, 200, await this.options.manager.desktopLayouts.candidateState(parts[3]));
      }
      if (method === "POST" && parts[0] === "api" && parts[1] === "desktop-layouts" && parts[2] === "candidates" && parts[3] && parts[4] === "prepare" && parts.length === 5) {
        const body = await this.body(req, 4096) as { peerAid?: unknown };
        if (!body || Object.keys(body).some(key => key !== "peerAid") || typeof body.peerAid !== "string") return this.json(res, 400, { error: "需要指定验收 Peer AID" });
        await this.options.manager.desktopLayouts.prepareVerification(parts[3], body.peerAid);
        return this.json(res, 200, { ok: true });
      }
      if (method === "GET" && url.pathname === "/api/versions") return this.json(res, 200, { core: this.options.manager.versions.get("agent-bridge-aun") ?? null, plugins: this.options.manager.list().map((plugin) => ({ ...plugin, versionStatus: this.options.manager.versions.get(plugin.packageName ?? `agent-bridge-${plugin.id}`) ?? null })) });
      if (method === "GET" && url.pathname === "/api/model-providers") return this.json(res, 200, { providers: this.options.manager.listModelProviders() });
      if (method === "GET" && url.pathname === "/api/update-policy") return this.json(res, 200, await this.options.manager.updatePolicy());
      if (method === "PATCH" && url.pathname === "/api/update-policy") return this.json(res, 200, await this.options.manager.saveUpdatePolicy(await this.body(req)).then(() => ({ ok: true })));
      if (method === "GET" && url.pathname === "/api/plugin-trust") return this.json(res, 200, await this.options.manager.pluginTrust());
      if (method === "PATCH" && url.pathname === "/api/plugin-trust") { await this.options.manager.savePluginTrust(await this.body(req)); return this.json(res, 200, { ok: true, ...(await this.options.manager.pluginTrust()) }); }
      if (method === "POST" && url.pathname === "/api/versions/check") return this.json(res, 200, { versions: await this.options.manager.checkPackageUpdates() });
      if (method === "POST" && url.pathname === "/api/update") {
        this.options.manager.log("info", "已请求检查后台更新，有更高版本时自动升级", undefined, "后台升级");
        setTimeout(() => {
          const child = spawn(process.execPath, [resolve(__dirname, "cli.js"), "update", "--core-only"], { detached: true, stdio: "ignore", windowsHide: true });
          child.once("error", error => this.options.manager.log("error", "后台升级进程启动失败", { error: error.message }, "后台升级"));
          child.unref();
        }, 1500).unref();
        return this.json(res, 202, { ok: true, message: "后台正在检查更新，有更高版本时升级并重启" });
      }
      if (parts[0] === "api" && parts[1] === "calls") {
        if (!isLoopback(req.socket.remoteAddress) && !authorized) return this.json(res, 401, { error: "通话记录仅允许本机或已认证调用方查询" });
        if (method === "GET" && parts.length === 2) return this.json(res, 200, await this.options.manager.calls.page(Number(url.searchParams.get("page") ?? 1)));
        if (method === "GET" && parts.length === 3) {
          const call = await this.options.manager.calls.get(decodeURIComponent(parts[2]));
          return this.json(res, call ? 200 : 404, call ? { call } : { error: "通话记录不存在" });
        }
      }
      if (method === "GET" && url.pathname === "/api/messages") return this.json(res, 200, { messages: this.options.manager.recentMessages() });
      if (method === "GET" && url.pathname === "/api/sessions") {
        if (!url.searchParams.has("page") && !url.searchParams.has("pageSize")) return this.json(res, 200, { sessions: await this.options.manager.sessions.list() });
        const page = Number(url.searchParams.get("page") ?? "1");
        const pageSize = Number(url.searchParams.get("pageSize") ?? "50");
        if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) return this.json(res, 400, { error: "页码须为正整数，每页条数须为 1 至 100" });
        const sessions = await this.options.manager.sessions.list();
        const start = (page - 1) * pageSize;
        return this.json(res, 200, { sessions: sessions.slice(start, start + pageSize), page, pageSize, total: sessions.length, hasNext: start + pageSize < sessions.length });
      }
      if (method === "GET" && url.pathname === "/api/logs") {
        const page = Number(url.searchParams.get("page") ?? "1");
        const pageSize = Number(url.searchParams.get("pageSize") ?? "100");
        return this.json(res, 200, await this.options.manager.logs.page(page, pageSize, url.searchParams.get("level") ?? undefined, url.searchParams.get("q") ?? undefined, url.searchParams.get("source") ?? undefined, url.searchParams.get("since") ?? undefined, url.searchParams.get("until") ?? undefined));
      }
      if (method === "GET" && url.pathname === "/api/aids") {
        const identity = this.identity();
        const groups = identity ? await identity.list() : { evolcore: [], muAgentBridge: [] };
        const aids = [...new Set([...groups.evolcore, ...groups.muAgentBridge])];
        return this.json(res, 200, { aids, groups, localAids: (groups.localMuAgentBridge ?? []).filter((aid) => !aids.includes(aid)), canCreate: Boolean(identity), message: identity ? "" : "请先安装并启动 AUN 插件，才能创建或关联 AID" });
      }
      if (method === "POST" && url.pathname === "/api/aids") {
        const body = await this.body(req) as { aid?: unknown; ownerAid?: unknown };
        if (typeof body.aid !== "string" || !AID_PATTERN.test(body.aid) || typeof body.ownerAid !== "string" || !AID_PATTERN.test(body.ownerAid)) return this.json(res, 400, { error: "需要有效的 AID 和 owner AID" });
        const identity = this.identity();
        if (!identity) return this.json(res, 409, { error: "请先安装并启动 AUN 插件，才能创建 AID" });
        const result = await identity.create(body.aid, body.ownerAid);
        return this.json(res, result.status === "等待 Owner 确认" ? 202 : result.status === "existing" ? 200 : 201, result);
      }
      if (method === "GET" && url.pathname === "/api/agents/availability") return this.json(res, 200, { agents: await this.options.manager.availableAgents() });
      if (method === "GET" && url.pathname === "/api/plugins") return this.json(res, 200, { ok: true, plugins: this.options.manager.list() });
      if (method === "GET" && url.pathname === "/api/plugins/catalog") return this.json(res, 200, { ok: true, plugins: await this.options.manager.searchPackages(url.searchParams.get("q") ?? "") });
      if (method === "GET" && url.pathname === "/api/routes") return this.json(res, 200, []);
      if (parts[0] === "api" && parts[1] === "plugins" && parts[2]) {
        const id = decodeURIComponent(parts[2]);
        if (method === "POST" && parts[3] === "start") { await this.options.manager.start(id); return this.json(res, 200, { ok: true }); }
        if (method === "POST" && parts[3] === "stop") { await this.options.manager.stop(id); return this.json(res, 200, { ok: true }); }
        if (method === "POST" && parts[3] === "reload") { await this.options.manager.reload(id); return this.json(res, 200, { ok: true }); }
        if (method === "POST" && (parts[3] === "restart-desktop" || parts[3] === "restart-bound-desktop")) {
          const input = await this.body(req, 64 * 1024);
          if (!input || typeof input !== "object" || Array.isArray(input) || (parts[3] === "restart-bound-desktop" && typeof input.aid !== "string"))
            throw new Error("桌面重启参数无效");
          const result = await this.options.manager.restartDesktop(id, input);
          return this.json(res, 200, { ok: true, ...result });
        }
        if (method === "POST" && parts[3] === "update") { const body = await this.body(req) as { packageName?: string; version?: string }; return this.json(res, 200, { ok: true, plugin: await this.options.manager.upgradePackage(id, body.packageName, body.version) }); }
        if (method === "POST" && parts[3] === "download") { const body = await this.body(req) as { packageName?: string; version?: string }; const packageName = body.packageName ?? this.options.manager.packageInfo(id).packageName ?? `agent-bridge-${id}`; return this.json(res, 200, { ok: true, path: await this.options.manager.downloadPackage(packageName, body.version) }); }
        if (method === "DELETE" && parts.length === 3) { await this.options.manager.uninstall(id); return this.json(res, 200, { ok: true }); }
        if (method === "GET" && parts[3] === "config") {
          const config = await this.options.manager.config(id);
          return this.json(res, 200, { ...maskSecrets(config) as Record<string, unknown>, _revision: configRevision(config) });
        }
        if (method === "PATCH" && parts[3] === "aid") {
          const body = await this.body(req) as { aid?: unknown };
          if (typeof body.aid !== "string" || (body.aid && !AID_PATTERN.test(body.aid))) return this.json(res, 400, { error: "AID 格式无效" });
          if (body.aid && (id === "dsh" || id === "qwenwork") && this.options.manager.get(id)?.record.status !== "ready") return this.json(res, 409, { error: "插件未启动" });
          const identity = this.identity();
          if (body.aid && !identity) return this.json(res, 409, { error: "请先安装并启动 AUN 插件，才能关联 AID" });
          if (!body.aid && identity) return this.json(res, 400, { error: "请使用 AUN 身份页指定要解除关联的 AID" });
          try {
            if (identity) await identity.bind(id, body.aid, this.address!.port);
            else await this.options.manager.setAid(id, body.aid);
            this.options.manager.log("info", "AID 关联已保存", { aid: body.aid, pluginId: id });
          } catch (error) { this.options.manager.log("error", "AID 关联失败", { aid: body.aid, pluginId: id, error: error instanceof Error ? error.message : String(error) }); throw error; }
          return this.json(res, 200, { ok: true });
        }
        if (method === "PATCH" && parts[3] === "config") {
          const body = await this.body(req);
          if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("插件配置必须是对象");
          const { _revision, ...config } = body;
          const conditional = Object.hasOwn(config, "_expectedRevision") || Object.hasOwn(config, "_changes");
          if (conditional && (Object.keys(config).length !== 2 || typeof config._expectedRevision !== "string" || !/^[a-f0-9]{64}$/.test(config._expectedRevision) || !config._changes || typeof config._changes !== "object" || Array.isArray(config._changes))) throw new Error("配置条件更新需要有效版本及变更对象");
          const result = conditional ? await this.options.manager.saveConfigIfCurrent(id, config._expectedRevision, config._changes) : await this.options.manager.saveConfig(id, config);
          return this.json(res, 200, { ok: true, ...result });
        }
        if (method === "GET" && parts[3] === "health") return this.json(res, 200, await this.options.manager.health(id));
        if (method === "GET" && parts[3] === "logs") return this.json(res, 200, { logs: this.options.manager.recentMessages(id) });
      }
      if (method === "POST" && url.pathname === "/api/plugins/install") { const body = await this.body(req) as { source?: string; packageName?: string }; if (body.packageName) return this.json(res, 201, await this.options.manager.installPackage(body.packageName)); if (body.source) return this.json(res, 201, await this.options.manager.install(body.source)); return this.json(res, 400, { error: "需要 packageName 或 source" }); }
      if (await this.options.manager.dispatchHttp(req, res)) return;
      // 根路径直接进入 abweb 管理页面，避免用户手敲 /abweb/
      if (method === "GET" && (url.pathname === "/" || url.pathname === "")) {
        res.statusCode = 302; res.setHeader("location", "/abweb/"); res.end(); return;
      }
      return this.json(res, 404, { error: "not found" });
    } catch (error) { const status = (error as { statusCode?: number }).statusCode ?? 400; return this.json(res, status, { error: error instanceof Error ? error.message : String(error) }); }
    finally {
      setManagementActor(req, undefined);
      this.activeRequests--;
      for (const done of this.drainWaiters) done();
    }
  }
  private identity() {
    const loaded = this.options.manager.get("aun");
    return loaded?.record.status === "ready" ? loaded.instance?.identity : undefined;
  }
  private async body(req: IncomingMessage, maxBytes = Infinity): Promise<any> {
    const chunks: Buffer[] = []; let size = 0;
    for await (const chunk of req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > maxBytes) throw Object.assign(new Error("请求正文不能超过 64 KiB"), { statusCode: 413 });
      chunks.push(buffer);
    }
    if (!size) return {};
    try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new Error("请求正文必须是有效 JSON"); }
  }
  private json(res: ServerResponse, status: number, value: unknown): void { res.statusCode = status; res.setHeader("content-type", "application/json; charset=utf-8"); res.end(JSON.stringify(value)); }
}

function isLoopback(address: string | undefined): boolean {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

function maskSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(maskSecrets);
  if (!value || typeof value !== "object") return value;
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) result[key] = /token|secret|password|passwd|api[-_]?key/i.test(key) ? "******" : maskSecrets(item);
  return result;
}
