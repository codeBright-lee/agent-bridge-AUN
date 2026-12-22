import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isValidAid } from "../aid-pattern";
import type { AunDesktopLayoutsPort } from "../plugins/aun/desktop-layouts";
import {
  LAYOUT_PLUGIN_IDS, parseLayoutIdentity, parseLayoutProfile,
  type LayoutDiagnostic,
  type LayoutIdentity,
  type LayoutOperation,
  type LayoutProbe,
  type LayoutProfile,
  type LayoutRetry,
  type LayoutRelease,
  type LayoutVerification,
} from "./profile";
import { DesktopLayoutPublisher, type LayoutPublishRecord } from "./publisher";
import { LayoutEvidenceLedger } from "./evidence";
import { LayoutNotifications } from "./notifications";
import { parseLayoutDiagnostic, parseLayoutRetry } from "./records";
import { builtinLayoutCandidates } from "./builtin";
import { LocalDesktopLayouts, LOCAL_LAYOUT_AID } from "./local";
import type { ChannelMessage } from "../channel";
import { sha256 } from "./profile";
import { classifyLayoutVersion, compareDesktopVersion } from "./profile";
import semver from "semver";
import { isDeepStrictEqual } from "node:util";
import {
  DesktopLayoutSynchronizer,
  type CachedLayoutCandidate,
  type LayoutSyncResult,
} from "./sync";

export const DESKTOP_LAYOUTS_CAPABILITY = "desktop-layouts" as const;

export interface DesktopLayoutConfig {
  layoutPublisherAid?: string;
  layoutOwnerAid?: string;
  publisherEnabled: boolean;
}

/** 仅注入 AUN 宿主连接，桌面插件无法签发发布授权。 */
export interface DesktopLayoutPublicationHost {
  cancelNotifications?(pluginId: string): Promise<void>;
  authorize(publisherAid: string, release: LayoutRelease): Promise<() => Promise<void>>;
  notification(requestId: string): Promise<{ request: import("../plugins/aun/desktop-layouts").LayoutNotificationRequest; guard(): Promise<void> }>;
  receiveDiagnostic(diagnostic: LayoutDiagnostic): Promise<void>;
}

export interface DesktopLayoutResolution {
  status: LayoutSyncResult["status"] | "disabled";
  candidates: CachedLayoutCandidate[];
  indexRevision?: number;
  retry?: LayoutRetry;
  errorCode?: string;
  latestVerifiedVersion?: string;
  guidance?: "upgrade-required" | "adaptation-pending" | "unconfirmed" | "sync-pending";
  newVersion?: boolean;
}

export interface DesktopLayoutsContext {
  /** 有本地采集器即默认启用；远端共享配置不影响本地适配。 */
  enabled?(): Promise<boolean>;
  resolve(identity: LayoutIdentity, signal?: AbortSignal): Promise<DesktopLayoutResolution>;
  saveLocal?(profile: LayoutProfile, signal?: AbortSignal): Promise<{ profile: LayoutProfile; sha256: string }>;
  report(diagnostic: LayoutDiagnostic, signal?: AbortSignal): Promise<void>;
  applied?(identity: LayoutIdentity, hash: string, operation: LayoutOperation): Promise<void>;
}

export interface DesktopLayoutVersions {
  installed?: LayoutIdentity;
  running?: LayoutIdentity;
}

export type DesktopLayoutInspection = { state: "disconnected" | "busy" }
  | { state: "idle"; identity: LayoutIdentity; controls: LayoutProfile["controls"] };

export interface DesktopLayoutAdapter {
  readonly operations: readonly LayoutOperation[];
  /** 仅读取已记录的运行版本及安装元数据；不连接、启动或探测页面。 */
  versions(signal?: AbortSignal): Promise<DesktopLayoutVersions>;
  /** 必须在业务任务共用的互斥范围内检查空闲并采集；忙或未连接时立即返回等待状态。 */
  inspect(signal?: AbortSignal): Promise<DesktopLayoutInspection>;
  /** 在相同互斥范围内只读验证控件和原生身份，不输入、点击或切换会话。 */
  probe(profile: LayoutProfile, operation: LayoutOperation, signal?: AbortSignal): Promise<LayoutProbe>;
}

export interface DesktopLayoutStatus {
  pluginId: string;
  updatedAt: number;
  diagnostic: LayoutDiagnostic;
  reportCount: number;
}

interface LayoutResolutionState {
  identity: LayoutIdentity; updatedAt: number; status: DesktopLayoutResolution["status"];
  profiles: Array<{ source: CachedLayoutCandidate["source"]; version: string; revision: number; sha256: string }>;
  retry?: LayoutRetry; errorCode?: string;
}

interface Binding {
  pluginId: string;
  active: boolean;
  synchronizer?: DesktopLayoutSynchronizer;
  dataDir: string;
  local: LocalDesktopLayouts;
  publisherAid?: string;
  generation: AbortController;
  adapter?: DesktopLayoutAdapter;
  context: DesktopLayoutsContext;
}

