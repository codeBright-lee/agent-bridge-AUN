import { isDesktopAgent, isDesktopSessionCommand } from "./desktop-agents";
import { AsyncLocalStorage } from "node:async_hooks";
import { agentAvailability } from "./agent-availability";
import { cp, lstat, mkdir, readFile, readdir, rm, rmdir, writeFile, rename } from "node:fs/promises";
import { existsSync } from "node:fs";
import Module, { createRequire } from "node:module";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { basename, dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { IncomingMessage, ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { abortable, AgentError, AgentOperationError } from "./agent";
import { AgentAbility, AunFsReadOptions, ModelProviderRequest, ModelProviderResponse, Plugin, PluginAbilityDefinition, PluginConfigReload, PluginContext, PluginHttpHandler, PluginLegacyHttpHandler, PluginLogger, PluginStatus, PluginHttpRoute, PluginHttpRegistry, RequestManagement, DesktopCollaborationPort } from "./plugin";
import { PluginManifest, validateManifest } from "./plugin-manifest";
import { aunLogId, type AunPeerMessagingPort } from "./plugins/aun/peer-messaging";
import { VersionManager, PackageVersionStatus, compareVersions, satisfiesVersion } from "./version-manager";
import { CatalogItem, resolvePluginId, searchPluginCatalog, searchProviderPluginCatalog } from "./plugin-catalog";
import { LogStore } from "./log-store";
import { ChannelSessions, channelSourceKey } from "./channel-sessions";
import type { ChannelMessage } from "./channel";
import { isDailySummaryRequest, SessionManagement } from "./session-management";
import type { AgentAttachment, AunExecutionContext, AunExecutionInput } from "./agent";
import { CollaborationContextStore, collaborationDeadlineSignal, parseCollaborationChain, type CollaborationBindingSnapshot, type CollaborationSessionHandle, type CollaborationSessionSnapshot } from "./plugins/aun/collaboration-context";
import { maskInvalidatedCollaborationResponse } from "./plugins/aun/collaboration-service";
import type { RemoteAbilityResponse } from "./plugins/aun/remote-ability-cli";
import Ajv2020 from "ajv/dist/2020";
import { asAttachments, validateAttachments } from "./attachments";
import { findChatgptExecutable, findWindowsExecutable, isWindowsExecutableRunning, terminateOwnedProcess, terminateWindowsDesktop, windowsDesktopEndpointIdentity, type ManagedDesktopProcess } from "./plugins/desktop-launch";
import { findExecutable as findWorkbuddyExecutable } from "./plugins/workbuddy/executable";
import { managementActor, managementSession } from "./plugin-http-auth";
import { AID_PATTERN } from "./aid-pattern";
import { DesktopProcessManager } from "./desktop-process-manager";
import { DesktopLayoutService, isDesktopLayoutsCapability } from "./desktop-layouts/service";
import { LAYOUT_PLUGIN_IDS } from "./desktop-layouts/profile";
import { buildSourceCommit } from "./build-source";
import { CallHistory } from "./call-history";

export interface PluginRecord { managed?: boolean; id: string; version: string; type: import("./plugin-manifest").PluginType; displayName: string; status: PluginStatus; capabilities: string[]; manifest: PluginManifest; path: string; packageName?: string; publisher?: string; trusted?: boolean; autoUpdate?: boolean; error?: string; compatibility?: { ok: boolean; reason?: string }; coreConstraint?: string; daemonConstraint?: string; hostConstraint?: string; dependencyStatus?: string[]; }
export interface ModelProviderInfo { id: string; displayName: string; status: PluginStatus; available: boolean; reason: string; }
export interface MessageRecord { pluginId: string; time: string; direction: "request" | "reply" | "error"; text: string; peer?: string; agentAid?: string; }
export type UpdatePolicyMode = "auto-install" | "download-only" | "manual";
export interface UpdatePolicy { mode: UpdatePolicyMode; }
export type TrustDecision = "allow" | "deny";
export interface PluginTrustConfig { providers: Record<string, TrustDecision>; plugins: Record<string, TrustDecision>; }
export interface PluginTrustEntry { id: string; packageName?: string; publisher?: string; providerOverride?: TrustDecision; pluginOverride?: TrustDecision; trusted: boolean; autoUpdate: boolean; }
export type ConfigSaveResult = { action: "hot" | "reload" | "restart"; restartRequired: boolean };
export function configRevision(config: Record<string, unknown>): string {
  const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
    : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical((value as Record<string, unknown>)[key])])) : value;
  return createHash("sha256").update(JSON.stringify(canonical(config))).digest("hex");
}
interface Loaded { record: PluginRecord; instance?: Plugin; cancellation?: AbortController; desktopCancellation?: AbortController; abilityContext?: AbortController; revokeDesktopLayouts?: () => void; layoutRepairPending?: boolean; layoutRepairRetry?: Promise<void>; layoutRepairSignal?: AbortSignal; tasks?: Set<Promise<unknown>>; http?: PluginHttpRegistry; }
interface HttpRoute { pluginId: string; method: string; path: string; handler: PluginHttpHandler; }
interface IssuedAunExecution { pluginId: string; instance: Plugin; sourceInstance: Plugin; active: boolean; signal?: AbortSignal; }
interface IssuedManagement { pluginId: string; instance: Plugin; active: boolean; }
const logger: PluginLogger = { info() {}, warn() {}, error() {} };
const execFileAsync = promisify(execFile);
const DEFAULT_PLUGIN_PACKAGES: Record<string, string> = { aun: "agent-bridge-auncore", abweb: "agent-bridge-abweb", manager: "agent-bridge-manager" };
const PLUGIN_UPGRADE_WAIT_MS = 2 * 60 * 60 * 1000;

