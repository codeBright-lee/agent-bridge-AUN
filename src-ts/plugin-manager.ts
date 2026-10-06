import { cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { AgentError } from "./agent";
import { Plugin, PluginContext, PluginLogger, PluginStatus } from "./plugin";
import { PluginManifest, validateManifest } from "./plugin-manifest";

export interface PluginRecord { id: string; version: string; displayName: string; status: PluginStatus; capabilities: string[]; manifest: PluginManifest; path: string; error?: string; }
interface Loaded { record: PluginRecord; instance?: Plugin; }
const logger: PluginLogger = { info() {}, warn() {}, error() {} };

export class PluginManager {
  private readonly plugins = new Map<string, Loaded>();
  private readonly root: string;
  constructor(private readonly options: { pluginsDir: string; stateDir: string; logger?: PluginLogger }) { this.root = resolve(options.pluginsDir); }
  async discover(): Promise<PluginRecord[]> {
    await mkdir(this.root, { recursive: true });
    for (const id of await readdir(this.root, { withFileTypes: true })) {
      if (!id.isDirectory()) continue;
      const versions = await readdir(join(this.root, id.name), { withFileTypes: true });
      for (const version of versions) {
        if (!version.isDirectory()) continue;
        const dir = join(this.root, id.name, version.name);
        try {
          const manifest = validateManifest(JSON.parse(await readFile(join(dir, "plugin.json"), "utf8")), dir);
          if (this.plugins.has(manifest.id)) continue;
          this.plugins.set(manifest.id, { record: { id: manifest.id, version: manifest.version, displayName: manifest.displayName ?? manifest.id, status: "discovered", capabilities: manifest.capabilities, manifest, path: dir } });
        } catch (error) { throw new AgentError(`invalid plugin ${id.name}/${version.name}: ${error instanceof Error ? error.message : String(error)}`, { cause: error }); }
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
      await instance.activate({ dataDir, config, logger: this.options.logger ?? logger, http: { register() {}, unregister() {} } });
      loaded.instance = instance; loaded.record.status = "ready";
    } catch (error) { loaded.record.status = "failed"; loaded.record.error = error instanceof Error ? error.message : String(error); throw error; }
  }
  async stop(id: string, reason: "stop" | "reload" | "uninstall" = "stop"): Promise<void> {
    const loaded = this.plugins.get(id); if (!loaded) throw new AgentError(`unknown plugin: ${id}`);
    if (loaded.instance) { loaded.record.status = "stopping"; await loaded.instance.deactivate(reason); loaded.instance = undefined; }
    loaded.record.status = "disabled";
  }
  async reload(id: string): Promise<void> { await this.stop(id, "reload"); await this.start(id); }
  async uninstall(id: string): Promise<void> { const loaded = this.plugins.get(id); if (!loaded) throw new AgentError(`unknown plugin: ${id}`); if (loaded.instance) await this.stop(id, "uninstall"); await rm(loaded.record.path, { recursive: true, force: true }); this.plugins.delete(id); }
  async saveConfig(id: string, config: Record<string, unknown>): Promise<void> { if (!this.plugins.has(id)) throw new AgentError(`unknown plugin: ${id}`); const dir = join(this.options.stateDir, id); await mkdir(dir, { recursive: true }); await writeFile(join(dir, "config.json"), JSON.stringify(config, null, 2)); }
  async config(id: string): Promise<Record<string, unknown>> { if (!this.plugins.has(id)) throw new AgentError(`unknown plugin: ${id}`); try { return JSON.parse(await readFile(join(this.options.stateDir, id, "config.json"), "utf8")); } catch { return {}; } }
  async health(id: string) { const loaded = this.plugins.get(id); if (!loaded) throw new AgentError(`unknown plugin: ${id}`); if (!loaded.instance) return { status: loaded.record.status }; return loaded.instance.health(); }
  async handle(id: string, request: import("./agent").AgentRequest) { const loaded = this.plugins.get(id); if (!loaded?.instance || loaded.record.status !== "ready") throw new AgentError(`plugin not ready: ${id}`); return loaded.instance.handle(request); }
  private async load(record: PluginRecord): Promise<Plugin> {
    const file = join(record.path, record.manifest.entry);
    // CommonJS is the platform's compiled format; evict the module cache for reload.
    const req = createRequire(file); const resolved = req.resolve(file); delete req.cache[resolved];
    const mod = req(resolved); const value = mod.default ?? mod.plugin ?? mod;
    if (!value || typeof value.activate !== "function") throw new AgentError(`invalid plugin entry: ${record.id}`);
    return value as Plugin;
  }
  private async exists(path: string): Promise<boolean> { try { await readFile(join(path, "plugin.json")); return true; } catch { return false; } }
}
