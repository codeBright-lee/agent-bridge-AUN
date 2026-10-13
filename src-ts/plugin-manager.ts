import { cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { IncomingMessage, ServerResponse } from "node:http";
import { AgentError } from "./agent";
import { Plugin, PluginContext, PluginHttpHandler, PluginLegacyHttpHandler, PluginLogger, PluginStatus, PluginHttpRoute } from "./plugin";
import { PluginManifest, validateManifest } from "./plugin-manifest";
import type { ChannelIngress } from "./channel";

export interface PluginRecord { id: string; version: string; displayName: string; status: PluginStatus; capabilities: string[]; manifest: PluginManifest; path: string; error?: string; }
interface Loaded { record: PluginRecord; instance?: Plugin; }
interface HttpRoute { pluginId: string; method: string; path: string; handler: PluginHttpHandler; }
const logger: PluginLogger = { info() {}, warn() {}, error() {} };

export class PluginManager {
  private readonly plugins = new Map<string, Loaded>();
  private readonly httpRoutes = new Map<string, HttpRoute>();
  private readonly root: string;
  constructor(private readonly options: { pluginsDir: string; stateDir: string; logger?: PluginLogger; ingress?: ChannelIngress }) { this.root = resolve(options.pluginsDir); }
  async discover(): Promise<PluginRecord[]> {
    await mkdir(this.root, { recursive: true });
    for (const id of await readdir(this.root, { withFileTypes: true })) {
      if (!id.isDirectory()) continue;
      const pluginRoot = join(this.root, id.name);
      // Development and source checkouts commonly keep plugin.json directly under
      // plugins/<id>; installed packages may instead use plugins/<id>/<version>.
      if (await this.hasManifest(pluginRoot)) await this.discoverDirectory(pluginRoot, id.name);
      const versions = await readdir(join(this.root, id.name), { withFileTypes: true });
      for (const version of versions) {
        if (!version.isDirectory()) continue;
        const dir = join(this.root, id.name, version.name);
        if (await this.hasManifest(dir)) await this.discoverDirectory(dir, `${id.name}/${version.name}`);
      }
    }
    return this.list();
  }
  list(): PluginRecord[] { return [...this.plugins.values()].map(({ record }) => ({ ...record, capabilities: [...record.capabilities] })); }
  get(id: string): Loaded | undefined { return this.plugins.get(id); }
  async install(source: string): Promise<PluginRecord> {
    const manifest = validateManifest(JSON.parse(await readFile(join(source, "plugin.json"), "utf8")), source);
    const target = join(this.root, manifest.id, manifest.version);
    if (this.plugins.has(manifest.id) || await this.exists(target)) throw new AgentError(`plugin already installed: ${manifest.id}`);
    await mkdir(dirname(target), { recursive: true }); await cp(source, target, { recursive: true });
    await this.discover(); return this.plugins.get(manifest.id)!.record;
  }
  async start(id: string): Promise<void> {
    const loaded = this.plugins.get(id); if (!loaded) throw new AgentError(`unknown plugin: ${id}`);
    if (loaded.instance && loaded.record.status === "ready") return;
    loaded.record.status = "starting";
    try {
      const instance = await this.load(loaded.record);
      const dataDir = join(this.options.stateDir, id); await mkdir(dataDir, { recursive: true });
      const configPath = join(dataDir, "config.json"); let config: Record<string, unknown> = {};
      try { config = JSON.parse(await readFile(configPath, "utf8")); } catch { /* defaults */ }
      await instance.activate({ dataDir, config, logger: this.options.logger ?? logger, http: this.createHttpRegistry(id), ingress: this.options.ingress });
      loaded.instance = instance; loaded.record.status = "ready";
    } catch (error) { loaded.record.status = "failed"; loaded.record.error = error instanceof Error ? error.message : String(error); throw error; }
  }
  async stop(id: string, reason: "stop" | "reload" | "uninstall" = "stop"): Promise<void> {
    const loaded = this.plugins.get(id); if (!loaded) throw new AgentError(`unknown plugin: ${id}`);
    if (loaded.instance) {
      loaded.record.status = "stopping";
      try { await loaded.instance.deactivate(reason); } finally { this.unregisterHttpRoutes(id); loaded.instance = undefined; }
    } else this.unregisterHttpRoutes(id);
    loaded.record.status = "disabled";
  }
  async reload(id: string): Promise<void> { await this.stop(id, "reload"); await this.start(id); }
  async uninstall(id: string): Promise<void> { const loaded = this.plugins.get(id); if (!loaded) throw new AgentError(`unknown plugin: ${id}`); if (loaded.instance) await this.stop(id, "uninstall"); await rm(loaded.record.path, { recursive: true, force: true }); this.plugins.delete(id); }
  async saveConfig(id: string, config: Record<string, unknown>): Promise<void> { if (!this.plugins.has(id)) throw new AgentError(`unknown plugin: ${id}`); const dir = join(this.options.stateDir, id); await mkdir(dir, { recursive: true }); await writeFile(join(dir, "config.json"), JSON.stringify(config, null, 2)); }
  async config(id: string): Promise<Record<string, unknown>> { if (!this.plugins.has(id)) throw new AgentError(`unknown plugin: ${id}`); try { return JSON.parse(await readFile(join(this.options.stateDir, id, "config.json"), "utf8")); } catch { return {}; } }
  async health(id: string) { const loaded = this.plugins.get(id); if (!loaded) throw new AgentError(`unknown plugin: ${id}`); if (!loaded.instance) return { status: loaded.record.status }; return loaded.instance.health(); }
  async handle(id: string, request: import("./agent").AgentRequest) { const loaded = this.plugins.get(id); if (!loaded?.instance || loaded.record.status !== "ready") throw new AgentError(`plugin not ready: ${id}`); return loaded.instance.handle(request); }
  async dispatchHttp(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
    const method = (request.method ?? "GET").toUpperCase();
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    const route = this.httpRoutes.get(this.routeKey(method, pathname)) ?? this.httpRoutes.get(this.routeKey("*", pathname));
    if (!route) return false;
    const loaded = this.plugins.get(route.pluginId);
    if (!loaded?.instance || loaded.record.status !== "ready") return false;
    await route.handler(request, response);
    return true;
  }
  private createHttpRegistry(pluginId: string) {
    return {
      register: (routeOrMethod: PluginHttpRoute | string, pathOrHandler?: string | PluginHttpHandler | PluginLegacyHttpHandler, maybeHandler?: PluginHttpHandler): (() => void) => {
        if (typeof routeOrMethod === "object") return this.registerHttpRoute(pluginId, routeOrMethod.method, routeOrMethod.path, routeOrMethod.handler);
        if (typeof pathOrHandler === "string" && maybeHandler) return this.registerHttpRoute(pluginId, routeOrMethod, pathOrHandler, maybeHandler);
        if (typeof pathOrHandler === "function") return this.registerLegacyRoute(pluginId, routeOrMethod, pathOrHandler as PluginLegacyHttpHandler);
        throw new AgentError("invalid plugin HTTP route");
      },
      registerRoute: (path: string, handler: PluginLegacyHttpHandler): (() => void) => this.registerLegacyRoute(pluginId, path, handler),
      unregister: (): void => this.unregisterHttpRoutes(pluginId),
    };
  }
  private registerHttpRoute(pluginId: string, method: string, path: string, handler: PluginHttpHandler): () => void {
    if (!method.trim() || !path.startsWith("/") || typeof handler !== "function") throw new AgentError("invalid plugin HTTP route");
    const normalizedMethod = method.toUpperCase();
    const normalizedPath = new URL(path, "http://localhost").pathname;
    const key = this.routeKey(normalizedMethod, normalizedPath);
    const existing = this.httpRoutes.get(key);
    if (existing) throw new AgentError(`HTTP route already registered: ${normalizedMethod} ${normalizedPath}`);
    this.httpRoutes.set(key, { pluginId, method: normalizedMethod, path: normalizedPath, handler });
    return () => { if (this.httpRoutes.get(key)?.pluginId === pluginId) this.httpRoutes.delete(key); };
  }
  private registerLegacyRoute(pluginId: string, path: string, handler: PluginLegacyHttpHandler): () => void {
    if (typeof handler !== "function") throw new AgentError("invalid plugin HTTP route");
    const normalizedPath = new URL(path, "http://localhost").pathname;
    const key = this.routeKey("*", normalizedPath);
    if (this.httpRoutes.has(key)) throw new AgentError(`HTTP route already registered: * ${normalizedPath}`);
    const nativeHandler: PluginHttpHandler = async (request, response) => {
      let body = "";
      for await (const chunk of request) body += chunk;
      const result = await handler({ method: request.method, path: normalizedPath, headers: request.headers as Record<string, string | undefined>, body });
      response.statusCode = result?.status ?? 204;
      if (result?.headers) for (const [name, value] of Object.entries(result.headers)) response.setHeader(name, value);
      response.end(result?.body ?? "");
    };
    this.httpRoutes.set(key, { pluginId, method: "*", path: normalizedPath, handler: nativeHandler });
    return () => { if (this.httpRoutes.get(key)?.pluginId === pluginId) this.httpRoutes.delete(key); };
  }
  private unregisterHttpRoutes(pluginId: string): void { for (const [key, route] of this.httpRoutes) if (route.pluginId === pluginId) this.httpRoutes.delete(key); }
  private routeKey(method: string, path: string): string { return `${method.toUpperCase()} ${path}`; }
  private async load(record: PluginRecord): Promise<Plugin> {
    const packagedFile = join(record.path, record.manifest.entry);
    const developmentFile = resolve(process.cwd(), "dist", "src-ts", "plugins", record.id, basename(record.manifest.entry));
    const file = existsSync(packagedFile) ? packagedFile : developmentFile;
    // CommonJS is the platform's compiled format; evict the module cache for reload.
    const req = createRequire(file); const resolved = req.resolve(file); delete req.cache[resolved];
    const mod = req(resolved); let value = mod.default ?? mod.plugin ?? mod;
    // Entries may export a ready instance, a factory, or a class. Supporting all
    // three keeps packaged plugins simple while still allowing config-free tests.
    if (typeof value === "function") {
      try { value = new value(); } catch { value = value(); }
    }
    if (!value || typeof value.activate !== "function") throw new AgentError(`invalid plugin entry: ${record.id}`);
    return value as Plugin;
  }
  private async hasManifest(directory: string): Promise<boolean> { try { await readFile(join(directory, "plugin.json")); return true; } catch { return false; } }
  private async discoverDirectory(directory: string, label: string): Promise<void> {
    try {
      const manifest = validateManifest(JSON.parse(await readFile(join(directory, "plugin.json"), "utf8")), directory);
      if (this.plugins.has(manifest.id)) return;
      this.plugins.set(manifest.id, { record: { id: manifest.id, version: manifest.version, displayName: manifest.displayName ?? manifest.id, status: "discovered", capabilities: manifest.capabilities, manifest, path: directory } });
    } catch (error) { throw new AgentError(`invalid plugin ${label}: ${error instanceof Error ? error.message : String(error)}`, { cause: error }); }
  }
  private async exists(path: string): Promise<boolean> { try { await readFile(join(path, "plugin.json")); return true; } catch { return false; } }
}