export class PluginManager {
  private readonly taskSignals = new WeakMap<AbortSignal, WeakMap<AbortSignal, AbortSignal>>();
  private controlUrl?: string;
  private readonly plugins = new Map<string, Loaded>();
  private readonly starts = new Map<string, { controller: AbortController; task: Promise<void> }>();
  private readonly configWrites = new Map<string, Promise<ConfigSaveResult>>();
  private readonly upgrades = new Map<string, { packageName: string; version?: string; task: Promise<PluginRecord> }>();
  private readonly httpRoutes = new Map<string, HttpRoute>();
  private readonly root: string;
  private readonly messages: MessageRecord[] = [];
  private readonly activeIngress = new Map<string, number>();
  private readonly ingressCancellations = new Map<string, Set<{ controller: AbortController; done: Promise<void> }>>();
  private readonly issuedAunExecutions = new WeakMap<AunExecutionContext, IssuedAunExecution>();
  private readonly desktopExecutions = new Map<string, number>();
  private readonly issuedManagement = new WeakMap<RequestManagement, IssuedManagement>();
  private trustConfig: PluginTrustConfig = defaultPluginTrustConfig();
  private trustLoaded = false;
  private discoveringPackages = false;
  private initialStartup = false;
  private dataMigration = false;
  private stopPendingDesktopStarts = false;
  private lifecycleOperations = 0;
  private maintenanceOperations = 0;
  private readonly manuallyStopped = new Set<string>();
  private readonly desktopProcesses = new Map<string, { instance: Plugin; process: ManagedDesktopProcess }>();
  private readonly desktopManager = new DesktopProcessManager();
  private readonly desktopRestarts = new Set<string>();
  private readonly desktopTrace = new AsyncLocalStorage<{ pluginId: string; requestId: string; abilityPath?: string } | undefined>();
  private readonly publisherLookups = new Map<string, Promise<string | undefined>>();
  private readonly pendingPublisherLookups = new Set<Promise<void>>();
  readonly versions: VersionManager;
  readonly logs: LogStore;
  readonly sessions: ChannelSessions;
  readonly sessionManagement: SessionManagement;
  readonly desktopLayouts: DesktopLayoutService;
  readonly calls: CallHistory;
  constructor(private readonly options: { pluginsDir: string; stateDir: string; logger?: PluginLogger; versions?: VersionManager; publisherResolver?: (packageName: string, version: string) => Promise<string | undefined>; catalogResolver?: (provider: string) => Promise<CatalogItem[]> }) {
    this.root = resolve(options.pluginsDir);
    this.versions = options.versions ?? new VersionManager({ stateDir: options.stateDir });
    this.logs = new LogStore(join(options.stateDir, "logs"));
    this.calls = new CallHistory(join(options.stateDir, "calls.json"), error => this.log("error", "通话记录写入失败", { error: error instanceof Error ? error.message : String(error) }, "通话记录"));
    this.sessions = new ChannelSessions(options.stateDir);
    this.sessionManagement = new SessionManagement(options.stateDir, (operation, fields) => this.log("info", operation, fields, "会话管理"), { list: () => this.sessions.list(), isBusy: source => this.sessions.isBusy(source) || this.activeIngress.has(source) }, () => [...this.plugins.entries()].flatMap(([pluginId, loaded]) => loaded.instance?.sessionHistory ? [{ pluginId, provider: loaded.instance.sessionHistory, identity: loaded.instance, status: loaded.record.status }] : []));
    this.desktopLayouts = new DesktopLayoutService({ stateDir: options.stateDir, sourceCommit: buildSourceCommit(), pluginVersion: id => this.plugins.get(id)?.record.version, port: () => {
      const aun = this.plugins.get("aun"); return aun?.record.status === "ready" ? aun.instance?.aunDesktopLayouts : undefined;
    } });
  }
  log(level: "info" | "warn" | "error", message: string, fields?: Record<string, unknown>, source = "aba"): void { this.logs.append({ time: new Date().toISOString(), level, source, message, ...(fields ? { fields } : {}) }); }
  setControlUrl(url: string): void { this.controlUrl = url; }
  beginInitialStartup(): void { this.initialStartup = true; this.stopPendingDesktopStarts = false; }
  endInitialStartup(): void { this.initialStartup = false; this.stopPendingDesktopStarts = false; }
  beginDataMigration(): boolean {
    if (!this.isIdleForDataMigration()) return false;
    this.dataMigration = true;
    return true;
  }
  endDataMigration(): void { this.dataMigration = false; }
  beginMaintenance(): boolean { if (this.dataMigration || this.maintenanceOperations) return false; this.maintenanceOperations++; return true; }
  endMaintenance(): void { this.maintenanceOperations = Math.max(0, this.maintenanceOperations - 1); }
  async resumeAfterDataMigration(ids: string[]): Promise<void> {
    this.endDataMigration();
    for (const id of ids) {
      const loaded = this.plugins.get(id);
      if (!loaded || loaded.instance && loaded.record.status === "ready") continue;
      if (loaded.record.status === "disabled") loaded.record.status = "discovered";
      try { await this.start(id, { automatic: true }); }
      catch (error) { this.log("error", `迁移暂缓后恢复插件失败：${id}`, { error: String(error) }, "目录迁移"); }
    }
  }
  isIdleForDataMigration(): boolean {
    return !this.dataMigration && !this.initialStartup && !this.discoveringPackages
      && !this.starts.size && !this.upgrades.size && !this.configWrites.size
      && !this.lifecycleOperations && !this.maintenanceOperations
      && !this.activeIngress.size && !this.ingressCancellations.size && !this.desktopExecutions.size
      && [...this.plugins.values()].every(loaded => !loaded.tasks?.size);
  }
  async updatePolicy(): Promise<UpdatePolicy> { try { const value = JSON.parse(await readFile(join(this.options.stateDir, "update-policy.json"), "utf8")); return isUpdatePolicy(value) ? value : { mode: "auto-install" }; } catch { return { mode: "auto-install" }; } }
  async saveUpdatePolicy(policy: UpdatePolicy): Promise<void> { if (!isUpdatePolicy(policy)) throw new AgentError("更新策略无效"); await mkdir(this.options.stateDir, { recursive: true }); await writeFile(join(this.options.stateDir, "update-policy.json"), JSON.stringify(policy, null, 2)); this.log("info", `插件更新策略已设置：${policy.mode}`, undefined, "升级策略"); }
  async desktopLayoutState(): Promise<Record<string, unknown>> {
    const config = await this.desktopLayouts.getConfigState();
    const state = await this.desktopLayouts.stateSnapshot();
    return { config: config.config, revision: config.revision, statuses: state.statuses, versions: state.versions, maintenance: state.maintenance, resolutions: state.resolutions, publications: await this.desktopLayouts.publisherState(), notifications: await this.desktopLayouts.notifications.state() };
  }
  async saveDesktopLayoutConfig(expectedRevision: string, changes: unknown): Promise<Record<string, unknown>> {
    const result = await this.desktopLayouts.saveConfig(changes, expectedRevision);
    return { config: result.config, revision: result.revision };
  }
  async pluginTrust(): Promise<{ config: PluginTrustConfig; providers: Array<{ name: string; decision: TrustDecision | "inherit"; trusted: boolean }>; entries: PluginTrustEntry[] }> {
    await this.loadPluginTrust();
    const entries = this.list().filter((record) => record.packageName).map((record) => ({
      id: record.id, packageName: record.packageName, publisher: record.publisher,
      providerOverride: record.publisher ? this.trustConfig.providers[normalizeProvider(record.publisher)] : undefined,
      pluginOverride: this.trustConfig.plugins[record.id], trusted: Boolean(record.trusted), autoUpdate: Boolean(record.autoUpdate),
    }));
    const providerNames = new Set([...Object.keys(this.trustConfig.providers), ...entries.map((entry) => entry.publisher ? normalizeProvider(entry.publisher) : "").filter(Boolean)]);
    const providers = [...providerNames].sort().map((name) => ({ name, decision: this.trustConfig.providers[name] ?? "inherit" as const, trusted: this.trustConfig.providers[name] === "allow" || (!this.trustConfig.providers[name] && name === "m2lihui") }));
    return { config: structuredClone(this.trustConfig), providers, entries };
  }
  async savePluginTrust(value: unknown): Promise<void> {
    const config = validatePluginTrustConfig(value);
    await mkdir(this.options.stateDir, { recursive: true });
    const target = join(this.options.stateDir, "plugin-trust.json");
    const temporary = `${target}.${randomUUID()}.tmp`;
    try { await writeFile(temporary, JSON.stringify(config, null, 2)); await rename(temporary, target); }
    finally { await rm(temporary, { force: true }); }
    this.trustConfig = mergeDefaultPluginTrustConfig(config);
    this.trustLoaded = true;
    for (const { record } of this.plugins.values()) this.applyPluginTrust(record);
    this.log("info", "插件自动升级信任设置已保存", { providers: Object.keys(config.providers).length, plugins: Object.keys(config.plugins).length }, "插件信任");
  }
  async downloadPackage(packageName: string, version?: string): Promise<string> {
    if (!/^agent-bridge-[a-z0-9-]+$/.test(packageName)) throw new AgentError("仅支持 agent-bridge-* npm 包名");
    if (packageName === "agent-bridge-aun") throw new AgentError("agent-bridge-aun 是总包，请使用 agent-bridge-auncore 安装 AUN 插件");
    if (version && !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) throw new AgentError("插件版本号无效");
    const target = join(this.options.stateDir, "downloads", packageName, version ?? "latest");
    await rm(target, { recursive: true, force: true }); await mkdir(target, { recursive: true });
    this.log("info", `开始下载插件：${packageName}`, { version }, "插件升级");
    try {
      const spec = version ? `${packageName}@${version}` : packageName;
      await this.runNpmInstall(target, spec);
      const candidate = join(target, "node_modules", packageName);
      const meta = JSON.parse(await readFile(join(candidate, "package.json"), "utf8")) as { name?: string; version?: string; agentBridge?: { id?: unknown; plugin?: string; requires?: { plugins?: Record<string, string>; "mu-agent-bridge"?: string; "mu-agent-daemon"?: string; "agent-bridge-aun"?: string } } };
      if (meta.name !== packageName || !meta.version || (version && meta.version !== version) || !meta.agentBridge?.plugin) throw new AgentError("npm 包声明无效");
      const manifest = validateManifest(JSON.parse(await readFile(resolve(candidate, meta.agentBridge.plugin), "utf8")), candidate);
      if (resolvePluginId(packageName, meta.agentBridge.id) !== manifest.id || manifest.version !== meta.version) throw new AgentError("npm 包与插件清单不匹配");
      this.validateCandidate(manifest, meta.agentBridge);
      this.log("info", `插件下载完成：${manifest.id}`, { packageName, version: meta.version }, "插件升级"); return target;
    } catch (error) { await rm(target, { recursive: true, force: true }); this.log("error", `插件下载失败：${packageName}`, { error: error instanceof Error ? error.message : String(error) }, "插件升级"); throw error; }
  }
  private async runNpmInstall(prefix: string, spec: string): Promise<void> {
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    const argv = ["install", "--prefix", prefix, "--no-save", "--ignore-scripts", "--registry=https://registry.npmjs.org", spec];
    this.log("info", "执行 npm 下载", { packageName: spec.replace(/@.*$/, ""), command: [npm, ...argv].map(arg => /\s/.test(arg) ? `"${arg}"` : arg).join(" ") }, "npm 下载");
    await execFileAsync(npm, argv, process.platform === "win32" ? { shell: true, windowsHide: true } : {});
  }
  async cachedPackage(packageName: string, version?: string): Promise<string | undefined> { const target = join(this.options.stateDir, "downloads", packageName, version ?? "latest"); return existsSync(join(target, "node_modules", packageName)) ? target : undefined; }
  async discover(): Promise<PluginRecord[]> {
    await this.loadPluginTrust();
    await mkdir(this.root, { recursive: true });
    await this.discoverManagedPackages();
    await this.discoverNpmPackages();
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
    await this.resolvePendingPublisherLookups();
    return this.list();
  }
  async migrateBundledPlugins(legacyRoot = this.root): Promise<void> {
    for (const [id, packageName] of Object.entries(DEFAULT_PLUGIN_PACKAGES)) {
      const directory = resolve(legacyRoot, id);
      try {
        const info = await lstat(directory).catch(error => { if (error.code === "ENOENT") return undefined; throw error; });
        if (!info) continue;
        if (!info.isDirectory() || info.isSymbolicLink()) throw new AgentError("旧插件目录不是普通目录，未迁移");
        if (!await this.hasManifest(directory)) continue;
        const metadata = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
        const manifest = validateManifest(JSON.parse(await readFile(join(directory, "plugin.json"), "utf8")), directory);
        if (manifest.id !== id || manifest.version !== metadata.version || ![packageName, ...(id === "aun" ? ["agent-bridge-aun"] : [])].includes(metadata.name)) throw new AgentError("旧插件的包名或清单不匹配，未清理");
        if (!this.plugins.has(id)) await this.discoverDirectory(directory, id);
        const current = this.plugins.get(id)!.record;
        if (current.packageName !== packageName) throw new AgentError("默认插件来源冲突，未覆盖");
        if (!this.packageInfo(id).managed) {
          if (resolve(current.path) !== directory) continue;
          await this.upgradePackage(id, packageName, current.version);
        } else {
          try { await this.start(id, { automatic: true }); }
          catch (managedError) {
            const managed = this.plugins.get(id)!;
            if (managed.instance) await this.stop(id, "reload");
            this.plugins.delete(id);
            try {
              await this.discoverDirectory(directory, id);
              if (resolve(this.plugins.get(id)?.record.path ?? "") !== directory) throw new AgentError("无法选择保留的旧插件副本");
              await this.start(id, { automatic: true });
              this.log("warn", "独立插件启动失败，已恢复旧副本并保留独立包", { id, packageName, managedVersion: current.version, fallbackVersion: manifest.version, error: managedError instanceof Error ? managedError.message : String(managedError) }, "插件迁移");
              continue;
            } catch (fallbackError) {
              this.plugins.delete(id);
              this.plugins.set(id, managed);
              throw new AggregateError([managedError, fallbackError], "独立插件与保留的旧副本均未能启动");
            }
          }
        }
        if (!this.packageInfo(id).managed || !["ready", "degraded"].includes(this.plugins.get(id)!.record.status)) throw new AgentError("独立插件尚未就绪，保留旧副本");
        await this.removeBundledPlugin(directory);
        this.log("info", "默认插件已由独立包接管，旧副本已清理", { id, packageName }, "插件迁移");
      } catch (error) {
        this.log("warn", "默认插件迁移暂缓，保留当前可用来源", { id, error: error instanceof Error ? error.message : String(error) }, "插件迁移");
      }
    }
  }
  private async removeBundledPlugin(directory: string): Promise<void> {
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new AgentError("旧插件目录不是普通目录，未清理");
    // 只清理旧发布文件，保留用户复制的版本目录和未知文件。
    for (const entry of ["dist", "plugin.json", "package.json", "config.schema.json", "README.md"]) await rm(join(directory, entry), { recursive: true, force: true });
    if (!(await readdir(directory)).length) await rmdir(directory);
  }
  list(): PluginRecord[] { return [...this.plugins.values()].map(({ record }) => ({ ...record, managed: this.packageInfo(record.id).managed, capabilities: [...record.capabilities], dependencyStatus: this.dependencyStatus(record) })); }
  packageInfo(id: string): { packageName?: string; managed: boolean; version: string } {
    const record = this.plugins.get(id)?.record; if (!record) throw new AgentError(`unknown plugin: ${id}`);
    const root = resolve(this.options.stateDir, "npm");
    const path = resolve(record.path);
    const managed = path.startsWith(`${root}${sep}`);
    const packageName = record.packageName;
    return { packageName: packageName && /^agent-bridge-[a-z0-9-]+$/.test(packageName) ? packageName : undefined, managed, version: record.version };
  }
  async checkPackageUpdates(): Promise<PackageVersionStatus[]> {
    await this.versions.load();
    await this.refreshPluginPublishers();
    const core = JSON.parse(await readFile(resolve(__dirname, "../../package.json"), "utf8")) as { version: string };
    return Promise.all([this.versions.checkPackage("agent-bridge-aun", core.version), ...this.list().map(async (record) => {
      const info = this.packageInfo(record.id);
      return info.packageName ? this.versions.checkPackage(info.packageName, record.version) : Promise.resolve({ packageName: record.id, currentVersion: record.version, state: "latest" as const, checkedAt: new Date().toISOString() });
    })]);
  }
  async upgradePackage(id: string, packageName?: string, version?: string): Promise<PluginRecord> {
    if (this.desktopRestarts.has(id)) throw new AgentError("桌面正在重启，请稍后升级插件");
    packageName ??= this.plugins.get(id)?.record.packageName ?? (id === "aun" ? "agent-bridge-auncore" : `agent-bridge-${id}`);
    const pending = this.upgrades.get(id);
    if (pending) {
      if (pending.packageName === packageName && pending.version === version) return pending.task;
      throw new AgentError("插件正在升级，请等待完成后再请求其他版本");
    }
    const task = this.performUpgrade(id, packageName, version);
    this.upgrades.set(id, { packageName, version, task });
    try { return await task; } finally { this.upgrades.delete(id); }
  }
  private async performUpgrade(id: string, packageName: string, version?: string): Promise<PluginRecord> {
    if (!/^agent-bridge-[a-z0-9-]+$/.test(packageName)) throw new AgentError("仅支持 agent-bridge-* npm 包名");
    if (version && !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) throw new AgentError("插件版本号无效");
    const loaded = this.plugins.get(id); if (!loaded) throw new AgentError(`unknown plugin: ${id}`);
    const wasManuallyStopped = this.manuallyStopped.has(id) || loaded.record.status === "disabled";
    if (loaded.record.packageName !== packageName) throw new AgentError("插件未声明对应的 npm 包，不能通过 npm 升级");
    const prefix = join(this.options.stateDir, "npm", packageName);
    const cached = await this.cachedPackage(packageName, version);
    const staging = cached ?? join(this.options.stateDir, "npm", `.staging-${packageName}-${Date.now()}`);
    const backup = `${prefix}.backup-${Date.now()}`;
    const hadPrefix = await this.existsDir(prefix);
    let stopped = false;
    this.log("info", `开始升级插件：${id}`, { packageName, version }, "插件升级");
    await mkdir(staging, { recursive: true });
    try {
      if (!cached) {
        const downloaded = await this.downloadPackage(packageName, version);
        await cp(downloaded, staging, { recursive: true, force: true });
        await rm(downloaded, { recursive: true, force: true });
      }
      const candidate = join(staging, "node_modules", packageName);
      const meta = JSON.parse(await readFile(join(candidate, "package.json"), "utf8")) as { name?: string; version?: string; agentBridge?: { id?: unknown; plugin?: string; requires?: { plugins?: Record<string, string>; "mu-agent-bridge"?: string; "mu-agent-daemon"?: string; "agent-bridge-aun"?: string } } };
      if (meta.name !== packageName || !meta.version || (version && meta.version !== version)) throw new AgentError("npm 包名称或版本与请求不匹配");
      if (!meta.agentBridge?.plugin) throw new AgentError("npm 包未声明 agentBridge.plugin");
      const manifest = validateManifest(JSON.parse(await readFile(resolve(candidate, meta.agentBridge.plugin), "utf8")), candidate);
      if (manifest.id !== id || resolvePluginId(packageName, meta.agentBridge.id) !== id || manifest.version !== meta.version) throw new AgentError("npm 包插件 ID 或版本不匹配");
      this.validateCandidate(manifest, meta.agentBridge);
      // 网络预检在卸载旧实例之前完成，避免查询失败使在线插件离线。
      const publisher = await this.lookupPublisher(packageName, manifest.version);
      const entry = resolve(candidate, manifest.entry);
      createRequire(entry)(entry);
      const deadline = new AbortController();
      const error = new AgentOperationError("PLUGIN_UPGRADE_WAIT_TIMEOUT", "等待旧插件任务结束", new Error("升级已等待两小时，本次升级暂缓，当前任务继续执行"));
      this.log("info", `插件升级等待旧任务结束：${id}`, { waitMs: PLUGIN_UPGRADE_WAIT_MS, deadline: new Date(Date.now() + PLUGIN_UPGRADE_WAIT_MS).toISOString() }, "插件升级");
      const timer = setTimeout(() => {
        this.log("warn", `插件升级等待超时，保留当前任务并暂缓升级：${id}`, { code: error.code, waitMs: PLUGIN_UPGRADE_WAIT_MS }, "插件升级");
        deadline.abort(error);
      }, PLUGIN_UPGRADE_WAIT_MS);
      try {
        const starting = this.starts.get(id);
        if (starting) await abortable(starting.task.catch(() => undefined), deadline.signal);
        try { await this.stop(id, "reload", deadline.signal); }
        finally { stopped = !loaded.instance; }
      } finally { clearTimeout(timer); }
      if (hadPrefix) await rename(prefix, backup);
      await rename(staging, prefix);
      this.plugins.delete(id);
      const directory = join(prefix, "node_modules", packageName);
      await this.discoverDirectory(directory, packageName, resolve(directory, meta.agentBridge.plugin));
      const replacement = this.plugins.get(id)!;
      if (publisher) replacement.record.publisher = publisher;
      this.applyPluginTrust(replacement.record);
      if (wasManuallyStopped || this.manuallyStopped.has(id)) replacement.record.status = "disabled";
      else {
        try { await this.startWithDependencies(id, new Set(), true); }
        catch (error) {
          if (this.manuallyStopped.has(id) && replacement.record.status === "disabled") this.log("info", `插件包已更新并保持停止：${id}`, undefined, "插件升级");
          else {
            if ((error as { code?: unknown } | null)?.code !== "DESKTOP_EXECUTABLE_NOT_FOUND") throw error;
            this.log("warn", `插件包已更新，桌面程序尚未安装：${id}`, { packageName, version: replacement.record.version, error: replacement.record.error }, "插件升级");
          }
        }
      }
      const record = replacement.record;
      await this.versions.checkPackage(packageName, record.version);
      await rm(backup, { recursive: true, force: true });
      this.log("info", `插件升级成功：${id}`, { packageName, version: record.version }, "插件升级");
      return record;
    } catch (error) {
      await rm(staging, { recursive: true, force: true });
      if (await this.existsDir(backup)) { await rm(prefix, { recursive: true, force: true }); await rename(backup, prefix); }
      else if (stopped && !hadPrefix) await rm(prefix, { recursive: true, force: true });
      if (stopped) {
        this.plugins.delete(id);
        loaded.instance = undefined; loaded.record.status = wasManuallyStopped || this.manuallyStopped.has(id) ? "disabled" : "discovered";
        this.plugins.set(id, loaded);
        if (loaded.record.status !== "disabled") try { await this.startWithDependencies(id, new Set(), true); } catch { /* 回滚后仍无法启动时保留原错误 */ }
      }
      this.log("error", `插件升级失败并已回滚：${id}`, { packageName, error: error instanceof Error ? error.message : String(error) }, "插件升级");
      throw error;
    }
  }
  get(id: string): Loaded | undefined { return this.plugins.get(id); }
  listModelProviders(): ModelProviderInfo[] {
    return [...this.plugins.values()].filter(({ record }) => record.capabilities.includes("model-provider")).map(({ record, instance }) => {
      const available = record.status === "ready" && typeof instance?.modelProvider?.complete === "function";
      return { id: record.id, displayName: record.displayName, status: record.status, available, reason: available ? "" : record.error ?? (record.status === "ready" ? "插件未实现模型来源接口" : `插件当前状态：${record.status}`) };
    });
  }
  async completeModelProvider(id: string, request: ModelProviderRequest): Promise<ModelProviderResponse> {
    const loaded = this.plugins.get(id);
    if (!loaded) throw new AgentError(`模型来源插件 ${id} 未安装`);
    if (!loaded.record.capabilities.includes("model-provider")) throw new AgentError(`插件 ${id} 未声明模型来源能力`);
    if (!loaded.instance || loaded.record.status !== "ready" || typeof loaded.instance.modelProvider?.complete !== "function") throw new AgentError(`模型来源插件“${loaded.record.displayName}”未就绪：${loaded.record.error ?? (loaded.record.status === "ready" ? "插件未实现模型来源接口" : loaded.record.status)}`);
    if (!request || typeof request.prompt !== "string" || !request.prompt.trim() || Buffer.byteLength(request.prompt) > 1024 * 1024) throw new AgentError("模型来源请求内容为空或超过 1 MiB");
    if (typeof request.sessionId !== "string" || !request.sessionId.trim() || request.sessionId.length > 512) throw new AgentError("模型来源会话标识无效");
    if (!Number.isInteger(request.timeoutMs) || request.timeoutMs < 1000 || request.timeoutMs > 120_000) throw new AgentError("模型来源超时时间无效");
    if (!(request.signal instanceof AbortSignal)) throw new AgentError("模型来源请求缺少取消信号");
    // 模型来源只接收最小调用契约，避免把未来扩展字段误传给桌面或 CLI 插件。
    const result = await this.runPluginTask(loaded, request.signal, async signal => {
      await this.prepareDesktopLayout(id, signal);
      return loaded.instance!.modelProvider!.complete({
        prompt: request.prompt,
        sessionId: request.sessionId,
        timeoutMs: request.timeoutMs,
        signal,
      });
    });
    if (!result || typeof result.text !== "string" || !result.text.trim() || Buffer.byteLength(result.text) > 1024 * 1024) throw new AgentError(`模型来源插件“${loaded.record.displayName}”返回空内容或超大响应`);
    return { text: result.text };
  }
  recentMessages(id?: string): MessageRecord[] { return this.messages.filter((item) => !id || item.pluginId === id).slice(-200).reverse(); }
  recordMessage(pluginId: string, direction: MessageRecord["direction"], text: string, peer?: string, agentAid?: string): void {
    if (direction === "error" && isNoisyAgentError(text)) return;
    this.messages.push({ pluginId, direction, text: text.slice(0, 10000), time: new Date().toISOString(), ...(peer ? { peer } : {}), ...(agentAid ? { agentAid } : {}) });
    if (this.messages.length > 200) this.messages.shift();
  }
  async installPackage(packageName: string): Promise<PluginRecord> {
    if (!/^agent-bridge-[a-z0-9-]+(?:@[0-9][a-zA-Z0-9.+-]*)?$/.test(packageName)) throw new AgentError("仅支持 agent-bridge-* npm 包名");
    const name = packageName.replace(/@.*$/, "");
    if (name === "agent-bridge-aun") throw new AgentError("agent-bridge-aun 是总包，请使用 agent-bridge-auncore 安装 AUN 插件");
    const version = packageName.slice(name.length + 1);
    const existing = this.list().find(record => record.packageName === name);
    if (existing) {
      if (DEFAULT_PLUGIN_PACKAGES[existing.id] === name && !this.packageInfo(existing.id).managed) {
        if (await this.existsDir(join(this.options.stateDir, "npm", name))) throw new AgentError("独立插件包已安装但当前未就绪，未覆盖原版本；请使用升级操作修复");
        return this.upgradePackage(existing.id, name, version || existing.version);
      }
      throw new AgentError("插件已经存在，请使用升级操作");
    }
    const prefix = join(this.options.stateDir, "npm", name);
    if (await this.existsDir(prefix)) throw new AgentError("插件包已经安装");
    await mkdir(prefix, { recursive: true });
    this.log("info", `开始安装插件：${packageName}`, undefined, "插件安装");
    try {
      await this.runNpmInstall(prefix, packageName);
      const directory = join(prefix, "node_modules", name);
      const meta = JSON.parse(await readFile(join(directory, "package.json"), "utf8")) as { name?: string; version?: string; agentBridge?: { id?: unknown; plugin?: string; type?: string; requires?: { plugins?: Record<string, string>; "mu-agent-bridge"?: string; "mu-agent-daemon"?: string; "agent-bridge-aun"?: string } } };
      if (meta.name !== name || !meta.version || !meta.agentBridge?.plugin) throw new AgentError("npm 包名称或插件声明无效");
      if (version && meta.version !== version) throw new AgentError("npm 包版本与请求不匹配");
      const manifestFile = resolve(directory, meta.agentBridge.plugin);
      if (!manifestFile.startsWith(`${resolve(directory)}${sep}`)) throw new AgentError("插件清单路径越界");
      const manifest = validateManifest(JSON.parse(await readFile(manifestFile, "utf8")), directory);
      if (resolvePluginId(name, meta.agentBridge.id) !== manifest.id || manifest.version !== meta.version || (meta.agentBridge.type && meta.agentBridge.type !== manifest.type)) throw new AgentError("npm 包与插件清单不匹配");
      if (this.plugins.has(manifest.id)) throw new AgentError("插件已经存在；不同 npm 来源不能覆盖，请先显式处理现有插件");
      this.validateCandidate(manifest, meta.agentBridge);
      await this.discoverDirectory(directory, name, manifestFile);
      await this.resolvePendingPublisherLookups();
      const record = this.plugins.get(manifest.id)?.record;
      if (!record) throw new AgentError("插件发现失败");
      this.log("info", `插件安装成功：${manifest.id}`, { packageName, version: record.version }, "插件安装");
      return record;
    } catch (error) { await rm(prefix, { recursive: true, force: true }); this.log("error", `插件安装失败：${packageName}`, { error: error instanceof Error ? error.message : String(error) }, "插件安装"); throw error; }
  }
  async searchPackages(query = ""): Promise<import("./plugin-catalog").CatalogItem[]> { return searchPluginCatalog(query); }
  async discoverTrustedPackages(): Promise<void> {
    if (this.discoveringPackages) return;
    this.discoveringPackages = true;
    try {
      const policy = await this.updatePolicy();
      if (policy.mode === "manual") return;
      await this.loadPluginTrust();
      for (const [provider, decision] of Object.entries(this.trustConfig.providers)) {
        if (decision !== "allow") continue;
        let items: CatalogItem[];
        try { items = await (this.options.catalogResolver ?? searchProviderPluginCatalog)(provider); }
        catch (error) { this.log("warn", "提供者插件目录查询失败", { provider, error: error instanceof Error ? error.message : String(error) }, "插件发现"); continue; }
        for (const item of items) {
          if (this.plugins.has(item.id) || this.list().some(record => record.packageName === item.name) || this.trustConfig.plugins[item.id] === "deny") continue;
          // 提供者信任只负责验证来源，新增可选插件须由用户或安装器明确选择。
          if (this.trustConfig.plugins[item.id] !== "allow") continue;
          try {
            const publisher = await this.lookupPublisher(item.name, item.version);
            const policy = await this.updatePolicy();
            if (policy.mode === "manual") return;
            if (!publisher || normalizeProvider(publisher) !== provider || this.trustConfig.providers[provider] !== "allow" || this.trustConfig.plugins[item.id] === "deny") continue;
            if (policy.mode === "download-only") {
              if (!await this.cachedPackage(item.name, item.version)) await this.downloadPackage(item.name, item.version);
              continue;
            }
            const record = await this.installPackage(`${item.name}@${item.version}`);
            if ((await this.updatePolicy()).mode !== "auto-install" || !this.plugins.get(record.id)?.record.trusted) continue;
            try { await this.start(record.id, { automatic: true }); }
            catch (error) { this.log("warn", "新插件已安装，启动需要检查配置或桌面程序", { id: record.id, error: error instanceof Error ? error.message : String(error) }, "插件发现"); }
          } catch (error) { this.log("warn", "新插件自动安装失败", { packageName: item.name, version: item.version, error: error instanceof Error ? error.message : String(error) }, "插件发现"); }
        }
      }
    } finally { this.discoveringPackages = false; }
  }
  async install(source: string): Promise<PluginRecord> {
    const manifest = validateManifest(JSON.parse(await readFile(join(source, "plugin.json"), "utf8")), source);
    const target = join(this.root, manifest.id, manifest.version);
    if (this.plugins.has(manifest.id) || await this.exists(target)) throw new AgentError(`plugin already installed: ${manifest.id}`);
    await mkdir(dirname(target), { recursive: true }); await cp(source, target, { recursive: true });
    await this.discover(); return this.plugins.get(manifest.id)!.record;
  }
  async start(id: string, options: { automatic?: boolean } = {}): Promise<void> {
    if (this.desktopRestarts.has(id)) throw new AgentError("桌面正在重启，请稍后重试");
    return this.startPlugin(id, options);
  }
  private async startPlugin(id: string, options: { automatic?: boolean } = {}): Promise<void> {
    if (this.dataMigration) throw new AgentError("后台正在迁移目录，请稍后重试");
    const loaded = this.plugins.get(id); if (!loaded) throw new AgentError(`unknown plugin: ${id}`);
    if (!options.automatic) this.manuallyStopped.delete(id);
    if (options.automatic && (loaded.record.status === "disabled" || this.manuallyStopped.has(id))) return;
    if (options.automatic && this.initialStartup && this.stopPendingDesktopStarts && isDesktopAgent(id)) {
      loaded.record.status = "disabled";
      this.manuallyStopped.add(id);
      this.log("info", `初始启动已停止，跳过后续桌面 Agent：${id}`, undefined, "插件生命周期");
      return;
    }
    const upgrade = this.upgrades.get(id);
    if (upgrade) { await upgrade.task; return; }
    const pending = this.starts.get(id);
    if (pending) return pending.task;
    const controller = new AbortController();
    const task = this.startWithDependencies(id, new Set(), true, controller.signal, options.automatic);
    this.starts.set(id, { controller, task });
    try { await task; } finally { if (this.starts.get(id)?.task === task) this.starts.delete(id); }
  }
  private async startWithDependencies(id: string, path: Set<string>, checkHealth = false, startupSignal: AbortSignal = new AbortController().signal, connectOnly = false): Promise<void> {
    startupSignal.throwIfAborted();
    connectOnly ||= this.upgrades.has(id);
    const loaded = this.plugins.get(id); if (!loaded) throw new AgentError(`unknown plugin: ${id}`);
    if (loaded.instance && loaded.record.status === "ready") {
      if (!checkHealth || (await loaded.instance.health()).status === "ready") { startupSignal.throwIfAborted(); return; }
    }
    if (loaded.instance) {
      loaded.revokeDesktopLayouts?.();
      if (id === "aun") this.desktopLayouts.invalidatePort();
      if (isDesktopAgent(id)) loaded.cancellation?.abort(new AgentError("插件已重载，旧任务已撤销"));
      try { await loaded.instance.deactivate("reload", this.upgrades.has(id) ? { preserveDesktop: true } : undefined); } catch (error) { this.log("warn", `插件恢复前清理失败：${id}`, { error: error instanceof Error ? error.message : String(error) }, "插件生命周期"); }
      loaded.desktopCancellation?.abort(new AgentError("插件已重载，旧桌面恢复调用已取消"));
      this.unregisterHttpRoutes(id); loaded.instance = undefined;
    }
    if (path.has(id)) { const reason = `插件存在循环依赖：${[...path, id].join(" -> ")}`; loaded.record.status = "failed"; loaded.record.error = reason; throw new AgentError(reason); }
    const compatibility = this.checkCompatibility(loaded.record);
    loaded.record.compatibility = compatibility;
    if (!compatibility.ok) { loaded.record.status = "failed"; loaded.record.error = compatibility.reason; this.log("error", `插件兼容性检查失败：${id}`, { reason: compatibility.reason }, "插件生命周期"); throw new AgentError(compatibility.reason!); }
    const next = new Set(path); next.add(id);
    for (const dependency of Object.keys(loaded.record.manifest.dependencies ?? {})) {
      await this.startWithDependencies(dependency, next, false, undefined, connectOnly);
      startupSignal.throwIfAborted();
    }
    loaded.record.status = "starting";
    let instance: Plugin | undefined;
    let startupCleanupError: unknown;
    try {
      instance = await this.load(loaded.record);
      startupSignal.throwIfAborted();
      const cancellation = loaded.cancellation = new AbortController();
      const desktopCancellation = loaded.desktopCancellation = new AbortController();
      const abilityContext = loaded.abilityContext = new AbortController();
      loaded.tasks = new Set();
      const http = loaded.http = this.createHttpRegistry(id);
      const dataDir = join(this.options.stateDir, id); await mkdir(dataDir, { recursive: true });
      const config = await this.config(id);
      const layoutBinding = loaded.record.type === "agent" && loaded.record.manifest.executionMode !== "cli"
        && (LAYOUT_PLUGIN_IDS as readonly string[]).includes(id)
        && (instance.desktopLayoutAdapter || isDesktopLayoutsCapability(loaded.record.capabilities))
        ? this.desktopLayouts.bind(id, dataDir, instance.desktopLayoutAdapter) : undefined;
      loaded.revokeDesktopLayouts = layoutBinding?.revoke;
      loaded.layoutRepairPending = false;
      loaded.layoutRepairRetry = undefined;
      let lastProbeFailure: { lastCheckedAt: number; consecutiveFailures: number } | undefined;
      const pluginLogger: PluginLogger = {
        info: (message, fields) => {
          if (message === "桌面 CDP 探活" && fields?.status === "ready") lastProbeFailure = undefined;
          if (message === "桌面 CDP 探活" && fields?.status === "degraded" && typeof fields.lastCheckedAt === "number" && typeof fields.consecutiveFailures === "number")
            lastProbeFailure = { lastCheckedAt: fields.lastCheckedAt, consecutiveFailures: fields.consecutiveFailures };
          this.log("info", message, fields, id);
          this.options.logger?.info(message, fields);
          if (fields?.direction && typeof fields.text === "string") this.recordMessage(id, fields.direction as MessageRecord["direction"], fields.text, typeof fields.peer === "string" ? fields.peer : undefined, typeof fields.agentAid === "string" ? fields.agentAid : undefined);
        },
        warn: (message, fields) => { this.log("warn", message, fields, id); (this.options.logger ?? logger).warn(message, fields); },
        error: (message, fields) => { this.log("error", message, fields, id); (this.options.logger ?? logger).error(message, fields); },
      };
      const withAunPeer = async <T>(selfAid: string, work: (port: AunPeerMessagingPort) => Promise<T>): Promise<T> => {
        if (id !== "personal-assistant") throw new AgentError("仅个人助理可使用 AUN 消息端口");
        cancellation.signal.throwIfAborted();
        if (loaded.cancellation !== cancellation || loaded.instance !== instance || loaded.record.status !== "ready") throw new AgentError("插件实例已停止，旧调用已失效");
        if (typeof config.selfAid !== "string" || config.selfAid !== selfAid) throw new AgentError("AUN 发件身份必须为当前个人助理配置的 selfAid");
        const aun = this.plugins.get("aun");
        const aunInstance = aun?.instance;
        const port = aunInstance?.aunPeerMessaging;
        if (!port || aun?.record.status !== "ready") throw new AgentError("AUN 消息服务未就绪，请升级并启动 AUN 插件");
        const result = await this.runPluginTask(aun, cancellation.signal, () => work(port));
        cancellation.signal.throwIfAborted();
        if (loaded.cancellation !== cancellation || loaded.instance !== instance || loaded.record.status !== "ready") throw new AgentError("插件实例已停止，旧调用已失效");
        if (aun.instance !== aunInstance || aun.record.status !== "ready" || aunInstance.aunPeerMessaging !== port) throw new AgentError("AUN 插件实例已改变，旧消息调用已失效");
        return result;
      };
      startupSignal.throwIfAborted();
      const pluginSignal = AbortSignal.any([startupSignal, cancellation.signal]);
      const layoutRepairSignal = loaded.layoutRepairSignal = AbortSignal.any([pluginSignal, desktopCancellation.signal]);
      const desktopCollaboration = ["workbuddy", "qwenwork"].includes(id)
        ? await this.desktopCollaborationPort(id, loaded, instance, dataDir, pluginSignal) : undefined;
      await instance.activate({
        dataDir,
        signal: pluginSignal,
        ...((isDesktopAgent(id) || id === "codex-tunnel") && (connectOnly || this.upgrades.has(id)) ? { desktopStartup: "connect-only" as const } : {}),
        registerDesktopProcess: child => { this.desktopProcesses.set(id, { instance: instance!, process: child }); },
        desktop: this.desktopManager.forPlugin(layoutRepairSignal, child => {
          if (child) this.desktopProcesses.set(id, { instance: instance!, process: child });
          else if (this.desktopProcesses.get(id)?.instance === instance) this.desktopProcesses.delete(id);
        }, () => {
          if (!layoutBinding) return;
          loaded.layoutRepairPending = true;
          // 空闲恢复没有业务任务收尾；异步采集，恢复调用本身不等待插件锁。
          if (loaded.instance === instance) void this.repairDesktopLayout(loaded, layoutRepairSignal);
        }, { signal: abilityContext.signal, log: (stage, fields) => {
          const trace = this.desktopTrace.getStore();
          pluginLogger.info("后台桌面 CDP", { pluginId: id, stage, ...fields,
          ...(stage.startsWith("CDP 连接") && lastProbeFailure ? { lastProbeFailure } : {}),
            ...(trace?.pluginId === id ? { requestId: trace.requestId, traceId: trace.requestId, abilityPath: trace.abilityPath } : {}),
          });
        } }),
        ...(layoutBinding ? { desktopLayouts: layoutBinding.context } : {}),
        ...(desktopCollaboration ? { desktopCollaboration } : {}),
        ...(id === "aun" ? { desktopLayoutPublication: this.desktopLayouts.publicationHost } : {}),
        config,
        logger: pluginLogger,
        http,
        modelInputGuard: true,
        callPlugin: async (targetId, request) => {
          if (targetId === id) throw new AgentError(`插件不能调用自身: ${id}`);
          if (request.management) throw new AgentError("插件间调用不能传递管理能力");
          if (request.aunExecution) throw new AgentError("插件间调用不能传递 AUN 执行上下文");
          cancellation.signal.throwIfAborted();
          if (loaded.cancellation !== cancellation || !loaded.instance) throw new AgentError("插件实例已停止，旧调用已失效");
          return this.handle(targetId, { ...request, signal: request.signal ? AbortSignal.any([request.signal, cancellation.signal]) : cancellation.signal });
        },
        callModelProvider: async (targetId, request) => {
          if (targetId === id) throw new AgentError(`插件不能调用自身: ${id}`);
          cancellation.signal.throwIfAborted();
          if (loaded.cancellation !== cancellation || !loaded.instance) throw new AgentError("插件实例已停止，旧调用已失效");
          return this.completeModelProvider(targetId, { ...request, signal: AbortSignal.any([request.signal, cancellation.signal]) });
        },
        readAunFile: async (providerAid, filePath, options) => {
          if (id !== "personal-assistant") throw new AgentError("仅个人助理可使用 AUN 文件读取入口");
          cancellation.signal.throwIfAborted();
          if (loaded.cancellation !== cancellation || !loaded.instance) throw new AgentError("插件实例已停止，旧调用已失效");
          const text = await this.readAunFile(providerAid, filePath, options, cancellation.signal);
          cancellation.signal.throwIfAborted();
          if (loaded.cancellation !== cancellation || loaded.instance !== instance || loaded.record.status !== "ready") throw new AgentError("插件实例已停止，旧调用已失效");
          return text;
        },
        ...(id === "personal-assistant" ? { listAunBindings: async () => {
          const checkActive = () => {
            cancellation.signal.throwIfAborted();
            if (loaded.cancellation !== cancellation || loaded.instance !== instance || loaded.record.status !== "ready") throw new AgentError("插件实例已停止，旧绑定查询已失效");
          };
          checkActive();
          const aun = this.plugins.get("aun");
          const aunInstance = aun?.instance;
          if (!aunInstance?.aunManagement || aun?.record.status !== "ready") throw new AgentError("AUN 身份绑定查询不可用");
          const result = await this.runPluginTask(aun, cancellation.signal, () => aunInstance.aunManagement!.list());
          checkActive();
          if (aun.instance !== aunInstance || aun.record.status !== "ready") throw new AgentError("AUN 插件实例已改变，旧绑定查询已失效");
          const bindings = (result as { bindings?: unknown } | null)?.bindings;
          if (!bindings || typeof bindings !== "object" || Array.isArray(bindings)) throw new AgentError("AUN 身份绑定数据无效");
          return Object.entries(bindings).filter(([aid, pluginId]) => {
            const record = typeof pluginId === "string" ? this.plugins.get(pluginId)?.record : undefined;
            return /^[a-z0-9][a-z0-9_-]{2,63}\.[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(aid) && record?.type === "agent" && record.id !== id && !record.capabilities.includes("management");
          }).sort(([left], [right]) => left.localeCompare(right)).map(([aid, pluginId]) => ({ aid, pluginId: pluginId as string }));
        } } : {}),
        aunPeerMessaging: {
          send: request => withAunPeer(request.selfAid, port => port.send(request)),
          query: request => withAunPeer(request.selfAid, port => port.query(request)),
        },
        pluginStatus: (targetId) => this.plugins.get(targetId)?.record.status,
        pluginVersion: (targetId) => targetId === "core" ? require(resolve(__dirname, "../../package.json")).version : this.plugins.get(targetId)?.record.version,
        managementActor,
        managementSession,
        listPluginAbilities: (targetId, providerAid) => this.listPluginAbilities(id, targetId, providerAid, this.taskSignal(cancellation.signal, abilityContext.signal)),
        ...(id === "aun" ? { saveAunManagementPeers: async (aid: string, expectedRevision: string, peers: string[]) => {
          const checkActive = () => {
            cancellation.signal.throwIfAborted();
            if (loaded.instance !== instance || loaded.cancellation !== cancellation || loaded.record.status !== "ready") throw new AgentError("AUN 通道实例已失效，不能保存管理授权名单");
          };
          checkActive();
          const [managerConfig, aunConfig] = await Promise.all([this.config("manager"), this.config("aun")]);
          checkActive();
          const bindings = aunConfig.bindings;
          if (!AID_PATTERN.test(aid) || managerConfig.aid && managerConfig.aid !== aid || !bindings || typeof bindings !== "object" || Array.isArray(bindings) || (bindings as Record<string, unknown>)[aid] !== "manager")
            throw Object.assign(new AgentError("管理身份关联已变化，请重新读取后再保存"), { statusCode: 409 });
          const result = await this.saveConfigIfCurrent("manager", expectedRevision, { allowedPeers: peers });
          checkActive();
          return result;
        } } : {}),
        ...(id === "aun" ? { aunCollaborationVersion: 1 as const, issueAunExecutionContext: (targetId: string, input: AunExecutionInput) => {
          cancellation.signal.throwIfAborted();
          if (loaded.instance !== instance || loaded.cancellation !== cancellation || loaded.record.status !== "ready") throw new AgentError("AUN 通道实例已失效，不能签发执行上下文");
          return this.issueAunExecutionContext(targetId, input, instance!);
        } } : {}),
        ...(id === "aun" ? {
          recordPeerCall: (record: import("./plugins/aun/peer-messaging").AunPeerMessageRecord, pluginId?: string) => this.calls.recordPeer(record, pluginId),
          trackCall: <T>(input: import("./call-history").CallInput, work: () => Promise<T>) => this.calls.track(input, work),
          recordCallResult: (result: Parameters<CallHistory["result"]>[0]) => this.calls.result(result),
        } : {}),
        callPluginAbility: (targetId, path, params, invocation) => this.callPluginAbility(id, targetId, path, params, invocation?.providerAid,
          invocation?.signal ? this.taskSignal(invocation.signal, this.taskSignal(cancellation.signal, abilityContext.signal)) : this.taskSignal(cancellation.signal, abilityContext.signal),
          invocation?.expiresAt, invocation?.beforeStart, invocation?.callerAid, invocation?.onMessage, invocation?.aunExecution, invocation?.diagnosticRequestId),
        ingress: {
          publish: message => this.calls.track({ direction: "inbound", channel: id, pluginId: message.agentPlugin || "qwenwork", peerAid: message.peerId, agentAid: message.recipientId, requestId: message.messageId, threadId: message.threadId, request: message.text }, () => this.runPluginTask(loaded, message.signal, async signal => this.desktopLayouts.runPeerExecution(message, async () => {
            if (loaded.cancellation !== cancellation || loaded.instance !== instance) throw new AgentError("通道插件实例已停止，旧调用已失效");
            if (loaded.record.status !== "ready") throw new AgentError("通道插件正在停止或尚未就绪，不再接收新任务");
            if (message.channel !== id) throw new AgentError("消息来源与通道插件身份不一致");
            const trustedChannel = loaded.record.type === "channel" && (id === "aun" || id === "feishu");
            if (trustedChannel && (typeof message.peerId !== "string" || !message.peerId.trim() || [message.peerId, message.recipientId, message.chatId, message.threadId].some(value => value !== undefined && (typeof value !== "string" || value.length > 512 || /[\u0000-\u001f*]/.test(value))))) throw new AgentError("通道来源标识无效");
            if (id === "aun" && !message.agentPlugin) throw new AgentError("AUN 消息必须明确关联 Agent");
            const target = message.agentPlugin || "qwenwork";
            if (target === "manager") {
              try {
                if (!trustedChannel || id !== "aun") throw new AgentError("请通过已授权的 AUN 管理身份访问。");
                await abortable(this.authorizedManagementConfig(target, message.peerId, message.recipientId), signal);
              } catch (error) {
                signal.throwIfAborted();
                await abortable(message.reply(error instanceof Error ? error.message : "当前来源未获授权。", signal), signal);
                return;
              }
            }
            if (target === "personal-assistant" && await this.personalSessionCommand(message, trustedChannel && id === "aun", signal)) return;
            const source = channelSourceKey(message);
            const requestCancellation = target === "personal-assistant" ? this.personalRequest(source, signal) : undefined;
            if (requestCancellation) signal = requestCancellation.signal;
            try {
            const sessionCommand = message.text.trim().match(/^\/session(?:[ \t]|$)/);
            if (target !== "manager" && sessionCommand) {
              if (!trustedChannel) { await abortable(message.reply("当前通道不支持历史会话切换", signal), signal); return; }
              const switchCommand = !message.attachments?.length && message.text.trim().match(/^\/session switch ([1-9]\d*)$/);
              if (!switchCommand) { await abortable(message.reply("用法：先运行 /sessions native-list <插件ID>，再运行 /session switch <number>", signal), signal); return; }
              if (message.threadId) { await abortable(message.reply("话题中暂不支持历史会话切换", signal), signal); return; }
              try {
                const current = await this.sessions.current(message, target, signal);
                const result = await this.sessions.switchTo(message, target, async bindingId => {
                  const activation = await this.sessionManagement.switchNativeSession(switchCommand[1], { source: current.source, sessionId: current.logicalSessionId }, bindingId, target);
                  if (!activation.supported) throw new Error(`SESSION_SWITCH_REJECTED:${activation.reason}`);
                  return { text: activation.text, sessionId: activation.sessionId };
                }, signal);
                signal.throwIfAborted();
                await abortable(message.reply(result.text, signal), signal);
              } catch (error) {
                const reason = error instanceof Error && error.message.startsWith("SESSION_SWITCH_REJECTED:")
                  ? error.message.slice("SESSION_SWITCH_REJECTED:".length)
                  : error instanceof Error && /正在执行任务/.test(error.message) ? error.message : "历史会话切换失败，当前活动绑定未更新";
                await abortable(message.reply(reason, signal), signal);
              }
              return;
            }
            const traceId = message.traceId || message.messageId || randomUUID();
            if (target !== "manager" && (/^\/sessions(?:\s|$)/.test(message.text.trimStart()) || isDailySummaryRequest(message.text))) {
              if (!trustedChannel) throw new AgentError("当前通道不支持会话管理");
              const current = await this.sessions.current(message, target, signal);
              const result = await abortable(this.sessionManagement.command(message.text, { source: current.source, sessionId: current.logicalSessionId }), signal);
              signal.throwIfAborted();
              await abortable(message.reply(result!, signal), signal);
              return;
            }
            if (trustedChannel) await abortable(this.sessionManagement.ready(), signal);
            const archiveToken = trustedChannel ? this.sessionManagement.archiveWriteToken(channelSourceKey(message)) : undefined;
            this.recordMessage(target, "request", message.text, message.peerId);
            if (trustedChannel) this.activeIngress.set(source, (this.activeIngress.get(source) ?? 0) + 1);
            try {
              const agentInstance = this.plugins.get(target)?.instance;
              const control = agentInstance?.sessionOperations?.includes("new")
                ? (request: import("./agent").SessionControlRequest) => this.controlSession(target, request, signal)
                : undefined;
              const task = !message.text.trim() && message.attachments?.length ? "请处理收到的附件" : message.text;
              const forwarded = new Set<string>();
              let streamedText = "";
              const sent: Array<{ text: string; attachments?: AgentAttachment[] }> = [];
              const onMessage: NonNullable<import("./agent").AgentRequest["onMessage"]> = async (text, options) => {
                signal.throwIfAborted();
                if (!text || (!options?.delta && (!text.trim() || forwarded.has(text)))) return;
                await abortable(message.reply(text, signal), signal);
                signal.throwIfAborted();
                if (options?.delta) streamedText += text;
                else forwarded.add(text);
                sent.push({ text });
                this.recordMessage(target, "reply", text, message.peerId);
              };
              const startedAt = Date.now();
              this.log("info", "Agent 调用开始", { traceId, messageId: message.messageId ?? "", channel: message.channel, agentPlugin: target, peer: message.peerId, stage: "调用 Agent" }, "消息链路");
              let response: import("./channel-sessions").ChannelRunResult;
              try {
                if (target === "personal-assistant") await this.sessions.current(message, target, signal);
                signal.throwIfAborted();
                response = await this.sessions.run(message, target, async (sessionId, newSession, logicalSessionId) => {
                const targetRecord = this.plugins.get(target)?.record;
                const config = targetRecord?.type === "agent" && targetRecord.capabilities.includes("management") ? target === "manager" ? await this.authorizedManagementConfig(target, message.peerId, message.recipientId) : await this.config(target) : undefined;
                const managementAllowed = target === "manager"
                  ? config !== undefined
                  : Array.isArray(config?.allowedPeers) && (config.allowedPeers.length === 0 || config.allowedPeers.includes("*") || config.allowedPeers.includes(message.peerId));
                const ability = trustedChannel && id === "aun" && loaded.instance === instance && loaded.record.status === "ready" && managementAllowed
                  ? this.createRequestManagement(target, message.peerId, source, logicalSessionId, { signal, onMessage, recipientId: message.recipientId, ...(message.replyAttachments ? { attachmentOutput: true } : {}) }) : undefined;
                signal.throwIfAborted();
                const request: import("./agent").AgentRequest = { task, sessionId, signal, onMessage, ...(newSession ? { newSession: true } : {}), ...(message.attachments ? { attachments: message.attachments } : {}), ...(message.replyAttachments ? { attachmentOutput: true } : {}), ...(ability ? { management: ability } : {}) };
                const aunExecution = trustedChannel && id === "aun" && target !== "manager" && message.recipientId && AID_PATTERN.test(message.recipientId) && AID_PATTERN.test(message.peerId)
                  ? this.issueAunExecutionContext(target, { providerAid: message.recipientId, callerAid: message.peerId, requestId: message.messageId || randomUUID() }, instance!) : undefined;
                if (aunExecution) { Object.assign(request, { aunExecution }); this.issuedAunExecutions.get(aunExecution)!.signal = signal; }
                const issued = ability ? this.issuedManagement.get(ability) : undefined;
                if (issued) issued.active = true;
                try { return await this.handle(target, request); }
                finally { if (issued) issued.active = false; if (aunExecution) this.issuedAunExecutions.get(aunExecution)!.active = false; }
                }, control, signal);
                this.log("info", "Agent 调用完成", { traceId, messageId: message.messageId ?? "", agentPlugin: target, stage: "Agent 返回", durationMs: Date.now() - startedAt, responseLength: response.text.length, attachmentCount: response.attachments?.length ?? response.images?.length ?? 0 }, "消息链路");
              } catch (error) {
                this.log("error", "Agent 调用失败", { traceId, messageId: message.messageId ?? "", agentPlugin: target, stage: "Agent 错误", durationMs: Date.now() - startedAt, error: error instanceof Error ? error.message : String(error) }, "消息链路");
                throw error;
              }
              signal.throwIfAborted();
              if (streamedText && !response.text.startsWith(streamedText)) throw new AgentError("流式正文已被目标改写，未重复回传完整结果");
              const finalText = response.text.slice(streamedText.length);
              const attachments = response.attachments?.length ? response.attachments : asAttachments(response.images);
              validateAttachments(attachments);
              if (attachments.length) {
                if (!message.replyAttachments) { await abortable(message.reply("当前通道不支持附件回传", signal), signal); throw new AgentError("当前通道不支持附件回传"); }
                await abortable(message.replyAttachments(attachments, finalText, signal), signal);
                signal.throwIfAborted();
                sent.push({ text: finalText, attachments });
                this.recordMessage(target, "reply", response.text, message.peerId);
              } else await onMessage(finalText);
              if (trustedChannel && response.source && response.logicalSessionId) {
                const identity = { sessionId: response.logicalSessionId, source: response.source, principal: response.source, channel: message.channel, agentPlugin: target, completed: true, time: new Date().toISOString() };
                const requestId = message.messageId || randomUUID();
                const metadata = (items?: AgentAttachment[]) => items?.map(item => ({ filename: item.filename, contentType: item.contentType, sizeBytes: item.data.byteLength }));
                try {
                  await abortable(this.sessionManagement.recordIngressTurns(source, archiveToken!, [
                    { ...identity, role: "user", text: message.text, requestId, messageId: message.messageId ? `${message.messageId}:user` : undefined, attachments: metadata(message.attachments) },
                    ...sent.map((item, index) => ({ ...identity, role: "assistant" as const, text: item.text, requestId, messageId: message.messageId ? `${message.messageId}:assistant:${index}` : undefined, attachments: metadata(item.attachments) })),
                  ]), signal);
                } catch {
                  this.log("warn", "会话归档失败", { sessionId: identity.sessionId, status: "failed" }, "会话管理");
                }
              }
            } catch (error) {
              this.recordMessage(target, "error", error instanceof Error ? error.message : String(error), message.peerId);
              throw error;
            } finally {
              const remaining = (this.activeIngress.get(source) ?? 1) - 1;
              if (remaining) this.activeIngress.set(source, remaining);
              else this.activeIngress.delete(source);
            }
            } finally {
              requestCancellation?.finish();
            }
          }))),
        },
        runtime: { controlUrl: this.controlUrl, ports: {
          qwenwork: Number(process.env.AGENT_BRIDGE_QWEN_CDP_PORT ?? process.env.QWEN_CDP_PORT ?? "9228"),
          doubao: Number(process.env.AGENT_BRIDGE_DOUBAO_CDP_PORT ?? process.env.DOUBAO_CDP_PORT ?? "9227"),
          workbuddy: Number(process.env.AGENT_BRIDGE_WORKBUDDY_CDP_PORT ?? process.env.WORKBUDDY_CDP_PORT ?? "9229"),
        } },
      });
      startupSignal.throwIfAborted();
      cancellation.signal.throwIfAborted();
      if (layoutBinding) {
        loaded.layoutRepairPending = false;
        await this.prepareDesktopLayout(id, pluginSignal);
      }
      loaded.instance = instance; loaded.record.status = "ready"; loaded.record.error = undefined;
      this.log("info", `插件已启动：${id}`, { version: loaded.record.version }, "插件生命周期");
    } catch (error) {
      loaded.revokeDesktopLayouts?.();
      const cancelled = startupSignal.aborted || this.manuallyStopped.has(id);
      if (instance) {
        try { await instance.deactivate(cancelled ? "stop" : "reload", !cancelled && this.upgrades.has(id) ? { preserveDesktop: true } : undefined); }
        catch (cleanupError) {
          if (cancelled) startupCleanupError = cleanupError;
          this.log("error", `插件启动失败后的清理失败：${id}`, { error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError) }, "插件生命周期");
        }
        this.unregisterHttpRoutes(id);
      }
      loaded.http?.unregister();
      loaded.cancellation?.abort(new AgentError("插件启动失败，调用已取消"));
      loaded.abilityContext?.abort(new AgentError("插件启动失败，Ability 上下文已撤销"));
      loaded.instance = startupCleanupError ? instance : undefined;
      loaded.record.status = startupCleanupError ? "failed" : cancelled ? "disabled" : "failed";
      loaded.record.error = startupCleanupError
        ? `插件启动取消后清理失败：${startupCleanupError instanceof Error ? startupCleanupError.message : String(startupCleanupError)}`
        : cancelled ? undefined : error instanceof Error ? error.message : String(error);
      this.log(startupCleanupError || !cancelled ? "error" : "info", startupCleanupError ? `插件启动后清理失败：${id}` : cancelled ? `插件启动已取消：${id}` : `插件启动失败：${id}`, loaded.record.error ? { error: loaded.record.error } : undefined, "插件生命周期");
      throw startupCleanupError ? new AgentError(loaded.record.error!) : error;
    }
  }
  async stop(id: string, reason: "stop" | "reload" | "uninstall" = "stop", deadline?: AbortSignal): Promise<void> {
    if (this.desktopRestarts.has(id)) throw new AgentError("桌面正在重启，请稍后重试");
    this.lifecycleOperations++;
    try { await this.stopImpl(id, reason, deadline); }
    finally { this.lifecycleOperations--; }
  }
  private async stopImpl(id: string, reason: "stop" | "reload" | "uninstall" = "stop", deadline?: AbortSignal, preserveDesktop = false): Promise<void> {
    if (reason === "stop") {
      this.manuallyStopped.add(id);
      if (this.initialStartup && isDesktopAgent(id)) this.stopPendingDesktopStarts = true;
      const upgrade = this.upgrades.get(id);
      if (upgrade) {
        this.starts.get(id)?.controller.abort(new AgentError("ABWeb 已停止该插件启动"));
        this.plugins.get(id)?.cancellation?.abort(new AgentError("插件已停止，当前调用已取消"));
        await upgrade.task.catch(() => undefined);
      }
    }
    const loaded = this.plugins.get(id); if (!loaded) throw new AgentError(`unknown plugin: ${id}`);
    const starting = this.starts.get(id);
    if (starting) {
      starting.controller.abort(new AgentError("ABWeb 已停止该插件启动"));
      try { await starting.task; } catch (error) {
        if (loaded.record.status === "failed" && loaded.record.error) throw new AgentError(loaded.record.error, { cause: error });
      }
    }
    // 原生执行结束后，AUN 仍需核验身份并发送最终回包，必须一起等完。
    if (deadline) {
      const cancellation = loaded.cancellation?.signal;
      const drainSignal = cancellation && !cancellation.aborted ? AbortSignal.any([deadline, cancellation]) : deadline;
      try {
        do {
          await abortable(Promise.allSettled([...(loaded.tasks ?? [])]), drainSignal);
          for (const target of id === "aun" ? this.plugins.values() : [loaded]) {
            if (target.record.type === "agent" && target.instance?.waitForPendingMessages) {
              await abortable(target.instance.waitForPendingMessages(target.record.id, drainSignal), drainSignal);
            }
          }
          const aun = this.plugins.get("aun")?.instance;
          if (aun?.waitForPendingMessages) await abortable(aun.waitForPendingMessages(id, drainSignal), drainSignal);
          drainSignal.throwIfAborted();
        } while (loaded.tasks?.size);
      } catch (error) { if (!this.manuallyStopped.has(id)) throw error; }
    }
    loaded.revokeDesktopLayouts?.();
    if (id === "aun") this.desktopLayouts.invalidatePort();
    loaded.abilityContext?.abort(new AgentError(`插件已${reason === "reload" ? "重载" : reason === "uninstall" ? "卸载" : "停止"}，Ability 上下文已撤销`));
    if (isDesktopAgent(id) && !deadline) loaded.cancellation?.abort(new AgentError("插件已停止，当前调用已取消"));
    if (loaded.instance) {
      loaded.record.status = "stopping";
      const instance = loaded.instance;
      const stopping = Promise.resolve().then(async () => {
        if (deadline) await Promise.allSettled([...(loaded.tasks ?? [])]);
        const manualStop = this.manuallyStopped.has(id);
        const desktop = this.desktopProcesses.get(id);
        if (!preserveDesktop && (manualStop || reason !== "reload") && desktop && desktop.instance !== instance) await terminateOwnedProcess(desktop.process);
        await instance.deactivate(manualStop && !preserveDesktop ? "stop" : reason, preserveDesktop || deadline && !manualStop ? { preserveDesktop: true } : undefined);
      });
      try {
        try { if (this.dataMigration) await stopping; else await abortable(stopping, deadline); }
        catch (error) {
          if (!deadline?.aborted) throw error;
          let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
          try {
            const cleaned = await Promise.race([
              stopping.then(() => true, () => false),
              new Promise<boolean>(resolve => { cleanupTimer = setTimeout(() => resolve(false), 5_000); }),
            ]);
            if (!cleaned) this.log("warn", `旧插件未完成清理，已隔离并继续升级：${id}`, { code: "PLUGIN_UPGRADE_CLEANUP_TIMEOUT" }, "插件升级");
          } finally { clearTimeout(cleanupTimer); }
        }
      } catch (error) {
        loaded.record.status = "failed";
        loaded.record.error = `插件停止失败：${error instanceof Error ? error.message : String(error)}`;
        this.log("error", loaded.record.error, undefined, "插件生命周期");
        throw error;
      } finally {
        loaded.http?.unregister();
        this.unregisterHttpRoutes(id);
        if (deadline) loaded.cancellation?.abort(new AgentError("插件已停止，旧实例调用已取消"));
        loaded.desktopCancellation?.abort(new AgentError("插件已停止，旧桌面恢复调用已取消"));
        if (deadline || reason === "reload") loaded.instance = undefined;
      }
      loaded.instance = undefined;
    } else {
      this.unregisterHttpRoutes(id);
      const desktop = this.desktopProcesses.get(id);
      if (reason !== "reload" && desktop) {
        try { await terminateOwnedProcess(desktop.process); }
        catch (error) {
          loaded.record.status = "failed";
          loaded.record.error = `托管桌面进程停止失败：${error instanceof Error ? error.message : String(error)}`;
          throw error;
        }
      }
    }
    if (reason !== "reload") this.desktopProcesses.delete(id);
    loaded.record.status = "disabled";
    loaded.record.error = undefined;
    this.log("info", `插件已停止：${id}`, { reason }, "插件生命周期");
    await this.logs.flush();
  }
  async reload(id: string): Promise<void> { this.lifecycleOperations++; try { await this.stop(id, "reload"); await this.start(id); } finally { this.lifecycleOperations--; } }
  async restartDesktop(id: string, input: { aid?: string; executable?: string } = {}): Promise<{ executable: string; processIds: number[]; health: Awaited<ReturnType<Plugin["health"]>> }> {
    const names: Record<string, string[]> = { workbuddy: ["WorkBuddy.exe", "WorkBuddyAI.exe"], qwenwork: ["QwenWorkCN.exe"],
      doubao: ["Doubao.exe"], dsh: ["DeepSeek Harness.exe", "DSH NEXT.exe"], zcode: ["ZCode.exe"], chatgpt: ["ChatGPT.exe", "Codex.exe"] };
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => key !== "aid" && key !== "executable"))
      throw new AgentError("桌面重启参数无效");
    if (!Object.hasOwn(names, id)) throw new AgentError(`不支持桌面重启：${id}`);
    if (process.platform !== "win32") throw new AgentError("本机桌面重启仅支持 Windows");
    if (input.aid !== undefined && (typeof input.aid !== "string" || !AID_PATTERN.test(input.aid))) throw new AgentError("桌面关联 AID 无效");
    if (input.executable !== undefined && typeof input.executable !== "string") throw new AgentError("桌面程序路径无效");
    const executableFor = async (config: Record<string, unknown>) => {
      if (config.autoStart === false || config.sshHost !== undefined || config.sshUser !== undefined || config.relayTarget)
        throw new AgentError("当前桌面由外部管理或配置禁止自动启动");
      const configured = typeof config.executablePath === "string" ? config.executablePath : undefined;
      const executable = id === "workbuddy" ? findWorkbuddyExecutable(configured) ?? findWorkbuddyExecutable()
        : id === "chatgpt" ? await findChatgptExecutable(configured) : await findWindowsExecutable(names[id][0], configured);
      if (!executable || !names[id].some(name => name.toLowerCase() === basename(executable).toLowerCase())
        || input.executable && resolve(input.executable).toLowerCase() !== resolve(executable).toLowerCase())
        throw new AgentError("桌面程序路径未能核验");
      return resolve(executable);
    };
    const before = await this.config(id);
    const executable = await executableFor(before);
    const signal = AbortSignal.timeout(120_000);
    if (this.desktopRestarts.has(id)) throw new AgentError("桌面已经在重启");
    this.desktopRestarts.add(id);
    this.lifecycleOperations++;
    return this.desktopManager.restart(executable, signal, async () => {
      const loaded = this.plugins.get(id);
      if (!loaded) throw new AgentError(`桌面插件已卸载：${id}`);
      const instance = loaded.instance;
      const assertIdle = () => {
        signal.throwIfAborted();
        if (this.dataMigration || this.starts.has(id) || this.upgrades.has(id) || this.configWrites.has(id) || this.desktopExecutions.has(id)
          || loaded.tasks?.size || loaded.instance !== instance || loaded.record.status === "stopping")
          throw new AgentError("桌面仍有任务或维护操作，已保留当前进程");
      };
      assertIdle();
      const checkBinding = async () => {
        const aun = this.plugins.get("aun")?.instance;
        if (!this.plugins.has("aun") && !input.aid) return;
        const config = await this.config("aun");
        const state = aun?.aunManagement ? await aun.aunManagement.list() as { bindings?: Record<string, unknown> } : config;
        const bindings = Object.entries(state.bindings ?? {}).filter(([, plugin]) => plugin === id);
        if (bindings.length > 1 || input.aid && (bindings.length !== 1 || bindings[0][0] !== input.aid)
          || id !== "workbuddy" && !input.aid && bindings.length) throw new AgentError("桌面 AID 关联缺失、已变化或不唯一");
        const times = config.binding_times as Record<string, unknown> | undefined;
        return bindings[0] ? [bindings[0][0], times?.[bindings[0][0]]] : undefined;
      };
      const binding = await checkBinding();
      const config = await this.config(id);
      if (configRevision(before) !== configRevision(config) || (await executableFor(config)).toLowerCase() !== executable.toLowerCase())
        throw new AgentError("桌面配置或程序路径已变化，请重新确认");
      await this.plugins.get("aun")?.instance?.waitForPendingMessages?.(id, AbortSignal.any([signal, AbortSignal.timeout(5_000)]));
      let identity: string | undefined;
      let port: number | undefined;
      if (await isWindowsExecutableRunning(executable)) {
        const health = await instance?.health();
        const reportedPort = health?.details?.port ?? health?.details?.cdpPort;
        if (health?.status !== "ready" || typeof reportedPort !== "number" || !instance?.desktopLayoutAdapter)
          throw new AgentError("无法核验运行中桌面的 CDP 归属与空闲状态，请保存工作并退出客户端后重试");
        port = reportedPort;
        identity = await windowsDesktopEndpointIdentity(executable, port, signal);
        const inspection = await instance.desktopLayoutAdapter.inspect(signal);
        if (inspection.state !== "idle" || !Object.keys(inspection.controls).length) throw new AgentError("桌面未确认空闲，已保留当前进程");
      }
      if (JSON.stringify(await checkBinding()) !== JSON.stringify(binding)) throw new AgentError("桌面 AID 关联已变化，请重新确认");
      if (identity && port !== undefined && await windowsDesktopEndpointIdentity(executable, port, signal) !== identity) throw new AgentError("桌面进程已变化，请重新确认");
      assertIdle();
      const processIds = identity ? await terminateWindowsDesktop(executable, undefined, process.platform, undefined, identity) : [];
      if (JSON.stringify(await checkBinding()) !== JSON.stringify(binding)) throw new AgentError("桌面 AID 关联已变化，请重新确认");
      await this.stopImpl(id, "reload", undefined, true);
      this.desktopProcesses.delete(id);
      signal.throwIfAborted();
      const changes = {
        ...(id === "workbuddy" && config.transport !== "cdp" ? { transport: "cdp" } : {}),
        ...(typeof config.executablePath !== "string" || resolve(config.executablePath).toLowerCase() !== executable.toLowerCase() ? { executablePath: executable } : {}),
      };
      if (Object.keys(changes).length) await this.writeConfig(id, changes, configRevision(config));
      signal.throwIfAborted();
      await this.startPlugin(id);
      const health = await this.plugins.get(id)?.instance?.health();
      const readyPort = health?.details?.port ?? health?.details?.cdpPort;
      if (health?.status !== "ready" || typeof readyPort !== "number" || id === "workbuddy" && health.details?.transport !== "cdp")
        throw new AgentError(`重启后 CDP 仍未就绪：${health?.message ?? "页面或调试端口未确认"}`);
      await windowsDesktopEndpointIdentity(executable, readyPort, signal);
      if (JSON.stringify(await checkBinding()) !== JSON.stringify(binding)) throw new AgentError("桌面重启期间 AID 关联已变化");
      this.log("info", "桌面重启后 CDP 已就绪", { processIds, port: readyPort }, id);
      return { executable, processIds, health };
    }).finally(() => {
      this.desktopRestarts.delete(id);
      this.lifecycleOperations--;
    });
  }
  async uninstall(id: string): Promise<void> {
    if (this.desktopRestarts.has(id)) throw new AgentError("桌面正在重启，请稍后卸载插件");
    const loaded = this.plugins.get(id); if (!loaded) throw new AgentError(`unknown plugin: ${id}`);
    const users = [...this.plugins.values()].filter(({ record }) => Object.prototype.hasOwnProperty.call(record.manifest.dependencies ?? {}, id)).map(({ record }) => record.id);
    if (users.length) throw new AgentError(`插件 ${id} 仍被依赖：${users.join("、")}`);
    const path = resolve(loaded.record.path);
    const packageName = basename(path);
    const managedPrefix = resolve(this.options.stateDir, "npm", packageName);
    const sourceRoot = resolve(this.root, id);
    const isManaged = path === join(managedPrefix, "node_modules", packageName);
    const isCopied = dirname(path) === sourceRoot && basename(path) === loaded.record.version;
    if (!isManaged && !isCopied) throw new AgentError("只能卸载已安装插件，不能删除内置插件");
    if (isManaged && !existsSync(resolve(this.root, "..", "src-ts")) && DEFAULT_PLUGIN_PACKAGES[id] === loaded.record.packageName && await this.hasManifest(sourceRoot)) {
      const metadata = JSON.parse(await readFile(join(sourceRoot, "package.json"), "utf8"));
      if ([DEFAULT_PLUGIN_PACKAGES[id], ...(id === "aun" ? ["agent-bridge-aun"] : [])].includes(metadata.name)) await this.removeBundledPlugin(sourceRoot);
    }
    if (loaded.instance) await this.stop(id, "uninstall");
    await rm(isManaged ? managedPrefix : path, { recursive: true, force: true }); this.plugins.delete(id);
  }
  async saveConfig(id: string, config: Record<string, unknown>): Promise<ConfigSaveResult> {
    return this.enqueueConfigSave(id, config);
  }
  async saveConfigIfCurrent(id: string, expectedRevision: string, changes: Record<string, unknown>): Promise<ConfigSaveResult> {
    if (typeof expectedRevision !== "string" || !/^[a-f0-9]{64}$/.test(expectedRevision)) throw new AgentError("配置版本无效");
    return this.enqueueConfigSave(id, changes, expectedRevision);
  }
  private async enqueueConfigSave(id: string, config: Record<string, unknown>, expectedRevision?: string): Promise<ConfigSaveResult> {
    if (this.desktopRestarts.has(id)) throw new AgentError("桌面正在重启，请稍后保存配置");
    if (this.dataMigration) throw new AgentError("后台正在迁移目录，请稍后重试");
    const apply = async (revision = expectedRevision): Promise<ConfigSaveResult> => {
      const pending = (this.configWrites.get(id) ?? Promise.resolve()).catch(() => {}).then(() => this.writeConfig(id, config, revision));
      this.configWrites.set(id, pending);
      try { return await pending; }
      finally { if (this.configWrites.get(id) === pending) this.configWrites.delete(id); }
    };
    if (id === "manager" && config && typeof config === "object" && !Array.isArray(config) && Object.hasOwn(config, "allowedPeers") && this.plugins.has("aun")) {
      const previous = await this.config(id), revision = configRevision(previous);
      if (expectedRevision !== undefined && revision !== expectedRevision) throw Object.assign(new AgentError("插件配置已变更，请重新读取后再保存"), { statusCode: 409 });
      const aunConfig = await this.config("aun");
      const bindings = aunConfig.bindings && typeof aunConfig.bindings === "object" && !Array.isArray(aunConfig.bindings)
        ? Object.entries(aunConfig.bindings).filter(([aid, pluginId]) => pluginId === "manager" && AID_PATTERN.test(aid)).map(([aid]) => aid) : [];
      const aid = previous.aid || (bindings.length === 1 ? bindings[0] : undefined);
      if (typeof aid === "string" && bindings.includes(aid)) {
        const loaded = this.plugins.get(id)!;
        await this.validateConfig(loaded.record, { ...previous, ...config });
        const peers = config.allowedPeers;
        if (!Array.isArray(peers) || !peers.every(peer => typeof peer === "string" && AID_PATTERN.test(peer))) throw new AgentError("manager 的 allowedPeers 配置无效");
        const peersChanged = configRevision({ peers }) !== configRevision({ peers: previous.allowedPeers === undefined ? [] : previous.allowedPeers });
        if (!peersChanged && Object.keys(config).length > 1) return apply(revision);
        if (Object.keys(config).some(key => key !== "allowedPeers" && configRevision({ value: config[key] }) !== configRevision({ value: previous[key] })))
          throw Object.assign(new AgentError("请先单独保存管理授权名单，再修改其他 manager 配置"), { statusCode: 409 });
        const aun = this.plugins.get("aun"), instance = aun?.instance;
        if (aun?.record.type !== "channel" || aun.record.status !== "ready" || !instance?.updateAunManagementPeers)
          throw Object.assign(new AgentError("AUN 管理授权来源服务未就绪，请启动或升级 AUN 插件后重试"), { statusCode: 409 });
        // 联系人锁先于配置写锁，内部来源写入才能重入此入口。
        return instance.updateAunManagementPeers(aid, revision, [...peers], () => apply(revision));
      }
    }
    return apply();
  }
  private async writeConfig(id: string, config: Record<string, unknown>, expectedRevision?: string): Promise<ConfigSaveResult> {
    const loaded = this.plugins.get(id); if (!loaded) throw new AgentError(`unknown plugin: ${id}`);
    if (!config || typeof config !== "object" || Array.isArray(config)) throw new AgentError("插件配置必须是对象");
    const previous = await this.config(id);
    if (expectedRevision !== undefined && configRevision(previous) !== expectedRevision) throw Object.assign(new AgentError("插件配置已变更，请重新读取后再保存"), { statusCode: 409 });
    const merged = { ...previous, ...config };
    await this.validateConfig(loaded.record, merged);
    const dir = join(this.options.stateDir, id); await mkdir(dir, { recursive: true });
    const persist = async (value: Record<string, unknown>) => {
      const target = join(dir, "config.json");
      const temporary = `${target}.${randomUUID()}.tmp`;
      try { await writeFile(temporary, JSON.stringify(value, null, 2), { mode: 0o600 }); await rename(temporary, target); }
      finally { await rm(temporary, { force: true }); }
    };
    await persist(merged);
    const action = await this.reloadStrategy(loaded.record);
    try {
      if (action === "hot" && loaded.instance && typeof (loaded.instance as Plugin & { reloadConfig?: PluginConfigReload }).reloadConfig === "function") await (loaded.instance as Plugin & { reloadConfig: PluginConfigReload }).reloadConfig(merged);
      else if (action === "reload" && loaded.instance) await this.reload(id);
      else if (action === "hot" && loaded.instance) throw new AgentError("插件未提供 hot 配置重载接口");
      this.log("info", `插件配置已保存：${id}`, { action }, "插件配置");
      return { action, restartRequired: action === "restart" };
    } catch (error) { await persist(previous); if (action === "reload" && !loaded.instance) { try { await this.start(id); } catch { /* 保留原始错误 */ } } this.log("error", `插件配置重载失败：${id}`, { action, error: error instanceof Error ? error.message : String(error) }, "插件配置"); throw error; }
  }
  async setAid(id: string, aid: string): Promise<void> { await this.saveConfig(id, { aid }); }
  async config(id: string): Promise<Record<string, unknown>> {
    const loaded = this.plugins.get(id); if (!loaded) throw new AgentError(`unknown plugin: ${id}`);
    let defaults: Record<string, unknown> = {};
    if (loaded.record.manifest.configSchema) {
      try {
        const schema = JSON.parse(await readFile(resolve(loaded.record.path, loaded.record.manifest.configSchema), "utf8"));
        if (schema.default && typeof schema.default === "object" && !Array.isArray(schema.default)) defaults = schema.default;
      } catch { /* 默认声明不可读时保留已有配置 */ }
    }
    try {
      const saved = JSON.parse(await readFile(join(this.options.stateDir, id, "config.json"), "utf8"));
      if (!saved || typeof saved !== "object" || Array.isArray(saved)) throw new AgentError("插件配置必须是对象");
      return { ...defaults, ...saved };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return defaults;
      throw new AgentError(`插件 ${id} 的配置无法读取或格式无效`);
    }
  }
  private async reloadStrategy(record: PluginRecord): Promise<"hot" | "reload" | "restart"> { if (!record.manifest.configSchema) return "reload"; try { const schema = JSON.parse(await readFile(resolve(record.path, record.manifest.configSchema), "utf8")) as { "x-agent-bridge"?: { reload?: string } }; const value = schema["x-agent-bridge"]?.reload; return value === "hot" || value === "restart" ? value : "reload"; } catch { return "reload"; } }
  private async validateConfig(record: PluginRecord, config: Record<string, unknown>): Promise<void> { if (!config || typeof config !== "object" || Array.isArray(config)) throw new AgentError("插件配置必须是对象"); if (!record.manifest.configSchema) return; try { const schema = JSON.parse(await readFile(resolve(record.path, record.manifest.configSchema), "utf8")); const { ["x-agent-bridge"]: _metadata, ...validationSchema } = schema; const ajv = new Ajv2020({ allErrors: true, strict: false }); const validator = ajv.compile(validationSchema); if (!validator(config)) throw new AgentError(`插件配置无效：${ajv.errorsText(validator.errors)}`); } catch (error) { if (error instanceof AgentError) throw error; throw new AgentError(`插件配置校验失败：${error instanceof Error ? error.message : String(error)}`); } }
  async availableAgents() {
    return Promise.all(this.list().filter((plugin) => plugin.type === "agent").map(async (plugin) => ({
      id: plugin.id, displayName: plugin.displayName, status: plugin.status,
      ...await this.currentAgentAvailability(plugin.id, await this.config(plugin.id), plugin.status),
    })));
  }
  private async currentAgentAvailability(id: string, config: Readonly<Record<string, unknown>>, status: string): Promise<Pick<AgentAbility, "available" | "reason" | "connection">> {
    const loaded = this.plugins.get(id);
    if (!loaded?.instance || status !== "ready" || !["qwenwork", "workbuddy", "doubao", "dsh", "dsh-chrome", "zcode", "chatgpt"].includes(id)) return agentAvailability(id, config, status);
    const instance = loaded.instance;
    let health: Awaited<ReturnType<Plugin["health"]>>;
    try { health = await instance.health(); }
    catch { return { available: false, reason: "Agent 健康状态读取失败" }; }
    const current = this.plugins.get(id);
    if (current?.instance !== instance || current.record.status !== status) return { available: false, reason: "插件状态已变化，请重新扫描" };
    const availability = await agentAvailability(id, config, current.record.status, health);
    const details = health.details;
    // 只发布当前已连接的实际端口，千问中继模式中的 CDP 默认值不是监听地址。
    const port = details?.transport === "cdp" ? details.port : id === "qwenwork" && !details?.relayTarget && !config.relayTarget ? details?.cdpPort : undefined;
    // shortcut: ZCode 委托健康端口尚未随恢复同步，修复其健康契约后再发布连接地址。
    const connection: AgentAbility["connection"] = id !== "zcode" && health.status === "ready" && typeof port === "number" && Number.isInteger(port) && port > 0 && port <= 65535
      ? { transport: "cdp", host: "127.0.0.1", port } : undefined;
    if (this.plugins.get(id)?.instance !== instance || current.record.status !== status) return { available: false, reason: "插件状态已变化，请重新扫描" };
    return { ...availability, ...(connection ? { connection } : {}) };
  }
  private async authorizedManagementConfig(pluginId: string, peerId: string, recipientId?: string): Promise<Record<string, unknown>> {
    const config = await this.config(pluginId);
    if (pluginId === "manager") {
      let aid = config.aid;
      if (aid === undefined || aid === "") {
        const aun = this.plugins.get("aun");
        const instance = aun?.instance;
        if (!instance || aun.record.type !== "channel" || aun.record.status !== "ready") throw new AgentError("AUN 管理身份绑定不可用。");
        let health: Awaited<ReturnType<Plugin["health"]>>;
        try { health = await instance.health(); }
        catch { throw new AgentError("AUN 管理身份绑定读取失败。"); }
        const raw = health.details?.bindings;
        const bindings = raw && typeof raw === "object" && !Array.isArray(raw) ? Object.entries(raw).filter(([, id]) => id === "manager") : [];
        if (aun.instance !== instance || aun.record.status !== "ready" || health.status !== "ready" || bindings.length !== 1 || !AID_PATTERN.test(bindings[0][0])) throw new AgentError("AUN 管理身份绑定不可用或不唯一。");
        aid = bindings[0][0];
      }
      if (typeof aid !== "string" || !aid || recipientId !== aid) throw new AgentError("请通过当前配置的 AUN 管理身份访问。");
      const peers = config.allowedPeers ?? [];
      if (!Array.isArray(peers) || !peers.every(peer => typeof peer === "string" && AID_PATTERN.test(peer))) throw new AgentError("manager 的 allowedPeers 配置无效");
      if (!peers.includes(peerId) && !await this.allowedManagerOwner(peerId, aid, peers)) throw new AgentError("当前 AUN 身份无权使用管理能力");
      return config;
    }
    const peers = config.allowedPeers;
    if (!Array.isArray(peers) || (peers.length > 0 && !peers.includes("*") && !peers.includes(peerId))) throw new AgentError("当前 AUN 身份无权使用管理能力");
    return config;
  }
  private async allowedManagerOwner(peerId: string, managerAid: string, peers: readonly string[]): Promise<boolean> {
    if (!AID_PATTERN.test(peerId) || !AID_PATTERN.test(managerAid)) return false;
    const aun = this.plugins.get("aun");
    const instance = aun?.instance;
    const resolveOwner = instance?.resolveAunOwner;
    if (!resolveOwner || aun?.record.type !== "channel" || aun.record.status !== "ready") return false;
    try {
      const [peerOwner, managerOwner] = await Promise.all([
        resolveOwner.call(instance, peerId, managerAid),
        resolveOwner.call(instance, managerAid, managerAid),
      ]);
      if (this.plugins.get("aun")?.instance !== instance || aun.record.status !== "ready") return false;
      return (peerOwner.startsWith("bridge-") && peers.includes(peerOwner))
        || (AID_PATTERN.test(managerOwner) && (peerId === managerOwner || peerOwner === managerOwner));
    } catch { return false; }
  }
  private createRequestManagement(pluginId: string, peerId: string, source: string, logicalSessionId: string, output?: Pick<import("./agent").AgentRequest, "onMessage" | "attachmentOutput" | "signal"> & { recipientId?: string }): RequestManagement {
    const issued = { pluginId, instance: this.plugins.get(pluginId)?.instance, active: false } as IssuedManagement;
    const cancellation = this.plugins.get(pluginId)?.cancellation;
    const checkActive = () => {
      output?.signal?.throwIfAborted();
      const current = this.plugins.get(pluginId);
      if (!issued.active || !current?.instance || current.instance !== issued.instance) throw new AgentError("管理能力请求已结束或已撤销");
      cancellation?.signal.throwIfAborted();
    };
    const allowed = async (agentId?: string): Promise<{ loaded: Loaded; config: Record<string, unknown> }> => {
      checkActive();
      const loaded = this.plugins.get(pluginId);
      if (!loaded?.instance || (loaded.record.status !== "ready" && !(loaded.record.status === "stopping" && this.upgrades.has(pluginId))) || !loaded.record.capabilities.includes("management")) throw new AgentError("当前插件未声明管理能力或未就绪");
      const config = await this.authorizedManagementConfig(pluginId, peerId, output?.recipientId);
      checkActive();
      if (agentId !== undefined) {
        const agents = config.allowedAgents;
        if (!Array.isArray(agents) || (agents.length > 0 && !agents.includes("*") && !agents.includes(agentId))) throw new AgentError("目标 Agent 不在允许列表中");
      }
      return { loaded, config };
    };
    const management: RequestManagement = {
      getCaller: async () => { await allowed(); return { channel: "aun", peerId, ...(output?.recipientId ? { recipientId: output.recipientId } : {}) }; },
      listAgents: async () => {
        const { config } = await allowed();
        const aun = this.plugins.get("aun");
        let bindings: Record<string, string> = {};
        let identitiesAvailable = false;
        try {
          const health = aun?.record.status === "ready" ? await aun.instance?.health() : undefined;
          const details = health?.details;
          if (health?.status === "ready" && details && typeof details === "object" && !Array.isArray(details)) {
            const raw = (details as Record<string, unknown>).bindings;
            if (raw && typeof raw === "object" && !Array.isArray(raw)) {
              bindings = raw as Record<string, string>;
              identitiesAvailable = true;
            }
          }
        } catch { /* AUN 状态不可用时只返回 Agent 能力 */ }
        const result: AgentAbility[] = [];
        const agents = this.list().filter(item => item.type === "agent" && (pluginId !== "manager" || isDesktopAgent(item.id) && !item.capabilities.includes("management") && Array.isArray(config.allowedAgents) && (config.allowedAgents.length === 0 || config.allowedAgents.includes("*") || config.allowedAgents.includes(item.id))));
        const agentIds = new Set(agents.map(item => item.id));
        for (const record of agents) {
          const agentConfig = await this.config(record.id);
          const current = this.plugins.get(record.id);
          const currentRecord = current?.record ?? record;
          const availability = await this.currentAgentAvailability(record.id, agentConfig, currentRecord.status);
          const latest = this.plugins.get(record.id);
          const latestRecord = latest?.record ?? currentRecord;
          const aids = identitiesAvailable
            ? Object.entries(bindings).filter(([aid, bound]) => /^[a-z0-9][a-z0-9_-]{2,63}\.[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(aid) && agentIds.has(bound) && bound === record.id).map(([aid]) => aid).sort()
            : [];
          // CDP 离线时仍允许投递一次，由 Agent 自己的 handle 流程按需恢复；这里的 available 单独呈现真实健康状态。
          const dispatchable = (await agentAvailability(record.id, agentConfig, latestRecord.status)).available;
          const callable = Boolean(latest?.instance) && latestRecord.type === "agent" && latestRecord.id !== pluginId && dispatchable && !latestRecord.capabilities.includes("management") && (Array.isArray(config.allowedAgents) && (config.allowedAgents.length === 0 || config.allowedAgents.includes("*") || config.allowedAgents.includes(record.id)));
          let catalog: Pick<AgentAbility, "abilities" | "abilityStatus" | "abilityReason"> = {};
          if (pluginId === "manager") {
            catalog = { abilities: [], abilityStatus: "unavailable", abilityReason: "插件未就绪" };
            if (latest?.instance && latestRecord.status === "ready") {
              try {
                catalog = { abilities: this.abilityDefinitions(latest).map(({ path, name, summary }) => ({ path, name, summary })), abilityStatus: "known" };
              } catch {
                catalog = { abilities: [], abilityStatus: "error", abilityReason: "能力声明读取失败" };
              }
            }
          }
          result.push({ id: latestRecord.id, displayName: latestRecord.displayName, status: latestRecord.status, ...availability, reason: !identitiesAvailable && !availability.reason ? "AUN 身份数据不可用" : availability.reason, capabilities: [...latestRecord.capabilities], aids, callable, ...catalog });
        }
        await allowed();
        return result;
      },
      callAgent: async (id, task, attachments) => {
        const { loaded } = await allowed(id);
        if (pluginId === "manager" && !isDesktopAgent(id)) throw new AgentError("只允许本机桌面 Agent");
        validateAttachments(attachments);
        if (typeof task !== "string" || !task.trim() || task.length > 20_000) throw new AgentError("Agent 调用内容无效");
        const target = this.plugins.get(id);
        if (!target?.instance || target.record.type !== "agent" || target.record.status !== "ready" || target.record.capabilities.includes("management") || id === pluginId) throw new AgentError("目标 Agent 不可调用");
        if (!(await agentAvailability(id, await this.config(id), target.record.status)).available) throw new AgentError("目标 Agent 当前不可用");
        let sessionScope = `${logicalSessionId}\0${id}`;
        if (pluginId === "manager" && id === "workbuddy" && target.instance.sessionOperations?.includes("new")) {
          const aun = this.plugins.get("aun"), aunInstance = aun?.instance, port = aunInstance?.aunCollaboration;
          if (!aun || aun.record.status !== "ready" || !port) throw new AgentError("WorkBuddy 的 AUN 身份绑定服务未就绪");
          const bindings = await this.runPluginTask(aun, output?.signal ?? cancellation!.signal, () => port.bindings(id));
          if (aun.instance !== aunInstance || aun.record.status !== "ready" || aunInstance!.aunCollaboration !== port) throw new AgentError("AUN 身份绑定已改变，未派发任务");
          const binding = bindings.length === 1 ? bindings[0] : undefined;
          if (!binding || binding.pluginId !== id || !AID_PATTERN.test(binding.selfAid) || binding.managerAid !== output?.recipientId || !binding.bindingVersion) throw new AgentError("WorkBuddy 的 AUN 身份绑定缺失或不唯一，未派发任务");
          // 话题沿用来源账本；目标身份或绑定代次变化时才切换原生会话。
          sessionScope += `\0${binding.selfAid}\0${binding.bindingVersion}`;
        }
        await allowed(id);
        // shortcut: 仅 WorkBuddy 已验证未知逻辑会话 ID 可安全建会话，其他插件验证后再扩展。
        const sessionId = id === "workbuddy" && target.instance?.sessionOperations?.includes("new")
          ? `management-${createHash("sha256").update(sessionScope).digest("hex")}`
          : undefined;
        const signal = output?.signal ? AbortSignal.any([output.signal, cancellation!.signal]) : cancellation!.signal;
        const response = await this.handle(id, { task, ...(output ? { signal: output.signal, onMessage: output.onMessage, attachmentOutput: output.attachmentOutput } : {}), signal, ...(attachments?.length ? { attachments: [...attachments] } : {}), ...(sessionId ? { sessionId } : {}) });
        if (loaded.instance !== this.plugins.get(pluginId)?.instance) throw new AgentError("管理插件已重载");
        await allowed(id);
        return response;
      },
      listAunIdentities: async () => {
        await allowed();
        const aun = this.plugins.get("aun")?.instance;
        let result: unknown;
        if (aun?.aunManagement) result = await aun.aunManagement.list();
        else if (aun?.identity) {
          // 旧 AUN 只有身份列表和健康绑定；兼容只读查询，不开放创建或绑定操作。
          const groups = await aun.identity.list();
          const health = await aun.health();
          const aidPattern = AID_PATTERN;
          const aids = [...new Set([...groups.evolcore, ...groups.muAgentBridge, ...(groups.localMuAgentBridge ?? [])])].filter(aid => aidPattern.test(aid)).sort();
          const raw = health.details?.bindings;
          const bindings = raw && typeof raw === "object" && !Array.isArray(raw)
            ? Object.fromEntries(Object.entries(raw).filter(([aid, id]) => aidPattern.test(aid) && typeof id === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(id))) : {};
          result = { aids, bindings };
        } else throw new AgentError("AUN 身份管理不可用");
        await allowed();
        return result;
      },
      createAunIdentity: async input => { await allowed(); const aun = this.plugins.get("aun")?.instance; if (!aun?.aunManagement) throw new AgentError("AUN 身份管理不可用"); const result = await aun.aunManagement.create(input); await allowed(); return result; },
      bindAunIdentity: async input => { const { config } = await allowed(input.agentId); if (pluginId === "manager" && (!isDesktopAgent(input.agentId) || input.aid === config.aid)) throw new AgentError("只允许绑定本机桌面，拒绝改绑管理员自身"); const target = this.plugins.get(input.agentId); if (!target?.instance || target.record.type !== "agent" || target.record.status !== "ready") throw new AgentError("只能关联已就绪的 Agent 插件"); const aun = this.plugins.get("aun")?.instance; if (!aun?.aunManagement) throw new AgentError("AUN 身份管理不可用"); const result = await aun.aunManagement.bind(input); await allowed(input.agentId); return result; },
      runSessionCommand: async command => { await allowed(); if (typeof command !== "string" || command.length > 2_000 || !/^\/sessions(?:\s|$)/.test(command.trimStart())) throw new AgentError("仅支持 /sessions 只读命令"); if (pluginId === "manager" && !isDesktopSessionCommand(command)) throw new AgentError("只支持无模型桌面历史查询"); const config = (await allowed()).config; const allowedPlugins = pluginId === "manager" ? this.list().filter(item => item.type === "agent" && isDesktopAgent(item.id) && !item.capabilities.includes("management") && Array.isArray(config.allowedAgents) && (!config.allowedAgents.length || config.allowedAgents.includes(item.id))).map(item => item.id) : undefined; const result = await this.sessionManagement.command(command, { source, sessionId: logicalSessionId, ...(allowedPlugins ? { allowedPlugins } : {}) }); await allowed(); if (result === undefined) throw new AgentError("不支持的 /sessions 命令"); return result; },
      summarizeToday: async () => { await allowed(); if (pluginId === "manager") throw new AgentError("管理员不使用模型总结"); const result = await this.sessionManagement.summarizeToday({ source, sessionId: logicalSessionId }); await allowed(); return result; },
    };
    Object.freeze(management);
    this.issuedManagement.set(management, issued);
    return management;
  }
  async health(id: string) { const loaded = this.plugins.get(id); if (!loaded) throw new AgentError(`unknown plugin: ${id}`); if (!loaded.instance) return { status: loaded.record.status }; return loaded.instance.health(); }
  private personalRequest(source: string, signal: AbortSignal): { signal: AbortSignal; finish: () => void } {
    let done!: () => void;
    const request = { controller: new AbortController(), done: new Promise<void>(resolve => { done = resolve; }) };
    const requests = this.ingressCancellations.get(source) ?? new Set();
    requests.add(request);
    this.ingressCancellations.set(source, requests);
    return { signal: AbortSignal.any([signal, request.controller.signal]), finish: () => {
      requests.delete(request);
      if (!requests.size && this.ingressCancellations.get(source) === requests) this.ingressCancellations.delete(source);
      done();
    } };
  }
  private async personalSessionCommand(message: ChannelMessage, trusted: boolean, signal: AbortSignal): Promise<boolean> {
    const command = !message.attachments?.length && message.text.trim().match(/^\/(stop|cancel|new|list|switch|name|rename|current|status|history|delete|help)(?:[ \t]+([^\r\n]*))?$/);
    if (!command) return false;
    const reply = async (text: string) => { signal.throwIfAborted(); await abortable(message.reply(text, signal), signal); };
    const config = trusted ? await this.config("personal-assistant") : undefined;
    signal.throwIfAborted();
    if (!trusted || !Array.isArray(config?.allowedPeers) || !(config.allowedPeers.length === 0 || config.allowedPeers.includes("*") || config.allowedPeers.includes(message.peerId))) {
      await reply("请通过已授权的 AUN 身份使用个人助理会话命令。");
      return true;
    }
    const source = channelSourceKey(message);
    const control = (request: import("./agent").SessionControlRequest) => this.controlSession("personal-assistant", request, signal);
    if (command[1] === "stop" || command[1] === "cancel") {
      if (command[2]?.trim()) { await reply(`用法：/${command[1]}`); return true; }
      if (command[1] === "cancel" && message.threadId) { await reply("话题中不支持 /cancel，请在普通私聊使用；仅停止请发送 /stop。"); return true; }
      const requests = [...(this.ingressCancellations.get(source) ?? [])];
      for (const request of requests) request.controller.abort(new AgentError("个人助理请求已停止"));
      const queued = message.cancelPending?.();
      await Promise.allSettled(requests.map(request => request.done));
      if (command[1] === "stop") {
        await reply(requests.length || queued
          ? "当前个人助理请求已停止，旧排队消息已清理；保留当前会话。已发往远端的任务可能仍在执行，不会自动回滚。"
          : "当前没有执行中的个人助理任务。");
        return true;
      }
    }
    if (command[1] === "new" || command[1] === "cancel") {
      if (this.ingressCancellations.get(source)?.size || this.sessions.isBusy(source)) {
        await reply("当前会话正在执行任务，请先 /stop，或使用 /cancel 停止后新建会话。");
        return true;
      }
      const request = this.personalRequest(source, signal);
      try {
        const result = await this.sessions.run({ ...message, text: command[1] === "cancel" ? "/new" : message.text }, "personal-assistant", async () => { throw new AgentError("新建命令未正确解析"); }, next => this.controlSession("personal-assistant", next, request.signal), request.signal);
        request.signal.throwIfAborted();
        await abortable(message.reply(result.text, request.signal), request.signal);
      } catch (error) { if (!request.signal.aborted) throw error; }
      finally { request.finish(); }
      return true;
    }
    const result = await this.sessions.command(message, "personal-assistant", control, {
      busy: Boolean(this.ingressCancellations.get(source)?.size),
      deleteSession: async entry => {
        await control({ operation: "delete", sessionId: entry.sessionId });
        signal.throwIfAborted();
        await this.sessionManagement.deleteSession(entry.logicalSessionId, source, source);
        signal.throwIfAborted();
      },
    });
    if (result) await reply(result.text);
    return result !== undefined;
  }
  private issueAunExecutionContext(pluginId: string, input: AunExecutionInput, sourceInstance: Plugin): AunExecutionContext {
    const target = this.plugins.get(pluginId);
    if (!target?.instance || target.record.type !== "agent" || target.record.status !== "ready" || this.plugins.get("aun")?.instance !== sourceInstance
      || !AID_PATTERN.test(input.providerAid) || !AID_PATTERN.test(input.callerAid) || typeof input.requestId !== "string" || !input.requestId
      || input.requestId.length > 512 || /[\u0000-\u001f\u007f]/.test(input.requestId)) throw new AgentError("AUN 执行上下文身份或目标无效");
    const chain = parseCollaborationChain(input.chain, input.callerAid, input.providerAid);
    if (chain) { Object.freeze(chain.ancestors); Object.freeze(chain); }
    const execution = Object.freeze({ providerAid: input.providerAid, callerAid: input.callerAid, requestId: input.requestId, ...(chain ? { chain } : {}) }) as AunExecutionContext;
    this.issuedAunExecutions.set(execution, { pluginId, instance: target.instance, sourceInstance, active: true });
    return execution;
  }
  private requireAunExecution(execution: AunExecutionContext, pluginId: string): IssuedAunExecution {
    const issued = this.issuedAunExecutions.get(execution);
    if (!issued || !issued.active || issued.signal?.aborted || issued.pluginId !== pluginId || this.plugins.get(pluginId)?.instance !== issued.instance
      || this.plugins.get(pluginId)?.record.status !== "ready" || this.plugins.get("aun")?.instance !== issued.sourceInstance || this.plugins.get("aun")?.record.status !== "ready") throw new AgentError("AUN 执行上下文无效或已结束");
    return issued;
  }
  private async desktopCollaborationPort(id: string, loaded: Loaded, instance: Plugin, dataDir: string, lifecycle: AbortSignal): Promise<DesktopCollaborationPort> {
    const file = join(dataDir, "desktop-collaboration.json");
    const saved = new Map<string, CollaborationSessionSnapshot>();
    try {
      const document = JSON.parse(await readFile(file, "utf8"));
      if (document?.version !== 1 || !Array.isArray(document.sessions) || document.sessions.length > 10_000) throw new AgentError("桌面协作会话账本格式无效");
      for (const snapshot of document.sessions) {
        if (!snapshot || snapshot.pluginId !== id || typeof snapshot.nativeSessionId !== "string" || !snapshot.nativeSessionId.trim()
          || snapshot.nativeSessionId.length > 512 || typeof snapshot.scopeId !== "string" || !/^[a-f0-9]{64}$/.test(snapshot.scopeId)
          || typeof snapshot.selfAid !== "string" || !AID_PATTERN.test(snapshot.selfAid) || typeof snapshot.managerAid !== "string" || !AID_PATTERN.test(snapshot.managerAid)
          || typeof snapshot.bindingVersion !== "string" || !snapshot.bindingVersion || saved.has(snapshot.nativeSessionId)) throw new AgentError("桌面协作会话账本记录无效");
        saved.set(snapshot.nativeSessionId, snapshot);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.log("error", "桌面协作会话账本不可用，已停止协作端口", { error: String(error) }, id);
        const unavailable = async (): Promise<never> => { throw new AgentError("桌面协作会话账本不可用，请保留账本并检查日志"); };
        return { bind: unavailable, execute: unavailable, invalidate() {} };
      }
    }
    let bindings: CollaborationBindingSnapshot[] = [];
    let aunInstance: Plugin | undefined;
    let aunPort: Plugin["aunCollaboration"];
    let runtimeVersions = new Map<string, string | undefined>();
    let writes = Promise.resolve();
    const sessions = new Map<string, { handle: CollaborationSessionHandle; controller: AbortController; execution?: AunExecutionContext }>();
    const contexts = new CollaborationContextStore(() => bindings);
    const current = () => {
      lifecycle.throwIfAborted();
      if (loaded.instance !== instance || loaded.record.status !== "ready") throw new AgentError("桌面插件实例已停止，旧协作调用已失效");
    };
    const persist = () => {
      const text = JSON.stringify({ version: 1, sessions: [...saved.values()] });
      writes = writes.then(async () => {
        const temporary = `${file}.${randomUUID()}.tmp`;
        try { await writeFile(temporary, text, { mode: 0o600 }); await rename(temporary, file); }
        finally { await rm(temporary, { force: true }); }
      });
      return writes;
    };
    const refresh = async () => {
      current();
      const aun = this.plugins.get("aun"), source = aun?.instance, port = source?.aunCollaboration;
      if (!aun || ["discovered", "installed", "disabled"].includes(aun.record.status)) { bindings = []; throw Object.assign(new AgentError("AUN 协作服务尚未启用"), { code: "COLLABORATION_NOT_CONFIGURED" }); }
      if (!source || aun.record.status !== "ready") { bindings = []; throw new AgentError("AUN 协作服务尚未就绪"); }
      if (!port) { bindings = []; throw new AgentError("AUN 协作服务不可用，请升级 AUN 插件"); }
      const result = await this.runPluginTask(aun, lifecycle, () => port.bindings(id));
      current();
      if (aun.instance !== source || aun.record.status !== "ready" || source.aunCollaboration !== port) { bindings = []; throw new AgentError("AUN 协作实例已改变"); }
      if (aunInstance && (aunInstance !== source || aunPort !== port || result.some(binding => runtimeVersions.has(binding.selfAid) && runtimeVersions.get(binding.selfAid) !== binding.runtimeVersion))) {
        contexts.revokePlugin(id);
        for (const session of sessions.values()) session.controller.abort(new AgentError("AUN 协作实例已改变"));
        sessions.clear();
      }
      aunInstance = source; aunPort = port;
      runtimeVersions = new Map(result.map(binding => [binding.selfAid, binding.runtimeVersion]));
      bindings = result.map(binding => ({ ...binding, instance }));
      return { aun, source, port };
    };
    const invalidate = (nativeSessionId?: string) => {
      for (const [native, session] of sessions) if (nativeSessionId === undefined || native === nativeSessionId) {
        contexts.revoke(session.handle); session.controller.abort(new AgentError("原生协作会话已撤销")); sessions.delete(native);
      }
      if (nativeSessionId === undefined) contexts.revokePlugin(id);
    };
    return {
      bind: async (nativeSessionId, execution) => {
        current();
        if (typeof nativeSessionId !== "string" || !nativeSessionId.trim() || nativeSessionId.length > 512) throw new AgentError("原生协作会话标识无效");
        if (execution) this.requireAunExecution(execution, id);
        await refresh();
        if (execution) this.requireAunExecution(execution, id);
        if (!bindings.length) throw Object.assign(new AgentError("当前桌面尚未配置有效的 AUN 身份"), { code: "COLLABORATION_NOT_CONFIGURED" });
        const previous = sessions.get(nativeSessionId);
        if (!execution && previous) { contexts.read(previous.handle); return; }
        const restored = saved.get(nativeSessionId);
        const parent = execution?.chain ? { requestId: execution.requestId, chain: execution.chain } : !execution ? restored?.parent : undefined;
        const requestId = execution?.chain ? undefined : execution?.requestId ?? restored?.requestId;
        const handle = contexts.issue(instance, { pluginId: id, nativeSessionId, toolCallId: "host-binding" }, {
          ...(execution ? { selfAid: execution.providerAid } : restored ? { selfAid: restored.selfAid } : {}), ...(parent ? { parent } : {}), ...(requestId ? { requestId } : {}),
        });
        const snapshot = contexts.read(handle);
        if (!execution && restored && (snapshot.scopeId !== restored.scopeId || snapshot.bindingVersion !== restored.bindingVersion)) {
          contexts.revoke(handle); throw new AgentError("原生协作会话绑定已变化，不能恢复旧请求范围");
        }
        if (previous) { contexts.revoke(previous.handle); previous.controller.abort(new AgentError("原生会话已切换父请求")); }
        sessions.set(nativeSessionId, { handle, controller: new AbortController(), ...(execution ? { execution } : {}) });
        saved.set(nativeSessionId, structuredClone(snapshot));
        await persist();
        current(); contexts.read(handle);
      },
      execute: async (evidence, input, upstream) => {
        current(); await writes;
        if (!evidence || typeof evidence.nativeSessionId !== "string" || typeof evidence.toolCallId !== "string" || !evidence.toolCallId.trim() || evidence.toolCallId.length > 512) throw new AgentError("协作需要原生工具调用证据");
        const session = sessions.get(evidence.nativeSessionId);
        if (!session) throw new AgentError("原生会话尚未绑定可信协作上下文");
        const { aun, source, port } = await refresh();
        const snapshot = contexts.read(session.handle);
        const isResult = !!input && typeof input === "object" && !Array.isArray(input) && (input as { action?: unknown }).action === "result";
        let executionSignal: AbortSignal | undefined;
        if (session.execution) {
          try { executionSignal = this.requireAunExecution(session.execution, id).signal; }
          catch (error) { if (!isResult) throw error; }
        } else if ((snapshot.parent || snapshot.requestId) && !isResult) throw new AgentError("原父任务已结束，恢复会话只能查询原请求结果");
        let signal = AbortSignal.any([lifecycle, aun.cancellation!.signal, session.controller.signal, ...(upstream ? [upstream] : []), ...(!isResult && executionSignal ? [executionSignal] : [])]);
        const deadline = !isResult && snapshot.parent ? collaborationDeadlineSignal(snapshot.parent.chain, signal) : undefined;
        if (deadline) signal = deadline.signal;
        try {
          const readContext = () => {
            current(); signal.throwIfAborted();
            if (sessions.get(evidence.nativeSessionId) !== session || this.plugins.get("aun")?.instance !== source || aun.record.status !== "ready" || source.aunCollaboration !== port) throw new AgentError("协作会话或 AUN 实例已改变");
            if (!isResult && session.execution) this.requireAunExecution(session.execution, id);
            return contexts.read(session.handle);
          };
          readContext();
          const execute = async () => {
            signal.throwIfAborted();
            // 取消后仍等 AUN 收尾，保留原请求号并保持任务和桌面占用直到实际结束。
            const task = port.execute(snapshot, input, readContext, signal), tasks = aun.tasks!;
            tasks.add(task);
            try { return await task; }
            finally { tasks.delete(task); }
          };
          const result = (input as { action?: unknown } | null)?.action === "call" ? await this.runDesktopExecution(id, false, execute) : await execute();
          try { await refresh(); readContext(); return result; }
          catch { return maskInvalidatedCollaborationResponse((result as RemoteAbilityResponse | undefined)?.data ? result as RemoteAbilityResponse : undefined); }
        } finally { deadline?.dispose(); }
      },
      invalidate,
    };
  }
  private taskSignal(upstream: AbortSignal, local: AbortSignal): AbortSignal {
    if (upstream === local) return local;
    let signals = this.taskSignals.get(upstream);
    if (!signals) { signals = new WeakMap(); this.taskSignals.set(upstream, signals); }
    let signal = signals.get(local);
    // 同一生命周期的轮询复用组合，避免 Node 的依赖信号回收成本随调用次数累积。
    if (!signal) { signal = AbortSignal.any([upstream, local]); signals.set(local, signal); }
    return signal;
  }
  private async runDesktopExecution<T>(id: string, chained: boolean, work: () => Promise<T>): Promise<T> {
    if (!isDesktopAgent(id)) return work();
    const active = this.desktopExecutions.get(id) ?? 0;
    if (chained && active) throw Object.assign(new AgentError("目标桌面仍在执行其他任务，协作调用不会等待同一桌面资源"), { code: "desktop_busy" });
    this.desktopExecutions.set(id, active + 1);
    try { return await work(); }
    finally {
      const remaining = (this.desktopExecutions.get(id) ?? 1) - 1;
      if (remaining) this.desktopExecutions.set(id, remaining); else this.desktopExecutions.delete(id);
    }
  }
  private async runPluginTask<T>(loaded: Loaded, upstream: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.desktopRestarts.has(loaded.record.id)) throw new AgentError("桌面正在重启，请稍后重试");
    if (this.dataMigration) throw new AgentError("后台正在迁移目录，请稍后重试");
    const local = loaded.cancellation!.signal;
    const layoutRepairSignal = loaded.layoutRepairSignal ?? local;
    const signal = upstream ? this.taskSignal(upstream, local) : local;
    signal.throwIfAborted();
    const task = abortable(work(signal), signal);
    const tasks = loaded.tasks!;
    tasks.add(task);
    try { return await task; }
    finally {
      tasks.delete(task);
      await this.repairDesktopLayout(loaded, layoutRepairSignal);
    }
  }
  private async repairDesktopLayout(loaded: Loaded, signal: AbortSignal): Promise<void> {
    // 恢复回调可能仍在插件任务锁内，仅在原任务结束后采集，且不覆盖业务错误。
    if (!loaded.layoutRepairPending || loaded.tasks?.size || signal.aborted) return;
    loaded.layoutRepairPending = false;
    try {
      if ((await this.prepareDesktopLayout(loaded.record.id, signal)).status === "deferred") {
        loaded.layoutRepairPending = true;
        this.retryDesktopLayoutRepair(loaded, signal);
      }
    }
    catch (error) { this.log("info", "桌面恢复后的布局检查已取消或失效", { error: String(error) }, loaded.record.id); }
  }
  private retryDesktopLayoutRepair(loaded: Loaded, signal: AbortSignal): void {
    if (loaded.layoutRepairRetry || signal.aborted) return;
    let retry!: Promise<void>;
    retry = (async () => {
      const deadline = Date.now() + 30_000;
      try {
        do {
          await delay(500, undefined, { signal, ref: false });
          if (!loaded.layoutRepairPending || loaded.tasks?.size) return;
          await this.repairDesktopLayout(loaded, signal);
        } while (loaded.layoutRepairPending && Date.now() < deadline);
      } catch (error) {
        if (!signal.aborted) this.log("info", "桌面恢复后的布局复查已暂缓", { error: String(error) }, loaded.record.id);
      } finally { if (loaded.layoutRepairRetry === retry) loaded.layoutRepairRetry = undefined; }
    })();
    loaded.layoutRepairRetry = retry;
  }
  private async prepareDesktopLayout(id: string, signal: AbortSignal) {
    const result = await this.desktopLayouts.prepareLocal(id, signal);
    signal.throwIfAborted();
    if (result.status === "deferred") this.log("info", "本机布局自动检查暂缓，继续由插件核验原生状态", { reason: result.reason }, id);
    return result;
  }
  private async readAunFile(providerAid: string, filePath: string, options: AunFsReadOptions = {}, signal: AbortSignal): Promise<string> {
    const aidPattern = AID_PATTERN;
    if (typeof providerAid !== "string" || !aidPattern.test(providerAid) || options.sourceAid !== undefined && (typeof options.sourceAid !== "string" || !aidPattern.test(options.sourceAid))) throw new AgentError("AUN 文件读取 AID 无效");
    if (typeof filePath !== "string" || !filePath.startsWith("/") || filePath === "/" || /[\\\x00-\x1f\x7f]/.test(filePath) || filePath.includes("//") || filePath.split("/").some(part => part === "." || part === "..")) throw new AgentError("AUN 文件读取路径必须是规范绝对路径");
    const maxBytes = options.maxBytes ?? 256 * 1024;
    const timeoutMs = options.timeoutMs ?? 15_000;
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 1024 * 1024 || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) throw new AgentError("AUN 文件读取大小或超时限制无效");
    const aun = this.plugins.get("aun");
    const instance = aun?.instance;
    if (!instance?.readAunFile || aun?.record.status !== "ready") throw new AgentError("AUN 文件读取服务未就绪，请升级并启动 AUN 插件");
    const text = await this.runPluginTask(aun, signal, () => instance.readAunFile!(providerAid, filePath, { maxBytes, timeoutMs, ...(options.sourceAid ? { sourceAid: options.sourceAid } : {}) }));
    signal.throwIfAborted();
    if (aun.instance !== instance || aun.record.status !== "ready") throw new AgentError("AUN 插件实例已改变，旧读取已失效");
    if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > maxBytes) throw new AgentError("AUN 文件内容无效或超限");
    return text;
  }
  private async abilityTarget(callerId: string, targetId: string, providerAid: string | undefined, signal: AbortSignal): Promise<{ target: Loaded; signal: AbortSignal }> {
    signal.throwIfAborted();
    if (callerId !== "aun") throw new AgentError("Ability 只能由 AUN 通道访问");
    if (!providerAid || !/^[a-z0-9][a-z0-9_-]{2,63}\.[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(providerAid)) throw new AgentError("Ability Provider AID 无效");
    const caller = this.plugins.get(callerId);
    if (!caller?.instance || caller.record.status !== "ready") throw new AgentError("AUN 通道未就绪，不能访问 Ability");
    const callerInstance = caller.instance;
    const target = this.plugins.get(targetId);
    const targetInstance = target?.instance;
    const targetContext = target?.abilityContext;
    if (!targetInstance || target?.record.type !== "agent" || target.record.status !== "ready" || !targetContext || targetContext.signal.aborted) throw new AgentError(`Ability 目标插件 ${targetId} 未就绪`);
    const aunConfig = await this.config(callerId);
    signal.throwIfAborted();
    if (caller.instance !== callerInstance || caller.record.status !== "ready" || target.instance !== targetInstance || target.abilityContext !== targetContext || target.record.status !== "ready" || targetContext.signal.aborted) throw new AgentError("Ability 插件实例已改变，旧调用已失效");
    const bindings = aunConfig.bindings;
    if (!bindings || typeof bindings !== "object" || Array.isArray(bindings) || (bindings as Record<string, unknown>)[providerAid] !== targetId) throw new AgentError(`Provider AID ${providerAid} 未关联到插件 ${targetId}`);
    return { target, signal: this.taskSignal(signal, targetContext.signal) };
  }
  private abilityDefinitions(target: Loaded): PluginAbilityDefinition[] {
    const abilities = target.instance?.abilities ?? [];
    if (!Array.isArray(abilities)) throw new AgentError(`插件 ${target.record.id} 的 Ability 声明无效`);
    const seen = new Set<string>();
    return abilities.map(ability => {
      if (!ability || typeof ability !== "object" || typeof ability.handler !== "function" || !ability.definition || typeof ability.definition !== "object") throw new AgentError(`插件 ${target.record.id} 的 Ability 声明无效`);
      const definition = structuredClone(ability.definition);
      if (definition.contract_revision !== undefined && (typeof definition.contract_revision !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(definition.contract_revision))) throw new AgentError(`插件 ${target.record.id} 的 Ability contract_revision 无效`);
      if (!/^(?!protocol\/|definitions\/)[a-z0-9]+(?:[a-z0-9._-]*[a-z0-9])?(?:\/[a-z0-9]+(?:[a-z0-9._-]*[a-z0-9])?)+$/.test(definition.path) || seen.has(definition.path)) throw new AgentError(`插件 ${target.record.id} 的 Ability path 无效或重复`);
      if (typeof definition.name !== "string" || !definition.name.trim() || typeof definition.summary !== "string" || !definition.summary.trim()) throw new AgentError(`插件 ${target.record.id} 的 Ability 名称或说明无效`);
      if (definition.auth_required !== true || definition.require_confirm !== true || definition.idempotency !== "keyed" || definition.aggregation !== "none" || definition.allowed_modes?.length !== 1 || definition.allowed_modes[0] !== "explicit" || !Number.isInteger(definition.dedupe_retention_seconds) || definition.dedupe_retention_seconds < 1 || !Array.isArray(definition.effects) || !definition.effects.length) throw new AgentError(`插件 ${target.record.id} 的 Ability 契约不符合协议 v1`);
      if (!definition.params_schema || typeof definition.params_schema !== "object" || !definition.result_schema || typeof definition.result_schema !== "object") throw new AgentError(`插件 ${target.record.id} 的 Ability Schema 无效`);
      seen.add(definition.path);
      return definition;
    });
  }
  private async listPluginAbilities(callerId: string, targetId: string, providerAid: string | undefined, signal: AbortSignal): Promise<PluginAbilityDefinition[]> {
    const { target, signal: abilitySignal } = await this.abilityTarget(callerId, targetId, providerAid, signal);
    abilitySignal.throwIfAborted();
    const instance = target.instance!;
    let health: Awaited<ReturnType<Plugin["health"]>>;
    try { health = await abortable(instance.health(), abilitySignal); }
    catch (error) { abilitySignal.throwIfAborted(); return []; }
    abilitySignal.throwIfAborted();
    if (this.plugins.get(targetId) !== target || target.instance !== instance || target.record.status !== "ready" || health.status !== "ready" && !isDesktopAgent(targetId) && targetId !== "codex-tunnel") return [];
    return this.abilityDefinitions(target);
  }
  private async callPluginAbility(callerId: string, targetId: string, path: string, params: unknown, providerAid: string | undefined, signal: AbortSignal, expiresAt?: number, beforeStart?: () => void | Promise<void>, callerAid?: string, onMessage?: import("./agent").AgentRequest["onMessage"], aunExecution?: AunExecutionContext, diagnosticRequestId?: string): Promise<unknown> {
    const issued = aunExecution ? this.requireAunExecution(aunExecution, targetId) : undefined;
    let deadline: ReturnType<typeof collaborationDeadlineSignal> | undefined;
    try {
      if (aunExecution && (callerId !== "aun" || aunExecution.providerAid !== providerAid || aunExecution.callerAid !== callerAid)) throw new AgentError("AUN 执行上下文无效或身份不匹配");
      if (aunExecution?.chain) { deadline = collaborationDeadlineSignal(aunExecution.chain, signal); signal = deadline.signal; }
      if (issued) issued.signal = signal;
      const { target, signal: abilitySignal } = await this.abilityTarget(callerId, targetId, providerAid, signal);
      abilitySignal.throwIfAborted();
      const ability = target.instance?.abilities?.find(item => item.definition.path === path);
      if (!ability) throw new AgentError(`插件 ${targetId} 未声明 Ability：${path}`);
      const definition = this.abilityDefinitions(target).find(item => item.path === path)!;
      const ajv = new Ajv2020({ allErrors: true, strict: false });
      const validateParams = ajv.compile(definition.params_schema);
      if (!params || typeof params !== "object" || Array.isArray(params) || !validateParams(params)) throw new AgentError(`Ability ${path} 参数无效：${ajv.errorsText(validateParams.errors)}`);
      const validateResult = ajv.compile(definition.result_schema);
      if (callerAid !== undefined && !/^[a-z0-9][a-z0-9_-]{2,63}\.[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(callerAid)) throw new AgentError("Ability 调用者 AID 无效");
      const aun = this.plugins.get(callerId)!;
      const aunInstance = aun.instance!;
      const targetInstance = target.instance;
      const requestId = aunLogId(aunExecution?.requestId ?? diagnosticRequestId);
      const trace = requestId ? { pluginId: targetId, requestId, abilityPath: path } : undefined;
      return await this.calls.track({ direction: "inbound", channel: callerId, pluginId: targetId, agentAid: providerAid, peerAid: callerAid, requestId, abilityPath: path, request: typeof (params as { task?: unknown }).task === "string" ? (params as { task: string }).task : JSON.stringify(params) }, () => this.desktopTrace.run(trace, async () => {
      const result = await this.runDesktopExecution(targetId, !!aunExecution?.chain, () => this.runPluginTask(target, abilitySignal, async taskSignal => {
        if (expiresAt !== undefined && (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now())) throw Object.assign(new AgentError("Ability 消息已过期，未执行能力"), { code: "message_expired" });
        taskSignal.throwIfAborted();
        if (aunExecution) this.requireAunExecution(aunExecution, targetId);
        await beforeStart?.();
        if (definition.effects.includes("system.interact")) await this.prepareDesktopLayout(targetId, taskSignal);
        let active = true;
        const checkActive = () => {
          taskSignal.throwIfAborted();
          if (!active || aun.instance !== aunInstance || aun.record.status !== "ready" || target.instance !== targetInstance || target.record.status !== "ready") throw new AgentError("Ability 调用已结束或实例已失效，不能上传附件");
        };
        const uploadAttachments = callerAid && aunInstance.uploadAbilityAttachments ? async (items: readonly import("./agent").AgentAttachment[]) => {
          checkActive();
          validateAttachments(items);
          await this.abilityTarget(callerId, targetId, providerAid, taskSignal);
          checkActive();
          const refs = await abortable(aunInstance.uploadAbilityAttachments!(providerAid!, callerAid, items), taskSignal);
          checkActive();
          await this.abilityTarget(callerId, targetId, providerAid, taskSignal);
          checkActive();
          return refs;
        } : undefined;
        const stream = onMessage ? async (text: string, options?: { delta?: boolean }) => {
          checkActive();
          if (typeof text !== "string" || text.length > 60_000) throw new AgentError("Ability 流式正文无效或超过 60,000 字符");
          await this.abilityTarget(callerId, targetId, providerAid, taskSignal);
          checkActive();
          await abortable(onMessage(text, options), taskSignal);
          checkActive();
        } : undefined;
        try { return await ability.handler(structuredClone(params), { providerAid: providerAid!, callerAid, path, signal: taskSignal, onResult: response => this.calls.observe(response, targetId), ...(aunExecution ? { aunExecution } : {}), ...(uploadAttachments ? { uploadAttachments } : {}), ...(stream ? { onMessage: stream } : {}) }); }
        finally { active = false; }
      }));
      if (!validateResult(result)) throw new AgentError(`Ability ${path} 返回结果不符合契约：${ajv.errorsText(validateResult.errors)}`);
      return structuredClone(result);
      }));
    } finally { deadline?.dispose(); if (issued) issued.active = false; }
  }
  async handle(id: string, request: import("./agent").AgentRequest) {
    const loaded = this.plugins.get(id);
    if (!loaded?.instance || loaded.record.status !== "ready") {
      const name = loaded?.record.displayName ?? id;
      const processName = loaded ? pluginProcessName(loaded.record.id) : undefined;
      const processText = processName ? `目标进程 ${processName} 不可用；` : "";
      const reason = loaded?.record.error ? `启动错误：${loaded.record.error}` : `当前状态：${loaded?.record.status ?? "未发现"}`;
      throw new AgentError(`插件“${name}”无法调用，插件未就绪：${processText}${reason}`);
    }
    if (request.modelResponseSchema !== undefined && !loaded.instance.modelInput) throw new AgentError("目标插件不支持无工具模型请求");
    if (request.management) {
      const issued = this.issuedManagement.get(request.management);
      if (!issued || !issued.active || issued.pluginId !== id || issued.instance !== loaded.instance) throw new AgentError("管理能力无效或已撤销");
    }
    if (request.aunExecution) this.requireAunExecution(request.aunExecution, id);
    validateAttachments(request.attachments);
    if (request.attachments?.length && !loaded.instance.attachmentInput) throw new AgentError(`插件 ${id} 不支持接收附件`);
    const instance = loaded.instance;
    const requestId = aunLogId(request.aunExecution?.requestId);
    const run = () => this.desktopTrace.run(requestId ? { pluginId: id, requestId } : undefined, () => this.runDesktopExecution(id, !!request.aunExecution?.chain, () => this.runPluginTask(loaded, request.signal, async signal => {
      await this.prepareDesktopLayout(id, signal);
      return instance.handle({
        ...request, signal,
        ...(request.onMessage ? { onMessage: async (text, options) => { signal.throwIfAborted(); await request.onMessage!(text, options); } } : {}),
      });
    })));
    if (request.aunMessage) return run();
    return this.calls.track({ direction: "local", channel: "local", pluginId: id, request: request.task, sessionId: request.sessionId }, run);
  }
  async controlSession(id: string, request: import("./agent").SessionControlRequest, signal?: AbortSignal) {
    const loaded = this.plugins.get(id);
    if (!loaded?.instance || loaded.record.status !== "ready") throw new AgentError(`插件 ${id} 未就绪，无法控制会话`);
    if (!loaded.instance.sessionOperations?.includes(request.operation)) throw new AgentError(request.operation === "new" ? `插件 ${id} 不支持新建会话` : `插件 ${id} 不支持会话操作：${request.operation}`);
    const instance = loaded.instance;
    const response = await this.runPluginTask(loaded, signal, async taskSignal => {
      if (request.operation === "new") await this.prepareDesktopLayout(id, taskSignal);
      return instance.controlSession
        ? instance.controlSession({ ...request, signal: taskSignal })
        : { text: `${loaded.record.displayName} 已创建新会话`, sessionId: request.sessionId };
    });
    if (request.operation === "new" && (typeof response.sessionId !== "string" || !response.sessionId.trim())) throw new AgentError("插件未返回有效的新会话标识，原会话绑定保持不变");
    return response;
  }
  async dispatchHttp(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
    const method = (request.method ?? "GET").toUpperCase();
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    const route = this.httpRoutes.get(this.routeKey(method, pathname)) ?? this.httpRoutes.get(this.routeKey("*", pathname));
    if (!route) return false;
    const loaded = this.plugins.get(route.pluginId);
    if (!loaded?.instance || loaded.record.status !== "ready") return false;
    if (loaded.revokeDesktopLayouts) {
      await this.runPluginTask(loaded, undefined, async signal => {
        if (!["GET", "HEAD", "OPTIONS"].includes(method)) await this.prepareDesktopLayout(route.pluginId, signal);
        await route.handler(request, response);
      });
    } else await route.handler(request, response);
    return true;
  }
  private createHttpRegistry(pluginId: string) {
    const disposers = new Set<() => void>();
    let closed = false;
    const check = () => { if (closed) throw new AgentError("插件 HTTP 注册表已停止"); };
    const remember = (dispose: () => void) => { disposers.add(dispose); return () => { dispose(); disposers.delete(dispose); }; };
    return {
      register: (routeOrMethod: PluginHttpRoute | string, pathOrHandler?: string | PluginHttpHandler | PluginLegacyHttpHandler, maybeHandler?: PluginHttpHandler): (() => void) => {
        check();
        if (typeof routeOrMethod === "object") return remember(this.registerHttpRoute(pluginId, routeOrMethod.method, routeOrMethod.path, routeOrMethod.handler));
        if (typeof pathOrHandler === "string" && maybeHandler) return remember(this.registerHttpRoute(pluginId, routeOrMethod, pathOrHandler, maybeHandler));
        if (typeof pathOrHandler === "function") return remember(this.registerLegacyRoute(pluginId, routeOrMethod, pathOrHandler as PluginLegacyHttpHandler));
        throw new AgentError("invalid plugin HTTP route");
      },
      registerRoute: (path: string, handler: PluginLegacyHttpHandler): (() => void) => { check(); return remember(this.registerLegacyRoute(pluginId, path, handler)); },
      unregister: (): void => { closed = true; for (const dispose of disposers) dispose(); disposers.clear(); },
    };
  }
  private registerHttpRoute(pluginId: string, method: string, path: string, handler: PluginHttpHandler): () => void {
    if (!method.trim() || !path.startsWith("/") || typeof handler !== "function") throw new AgentError("invalid plugin HTTP route");
    const normalizedMethod = method.toUpperCase();
    const normalizedPath = new URL(path, "http://localhost").pathname;
    const key = this.routeKey(normalizedMethod, normalizedPath);
    const existing = this.httpRoutes.get(key);
    if (existing) throw new AgentError(`HTTP route already registered: ${normalizedMethod} ${normalizedPath}`);
    const route = { pluginId, method: normalizedMethod, path: normalizedPath, handler };
    this.httpRoutes.set(key, route);
    return () => { if (this.httpRoutes.get(key) === route) this.httpRoutes.delete(key); };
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
    const route = { pluginId, method: "*", path: normalizedPath, handler: nativeHandler };
    this.httpRoutes.set(key, route);
    return () => { if (this.httpRoutes.get(key) === route) this.httpRoutes.delete(key); };
  }
  private unregisterHttpRoutes(pluginId: string): void { for (const [key, route] of this.httpRoutes) if (route.pluginId === pluginId) this.httpRoutes.delete(key); }
  private routeKey(method: string, path: string): string { return `${method.toUpperCase()} ${path}`; }
  private async load(record: PluginRecord): Promise<Plugin> {
    const packagedFile = join(record.path, record.manifest.entry);
    const developmentFile = resolve(__dirname, "plugins", record.id, basename(record.manifest.entry));
    const file = existsSync(packagedFile) ? packagedFile : developmentFile;
    // 同时刷新插件内部依赖，避免升级后仍运行旧版 CDP 客户端。
    const req = createRequire(file); const resolved = req.resolve(file);
    const moduleRoot = existsSync(packagedFile) ? resolve(record.path) : dirname(file);
    const dependencyRoot = this.packageInfo(record.id).managed ? resolve(record.path, "../..") : moduleRoot;
    for (const cached of Object.keys(req.cache)) if (cached === resolved || cached.startsWith(`${dependencyRoot}${sep}`)) delete req.cache[cached];
    // npm 升级可能改变依赖层级，模块缓存之外也要清除该插件独占目录的解析路径。
    const pathCache = (Module as unknown as { _pathCache?: Record<string, string> })._pathCache;
    if (pathCache) for (const [key, cached] of Object.entries(pathCache)) if (cached.startsWith(`${dependencyRoot}${sep}`)) delete pathCache[key];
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
  private async discoverNpmPackages(): Promise<void> {
    const names = new Set((process.env.AGENT_BRIDGE_PLUGIN_PACKAGES ?? "").split(",").map((name) => name.trim()).filter(Boolean));
    for (const packageFile of [resolve(process.cwd(), "package.json"), resolve(__dirname, "..", "package.json")]) {
      try {
        const packageJson = JSON.parse(await readFile(packageFile, "utf8")) as { dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> };
        for (const name of Object.keys(packageJson.dependencies ?? {})) names.add(name);
        for (const name of Object.keys(packageJson.optionalDependencies ?? {})) names.add(name);
      } catch { /* a package.json is optional for embedded/test use */ }
    }
    const req = createRequire(resolve(process.cwd(), "package.json"));
    const roots = [process.cwd()];
    try { roots.push((await execFileAsync("npm", ["root", "-g"], { windowsHide: true })).stdout.trim()); } catch { /* npm 不可用时仍扫描本地依赖 */ }
    for (const name of names) {
      try {
        const packageFile = req.resolve(`${name}/package.json`, { paths: roots });
        const packageRoot = dirname(packageFile);
        const packageJson = JSON.parse(await readFile(packageFile, "utf8")) as { agentBridge?: { plugin?: string } };
        const manifestFile = packageJson.agentBridge?.plugin;
        if (!manifestFile) continue;
        await this.discoverDirectory(packageRoot, name, resolve(packageRoot, manifestFile));
      } catch { /* 未安装或不是本平台插件的 npm 包直接忽略 */ }
    }
  }
  private async discoverManagedPackages(): Promise<void> {
    const root = join(this.options.stateDir, "npm");
    let entries: string[];
    try { entries = await readdir(root); } catch { return; }
    for (const name of entries.filter((entry) => /^agent-bridge-[a-z0-9-]+$/.test(entry))) {
      const directory = join(root, name, "node_modules", name);
      try {
        const meta = JSON.parse(await readFile(join(directory, "package.json"), "utf8")) as { agentBridge?: { plugin?: string } };
        if (meta.agentBridge?.plugin) await this.discoverDirectory(directory, name, resolve(directory, meta.agentBridge.plugin));
      } catch { /* 无效包由安装时报告 */ }
    }
    await this.resolvePendingPublisherLookups();
  }
  private async discoverDirectory(directory: string, label: string, manifestFile = join(directory, "plugin.json")): Promise<void> {
    try {
      const manifest = validateManifest(JSON.parse(await readFile(manifestFile, "utf8")), directory);
      const existing = this.plugins.get(manifest.id);
      if (existing && (existing.instance || resolve(existing.record.path) === resolve(directory))) return;
      let packageName: string | undefined; let coreConstraint: string | undefined; let daemonConstraint: string | undefined; let hostConstraint: string | undefined;
      try { const packageJson = JSON.parse(await readFile(join(directory, "package.json"), "utf8")) as { name?: string; agentBridge?: { id?: unknown; requires?: { plugins?: Record<string, string>; "mu-agent-bridge"?: string; "mu-agent-daemon"?: string; "agent-bridge-aun"?: string } } }; packageName = packageJson.name; if (packageName && (packageName.startsWith("agent-bridge-") || packageJson.agentBridge?.id !== undefined) && resolvePluginId(packageName, packageJson.agentBridge?.id) !== manifest.id) throw new AgentError("npm 包声明的插件 ID 与清单不一致"); coreConstraint = packageJson.agentBridge?.requires?.["mu-agent-bridge"]; daemonConstraint = packageJson.agentBridge?.requires?.["mu-agent-daemon"]; hostConstraint = packageJson.agentBridge?.requires?.["agent-bridge-aun"]; const declared = packageJson.agentBridge?.requires?.plugins; if (declared && JSON.stringify(declared) !== JSON.stringify(manifest.dependencies ?? {})) throw new AgentError("npm 包与插件清单的依赖声明冲突"); } catch (error) { if (error instanceof AgentError) throw error; /* 内置插件没有 npm 元数据 */ }
      // 旧 AUN 插件与新总包同名，更新目标必须归一到独立插件包。
      if (manifest.id === "aun" && packageName === "agent-bridge-aun") packageName = "agent-bridge-auncore";
      const coreVersion = require(resolve(__dirname, "../../package.json")).version as string;
      const unmet = [coreConstraint, daemonConstraint, hostConstraint].find(range => range !== undefined && !satisfiesVersion(coreVersion, range));
      const error = unmet !== undefined ? `核心版本 ${coreVersion} 不满足插件要求 ${unmet}` : undefined;
      const record: PluginRecord = { id: manifest.id, version: manifest.version, type: manifest.type ?? "other", displayName: manifest.displayName ?? manifest.id, status: error ? "failed" : "discovered", capabilities: manifest.capabilities, manifest, path: directory, ...(packageName ? { packageName } : {}), ...(coreConstraint !== undefined ? { coreConstraint } : {}), ...(daemonConstraint !== undefined ? { daemonConstraint } : {}), ...(hostConstraint !== undefined ? { hostConstraint } : {}), ...(error ? { error } : {}) };
      if (existing && existing.record.packageName && packageName && existing.record.packageName !== packageName) {
        this.log("warn", "插件 npm 来源冲突，保留现有来源", { id: manifest.id, existingPackageName: existing.record.packageName, ignoredPackageName: packageName }, "插件发现");
        return;
      }
      if (existing) {
        const versionOrder = compareVersions(record.version, existing.record.version);
        const candidateManaged = resolve(directory).startsWith(`${resolve(this.options.stateDir, "npm")}${sep}`);
        const existingManaged = resolve(existing.record.path).startsWith(`${resolve(this.options.stateDir, "npm")}${sep}`);
        // 默认插件由托管包接管；其它候选仍按兼容性和版本选择。
        const existingFailed = existing.record.status === "failed";
        const candidateFailed = record.status === "failed";
        const renamedManaged = candidateManaged && existingManaged && manifest.id === "aun" && basename(directory) === "agent-bridge-auncore" && basename(existing.record.path) === "agent-bridge-aun";
        const independentDefault = DEFAULT_PLUGIN_PACKAGES[manifest.id] === packageName && candidateManaged !== existingManaged;
        const keepExisting = independentDefault ? existingManaged : candidateFailed !== existingFailed ? candidateFailed : versionOrder < 0 || (versionOrder === 0 && !renamedManaged && (!candidateManaged || existingManaged));
        if (keepExisting) {
          this.log("info", "忽略插件候选，保留当前可用版本", { id: manifest.id, ignoredPath: directory, ignoredVersion: record.version, selectedVersion: existing.record.version, reason: record.error }, "插件发现");
          return;
        }
        this.log("info", "插件候选已替换", { id: manifest.id, ignoredPath: existing.record.path, ignoredVersion: existing.record.version, selectedVersion: record.version }, "插件发现");
      }
      this.applyPluginTrust(record);
      this.plugins.set(manifest.id, { record });
      if (packageName && /^agent-bridge-[a-z0-9-]+$/.test(packageName)) {
        const pending = this.lookupPublisher(packageName, manifest.version).then((name) => {
          if (!name) return;
          record.publisher = name;
          this.applyPluginTrust(record);
        }).catch((lookupError) => {
          this.log("warn", `无法查询插件 npm 提供者：${manifest.id}`, { packageName, error: lookupError instanceof Error ? lookupError.message : String(lookupError) }, "插件信任");
        }).finally(() => this.pendingPublisherLookups.delete(pending));
        this.pendingPublisherLookups.add(pending);
      }
    } catch (error) { throw new AgentError(`invalid plugin ${label}: ${error instanceof Error ? error.message : String(error)}`, { cause: error }); }
  }
  private async loadPluginTrust(): Promise<void> {
    if (this.trustLoaded) return;
    try {
      const value = JSON.parse(await readFile(join(this.options.stateDir, "plugin-trust.json"), "utf8"));
      this.trustConfig = mergeDefaultPluginTrustConfig(validatePluginTrustConfig(value));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.log("warn", "插件信任配置无效，已使用默认设置", { error: error instanceof Error ? error.message : String(error) }, "插件信任");
      this.trustConfig = defaultPluginTrustConfig();
    }
    this.trustLoaded = true;
  }
  private applyPluginTrust(record: PluginRecord): void {
    if (!record.packageName) return;
    const provider = record.publisher ? normalizeProvider(record.publisher) : undefined;
    const legacyTrusted = (process.env.AGENT_BRIDGE_TRUSTED_PACKAGES ?? "").split(",").map((name) => name.trim()).includes(record.packageName);
    const decision = this.trustConfig.plugins[record.id]
      ?? (provider ? this.trustConfig.providers[provider] : undefined)
      ?? (legacyTrusted ? "allow" : undefined)
      ?? "deny";
    record.trusted = decision === "allow";
    record.autoUpdate = decision === "allow";
  }
  private async lookupPublisher(packageName: string, version: string): Promise<string | undefined> {
    const cacheKey = `${packageName}@${version}`;
    const cached = this.publisherLookups.get(cacheKey);
    if (cached) return cached;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new AgentOperationError("PLUGIN_PUBLISHER_LOOKUP_TIMEOUT", "查询插件 npm 提供者", new Error(`${cacheKey} 的查询超过五秒，请稍后重试`))), 5_000);
    const lookup = abortable(Promise.resolve().then(() => (this.options.publisherResolver ?? resolveNpmPublisher)(packageName, version)), controller.signal).then((name) => name?.trim() || undefined).catch((error) => {
      this.publisherLookups.delete(cacheKey);
      throw error;
    }).finally(() => clearTimeout(timer));
    this.publisherLookups.set(cacheKey, lookup);
    return lookup;
  }
  private async resolvePendingPublisherLookups(): Promise<void> { await Promise.all([...this.pendingPublisherLookups]); }
  private async refreshPluginPublishers(): Promise<void> {
    const pending: Promise<void>[] = [];
    for (const { record } of this.plugins.values()) {
      if (!record.packageName || !/^agent-bridge-[a-z0-9-]+$/.test(record.packageName)) continue;
      pending.push(this.lookupPublisher(record.packageName, record.version).then((publisher) => {
        if (publisher && publisher !== record.publisher) { record.publisher = publisher; this.applyPluginTrust(record); }
      }).catch(() => undefined));
    }
    await Promise.all(pending);
  }
  private checkCompatibility(record: PluginRecord): { ok: boolean; reason?: string } {
    const coreVersion = require(resolve(__dirname, "../../package.json")).version as string;
    const unmet = [record.coreConstraint, record.daemonConstraint, record.hostConstraint].find(range => range !== undefined && !satisfiesVersion(coreVersion, range));
    if (unmet !== undefined) return { ok: false, reason: `核心版本 ${coreVersion} 不满足插件要求 ${unmet}` };
    for (const [id, range] of Object.entries(record.manifest.dependencies ?? {})) { const dependency = this.plugins.get(id)?.record; if (!dependency) return { ok: false, reason: `缺少插件依赖：${id}` }; if (!satisfiesVersion(dependency.version, range)) return { ok: false, reason: `插件依赖 ${id}@${dependency.version} 不满足 ${range}` }; }
    return { ok: true };
  }
  private validateCandidate(manifest: PluginManifest, metadata?: { requires?: { plugins?: Record<string, string>; "mu-agent-bridge"?: string; "mu-agent-daemon"?: string; "agent-bridge-aun"?: string } }): void {
    const declared = metadata?.requires?.plugins;
    if (declared && (Object.keys(declared).length !== Object.keys(manifest.dependencies ?? {}).length || Object.entries(declared).some(([id, range]) => manifest.dependencies?.[id] !== range))) throw new AgentError("npm 包与插件清单的依赖声明冲突");
    const compatibility = this.checkCompatibility({ id: manifest.id, version: manifest.version, type: manifest.type ?? "other", displayName: manifest.displayName ?? manifest.id, status: "discovered", capabilities: manifest.capabilities, manifest, path: "", coreConstraint: metadata?.requires?.["mu-agent-bridge"], daemonConstraint: metadata?.requires?.["mu-agent-daemon"], hostConstraint: metadata?.requires?.["agent-bridge-aun"] });
    if (!compatibility.ok) throw new AgentError(compatibility.reason!);
    for (const { record } of this.plugins.values()) { const range = record.manifest.dependencies?.[manifest.id]; if (range && !satisfiesVersion(manifest.version, range)) throw new AgentError(`插件 ${record.id} 要求 ${manifest.id}@${range}，候选版本为 ${manifest.version}`); }
  }
  private dependencyStatus(record: PluginRecord): string[] {
    const statuses: string[] = [];
    for (const [id, range] of Object.entries(record.manifest.dependencies ?? {})) { const dependency = this.plugins.get(id)?.record; if (!dependency) statuses.push(`缺少 ${id}`); else if (!satisfiesVersion(dependency.version, range)) statuses.push(`${id}@${dependency.version} 不满足 ${range}`); }
    if (this.hasCycle(record.id)) statuses.push("存在循环依赖");
    return statuses;
  }
  private hasCycle(id: string): boolean {
    const visit = (current: string, path: Set<string>): boolean => { if (path.has(current)) return true; const record = this.plugins.get(current)?.record; if (!record) return false; const next = new Set(path); next.add(current); return Object.keys(record.manifest.dependencies ?? {}).some((dependency) => visit(dependency, next)); };
    return visit(id, new Set());
  }
  private async exists(path: string): Promise<boolean> { try { await readFile(join(path, "plugin.json")); return true; } catch { return false; } }
  private async existsDir(path: string): Promise<boolean> { try { await readdir(path); return true; } catch { return false; } }
}

