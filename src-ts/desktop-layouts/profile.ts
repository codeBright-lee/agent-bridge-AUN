import Ajv2020 from "ajv/dist/2020";
import semver from "semver";
import { createHash } from "node:crypto";
import { AID_PATTERN } from "../aid-pattern";
import { LAYOUT_ATTRIBUTE_NAMES, LAYOUT_CLASS_TOKENS } from "./controls";
export { LAYOUT_ATTRIBUTE_NAMES, LAYOUT_CLASS_TOKENS } from "./controls";

export interface LayoutIdentity {
  pluginId: string;
  desktopVersion: string;
  platform: "win32" | "linux" | "darwin";
  channel: string;
  language: string;
}

export interface LayoutControl {
  tag?: string;
  attributes: Record<string, string>;
  classTokens?: string[];
  ancestor?: { tag?: string; attributes: Record<string, string>; classTokens?: string[] };
}

export interface LayoutProfile {
  schema: "agent-bridge.desktop-layout.v1";
  publisher_aid: string;
  identity: LayoutIdentity;
  revision: number;
  min_plugin_version: string;
  controls: Record<string, LayoutControl>;
}

export type LayoutOperation = "chat" | "new-session" | "resume-session" | "attachment" | "interaction" | "history";

export interface LayoutProbe {
  ok: boolean;
  reason: string;
  controls: Record<string, { matches: number; visible: boolean; blocked: boolean }>;
}

export interface LayoutRetry {
  firstFailureAt: number;
  deadlineAt: number;
  nextAttemptAt: number;
  attempts: number;
  lastCode: string;
}

export interface LayoutIndexEntry {
  identity: LayoutIdentity;
  path: string;
  revision: number;
  sha256: string;
  size_bytes: number;
  min_plugin_version: string;
  status: "published" | "revoked";
  compatible_versions: string[];
}

export interface LayoutIndex {
  schema: "agent-bridge.desktop-layout-index.v1";
  publisher_aid: string;
  revision: number;
  entries: LayoutIndexEntry[];
  policies: Array<{
    pluginId: string;
    platform: LayoutIdentity["platform"];
    channel: string;
    language: string;
    latest_verified_version: string;
    recommended_version: string;
    min_supported_version?: string;
  }>;
}

export interface LayoutDiagnostic {
  identity: LayoutIdentity;
  kind: "compatible-new-version" | "adaptation-needed" | "known-version-regression" | "version-unknown";
  latestVerifiedVersion?: string;
  profileHashes: string[];
  missingControls: string[];
  errorCode: string;
}

export interface LayoutRelease {
  entry: LayoutIndexEntry;
  profileBytes: Uint8Array;
  index: LayoutIndex;
  expectedIndexRevision: number;
  verificationRecordId: string;
}

export interface LayoutVerification {
  candidateHash: string;
  identity: LayoutIdentity;
  operations: LayoutOperation[];
  sourceCommit: string;
  peerAid: string;
  peerRequestId: string;
  resultReceivedAt: number;
}

export const LAYOUT_SCHEMA = "agent-bridge.desktop-layout.v1" as const;
export const LAYOUT_INDEX_SCHEMA = "agent-bridge.desktop-layout-index.v1" as const;
export const MAX_LAYOUT_PROFILE_BYTES = 64 * 1024;
export const MAX_LAYOUT_INDEX_BYTES = 128 * 1024;
export const MAX_LAYOUT_CONTROLS = 32;
export const MAX_LAYOUT_ATTRIBUTES = 8;
export const MAX_LAYOUT_ATTRIBUTE_VALUE = 256;
export const LAYOUT_PLUGIN_IDS = ["qwenwork", "workbuddy", "doubao", "dsh", "dsh-chrome", "zcode", "chatgpt", "feishu-desktop"] as const;
export type LayoutPluginId = typeof LAYOUT_PLUGIN_IDS[number];