const EMPTY_CONFIG: DesktopLayoutConfig = { publisherEnabled: false };

function configRevision(value: DesktopLayoutConfig): string {
  return createHash("sha256").update(JSON.stringify({
    layoutOwnerAid: value.layoutOwnerAid ?? null,
    layoutPublisherAid: value.layoutPublisherAid ?? null,
    publisherEnabled: value.publisherEnabled,
  })).digest("hex");
}

function validateConfig(value: unknown): DesktopLayoutConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("桌面布局配置必须是对象");
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some(key => !["layoutPublisherAid", "layoutOwnerAid", "publisherEnabled"].includes(key))) throw new Error("桌面布局配置包含未知字段");
  if (input.publisherEnabled !== undefined && typeof input.publisherEnabled !== "boolean") throw new Error("桌面布局 publisherEnabled 必须是布尔值");
  for (const key of ["layoutPublisherAid", "layoutOwnerAid"] as const) {
    if (input[key] !== undefined && input[key] !== null && !isValidAid(input[key])) throw new Error(`桌面布局 ${key} 必须是有效 AID`);
  }
  return {
    publisherEnabled: input.publisherEnabled ?? EMPTY_CONFIG.publisherEnabled,
    ...(input.layoutPublisherAid ? { layoutPublisherAid: input.layoutPublisherAid as string } : {}),
    ...(input.layoutOwnerAid ? { layoutOwnerAid: input.layoutOwnerAid as string } : {}),
  };
}

function validateDiagnostic(value: LayoutDiagnostic, pluginId: string): LayoutDiagnostic {
  return parseLayoutDiagnostic(value, pluginId);
}

export class DesktopLayoutService {
  private readonly bindings = new Map<string, Binding>();
  private readonly statuses = new Map<string, DesktopLayoutStatus>();
  private readonly resolutions = new Map<string, LayoutResolutionState>();
  private configPromise?: Promise<DesktopLayoutConfig>;
  private statusPromise?: Promise<void>;
  private snapshotLoad?: Promise<void>;
  private configWrite: Promise<unknown> = Promise.resolve();
  private closed = false;
  private ticking?: Promise<void>;
  private readonly versions = new Map<string, DesktopLayoutVersions>();
  private publisher?: DesktopLayoutPublisher;
  private readonly evidence: LayoutEvidenceLedger;
  readonly notifications: LayoutNotifications;
  private readonly verificationTargets = new Map<string, { candidateId: string; peerAid: string }>();
  private localCaptureQueue: Promise<unknown> = Promise.resolve();
  private localSaveQueue: Promise<unknown> = Promise.resolve();
  private readonly maintenance = new Map<string, LayoutDiagnostic>();

  constructor(private readonly options: {
    stateDir: string;
    port?: () => AunDesktopLayoutsPort | undefined;
    now?: () => number;
    sourceCommit?: string;
    pluginVersion?: (pluginId: string) => string | undefined;
    verifyEvidence?: (verification: LayoutVerification) => Promise<boolean>;
  }) {
    this.evidence = new LayoutEvidenceLedger(options.stateDir, options.now);
    this.notifications = new LayoutNotifications({ stateDir: options.stateDir, owner: async () => (await this.loadConfig()).layoutOwnerAid, port: () => options.port?.(), now: options.now });
  }

  runPeerExecution<T>(message: ChannelMessage, work: () => Promise<T>): Promise<T> {
    const input = message.channel === "aun" && message.agentPlugin && isValidAid(message.peerId) && message.messageId
      ? { pluginId: message.agentPlugin, peerAid: message.peerId, peerRequestId: message.messageId } : undefined;
    return this.evidence.run(input, work);
  }

  async prepareVerification(id: string, peerAid: string): Promise<void> {
    const config = await this.loadConfig(), publisher = await this.getPublisher(), candidate = await publisher.candidate(id);
    if (!config.publisherEnabled) throw Object.assign(new Error("仅发布模式允许候选验收"), { statusCode: 409 });
    if (!candidate) throw Object.assign(new Error("布局候选不存在"), { statusCode: 404 });
    if (!isValidAid(peerAid)) throw Object.assign(new Error("验收 Peer AID 无效"), { statusCode: 400 });
    if (!/^[a-f0-9]{40}$/.test(candidate.sourceCommit)) throw Object.assign(new Error("请使用已提交源码构建的候选进行验收"), { statusCode: 409 });
    this.verificationTargets.set(candidate.identity.pluginId, { candidateId: id, peerAid });
  }

  async candidateState(id: string): Promise<Record<string, unknown>> {
    const candidate = await (await this.getPublisher()).candidate(id);
    if (!candidate) throw Object.assign(new Error("布局候选不存在"), { statusCode: 404 });
    return { ...candidate, profileBytes: undefined, profile: JSON.parse(new TextDecoder().decode(candidate.profileBytes)), evidence: await this.evidence.list(candidate.profileHash) };
  }