function isNoisyAgentError(text: string): boolean {
  const value = text.trim();
  return /^(?:千问生成接口不可用(?:，已触发后台恢复)?|千问办公 UI 超时未返回回复|(?:API|接口)\s*(?:暂时)?不可用[。.!！]?)$/i.test(value);
}

function isUpdatePolicy(value: unknown): value is UpdatePolicy { return Boolean(value && typeof value === "object" && ["auto-install", "download-only", "manual"].includes((value as { mode?: unknown }).mode as string)); }

function pluginProcessName(id: string): string | undefined {
  return ({ qwenwork: "QwenWorkCN.exe", doubao: "Doubao.exe", workbuddy: "WorkBuddy.exe", chatgpt: "ChatGPT/Codex" } as Record<string, string>)[id];
}

function defaultPluginTrustConfig(): PluginTrustConfig { return { providers: { m2lihui: "allow" }, plugins: {} }; }
function mergeDefaultPluginTrustConfig(value: PluginTrustConfig): PluginTrustConfig { return { providers: { m2lihui: "allow", ...value.providers }, plugins: { ...value.plugins } }; }
function normalizeProvider(value: string): string { return value.trim().toLowerCase(); }
function validatePluginTrustConfig(value: unknown): PluginTrustConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new AgentError("插件信任配置必须是对象");
  const source = value as { providers?: unknown; plugins?: unknown };
  if (Object.keys(value).some((key) => key !== "providers" && key !== "plugins")) throw new AgentError("插件信任配置包含未知字段");
  const readDecisions = (input: unknown, label: string, normalize: boolean): Record<string, TrustDecision> => {
    if (input === undefined) return {};
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new AgentError(`${label}设置必须是对象`);
    const entries = Object.entries(input);
    if (entries.length > 500) throw new AgentError(`${label}设置数量超出限制`);
    const result: Record<string, TrustDecision> = {};
    for (const [rawName, decision] of entries) {
      const name = normalize ? normalizeProvider(rawName) : rawName;
      if (!/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(name)) throw new AgentError(`${label}名称无效：${rawName}`);
      if (decision !== "allow" && decision !== "deny") throw new AgentError(`${label}信任值只能是 allow 或 deny`);
      result[name] = decision;
    }
    return result;
  };
  return { providers: readDecisions(source.providers, "提供者", true), plugins: readDecisions(source.plugins, "插件", false) };
}

async function resolveNpmPublisher(packageName: string, version: string): Promise<string | undefined> {
  const response = await fetch(`https://registry.npmjs.org/${encodeURIComponent(packageName)}`, { signal: AbortSignal.timeout(5_000) });
  if (!response.ok) throw new Error(`npm 查询失败：HTTP ${response.status}`);
  const metadata = await response.json() as { versions?: Record<string, { _npmUser?: { name?: string } }>; maintainers?: Array<{ name?: string }> };
  const publisher = metadata.versions?.[version]?._npmUser?.name ?? metadata.maintainers?.[0]?.name;
  return typeof publisher === "string" ? publisher : undefined;
}