const attributeNames = [...LAYOUT_ATTRIBUTE_NAMES];
const genericControlNames = ["input", "send", "stop", "composer", "message", "session", "new-session", "resume-session", "attachment", "interaction", "history"];
const pluginControlNames: Record<LayoutPluginId, readonly string[]> = {
  qwenwork: [...genericControlNames, "qwen-home"],
  workbuddy: [...genericControlNames, "workbuddy-session"],
  doubao: [...genericControlNames, "doubao-runtime"],
  dsh: [...genericControlNames, "dsh-session"],
  "dsh-chrome": [...genericControlNames, "dsh-session"],
  "feishu-desktop": genericControlNames,
  zcode: [...genericControlNames, "zcode-workspace"],
  chatgpt: [...genericControlNames, "chatgpt-sidebar"],
};

const identitySchema = {
  type: "object",
  additionalProperties: false,
  required: ["pluginId", "desktopVersion", "platform", "channel", "language"],
  properties: {
    pluginId: { type: "string", enum: [...LAYOUT_PLUGIN_IDS] },
    desktopVersion: { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9._+-]*$" },
    platform: { enum: ["win32", "linux", "darwin"] },
    channel: { type: "string", minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9._-]+$" },
    language: { type: "string", minLength: 1, maxLength: 32, pattern: "^[A-Za-z0-9-]+$" },
  },
} as const;

const attributesSchema = {
  type: "object",
  minProperties: 1,
  maxProperties: MAX_LAYOUT_ATTRIBUTES,
  additionalProperties: false,
  properties: Object.fromEntries(attributeNames.map(name => [name, { type: "string", maxLength: MAX_LAYOUT_ATTRIBUTE_VALUE }])) as Record<string, unknown>,
} as const;

const classTokensSchema = { type: "array", maxItems: 8, uniqueItems: true, items: { type: "string", pattern: "^[A-Za-z][A-Za-z0-9_-]{0,63}$" } } as const;
const controlSchema = {
  type: "object",
  additionalProperties: false,
  required: ["attributes"],
  properties: {
    tag: { type: "string", pattern: "^[A-Za-z][A-Za-z0-9-]{0,31}$" },
    attributes: attributesSchema,
    classTokens: classTokensSchema,
    ancestor: {
      type: "object",
      additionalProperties: false,
      required: ["attributes"],
      properties: { tag: { type: "string", pattern: "^[A-Za-z][A-Za-z0-9-]{0,31}$" }, attributes: attributesSchema, classTokens: classTokensSchema },
    },
  },
} as const;

const profileSchema = {
  type: "object",
  additionalProperties: false,
  required: ["schema", "publisher_aid", "identity", "revision", "min_plugin_version", "controls"],
  properties: {
    schema: { const: LAYOUT_SCHEMA },
    publisher_aid: { type: "string", pattern: AID_PATTERN.source },
    identity: identitySchema,
    revision: { type: "integer", minimum: 1, maximum: 0x7fffffff },
    min_plugin_version: { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9._+-]*$" },
    controls: { type: "object", minProperties: 1, maxProperties: MAX_LAYOUT_CONTROLS, patternProperties: { "^[a-z][a-z0-9-]{0,63}$": controlSchema }, additionalProperties: false },
  },
} as const;