  async getConfig(): Promise<DesktopLayoutConfig> {
    const value = await this.loadConfig();
    return structuredClone(value);
  }

  async getConfigState(): Promise<{ config: DesktopLayoutConfig; revision: string }> {
    const config = await this.getConfig();
    return { config, revision: configRevision(config) };
  }

  saveConfig(changes: unknown, expectedRevision: string): Promise<{ config: DesktopLayoutConfig; revision: string }> {
    const pending = this.configWrite.catch(() => {}).then(() => this.writeConfig(changes, expectedRevision));
    this.configWrite = pending;
    return pending;
  }

  private async writeConfig(changes: unknown, expectedRevision: string): Promise<{ config: DesktopLayoutConfig; revision: string }> {
    if (typeof expectedRevision !== "string" || !/^[a-f0-9]{64}$/.test(expectedRevision)) throw new Error("桌面布局配置条件更新需要有效版本");
    if (!changes || typeof changes !== "object" || Array.isArray(changes)) throw new Error("桌面布局配置变更必须是对象");
    const previous = await this.loadConfig();
    if (expectedRevision !== undefined && expectedRevision !== configRevision(previous)) throw Object.assign(new Error("桌面布局配置已变更，请重新读取后再保存"), { statusCode: 409 });
    const next = validateConfig({ ...previous, ...(changes as Record<string, unknown>) });
    await this.saveConfigFile(next);
    if (configRevision(next) !== configRevision(previous)) { await this.notifications.cancel(); this.invalidateSynchronizers(); }
    const revision = configRevision(next);
    return { config: structuredClone(next), revision };
  }

  snapshot(): DesktopLayoutStatus[] {
    return [...this.statuses.values()].map(status => ({ ...status, diagnostic: structuredClone(status.diagnostic) }));
  }

  async stateSnapshot(): Promise<{ statuses: DesktopLayoutStatus[]; versions: Array<{ pluginId: string; versions: DesktopLayoutVersions }>; maintenance: LayoutDiagnostic[]; resolutions: LayoutResolutionState[] }> {
    await this.loadSnapshot();
    return { statuses: this.snapshot(), versions: this.versionSnapshot(), maintenance: this.maintenanceState(), resolutions: structuredClone([...this.resolutions.values()]) };
  }

  async publisherState(): Promise<LayoutPublishRecord[]> { return (await this.getPublisher()).state(); }

  /** 在进入插件任务队列前调用，避免采集器重入同一把任务锁。 */
  async prepareLocal(pluginId: string, signal?: AbortSignal): Promise<{ status: "ready" | "deferred" | "unsupported"; reason?: string }> {
    signal?.throwIfAborted();
    const binding = this.bindings.get(pluginId);
    if (!binding?.adapter?.operations.length) return { status: "unsupported" };
    try {
      await this.collectLocal(pluginId, signal, true);
      return { status: "ready" };
    } catch (error) {
      signal?.throwIfAborted();
      binding.generation.signal.throwIfAborted();
      if (this.closed || !binding.active || this.bindings.get(pluginId) !== binding) throw error;
      return { status: "deferred", reason: error instanceof Error ? error.message : String(error) };
    }
  }

  captureLocal(pluginId: string, signal?: AbortSignal) {
    return this.collectLocal(pluginId, signal, false);
  }

  private saveLocalProfile(binding: Binding, profile: LayoutProfile, signal: AbortSignal) {
    const pending = this.localSaveQueue.catch(() => {}).then(async () => {
      const ensureActive = () => {
        signal.throwIfAborted();
        if (this.closed || !binding.active || this.bindings.get(binding.pluginId) !== binding) throw new Error("插件已停止，旧桌面布局保存已失效");
      };
      ensureActive();
      const previous = await binding.local.read(profile.identity, this.options.pluginVersion?.(binding.pluginId));
      ensureActive();
      const candidate = await binding.local.save({ ...profile, publisher_aid: LOCAL_LAYOUT_AID, revision: (previous?.profile.revision ?? 0) + 1,
        min_plugin_version: this.options.pluginVersion?.(binding.pluginId) ?? "0.0.0" }, signal);
      ensureActive();
      return candidate;
    });
    this.localSaveQueue = pending;
    return pending;
  }