const indexEntrySchema = {
  type: "object",
  additionalProperties: false,
  required: ["identity", "path", "revision", "sha256", "size_bytes", "min_plugin_version", "status", "compatible_versions"],
  properties: {
    identity: identitySchema,
    path: { type: "string", minLength: 1, maxLength: 512, pattern: "^/[a-z0-9][a-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._+-]*/r[1-9][0-9]*/layout\\.json$" },
    revision: { type: "integer", minimum: 1, maximum: 0x7fffffff },
    sha256: { type: "string", pattern: "^[a-f0-9]{64}$" },
    size_bytes: { type: "integer", minimum: 1, maximum: MAX_LAYOUT_PROFILE_BYTES },
    min_plugin_version: { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9._+-]*$" },
    status: { enum: ["published", "revoked"] },
    compatible_versions: { type: "array", maxItems: 128, uniqueItems: true, items: { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9._+-]*$" } },
  },
} as const;
const policySchema = {
  type: "object",
  additionalProperties: false,
  required: ["pluginId", "platform", "channel", "language", "latest_verified_version", "recommended_version"],
  properties: {
    pluginId: { type: "string", enum: [...LAYOUT_PLUGIN_IDS] }, platform: { enum: ["win32", "linux", "darwin"] },
    channel: { type: "string", minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9._-]+$" }, language: { type: "string", minLength: 1, maxLength: 32, pattern: "^[A-Za-z0-9-]+$" },
    latest_verified_version: { type: "string", minLength: 1, maxLength: 128 }, recommended_version: { type: "string", minLength: 1, maxLength: 128 }, min_supported_version: { type: "string", minLength: 1, maxLength: 128 },
  },
} as const;
const indexSchema = { type: "object", additionalProperties: false, required: ["schema", "publisher_aid", "revision", "entries", "policies"], properties: {
  schema: { const: LAYOUT_INDEX_SCHEMA }, publisher_aid: { type: "string", pattern: AID_PATTERN.source }, revision: { type: "integer", minimum: 1, maximum: 0x7fffffff },
  entries: { type: "array", maxItems: 1024, items: indexEntrySchema }, policies: { type: "array", maxItems: 128, items: policySchema },
} } as const;

const ajv = new Ajv2020({ allErrors: true, strict: false, validateFormats: false });
const validateProfile = ajv.compile(profileSchema);
const validateIndex = ajv.compile(indexSchema);
const validateIdentity = ajv.compile(identitySchema);
const decoder = new TextDecoder("utf-8", { fatal: true });

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function parseJson(bytes: Uint8Array, maxBytes: number): unknown {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 1 || bytes.byteLength > maxBytes) throw new Error(`布局文件超过 ${maxBytes} 字节限制`);
  try { return JSON.parse(decoder.decode(bytes)); } catch { throw new Error("布局文件不是有效 UTF-8 JSON"); }
}
function validationError(validate: { errors?: readonly unknown[] | null }, label: string): Error {
  return new Error(`${label}格式无效：${ajv.errorsText(validate.errors as any)}`);
}
function checkProfileSemantics(profile: LayoutProfile, publisherAid: string): LayoutProfile {
  if (!AID_PATTERN.test(publisherAid) || profile.publisher_aid !== publisherAid) throw new Error("布局发布者 AID 不匹配");
  if (!semver.valid(profile.min_plugin_version)) throw new Error("布局要求的插件最低版本无效");
  const controls = pluginControlNames[profile.identity.pluginId as LayoutPluginId];
  if (!controls || Object.keys(profile.controls).some(name => !controls.includes(name))) throw new Error(`插件 ${profile.identity.pluginId} 包含未授权的布局控件名`);
  const checkControl = (control: LayoutControl): void => {
    for (const name of [...Object.keys(control.attributes), ...(control.ancestor ? Object.keys(control.ancestor.attributes) : [])]) if (!LAYOUT_ATTRIBUTE_NAMES.has(name)) throw new Error(`布局控件属性不在白名单中：${name}`);
    for (const token of [...(control.classTokens ?? []), ...(control.ancestor?.classTokens ?? [])]) if (!LAYOUT_CLASS_TOKENS.has(token)) throw new Error(`布局控件类名不在白名单中：${token}`);
    const names = [...Object.keys(control.attributes), ...Object.keys(control.ancestor?.attributes ?? {})];
    const uia = profile.identity.pluginId === "feishu-desktop";
    if (names.some(name => name.startsWith("uia-") !== uia)) throw new Error("布局控件属性与桌面传输方式不符");
    if (uia && (control.tag || control.classTokens?.length || control.ancestor?.tag || control.ancestor?.classTokens?.length)) throw new Error("UIA 布局不能包含 DOM 标签或类名");
  };
  for (const control of Object.values(profile.controls)) checkControl(control);
  return profile;
}