  private collectLocal(pluginId: string, signal: AbortSignal | undefined, reuse: boolean): Promise<{ source: "local"; path: string; profile: LayoutProfile; sha256: string; probes: Record<string, LayoutProbe>; validation: "read-only" }> {
    const binding = this.bindings.get(pluginId), adapter = binding?.adapter, generation = binding?.generation;
    const pending = this.localCaptureQueue.catch(() => {}).then(async () => {
      if (!binding || !adapter || !adapter.operations.length) throw Object.assign(new Error("插件未连接或不支持本机布局采集"), { statusCode: 409 });
      const combined = AbortSignal.any([generation!.signal, AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]);
      const ensureActive = () => {
        combined.throwIfAborted();
        if (this.closed || !binding.active || this.bindings.get(pluginId) !== binding) throw new Error("插件已停止，旧桌面布局采集已失效");
      };
      ensureActive();
      const inspected = await adapter.inspect(combined);
      ensureActive();
      if (inspected.state !== "idle") throw Object.assign(new Error("桌面未连接或不空闲，未生成本机布局"), { statusCode: 409 });
      const identity = parseLayoutIdentity(inspected.identity);
      if (identity.pluginId !== pluginId) throw new Error("本机布局采集返回了其他插件身份");
      const previous = await binding.local.read(identity, this.options.pluginVersion?.(pluginId));
      ensureActive();
      if (reuse && previous && isDeepStrictEqual(previous.profile.controls, inspected.controls)) {
        return { source: "local" as const, path: binding.local.path, profile: previous.profile, sha256: previous.sha256, probes: {}, validation: "read-only" as const };
      }
      const profile: LayoutProfile = { schema: "agent-bridge.desktop-layout.v1", publisher_aid: LOCAL_LAYOUT_AID,
        identity, revision: (previous?.profile.revision ?? 0) + 1, min_plugin_version: this.options.pluginVersion?.(pluginId) ?? "0.0.0", controls: inspected.controls };
      parseLayoutProfile(Buffer.from(JSON.stringify(profile)), LOCAL_LAYOUT_AID);
      const probes: Record<string, LayoutProbe> = {};
      for (const operation of adapter.operations) {
        ensureActive();
        probes[operation] = await adapter.probe(profile, operation, combined);
        if (!probes[operation].ok) throw Object.assign(new Error(`本机布局 ${operation} 未通过只读匹配：${probes[operation].reason}`), { statusCode: 409 });
      }
      const current = await adapter.inspect(combined);
      ensureActive();
      if (current.state !== "idle" || JSON.stringify(current.identity) !== JSON.stringify(identity) || JSON.stringify(current.controls) !== JSON.stringify(inspected.controls)) throw new Error("采集期间桌面不再空闲或布局已变化，未保存本机候选");
      const candidate = await this.saveLocalProfile(binding, profile, combined);
      ensureActive();
      return { source: "local" as const, path: binding.local.path, profile: candidate.profile, sha256: candidate.sha256, probes, validation: "read-only" as const };
    });
    this.localCaptureQueue = pending;
    return pending;
  }

  async registerVerification(id: string, verification: LayoutVerification): Promise<string> {
    const publisher = await this.getPublisher();
    const candidate = await publisher.candidate(id);
    if (!candidate) throw Object.assign(new Error("布局候选不存在"), { statusCode: 404 });
    if (!verification || candidate.profileHash !== verification.candidateHash) throw Object.assign(new Error("布局候选已更新或缺少验收记录"), { statusCode: 409 });
    return publisher.registerVerification(verification);
  }

  maintenanceState(): LayoutDiagnostic[] { return structuredClone([...this.maintenance.values()]); }

  readonly publicationHost: DesktopLayoutPublicationHost = { cancelNotifications: pluginId => this.notifications.cancel(pluginId), receiveDiagnostic: async diagnostic => {
    if (this.closed || !(await this.loadConfig()).publisherEnabled) return;
    const checked = validateDiagnostic(diagnostic, diagnostic?.identity?.pluginId);
    await this.loadSnapshot();
    const key = JSON.stringify(checked.identity);
    if (this.maintenance.size < 128 || this.maintenance.has(key)) {
      this.maintenance.set(key, checked);
      await this.saveStatuses();
    }
  }, notification: async requestId => {
    const record = await this.notifications.authorize(requestId);
    const request = { requestId: record.requestId, ownerAid: record.ownerAid, diagnostic: record.diagnostic };
    return { request, guard: async () => {
      if (this.closed || JSON.stringify((await this.notifications.authorize(requestId)).diagnostic) !== JSON.stringify(request.diagnostic)) throw new Error("布局通知授权已失效");
    } };
  }, authorize: async (aid, release) => {
    const publisher = this.publisher;
    const guard = async () => {
      if (!publisher || this.publisher !== publisher || !await publisher.authorize(release, aid)) throw new Error("布局发布授权已失效");
    };
    await guard(); return guard;
  } };

  private async getPublisher(): Promise<DesktopLayoutPublisher> {
    const config = await this.loadConfig();
    if (!this.publisher) this.publisher = new DesktopLayoutPublisher({
      stateDir: this.options.stateDir, publisherAid: config.layoutPublisherAid, enabled: config.publisherEnabled,
      adapters: new Map([...this.bindings].flatMap(([id, binding]) => binding.active && binding.adapter ? [[id, binding.adapter] as const] : [])),
      pluginVersions: new Map([...this.bindings.keys()].map(id => [id, this.options.pluginVersion?.(id) ?? "0.0.0"])),
      port: this.options.port, now: this.options.now, sourceCommit: this.options.sourceCommit,
      verifyEvidence: value => this.options.verifyEvidence ? this.options.verifyEvidence(value) : this.evidence.verify(value),
    });
    return this.publisher;
  }

  bind(pluginId: string, dataDir: string, adapter?: DesktopLayoutAdapter): { context: DesktopLayoutsContext; revoke: () => void } {
    if (this.closed) throw new Error("桌面布局服务已关闭");
    if (!LAYOUT_PLUGIN_IDS.includes(pluginId as typeof LAYOUT_PLUGIN_IDS[number])) throw new Error("桌面布局插件 ID 无效");
    const previous = this.bindings.get(pluginId);
    previous?.generation.abort(new DOMException("桌面布局入口已重新绑定", "AbortError"));
    previous?.synchronizer?.cancelAll();
    previous && (previous.active = false);
    const binding: Binding = {
      pluginId,
      active: true,
      dataDir,
      local: new LocalDesktopLayouts(dataDir),
      generation: new AbortController(),
      adapter,
      context: undefined as unknown as DesktopLayoutsContext,
    };
    const ensureActive = (identity?: LayoutIdentity): void => {
      if (!binding.active || this.bindings.get(pluginId) !== binding) throw new Error("插件已停止，旧桌面布局调用已失效");
      if (identity && identity.pluginId !== pluginId) throw new Error("桌面布局只能请求自身 plugin ID");
    };
    binding.context = {
      enabled: async () => { ensureActive(); const config = await this.loadConfig(); const enabled = Boolean(binding.adapter?.operations.length || config.layoutPublisherAid) || await binding.local.exists(); ensureActive(); return enabled; },
      saveLocal: async (profile, signal) => {
        const identity = parseLayoutIdentity(profile?.identity);
        ensureActive(identity);
        const combined = AbortSignal.any([binding.generation.signal, ...(signal ? [signal] : [])]);
        const candidate = await this.saveLocalProfile(binding, profile, combined);
        return { profile: candidate.profile, sha256: candidate.sha256 };
      },
      resolve: async (identity, signal) => {
        identity = parseLayoutIdentity(identity);
        ensureActive(identity);
        signal?.throwIfAborted();
        const config = await this.loadConfig();
        ensureActive(identity);
        const execution = this.evidence.current(), target = this.verificationTargets.get(pluginId);
        if (config.publisherEnabled && execution?.pluginId === pluginId && execution.peerAid === target?.peerAid) {
          const candidate = await (await this.getPublisher()).candidate(target.candidateId);
          if (!candidate || JSON.stringify(candidate.identity) !== JSON.stringify(identity)) throw new Error("布局候选与实际运行身份不一致");
          return { status: "cached", candidates: [{ profile: JSON.parse(new TextDecoder().decode(candidate.profileBytes)), sha256: candidate.profileHash, source: "cache", entry: {
            identity, path: `/${pluginId}/${identity.desktopVersion}/r${candidate.revision}/layout.json`, revision: candidate.revision,
            sha256: candidate.profileHash, size_bytes: candidate.profileBytes.byteLength, min_plugin_version: this.options.pluginVersion?.(pluginId) ?? "0.0.0", status: "published", compatible_versions: [],
          } }] };
        }
        const local = await binding.local.read(identity, this.options.pluginVersion?.(pluginId));
        ensureActive(identity);
        signal?.throwIfAborted();
        if (local) {
          const candidates = [local, ...builtinLayoutCandidates(identity)];
          await this.loadSnapshot();
          ensureActive(identity);
          this.resolutions.set(pluginId, { identity, updatedAt: this.options.now?.() ?? Date.now(), status: "cached",
            profiles: candidates.map(candidate => ({ source: candidate.source, version: identity.desktopVersion, revision: candidate.profile.revision, sha256: candidate.sha256 })) });
          await this.saveStatuses();
          ensureActive(identity);
          return { status: "cached", candidates };
        }
        if (!config.layoutPublisherAid) return { status: "disabled", candidates: [], errorCode: "LAYOUT_SYNC_DISABLED" };
        const generation = binding.generation;
        const combined = signal ? AbortSignal.any([signal, generation.signal]) : generation.signal;
        if (!binding.synchronizer || binding.publisherAid !== config.layoutPublisherAid) {
          binding.synchronizer?.cancelAll();
          binding.publisherAid = config.layoutPublisherAid;
          binding.synchronizer = new DesktopLayoutSynchronizer({
            dataDir: binding.dataDir,
            publisherAid: config.layoutPublisherAid,
            readPublic: async (_publisherAid, path, maxBytes, readSignal) => {
              if (readSignal?.aborted) throw readSignal.reason ?? new DOMException("桌面布局操作已取消", "AbortError");
              const current = await this.loadConfig();
              if (current.layoutPublisherAid !== config.layoutPublisherAid) throw Object.assign(new Error("桌面布局来源已变更"), { code: "LAYOUT_SOURCE_CHANGED" });
              const port = this.options.port?.();
              if (!port) throw Object.assign(new Error("AUN 布局端口未就绪"), { code: "LAYOUT_PORT_UNAVAILABLE" });
              const bytes = await port.readPublic(config.layoutPublisherAid!, path, maxBytes, readSignal);
              readSignal?.throwIfAborted();
              return bytes;
            },
            now: this.options.now,
          });
        }
        const result = await binding.synchronizer.resolve(identity, combined);
        combined.throwIfAborted();
        ensureActive(identity);
        const policy = result.policies?.find(item => item.pluginId === pluginId && item.platform === identity.platform && item.channel === identity.channel && item.language === identity.language);
        const version = this.options.pluginVersion?.(pluginId);
        const accepted = result.candidates.filter(candidate => !version || semver.gte(version, candidate.profile.min_plugin_version));
        const builtin = builtinLayoutCandidates(identity);
        // 远端精确项优先，为内置定位保留名额，总计最多三次只读尝试。
        const candidates = [...accepted.slice(0, 3 - builtin.length), ...builtin];
        const guidance = classifyLayoutVersion({ current: identity.desktopVersion, latest: policy?.latest_verified_version, minimum: policy?.min_supported_version,
          exactFound: result.candidates.some(candidate => candidate.entry.identity.desktopVersion === identity.desktopVersion), compatible: false,
          indexAvailable: result.indexRevision !== undefined && !["sync-pending", "retry-wait"].includes(result.status), compare: (a, b) => compareDesktopVersion(pluginId, a, b) });
        await this.loadSnapshot();
        this.resolutions.set(pluginId, { identity, updatedAt: this.options.now?.() ?? Date.now(), status: result.status,
          profiles: candidates.map(candidate => ({ source: candidate.source, version: candidate.profile.identity.desktopVersion, revision: candidate.profile.revision, sha256: candidate.sha256 })),
          ...(result.retry ? { retry: result.retry } : {}), ...(result.errorCode ? { errorCode: result.errorCode } : {}) });
        await this.saveStatuses();
        return { ...result, candidates, guidance: guidance === "compatible" ? undefined : guidance,
          latestVerifiedVersion: policy?.latest_verified_version,
          newVersion: policy ? compareDesktopVersion(pluginId, identity.desktopVersion, policy.latest_verified_version) === 1 : false,
          ...(accepted.length < result.candidates.length && !accepted.length ? { errorCode: "LAYOUT_PLUGIN_UPGRADE_REQUIRED" } : {}) };
      },
      applied: async (identity, hash, operation) => {
        ensureActive(parseLayoutIdentity(identity));
        const target = this.verificationTargets.get(pluginId), execution = this.evidence.current();
        if (target && execution?.peerAid === target.peerAid) {
          const candidate = await (await this.getPublisher()).candidate(target.candidateId);
          if (!candidate || candidate.profileHash !== hash || sha256(candidate.profileBytes) !== hash) throw new Error("实际使用的布局与验收候选不一致");
          this.evidence.applied(hash, identity, candidate.sourceCommit, operation);
        } else if (this.resolutions.get(pluginId)?.profiles.some(profile => profile.source === "local" && profile.sha256 === hash)) {
          // 本地布局不登记到远端缓存；实际操作结果由调用方原有会话链记录。
          return;
        } else if (builtinLayoutCandidates(identity).some(candidate => candidate.sha256 === hash)) {
          const previous = this.statuses.get(pluginId)?.diagnostic;
          if (previous?.kind !== "compatible-new-version" || JSON.stringify(previous.identity) !== JSON.stringify(identity) || !previous.profileHashes.includes(hash)) {
            await binding.context.report({ identity, kind: "version-unknown", profileHashes: [hash], missingControls: [], errorCode: "LAYOUT_BUILTIN_COMPATIBLE" });
          }
        } else if (binding.synchronizer) await binding.synchronizer.markSuccessful(identity, hash);
      },
      report: async (diagnostic, signal) => {
        ensureActive();
        if (signal?.aborted) throw signal.reason ?? new DOMException("桌面布局诊断已取消", "AbortError");
        const checked = validateDiagnostic(diagnostic, pluginId);
        await this.loadSnapshot();
        ensureActive(checked.identity);
        signal?.throwIfAborted();
        const now = this.options.now?.() ?? Date.now();
        const previous = this.statuses.get(pluginId);
        this.statuses.set(pluginId, { pluginId, updatedAt: now, diagnostic: checked, reportCount: (previous?.reportCount ?? 0) + 1 });
        await this.saveStatuses();
        ensureActive(diagnostic.identity);
        await this.notifications.report(checked);
      },
    };
    this.bindings.set(pluginId, binding);
    this.invalidatePublisher();
    return { context: binding.context, revoke: () => this.revoke(pluginId, binding) };
  }