export function parseLayoutProfile(bytes: Uint8Array, publisherAid: string): LayoutProfile {
  const value = parseJson(bytes, MAX_LAYOUT_PROFILE_BYTES);
  if (!validateProfile(value)) throw validationError(validateProfile, "布局 profile");
  return checkProfileSemantics(value as LayoutProfile, publisherAid);
}

/** 宿主接收插件请求时也校验身份，不依赖 TypeScript 类型约束。 */
export function parseLayoutIdentity(value: unknown): LayoutIdentity {
  if (!validateIdentity(value)) throw validationError(validateIdentity, "桌面布局身份");
  return structuredClone(value as LayoutIdentity);
}

export function parseLayoutIndex(bytes: Uint8Array, publisherAid: string): LayoutIndex {
  const value = parseJson(bytes, MAX_LAYOUT_INDEX_BYTES);
  if (!validateIndex(value)) throw validationError(validateIndex, "布局索引");
  const index = value as LayoutIndex;
  if (index.publisher_aid !== publisherAid || !AID_PATTERN.test(publisherAid)) throw new Error("布局索引发布者 AID 不匹配");
  for (const entry of index.entries) {
    if (entry.identity.pluginId !== entry.path.split("/")[1] || !entry.path.includes(`/${entry.identity.desktopVersion}/r${entry.revision}/`)) throw new Error("布局索引条目路径与身份不匹配");
    if (entry.identity.pluginId && !LAYOUT_PLUGIN_IDS.includes(entry.identity.pluginId as LayoutPluginId)) throw new Error("布局索引包含未知插件");
    if (!semver.valid(entry.min_plugin_version)) throw new Error("布局索引条目的最低插件版本无效");
  }
  return index;
}

export function sha256(bytes: Uint8Array): string { return createHash("sha256").update(bytes).digest("hex"); }

function versionParts(pluginId: string, value: string): { core: string; build?: number } | undefined {
  if (pluginId === "qwenwork") {
    const match = /^(\d+\.\d+\.\d+)(?:-(\d+))?$/.exec(value);
    if (!match || match[2] !== undefined && !Number.isSafeInteger(Number(match[2]))) return undefined;
    return { core: match[1], ...(match[2] !== undefined ? { build: Number(match[2]) } : {}) };
  }
  return semver.valid(value) ? { core: value } : undefined;
}

export function compareDesktopVersion(pluginId: string, left: string, right: string): -1 | 0 | 1 | undefined {
  const a = versionParts(pluginId, left), b = versionParts(pluginId, right);
  if (!a || !b) return undefined;
  if (pluginId === "qwenwork" && (a.build !== undefined) !== (b.build !== undefined)) return undefined;
  const compared = semver.compare(a.core, b.core);
  if (compared !== 0) return compared < 0 ? -1 : 1;
  if (a.build === undefined || b.build === undefined) return 0;
  return a.build === b.build ? 0 : a.build < b.build ? -1 : 1;
}

export function classifyLayoutVersion(input: {
  current: string;
  latest?: string;
  minimum?: string;
  exactFound: boolean;
  compatible: boolean;
  indexAvailable: boolean;
  compare(left: string, right: string): -1 | 0 | 1 | undefined;
}): "compatible" | "upgrade-required" | "adaptation-pending" | "unconfirmed" | "sync-pending" {
  if (!input.indexAvailable) return "sync-pending";
  if (input.exactFound && !input.compatible) return "unconfirmed";
  if (input.compatible) return "compatible";
  if (!input.latest) return "unconfirmed";
  if (input.minimum) {
    const belowMinimum = input.compare(input.current, input.minimum);
    if (belowMinimum !== undefined && belowMinimum < 0) return "upgrade-required";
  }
  const latest = input.compare(input.current, input.latest);
  if (latest === undefined) return "unconfirmed";
  return latest <= 0 ? "upgrade-required" : "adaptation-pending";
}