  close(): void {
    this.closed = true;
    this.notifications.close();
    this.invalidatePublisher();
    this.invalidateBindings();
  }

  /** AUN 停止或重载时中止旧 I/O，桌面插件保留可重新解析的窄入口。 */
  invalidatePort(): void {
    this.invalidateSynchronizers();
  }

  /** 五分钟调度先扫描元数据，启用发布且配置来源后才在插件空闲锁内采集。 */
  tick(): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.ticking ??= this.scanVersions().finally(() => { this.ticking = undefined; });
    return this.ticking;
  }

  versionSnapshot(): Array<{ pluginId: string; versions: DesktopLayoutVersions }> {
    return [...this.versions].map(([pluginId, versions]) => ({ pluginId, versions: structuredClone(versions) }));
  }

  private async scanVersions(): Promise<void> {
    await this.loadSnapshot();
    await this.notifications.tick();
    for (const [pluginId, state] of this.resolutions) {
      const binding = this.bindings.get(pluginId);
      if (binding?.active && state.retry && state.retry.nextAttemptAt <= (this.options.now?.() ?? Date.now()) && state.retry.deadlineAt > (this.options.now?.() ?? Date.now())) {
        await binding.context.resolve(state.identity);
      }
    }
    const config = await this.loadConfig();
    if (this.closed || !config.publisherEnabled) return;
    for (const binding of this.bindings.values()) {
      if (!binding.active || !binding.adapter) continue;
      const generation = binding.generation;
      const versions = await binding.adapter.versions(generation.signal);
      if (!binding.active || generation.signal.aborted || this.closed) continue;
      for (const identity of [versions.installed, versions.running]) {
        if (identity && parseLayoutIdentity(identity).pluginId !== binding.pluginId) throw new Error("桌面布局版本元数据来源插件不匹配");
      }
      this.versions.set(binding.pluginId, structuredClone(versions));
    }
    await this.saveStatuses();
    if (config.layoutPublisherAid) await (await this.getPublisher()).scan();
  }

  private revoke(pluginId: string, binding: Binding): void {
    if (this.bindings.get(pluginId) !== binding) return;
    binding.active = false;
    binding.generation.abort(new DOMException("旧桌面布局调用已失效", "AbortError"));
    binding.synchronizer?.cancelAll();
    this.bindings.delete(pluginId);
    this.invalidatePublisher();
  }

  private invalidateBindings(): void {
    for (const [pluginId, binding] of this.bindings) this.revoke(pluginId, binding);
  }

  private invalidateSynchronizers(): void {
    this.notifications.invalidate();
    this.invalidatePublisher();
    for (const binding of this.bindings.values()) {
      binding.generation.abort(new DOMException("桌面布局配置已变更", "AbortError"));
      binding.generation = new AbortController();
      binding.synchronizer?.cancelAll();
      binding.synchronizer = undefined;
      binding.publisherAid = undefined;
    }
  }

  private invalidatePublisher(): void { this.publisher?.close(); this.publisher = undefined; this.verificationTargets.clear(); }

  private async loadConfig(): Promise<DesktopLayoutConfig> {
    this.configPromise ??= (async () => {
      try {
        const value = JSON.parse(await readFile(join(this.options.stateDir, "desktop-layouts", "config.json"), "utf8"));
        return validateConfig(value);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error instanceof Error && error.message.includes("桌面布局") ? error : new Error("桌面布局配置无法读取");
        return { ...EMPTY_CONFIG };
      }
    })();
    return this.configPromise;
  }

  private async saveConfigFile(config: DesktopLayoutConfig): Promise<void> {
    const dir = join(this.options.stateDir, "desktop-layouts");
    await mkdir(dir, { recursive: true });
    const target = join(dir, "config.json");
    const temporary = `${target}.${randomUUID()}.tmp`;
    try { await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 }); await rename(temporary, target); }
    finally { await rm(temporary, { force: true }); }
    this.configPromise = Promise.resolve(structuredClone(config));
  }

  private async saveStatuses(): Promise<void> {
    this.statusPromise = (this.statusPromise ?? Promise.resolve()).catch(() => {}).then(async () => {
      await this.loadSnapshot();
      const dir = join(this.options.stateDir, "desktop-layouts");
      await mkdir(dir, { recursive: true });
      const target = join(dir, "status.json");
      const temporary = `${target}.${randomUUID()}.tmp`;
      const snapshot = {
        statuses: [...this.statuses.values()],
        versions: [...this.versions].map(([pluginId, versions]) => ({ pluginId, versions })),
        maintenance: this.maintenanceState(),
        resolutions: [...this.resolutions.values()],
      };
      try { await writeFile(temporary, `${JSON.stringify(snapshot)}\n`, { mode: 0o600 }); await rename(temporary, target); }
      finally { await rm(temporary, { force: true }); }
    });
    await this.statusPromise;
  }

  private async loadSnapshot(): Promise<void> {
    this.snapshotLoad ??= (async () => {
      const path = join(this.options.stateDir, "desktop-layouts", "status.json");
      let value: unknown;
      try {
        const bytes = await readFile(path);
        if (bytes.byteLength > 512 * 1024) throw new Error("桌面布局状态文件过大");
        value = JSON.parse(bytes.toString("utf8"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error instanceof Error && error.message.startsWith("桌面布局") ? error : new Error("桌面布局状态文件无法读取");
      }
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("桌面布局状态文件无效");
      const record = value as Record<string, unknown>;
      if (Object.keys(record).some(key => !["statuses", "versions", "maintenance", "resolutions"].includes(key)) || !Array.isArray(record.statuses) || record.statuses.length > LAYOUT_PLUGIN_IDS.length || !Array.isArray(record.versions) || record.versions.length > LAYOUT_PLUGIN_IDS.length
        || record.maintenance !== undefined && (!Array.isArray(record.maintenance) || record.maintenance.length > 128)
        || record.resolutions !== undefined && (!Array.isArray(record.resolutions) || record.resolutions.length > LAYOUT_PLUGIN_IDS.length)) throw new Error("桌面布局状态文件无效");
      const loadedStatuses = new Map<string, DesktopLayoutStatus>();
      for (const entry of record.statuses) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("桌面布局诊断状态无效");
        const item = entry as Record<string, unknown>;
        if (Object.keys(item).some(key => !["pluginId", "updatedAt", "diagnostic", "reportCount"].includes(key))
          || typeof item.pluginId !== "string" || !LAYOUT_PLUGIN_IDS.includes(item.pluginId as typeof LAYOUT_PLUGIN_IDS[number])
          || loadedStatuses.has(item.pluginId) || typeof item.updatedAt !== "number" || !Number.isFinite(item.updatedAt) || item.updatedAt < 0
          || !Number.isSafeInteger(item.reportCount) || (item.reportCount as number) < 1) throw new Error("桌面布局诊断状态无效");
        const diagnostic = validateDiagnostic(item.diagnostic as LayoutDiagnostic, item.pluginId);
        loadedStatuses.set(item.pluginId, { pluginId: item.pluginId, updatedAt: item.updatedAt, diagnostic, reportCount: item.reportCount as number });
      }
      const loadedVersions = new Map<string, DesktopLayoutVersions>();
      for (const entry of record.versions) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("桌面布局版本快照无效");
        const item = entry as Record<string, unknown>;
        if (Object.keys(item).some(key => key !== "pluginId" && key !== "versions") || typeof item.pluginId !== "string"
          || !LAYOUT_PLUGIN_IDS.includes(item.pluginId as typeof LAYOUT_PLUGIN_IDS[number]) || loadedVersions.has(item.pluginId)
          || !item.versions || typeof item.versions !== "object" || Array.isArray(item.versions)) throw new Error("桌面布局版本快照无效");
        const versions = item.versions as Record<string, unknown>;
        if (Object.keys(versions).some(key => key !== "installed" && key !== "running")) throw new Error("桌面布局版本快照无效");
        for (const identity of [versions.installed, versions.running]) if (identity !== undefined && parseLayoutIdentity(identity).pluginId !== item.pluginId) throw new Error("桌面布局版本快照身份不匹配");
        loadedVersions.set(item.pluginId, structuredClone(versions) as DesktopLayoutVersions);
      }
      for (const [pluginId, status] of loadedStatuses) this.statuses.set(pluginId, status);
      for (const [pluginId, versions] of loadedVersions) this.versions.set(pluginId, versions);
      for (const value of (record.maintenance ?? []) as unknown[]) {
        const diagnostic = parseLayoutDiagnostic(value);
        this.maintenance.set(JSON.stringify(diagnostic.identity), diagnostic);
      }
      for (const value of (record.resolutions ?? []) as LayoutResolutionState[]) {
        const identity = parseLayoutIdentity(value?.identity);
        if (Object.keys(value).some(key => !["identity", "updatedAt", "status", "profiles", "retry", "errorCode"].includes(key))
          || !Number.isSafeInteger(value.updatedAt) || value.updatedAt < 0 || !["synced", "cached", "sync-pending", "retry-wait", "not-found", "disabled"].includes(value.status)
          || !Array.isArray(value.profiles) || value.profiles.length > 3 || value.profiles.some(profile => !profile || Object.keys(profile).some(key => !["source", "version", "revision", "sha256"].includes(key))
            || !["builtin", "network", "cache", "local"].includes(profile.source) || !/^[a-f0-9]{64}$/.test(profile.sha256) || !Number.isSafeInteger(profile.revision) || profile.revision < 1
            || typeof profile.version !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/.test(profile.version))
          || value.errorCode !== undefined && !/^[A-Z0-9_]{1,64}$/.test(value.errorCode)) throw new Error("桌面布局同步快照无效");
        if (value.retry) parseLayoutRetry(value.retry);
        this.resolutions.set(identity.pluginId, structuredClone(value));
      }
    })();
    await this.snapshotLoad;
  }
}

export function isDesktopLayoutsCapability(capabilities: readonly string[]): boolean {
  return capabilities.includes(DESKTOP_LAYOUTS_CAPABILITY);
}