function sameTarget(left: LayoutIdentity, right: LayoutIdentity): boolean {
  return left.pluginId === right.pluginId && left.platform === right.platform && left.channel === right.channel && left.language === right.language;
}

export function selectLayoutCandidates(input: {
  identity: LayoutIdentity;
  index: LayoutIndex;
  previouslySuccessfulHashes?: readonly string[];
  maxCandidates?: number;
}): LayoutIndexEntry[] {
  const policy = input.index.policies.find(item => item.pluginId === input.identity.pluginId && item.platform === input.identity.platform && item.channel === input.identity.channel && item.language === input.identity.language);
  const previous = new Set(input.previouslySuccessfulHashes ?? []);
  const entries = input.index.entries.filter(entry => entry.status === "published" && sameTarget(entry.identity, input.identity));
  const eligible = entries.filter(entry => {
    if (policy?.min_supported_version) {
      const result = compareDesktopVersion(input.identity.pluginId, input.identity.desktopVersion, policy.min_supported_version);
      if (result !== undefined && result < 0) return false;
    }
    return true;
  });
  const rank = (entry: LayoutIndexEntry): number => {
    const exact = entry.identity.desktopVersion === input.identity.desktopVersion;
    if (exact && previous.has(entry.sha256)) return 0;
    if (exact) return 1;
    if (previous.has(entry.sha256)) return 2;
    return entry.compatible_versions.includes(input.identity.desktopVersion) ? 3 : 4;
  };
  const distance = (entry: LayoutIndexEntry): number => {
    const compared = compareDesktopVersion(input.identity.pluginId, input.identity.desktopVersion, entry.identity.desktopVersion);
    if (compared === undefined) return Number.POSITIVE_INFINITY;
    const current = versionParts(input.identity.pluginId, input.identity.desktopVersion)!;
    const candidate = versionParts(input.identity.pluginId, entry.identity.desktopVersion)!;
    const majorMinorPatch = (version: string): number => {
      const parsed = semver.parse(version)!;
      return parsed.major * 1_000_000_000 + parsed.minor * 1_000_000 + parsed.patch * 1_000 + (parsed.prerelease.length ? 0 : 1);
    };
    const coreDistance = Math.abs(majorMinorPatch(current.core) - majorMinorPatch(candidate.core));
    return coreDistance + (current.build !== undefined && candidate.build !== undefined ? Math.abs(current.build - candidate.build) / 1_000_000_000_000 : 0);
  };
  const sorted = eligible.sort((left, right) => {
    const byRank = rank(left) - rank(right);
    if (byRank) return byRank;
    const byDistance = distance(left) - distance(right);
    if (byDistance) return byDistance;
    return right.revision - left.revision || left.sha256.localeCompare(right.sha256);
  });
  const limit = input.maxCandidates ?? 3;
  return sorted.filter((entry, index, all) => all.findIndex(item => item.sha256 === entry.sha256) === index).slice(0, Math.max(0, Math.min(3, limit)));
}

export function nextLayoutRetry(state: LayoutRetry, now: number, random: number, retryAfterMs?: number): number | undefined {
  if (!Number.isFinite(now) || now >= state.deadlineAt || state.deadlineAt <= state.firstFailureAt) return undefined;
  const boundedRandom = Math.min(1, Math.max(0, Number.isFinite(random) ? random : 0.5));
  const exponential = Math.min(15 * 60_000, 2_000 * (2 ** Math.max(0, state.attempts - 1)));
  const jittered = exponential * (0.5 + boundedRandom);
  const requested = retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs >= 0 ? retryAfterMs : 0;
  const next = Math.ceil(Math.max(jittered, requested, 0) + now);
  return next < state.deadlineAt ? next : undefined;
}

