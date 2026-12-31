import { AunTaskInteractions, normalizeAunInteractionResponse } from "./task-interactions";
import type { AgentInteractionResponse } from "../../agent-interaction";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createHash, X509Certificate, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { hostname } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import Ajv2020 from "ajv/dist/2020";
import { parseDocument } from "yaml";
import type { AgentRequest, AgentResponse, AgentToolCall } from "../../agent";
import { abortable, AgentOperationError, errorDetails } from "../../agent";
import type { ChannelIngress, ChannelMessage } from "../../channel";
import type { AunCollaborationPort, AunFsReader, ChannelIdentity, Plugin, PluginContext, PluginHealth, PluginHttpHandler, PluginAbilityDefinition } from "../../plugin";
import type { PluginManifest } from "../../plugin-manifest";
import { assertIndependentAunPath, assertIndependentAunStore, isForeignIdentityPath, migrateAunHome } from "./identity-paths";
import { DuplicateTracker, isAunReply, normalizeAunMessage, type NormalizedAunMessage } from "./messages";
import { aunReplyMarkdownUnits, formatAunGroupReply, formatAunReplyMarkdown, readyAunReplyLength } from "./reply-markdown";
import { AunDownloadUrlError, downloadAunAttachments, parseAunAttachment, prepareAunModelInput, uploadAunAttachments, type AunStorage } from "./attachments";
import { abilityDefinitionId, publishAbilityCatalog, type AbilityPublicationLedger } from "./ability-publication";
import { abilityFailureResult, isAbilityMessage, parseAbilityEnvelope } from "./ability-operations";
import { AbilityOperationStore, abilityOperationKey, type AbilityOperationEntry, type AbilityGrant } from "./ability-operation-store";
import { OwnerProof } from "./ability-owner";
import { abilityControlText, isAbilitySelectionText, parseAbilityControl, parseAbilityControlMessage } from "./ability-control";
import { AunFsError, executeAunFs, parseAunFsPath, readAunFsBytes, type AunFsAccess, type AunFsBackend, type AunFsClient, type AunFsRequest, type AunFsResult } from "./fs";
import { AunDesktopLayouts, type AunDesktopLayoutsPort } from "./desktop-layouts";
import { AUN_FS_READ_COMMANDS, AUN_FS_USAGE, parseAunFsCommand } from "./fs-commands";
import { createFsTransferHandler, FS_TRANSFER_PATH, MAX_FS_TRANSFER_BYTES } from "./fs-transfer";
import { aunLogId, AunPeerMessagingStore, type AunPeerMessagingPort } from "./peer-messaging";
import { AunCollaborationService, maskInvalidatedCollaborationResponse } from "./collaboration-service";
import type { CollaborationSessionSnapshot } from "./collaboration-context";
import { addOwnerBridgeRemark, addOwnerContact, BridgeDirectoryError, OWNER_CONTACTS_PATH, readOwnerDirectory, readOwnerDirectorySnapshot, removeOwnerBridges, type OwnerDirectorySyncResult } from "./owner-directory";
import { AUN_DIRECTORY_USAGE, DirectoryQueryError, parseDirectoryCommand, queryOwnerDirectory, readDirectoryLocalState, refreshDirectorySnapshot } from "./directory";
import { AUN_BRIDGE_USAGE, bridgeResolutionData, parseBridgeCommand, resolveBridgeDirectory, usableBridgeContact, verifyBridgeCandidate, verifyBridgeHost } from "./bridge-discovery";
import { bridgeAgentMdProfile, retiredBridgeAgentMdProfile } from "./bridge-agentmd";
import { bridgeHelpReply } from "./bridge-help";
import { readAunOwnership, type AunOwnershipClient, type AunOwnershipStore, type AunOwnershipTask } from "./ownership";
import { loadAunSdkPackage } from "./sdk-loader";
import { OwnedProfileSync, type OwnedAgentMdChange } from "./owned-profiles";
import { AunMenu } from "./menu";
import { isToolCall, toolCallPayload } from "./tool-call";
import { AgentMdMenu, type AgentMdMenuPort } from "./agentmd-menu";
import { parseAgentMdCommand } from "./agentmd-command";
import { readRemoteAgentMd, type RemoteAgentMdStore } from "./agentmd-remote";
import { parseNaturalProfileCommand } from "./agentmd-natural";
import { abilityApprovalMenu, AbilityApprovalMenuError } from "./ability-approval-menu";
import { AunThreadStore } from "./thread-store";
import { AunThreadService } from "./thread-service";
import { threadMenu } from "./thread-menu";
import { AUN_THREAD_USAGE, parseThreadCommand, threadTextArgv, threadTextPrefix } from "./thread-commands";
import { AunThreadError, isTopicAid, isTopicId, mainTopicId, wireThread, type ThreadRecord, type ThreadBinding } from "./thread-types";
import { AID_PATTERN } from "../../aid-pattern";
import { isDesktopAgent } from "../../desktop-agents";
import QRCode from "qrcode";
import { BridgeBindingStore, BRIDGE_SKILL_SETUP_GUIDANCE, bridgeSkillRemovalGuidance, type BridgeBindingIdentity, type BridgeBindingRecord } from "./bridge-binding";
import { collaborationDeadlineSignal, parseCollaborationChain, type CollaborationChain } from "./collaboration-context";
import { AunNativeTopics, NativeTaskNotStartedError, hasUnstartedDoubaoReceipt, type NativeChangesResult, type NativeReadResult, type NativeTopicsContext, type NativeTaskResult } from "./native-topics";
import { CcTunnelMirrorStore, ccMirrorKey, type CcMirrorEntry } from "./cc-tunnel-mirror";
import { AUN_MESSAGE_USAGE, executeMessageCommand, parseMessageCommand } from "./message-cli";
import { AUN_REMOTE_ABILITY_USAGE, AunRemoteAbilityService, parseRemoteAbilityCommand } from "./remote-ability-cli";
import { AunFriends, FriendError, type FriendBinding, type ContactAction, type ContactOwnerAuthorization, type AutoRejectContext } from "./friends";
import { ContactOwnerPolicies, ContactOwnerPolicyError, type ContactPolicyIntent, type ContactTargetSnapshot, type ContactRestriction } from "./contact-owner-policies";
import { BindingPeerWriteConflict, FriendManagementGrants, type FriendManagementSnapshot } from "./friend-management-grants";
import { AunGroupInvites } from "./group-invites";
import { AunGroupCursors } from "./group-cursors";
import { parseAunGroupMessage, aunGroupConversationKey, aunGroupLogFields, aunGroupMentionDecision } from "./group-messages";

export interface AunSdk {
  normalizeGroupAid?: (raw: unknown) => string;
  validateAgentMdDocument?: (content: string, options?: { expectedAid?: string; validateOwnership?: boolean }) => { payload: string; frontmatter: Record<string, unknown> };
  AIDStore: new (options: Record<string, unknown>) => {
    register(aid: string, options: { type: "agent"; owner: string }): Promise<{ ok: boolean; data?: Record<string, unknown>; error?: { code?: string; message?: string } }>;
    load(aid: string): { ok: boolean; data?: { aid: unknown }; error?: { message?: string } };
    list(): { ok: boolean; data?: { identities?: Array<{ aid: string }> }; error?: { message?: string } };
    resolve?: AunOwnershipStore["resolve"];
    downloadAgentMd?: RemoteAgentMdStore["downloadAgentMd"];
    uploadAgentMd?(aid: string, content: string, options?: { sourceGuard?: () => void }): Promise<{ ok: boolean; error?: { code?: string; message?: string } }>;
    close(): void | Promise<void>;
  };
  AUNClient: new (aid: unknown, options?: { daemon_mode: "self" }) => AunOwnershipClient & {
    readonly state?: string;
    on(event: string, handler: (payload: unknown) => void | Promise<void>): { unsubscribe(): void };
    connect(options?: Record<string, unknown>): Promise<void>;
    close(): void | Promise<void>;
    call(method: string, params: Record<string, unknown>): Promise<unknown>;
    notify?(method: string, params: Record<string, unknown>, options: Record<string, unknown>): Promise<void>;
    storage?: AunStorage & AunFsClient["storage"];
    group?: AunFsClient["group"] & { acceptInvite?(params: Record<string, unknown>): Promise<unknown> };
  };
  E2EEError?: new (...args: never[]) => Error;
  E2EEDecryptFailedError?: new (...args: never[]) => Error;
  E2EEDegradedError?: new (...args: never[]) => Error;
}
type AunConnection = {
  client: InstanceType<AunSdk["AUNClient"]>;
  subscription?: { unsubscribe(): void };
  ownedSubscription?: { unsubscribe(): void };
  stateSubscription?: { unsubscribe(): void };
  groupSubscriptions?: Array<{ unsubscribe(): void }>;
  groupInvites?: AunGroupInvites;
  groupCursors?: AunGroupCursors;
  groupReady?: boolean;
  recoveryTimer?: ReturnType<typeof setTimeout>;
  recoveryDelay?: number;
  recoveryRequired?: boolean;
  reconnecting?: Promise<void>;
};
export interface AunManagement {
  list(): Promise<{ aids: string[]; bindings: Record<string, string> }>;
  create(input: { aid: string; ownerAid?: string }): Promise<{ aid: string; status: string; connection: "ready" | "degraded"; directorySync?: OwnerDirectorySyncResult; operation_id?: string }>;
  bind(input: { aid: string; agentId: string; replace: boolean }): Promise<{ aid: string; agent: string; replacedAids: string[] }>;
}
const manifest: PluginManifest = {
  id: "aun", version: "1.0.119", type: "channel", displayName: "AUN 通道",
  entry: "dist/src-ts/plugins/aun/index.js", apiVersion: "1", process: "in-process",
  capabilities: ["channel", "channel.identity.create", "channel.receive", "channel.send", "health", "cli"],
  configSchema: "config.schema.json",
  managementPage: "/abweb/channels/aun",
};
function aunBaseagentId(pluginId: string | undefined): string | undefined {
  // ACP-APP 使用 EvolCore 的 baseagent 名称，不识别内部插件名。
  return pluginId === "codex-tunnel" ? "codex" : pluginId;
}
const newSessionCommand = /^\/new(?:[ \t]+[^\r\n]+)?$/;
const successfulSendStatuses = new Set(["accepted", "sent", "delivered", "duplicate"]);
const operationIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const receiveConnectionOptions = { auto_reconnect: true, udp_standby: false };

type CreationOwnerApproval = {
  submit(): Promise<AunOwnershipTask | undefined>;
  approve(): Promise<void>;
  close(): void;
};

function ownerTaskOperation(task: AunOwnershipTask | undefined, label: string): string {
  if (!task || !["pending", "completed"].includes(task.status) || typeof task.operation_id !== "string" || !operationIdPattern.test(task.operation_id)) {
    const detail = task ? `状态：${task.status ?? "未知"}${task.code ? `；错误码：${task.code}` : ""}${task.reason ? `；原因：${task.reason}` : ""}` : "SDK 未返回任务";
    throw new AunFsError("OWNERSHIP_REQUEST_UNCONFIRMED", `${label}发送结果未确认：SDK 未返回有效 operation_id（${detail}）`);
  }
  return task.operation_id;
}

function attachmentDownloadLinks(refs: readonly Record<string, unknown>[]): string[] {
  return refs.flatMap((ref) => typeof ref.url === "string" && ref.url ? [ref.url]
    : typeof ref.owner_aid === "string" && typeof ref.object_key === "string" ? [`https://${ref.owner_aid}/${ref.object_key}`] : []);
}

function withAttachmentDownloadLinks(text: string | undefined, kind: string, refs: readonly Record<string, unknown>[]): string | undefined {
  const links = attachmentDownloadLinks(refs);
  if (!links.length) return text;
  return `${text || "附件已生成。"}\n${kind === "file" ? "文件" : "附件"}下载链接：\n${links.join("\n")}`;
}

function withFailureDownloadLinks(text: string | undefined, refs: readonly Record<string, unknown>[]): string | undefined {
  const links = attachmentDownloadLinks(refs);
  if (!links.length || text?.includes("下载链接")) return text;
  return `${text || "附件已生成。"}\n附件下载链接（消息未确认时）：\n${links.join("\n")}`;
}
async function loadSdk(): Promise<AunSdk> {
  const resolver = createRequire(__filename);
  for (const modules of resolver.resolve.paths("@agentunion/fastaun") ?? []) {
    const packageRoot = join(modules, "@agentunion", "fastaun");
    if (existsSync(join(packageRoot, "package.json"))) return loadAunSdkPackage(packageRoot);
  }
  throw new Error("未找到 @agentunion/fastaun，请确认 AUN 插件依赖已安装");
}
const aidPattern = AID_PATTERN;
const aunRootFingerprint = "DD:09:E9:FD:31:6C:42:DC:7D:F3:5C:98:9C:2C:76:3A:A1:88:D8:4C:9C:C9:FC:D4:2E:A3:10:A2:62:1E:C5:45";
const cliCommands = [
  { name: "pair", summary: "授权邀请、解绑或查询上级管家绑定", usage: "aba aun pair create --self <BridgeAID> --caller <上级管家AID> [--json] | list [--self <BridgeAID>] | approve <邀请ID> | reject <邀请ID> | unbind <绑定ID或邀请ID> | revoke <绑定ID> | skill <绑定ID> [--json]" },
  { name: "thread", summary: "管理 AUN 话题、历史与摘要", usage: AUN_THREAD_USAGE },
  { name: "agentmd", summary: "验签读取任意远端名片，或发布本机已连接身份的名片", usage: "aba aun agentmd get <任意远端AID> | set <本机已连接AID> <name|description|version|tags|exttype|body> <值> | put <本机已连接AID> <完整Markdown> [--json]" },
  { name: "status", summary: "查看 AUN 通道状态", usage: "aba aun status" },
  { name: "ownership", summary: "核验本机 Bridge 身份的实时 Owner 审批状态", usage: "aba aun ownership <aid> [--json]" },
  { name: "list", summary: "查看已连接 AID 和 Agent 关联", usage: "aba aun list" },
  { name: "agents", summary: "列出当前已就绪的 Agent 插件", usage: "aba aun agents" },
  { name: "default-owner", summary: "查询或设置默认 Owner AID", usage: "aba aun default-owner [set <owner-aid>]", examples: ["aba aun default-owner", "aba aun default-owner set owner.agentid.cn"] },
  { name: "create", summary: "创建并连接 AID，可选关联 Agent", usage: "aba aun create <aid> [--owner <owner-aid>] [--agent <plugin-id>]", examples: ["aba aun create new.agentid.cn --owner owner.agentid.cn --agent qwenwork"] },
  { name: "bind", summary: "将 AID 关联到 Agent；自动发现可显式离线关联", usage: "aba aun bind <aid> <plugin-id> [--offline]", examples: ["aba aun bind new.agentid.cn qwenwork", "aba aun bind new.agentid.cn qwenwork --offline"] },
  { name: "unbind", summary: "解除指定 AID 与 Agent 的关联", usage: "aba aun unbind <aid>", examples: ["aba aun unbind old.agentid.cn"] },
  { name: "disable", summary: "禁用 AID：解除关联并停止连接，保留本地密钥", usage: "aba aun disable <aid> [--json]", examples: ["aba aun disable legacy_aid.agentid.cn"] },
  { name: "enable", summary: "解除对 AID 的禁用，允许重新连接", usage: "aba aun enable <aid> [--json]", examples: ["aba aun enable old.agentid.cn"] },
  { name: "directory", summary: "只读查询当前身份的 Owner 名录", usage: AUN_DIRECTORY_USAGE },
  { name: "bridge", summary: "维护联系人备注、定位桌面 Bridge 或清理 Owner 名录中的离线桥接", usage: AUN_BRIDGE_USAGE },
  { name: "message", summary: "通过本工程 AUN 身份发送或查询已落账消息", usage: AUN_MESSAGE_USAGE },
  { name: "ability", summary: "发现、核验和调用远端 AUN Ability", usage: AUN_REMOTE_ABILITY_USAGE },
  { name: "repair-owner", summary: "显式修复旧 AID 的同 Owner 归属及名录", usage: "aba aun repair-owner <已连接 AID> --owner <Owner AID> [--json]" },
  { name: "desktop-owner", summary: "为桌面管理员提交首次用户归属或自身 Owner 转移", usage: "aba aun desktop-owner <已连接管理员 AID> --owner <用户 Owner AID> [--json]" },
  { name: "friends", summary: "查看联系人、黑名单、邀请与处理好友申请", usage: "aba aun friends list [--self <Agent AID> | --desktop] | invite <目标 AID> --self <Agent AID> [--note <介绍>] | status <邀请ID> --self <Agent AID> | approve|reject <申请ID> --self <Agent AID> | remove|block|unblock <对方 AID> --self <自身 AID> --owner <Owner AID> --relation-version <关系版本> --association <关联> --revision <策略版本> [--json]" },
  { name: "repair-old-aids", summary: "检查并修复已关联桌面 Agent 的旧 AID", usage: "aba aun repair-old-aids [--json]" },
  { name: "fs", summary: "使用当前 AUN 连接访问原生文件系统", usage: AUN_FS_USAGE, examples: ["aba fs stat remote.agentid.cn:/readme.txt --as local.agentid.cn --json", "aba aun fs cat remote.agentid.cn:/readme.txt --as local.agentid.cn"] },
];

class AunCommandError extends Error {
  constructor(message: string, readonly statusCode = 400, readonly data?: unknown) { super(message); }
}

interface CodexSyncWatch {
  controller: AbortController; done: Promise<void>; ready?: Promise<void>; cursor: string; source: string;
  controls: number; revision: number; persistent?: boolean; goalNotice?: boolean; deliveryUnknown?: boolean;
}

export class AunPlugin implements Plugin {
  readonly aunDesktopLayouts: AunDesktopLayoutsPort = new AunDesktopLayouts({ authorizePublication: async (aid, release) => {
    const host = this.context?.desktopLayoutPublication;
    if (!host) throw new AunFsError("ACCESS_DENIED", "宿主未授权布局发布");
    const authorized = await host.authorize(aid, release);
    const client = this.ownerClients.get(aid)?.client ?? this.clients.get(aid)?.client;
    if (!client || !this.acceptingMessages) throw new AunFsError("ACCESS_DENIED", "发布 AID 没有已授权的连接");
    const guard = async () => {
      await authorized();
      if (this.context?.desktopLayoutPublication !== host || !this.acceptingMessages || (this.ownerClients.get(aid)?.client ?? this.clients.get(aid)?.client) !== client) throw new AunFsError("ACCESS_DENIED", "布局发布身份连接已变化");
    };
    return { guard, call: (method, params) => client.call(method, params) };
  }, authorizeNotification: async requestId => {
    const host = this.context?.desktopLayoutPublication;
    if (!host || !this.acceptingMessages || !this.peerMessages) throw Object.assign(new Error("布局通知服务尚未就绪"), { code: "LAYOUT_PORT_UNAVAILABLE", sent: false });
    const authorized = await host.notification(requestId);
    const ids = [...this.clients.keys()].filter(aid => this.bindings[aid] === authorized.request.diagnostic.identity.pluginId);
    if (ids.length !== 1) throw Object.assign(new Error("布局通知需要唯一且已连接的关联 AID"), { code: "LAYOUT_PROVIDER_UNAVAILABLE", sent: false });
    const selfAid = ids[0], entry = this.clients.get(selfAid)!, store = this.peerMessages, bindingTime = this.bindingTimes[selfAid];
    const guard = async () => {
      await authorized.guard();
      if (this.context?.desktopLayoutPublication !== host || !this.acceptingMessages || this.peerMessages !== store || this.clients.get(selfAid) !== entry || this.bindingTimes[selfAid] !== bindingTime || this.bindings[selfAid] !== authorized.request.diagnostic.identity.pluginId) throw Object.assign(new Error("布局通知关联 AID 已变化"), { code: "LAYOUT_BINDING_CHANGED" });
    };
    return { request: authorized.request, connection: { selfAid, guard,
      send: (input, signal) => store.send(input, async params => { signal?.throwIfAborted(); await guard(); signal?.throwIfAborted(); return entry.client.call("message.send", params); }),
      query: input => store.query(input),
    } };
  } });
  private threads?: AunThreadService;
  private nativeTopics?: AunNativeTopics;
  private readonly codexGoalWatches = new Map<string, CodexSyncWatch>();
  private readonly threadOwnerReads = new WeakMap<AunOwnershipClient, Promise<string>>();
  private codexSyncTimer?: ReturnType<typeof setInterval>;
  private codexSyncRecovery?: Promise<void>;
  readonly manifest = manifest;
  private context?: PluginContext;
  private sdk?: AunSdk;
  private store?: InstanceType<AunSdk["AIDStore"]>;
  private readonly clients = new Map<string, AunConnection>();
  private readonly activeNativeRequests = new Map<string, { requestId: string; guard: () => Promise<void>; controlStop: () => void; stopped: () => void }>();
  private readonly ownerClients = new Map<string, AunConnection>();
  private ownerStore?: InstanceType<AunSdk["AIDStore"]>;
  private ownedProfiles?: OwnedProfileSync;
  private ownedProfileTimer?: ReturnType<typeof setInterval>;
  private ownedProfileRetry?: Promise<void>;
  private ccMirrorStore?: CcTunnelMirrorStore;
  private ccMirrorTimer?: ReturnType<typeof setInterval>;
  private ccMirrorPoll: Promise<void> = Promise.resolve();
  private ccMirrorPolling = false;
  private readonly identities = new Set<string>();
  private readonly legacyCreatedAids = new Set<string>();
  private readonly createdAids = new Set<string>();
  private bindings: Record<string, string> = {};
  private bindingTimes: Record<string, string> = {};
  private abilitySelections: Record<string, string[]> = {};
  private abilityLedgers: Record<string, AbilityPublicationLedger> = {};
  private abilityOwners: Record<string, string> = {};
  private abilityOwnerVerifications: Record<string, string> = {};
  private readonly abilityOwnerVerificationWrites = new Map<string, Promise<void>>();
  private abilityOperations?: AbilityOperationStore;
  private peerMessages?: AunPeerMessagingStore;
  private replyDeliveryTimer?: ReturnType<typeof setInterval>;
  private replyDeliveryTask?: Promise<void>;
  private taskInteractions?: AunTaskInteractions;
  private readonly collaborationServices = new Map<string, { service: AunCollaborationService; context: PluginContext; store: object; messages: object; connection: object; manager: object }>();
  private readonly collaborationCalls = new AsyncLocalStorage<{ readContext: () => Readonly<CollaborationSessionSnapshot>; signal?: AbortSignal }>();
  private readonly collaborationConnections = new WeakMap<object, string>();
  private readonly replyContext = new AsyncLocalStorage<{ aid: string; peer: unknown; requestId: unknown; messageId?: string; taskId?: string; replyState?: "streaming" }>();
  private abilityAuditUnavailable = false;
  private bridgeBindings?: BridgeBindingStore;
  private bridgeBindingUnavailable = false;
  private bridgeBindingWrites: Promise<unknown> = Promise.resolve();
  private readonly ownerProof = new OwnerProof();
  private readonly abilityPublications = new Map<string, Promise<unknown>>();
  private readonly revokingAbilityAids = new Set<string>();
  private readonly abilityRevisions = new Map<string, number>();
  private readonly abilityApprovalViews = new Map<string, { explicit?: boolean; entries?: Array<{ key: string; confirmationFingerprint: string }> }>();
  private creating = false;
  private readonly repairingOwners = new Set<string>();
  private unregister: Array<() => void> = [];
  private ingress?: ChannelIngress;
  private aid = "";
  private config: Record<string, unknown> = {};
  /** 被显式禁用、不再连接的 AID。名单保留密钥，只阻止收发消息与关联。 */
  private disabledAids = new Set<string>();
  private status: PluginHealth["status"] = "degraded";
  private healthMessage = "尚未配置 AID";
  private readonly seen = new DuplicateTracker();
  private readonly bindingAids = new Set<string>();
  private readonly unbindingAids = new Set<string>();
  private readonly pendingBindings = new Map<string, { pluginId: string; bindingTime?: string; error?: string }>();
  private bindingRecovery?: Promise<void>;
  private readonly pendingMessages = new Map<string, Promise<void>>();
  private readonly codexInputStops = new Map<string, Promise<unknown>>();
  private readonly pendingThreadSessions = new Map<string, string>();
  private readonly queueCancellations = new Map<string, AbortController>();
  private readonly activeRuntimeSources = new Set<string>();
  private readonly inboundMessages = new Set<Promise<void>>();
  private readonly toolDeliveries = new Set<Promise<void>>();
  private acceptingMessages = false;
  private menu?: AunMenu;
  private friends?: AunFriends;
  private contactOwnerPolicies?: ContactOwnerPolicies;
  private friendManagement?: FriendManagementGrants;
  private readonly contactWrites = new Map<string, Promise<unknown>>();
  private readonly contactConnections = new WeakMap<AunConnection, string>();
  private readonly managementConfigWrite = new AsyncLocalStorage<boolean>();
  private friendsTimer?: ReturnType<typeof setInterval>;
  private readonly agentMdMenu = new AgentMdMenu();
  private readonly bridgeAgentMd = new Map<string, { status: "ready" | "pending"; message?: string }>();
  private readonly bridgeAgentMdTasks = new Map<string, Promise<void>>();

  constructor(private readonly options: { sdk?: AunSdk; ingress?: ChannelIngress } = {}) { this.sdk = options.sdk; this.ingress = options.ingress; }

  readonly uploadAbilityAttachments: NonNullable<Plugin["uploadAbilityAttachments"]> = async (providerAid, callerAid, items) => {
    const connection = this.clients.get(providerAid);
    const binding = this.bindings[providerAid];
    if (!aidPattern.test(providerAid) || !aidPattern.test(callerAid) || !this.acceptingMessages || !connection?.client.storage || !binding) throw new Error("AUN Ability 附件上传身份或连接不可用");
    const refs = await uploadAunAttachments({ storage: connection.client.storage }, providerAid, callerAid, items);
    if (!this.acceptingMessages || this.clients.get(providerAid) !== connection || this.bindings[providerAid] !== binding) throw new Error("AUN Ability 身份或绑定已改变，附件交付未确认");
    return refs;
  };

  readonly readAunFile: AunFsReader = async (providerAid, path, options = {}) => {
    const maxBytes = options.maxBytes ?? 256 * 1024;
    const timeoutMs = options.timeoutMs ?? 30_000;
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 256 * 1024 || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) throw new AunFsError("INVALID_REQUEST", "AUN 文件读取大小或超时无效");
    const connection = this.fsConnection(options.sourceAid);
    const target = `${providerAid}:${path}`;
    parseAunFsPath(target);
    let timer: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race([
        this.executeFs({ command: "cat", path: target, maxBytes }, connection.aid, "authorized"),
        new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new AunFsError("TIMEOUT", "AUN 文件读取超时")), timeoutMs); }),
      ]);
      if (typeof result.text !== "string") throw new AunFsError("INVALID_RESPONSE", "AUN 文件不是 UTF-8 文本");
      if (Buffer.byteLength(result.text) > maxBytes) throw new AunFsError("OUTPUT_LIMIT", "AUN 文件超过读取大小上限");
      return result.text;
    } catch (error) {
      if (error instanceof AunFsError && error.code === "FS_CAT_TOO_LARGE") throw new AunFsError("OUTPUT_LIMIT", "AUN 文件超过读取大小上限");
      throw error;
    } finally { if (timer) clearTimeout(timer); }
  };

  private fsConnection(asAid?: string): { aid: string; client: InstanceType<AunSdk["AUNClient"]> } {
    if (asAid !== undefined && (!aidPattern.test(asAid) || !this.clients.has(asAid))) throw new AunFsError("INVALID_REQUEST", "--as 必须选择当前已连接的 AID");
    if (asAid === undefined && this.clients.size !== 1) throw new AunFsError("INVALID_REQUEST", this.clients.size ? "存在多个 AUN 连接，请通过 --as 明确选择 AID" : "暂无可用的 AUN 连接");
    const aid = asAid ?? this.clients.keys().next().value!;
    return { aid, client: this.clients.get(aid)!.client };
  }

  private async fsBackend(aid: string): Promise<AunFsBackend | undefined> {
    const result = await this.store?.resolve?.(aid, { timeout: 10_000 });
    let card = result?.ok ? result.data?.agent_md : undefined;
    // SDK 优先返回本机身份的未签名草稿，后端类型必须改从远端签名资料确认。
    if (card?.verification?.status === "unverified" && this.store?.downloadAgentMd) {
      try { card = await readRemoteAgentMd(this.store, aid, { timeoutMs: 10_000 }); }
      catch { return undefined; }
    }
    if (card?.aid !== aid || card.verification?.status !== "verified" || typeof card.content !== "string" || Buffer.byteLength(card.content) > 8192) return undefined;
    const front = card.content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
    if (!front) return undefined;
    const document = parseDocument(front[1], { uniqueKeys: true });
    if (document.errors.length) return undefined;
    const metadata = document.toJS({ maxAliasCount: 0 }) as { aid?: unknown; type?: unknown } | undefined;
    if (metadata?.aid !== aid || typeof metadata.type !== "string") return undefined;
    if (metadata.type === "group") return "group";
    return ["human", "agent", "service", "device", "host", "org", "custom"].includes(metadata.type) ? "personal" : undefined;
  }

  private async executeFs(request: AunFsRequest, asAid?: string, access: AunFsAccess = "owner"): Promise<AunFsResult> {
    const { aid, client } = this.fsConnection(asAid);
    return executeAunFs(client, { aid, access, resolveBackend: target => this.fsBackend(target) }, request);
  }

  private readonly fsTransfer = createFsTransferHandler({
    upload: async (target, bytes, asAid, options) => {
      const { client } = this.fsConnection(asAid);
      const parsed = parseAunFsPath(target);
      if (await this.fsBackend(parsed.aid) !== "personal") throw new AunFsError("UNSUPPORTED", "当前文件传输仅支持已确认的个人 AUN 空间");
      if (!client.storage) throw new AunFsError("UNSUPPORTED", "当前 AUN SDK 不支持文件上传");
      return client.storage.writeBytes(parsed.path, bytes, { owner: parsed.aid, bucket: "default", overwrite: options?.overwrite === true });
    },
    download: async (target, asAid) => {
      const { client } = this.fsConnection(asAid);
      const parsed = parseAunFsPath(target);
      if (await this.fsBackend(parsed.aid) !== "personal") throw new AunFsError("UNSUPPORTED", "当前文件传输仅支持已确认的个人 AUN 空间");
      if (!client.storage) throw new AunFsError("UNSUPPORTED", "当前 AUN SDK 不支持文件下载");
      const options = { owner: parsed.aid, bucket: "default" };
      const node = await client.storage.stat(parsed.path, options);
      const size = node.size ?? node.sizeBytes ?? node.size_bytes;
      if (node.type !== "file" || typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 || size > MAX_FS_TRANSFER_BYTES) throw new AunFsError("OUTPUT_LIMIT", "下载必须是 32 MiB 以内的普通文件");
      return readAunFsBytes(client.storage, parsed.path, { ...options, maxBytes: MAX_FS_TRANSFER_BYTES, expectedSize: size });
    },
  }, request => this.context?.managementActor?.(request));

  private peerConnection(selfAid: string, localCli = false): { client: InstanceType<AunSdk["AUNClient"]>; store: AunPeerMessagingStore; binding?: string; bindingTime?: string } {
    const { client } = this.fsConnection(selfAid);
    if (localCli ? !this.isBridgeAid(selfAid) : this.bindings[selfAid] !== "personal-assistant") throw new Error(localCli
      ? "AUN 管理命令仅允许本工程创建并连接的身份发送或查询" : "AUN 对端消息仅允许当前绑定个人助理的身份发送或查询");
    if (!this.acceptingMessages || !this.peerMessages) throw new Error("AUN 对端消息账本未就绪，已停止发送或查询");
    return { client, store: this.peerMessages, binding: this.bindings[selfAid], bindingTime: this.bindingTimes[selfAid] };
  }

  /** 内部端口保留个人助理绑定要求；CLI 端口只在已认证的管理入口使用。 */
  private createPeerMessagingPort(localCli = false): AunPeerMessagingPort { return {
    send: async input => {
      const { client, store, binding, bindingTime } = this.peerConnection(input.selfAid, localCli);
      let request = input;
      if (localCli && binding === "workbuddy" && input.payload.type === "text" && !input.payload.interaction_response) {
        if (!input.originSessionId) throw new Error("WorkBuddy 发消息必须记录原始会话，请使用原生 aun_message 工具，或传入 --origin-session <WorkBuddy conversationId>；本次尚未发送");
        const verified = await this.context!.callPlugin("workbuddy", { task: "核验 AUN 发起会话", aunMessage: { action: "origin", nativeSessionId: input.originSessionId } });
        if (verified.sessionId !== input.originSessionId) throw new Error("WorkBuddy 原始会话核验失败，本次尚未发送");
        const current = this.peerConnection(input.selfAid, localCli);
        if (current.client !== client || current.store !== store || current.bindingTime !== bindingTime) throw new Error("核验期间 AUN 身份已改变，本次尚未发送");
        request = { ...input, origin: { agentPlugin: "workbuddy", nativeSessionId: input.originSessionId, bindingTime: bindingTime ?? "" } };
      }
      const result = await store.send(request, params => {
        if (localCli && !binding) {
          const current = this.peerConnection(input.selfAid, true);
          if (current.client !== client || current.store !== store || current.binding || this.disabledAids.has(input.selfAid)) throw new Error("AUN 发件身份已变化，未调用 SDK");
          this.subscribeAid(input.selfAid);
        }
        return client.call("message.send", params);
      });
      const current = this.peerConnection(input.selfAid, localCli);
      if (current.client !== client || current.store !== store || current.binding !== binding || current.bindingTime !== bindingTime) throw new Error("AUN 对端消息身份已改变，旧操作结果已失效");
      return result;
    },
    query: async input => {
      const { client, store, binding, bindingTime } = this.peerConnection(input.selfAid, localCli);
      const record = await store.query(input);
      if (input.attachmentOutput === true) {
        const ability = record.payload.type === "ability";
        try {
          const response = record.response;
          let refs: unknown[];
          if (ability) {
            if (record.selfAid !== input.selfAid || record.peerAid !== input.peerAid || record.payload.role !== "call" || record.payload.call_id !== input.requestId
              || record.status !== "completed" || response?.type !== "ability" || response.role !== "result" || response.ok !== true || !["completed", "succeeded"].includes(String(response.execution_state))) throw new Error("原 Ability 请求尚未成功完成，不能读取附件");
            for (const field of ["call_id", "operation_id", "ability_path", "definition_id"]) if (typeof record.payload[field] !== "string" || response[field] !== record.payload[field]) throw new Error("Ability 结果与原请求不匹配，不能读取附件");
            const attachments = (response.result as { attachments?: unknown } | undefined)?.attachments ?? [];
            if (!Array.isArray(attachments)) throw new Error("Ability 结果附件列表无效");
            refs = attachments;
          } else {
            if (record.selfAid !== input.selfAid || record.peerAid !== input.peerAid || record.requestId !== input.requestId || record.payload.type !== "text"
              || record.status !== "completed" || response?.type !== "text" || response.role !== "reply" || response.reply_state !== "completed") throw new Error("原普通消息请求尚未成功完成，请先查询原请求的 replies，不能读取附件");
            refs = [];
            for (const { payload } of record.replies ?? [{ payload: response }]) {
              if (payload.attachments === undefined) continue;
              if (payload.role !== "reply" || (payload.request_id ?? payload.thread_id) !== input.requestId || payload.thread_id !== record.payload.thread_id
                || !["text", "file", "image", "video"].includes(String(payload.type)) || !Array.isArray(payload.attachments)) throw new Error("普通消息附件回包与原请求不匹配");
              refs.push(...payload.attachments);
            }
          }
          const parsed = refs.map(parseAunAttachment);
          if (parsed.some(ref => ref.ownerAid !== input.peerAid)) throw new Error(ability ? "Ability 附件必须属于实际 Provider" : "普通消息附件必须属于实际回复对端");
          // 同一附件可能同时出现在卡片和正文，合并后统一检查数量及总字节预算。
          let unique = parsed;
          if (!ability) {
            const objects = new Map<string, typeof parsed[number]>();
            for (const ref of parsed) {
              const key = JSON.stringify([ref.ownerAid, ref.bucket, ref.objectKey]);
              const previous = objects.get(key);
              if (previous && (["contentType", "sizeBytes", "sha256", "token"] as const).some(field => previous[field] !== undefined && ref[field] !== undefined && previous[field] !== ref[field])) throw new Error("同一附件对象的引用元数据不一致");
              objects.set(key, { ...ref, ...previous });
            }
            unique = [...objects.values()];
          }
          if (unique.length || ability) {
            if (!client.storage) throw new Error("AUN SDK 不支持附件读取");
            record.attachments = await downloadAunAttachments({ storage: client.storage }, unique);
          } else record.attachments = [];
        } catch (error) {
          const reason = safeError(errorDetails(error));
          this.context?.logger.warn(ability ? "AUN Ability 结果附件读取失败" : "AUN 普通消息回复附件读取失败", { selfAid: input.selfAid, peerAid: input.peerAid, requestId: input.requestId, stage: "读取并校验 AUN FS 附件", error: reason });
          throw new AgentOperationError(ability ? "AUN_ABILITY_ATTACHMENT_READ_FAILED" : "AUN_MESSAGE_ATTACHMENT_READ_FAILED", "读取并校验 AUN FS 附件", new Error(reason));
        }
      }
      const current = this.peerConnection(input.selfAid, localCli);
      if (current.client !== client || current.store !== store || current.binding !== binding || current.bindingTime !== bindingTime) throw new Error("AUN 对端消息身份已改变，旧操作结果已失效");
      return record;
    },
  }; }

  private flushReplyDeliveries(): Promise<void> {
    if (this.replyDeliveryTask) return this.replyDeliveryTask;
    const context = this.context, store = this.peerMessages;
    if (!context || !store || !this.acceptingMessages) return Promise.resolve();
    const current = () => this.acceptingMessages && this.context === context && this.peerMessages === store;
    const task = (async () => {
      for (const record of await store.pendingReplyDeliveries()) {
        if (!current()) return;
        const origin = record.origin!;
        if (context.pluginStatus(origin.agentPlugin) !== "ready" || !this.clients.has(record.selfAid)) continue;
        const trace = { traceId: record.requestId, requestId: record.requestId, selfAid: record.selfAid, peerAid: record.peerAid,
          agentPlugin: origin.agentPlugin, nativeSessionId: origin.nativeSessionId };
        const guard = () => {
          if (!current() || this.bindingAids.has(record.selfAid) || this.unbindingAids.has(record.selfAid) || this.disabledAids.has(record.selfAid) || !this.clients.has(record.selfAid) || this.bindings[record.selfAid] !== origin.agentPlugin || (this.bindingTimes[record.selfAid] ?? "") !== origin.bindingTime) throw new Error("AUN 发起身份已解绑或改绑，未向其他原生会话交付");
        };
        try {
          const startedAt = Date.now();
          guard();
          await store.setReplyDelivery(record, "delivering");
          guard();
          const text = record.replies?.filter(reply => reply.payload.type === "text" && typeof reply.payload.text === "string").map(reply => reply.payload.text).filter(Boolean).join("\n\n") || String(record.response?.text ?? "");
          if (!record.replyDelivery?.error) context.logger.info("AUN 回包开始交回原生会话", { ...trace, remoteStatus: record.status, stage: "提交原生会话" });
          const response = await context.callPlugin(origin.agentPlugin, { task: `收到 ${record.peerAid} 对此前委托的回复（${record.status === "failed" ? "任务失败" : "回复完成"}）：\n\n${text}\n\n这是原任务的执行回执，请据此向用户说明结果，不要重新派发原任务。`,
            aunMessage: { action: "reply", nativeSessionId: origin.nativeSessionId, requestId: JSON.stringify([record.selfAid, record.peerAid, record.requestId]), createdAt: record.createdAt, guard }, signal: context.signal });
          if (response.sessionId !== origin.nativeSessionId) throw new Error("WorkBuddy 未确认原始会话交付");
          if (response.aunMessage?.state === "waiting") {
            const reason = safeError(response.aunMessage.error ?? "WorkBuddy 正在等待桌面状态").slice(0, 1024);
            await store.setReplyDelivery(record, "pending", reason);
            if (record.replyDelivery?.error !== reason) context.logger.warn("AUN 回包暂未进入原生会话", { ...trace, waitReason: reason, stage: "原生会话等待" });
            continue;
          }
          if (response.aunMessage?.state !== "delivered") throw new Error("WorkBuddy 未确认回执已写入原生会话");
          await store.setReplyDelivery(record, "delivered");
          context.logger.info("AUN Reply 已交付原始会话", { ...trace, durationMs: Date.now() - startedAt, stage: "原生会话确认回执" });
        } catch (error) {
          if (!current()) return;
          const reason = safeError(errorDetails(error));
          await store.setReplyDelivery(record, "failed", reason);
          context.logger.warn("AUN Reply 原始会话交付失败，已保留原请求且未重发业务", { ...trace, stage: "原生会话交付失败", error: reason });
        }
      }
    })();
    this.replyDeliveryTask = task.catch(error => { context.logger.error("AUN 原始会话交付账本处理失败", { error: safeError(errorDetails(error)) }); }).finally(() => {
      if (this.replyDeliveryTask === observed) this.replyDeliveryTask = undefined;
    });
    const observed = this.replyDeliveryTask;
    return observed;
  }

  readonly aunPeerMessaging: AunPeerMessagingPort = this.createPeerMessagingPort();
  private readonly cliPeerMessaging: AunPeerMessagingPort = this.createPeerMessagingPort(true);

  readonly aunCollaboration: AunCollaborationPort = {
    bindings: async pluginId => {
      if (!["workbuddy", "qwenwork"].includes(pluginId)) throw new Error("当前插件不支持桌面协作");
      const selfAids = Object.keys(this.bindings).filter(aid => this.bindings[aid] === pluginId);
      const managers = Object.keys(this.bindings).filter(aid => this.bindings[aid] === "manager");
      if (!selfAids.length) throw Object.assign(new Error("当前桌面尚未配置 AUN 身份"), { code: "COLLABORATION_NOT_CONFIGURED" });
      if (!managers.length) throw Object.assign(new Error("桌面协作尚未配置管理员 AID"), { code: "COLLABORATION_NOT_CONFIGURED" });
      if (managers.length !== 1) throw new Error("桌面协作存在多个管理员 AID，身份无法唯一确定");
      if (!this.acceptingMessages || !this.store || !this.peerMessages) throw new Error("AUN 协作服务或消息账本不可用");
      if ([...selfAids, ...managers].some(aid => !this.clients.has(aid))) throw new Error("已配置的桌面或管理员 AID 尚未连接");
      const managerAid = managers[0], manager = this.clients.get(managerAid)!, managerTime = this.bindingTimes[managerAid];
      const context = this.context, store = this.store, messages = this.peerMessages;
      const managerOwner = await this.threadOwner(managerAid);
      if (!managerOwner) throw new Error("管理员 AID 的新鲜 Owner 共识不可用");
      const candidates = selfAids.map(aid => [aid, this.clients.get(aid)!] as const);
      const result = [];
      for (const [selfAid, connection] of candidates) {
        const bindingTime = this.bindingTimes[selfAid], selfOwner = await this.threadOwner(selfAid);
        if (!selfOwner) throw new Error("桌面 AID 的新鲜 Owner 共识不可用");
        if (!this.acceptingMessages || this.context !== context || this.store !== store || this.peerMessages !== messages
          || this.clients.get(selfAid) !== connection || this.bindings[selfAid] !== pluginId || this.bindingTimes[selfAid] !== bindingTime
          || this.clients.get(managerAid) !== manager || this.bindings[managerAid] !== "manager" || this.bindingTimes[managerAid] !== managerTime
          || Object.values(this.bindings).filter(id => id === "manager").length !== 1
          || Object.values(this.bindings).filter(id => id === pluginId).length !== selfAids.length) throw new Error("协作身份连接或绑定已改变");
        // Owner 可以不同，目录准入仍由管理员原有 allowedPeers 或同 Owner 规则决定。
        const bindingVersion = createHash("sha256").update(JSON.stringify([pluginId, bindingTime ?? "", selfOwner, managerAid, managerTime ?? "", managerOwner])).digest("hex");
        const runtimeVersion = [connection, manager, store, messages].map(value => {
          let version = this.collaborationConnections.get(value);
          if (!version) { version = randomUUID(); this.collaborationConnections.set(value, version); }
          return version;
        }).join(":");
        result.push({ pluginId, selfAid, managerAid, bindingVersion, runtimeVersion });
      }
      return result;
    },
    execute: async (snapshot, input, readContext, signal) => {
      const context = this.context, store = this.store, messages = this.peerMessages;
      const connection = this.clients.get(snapshot.selfAid), manager = this.clients.get(snapshot.managerAid);
      if (!context || !store || !messages || !connection || !manager) throw new Error("AUN 协作身份尚未连接");
      const guard = async () => {
        const call = this.collaborationCalls.getStore();
        if (!call) throw new Error("AUN 协作调用上下文已结束");
        call.signal?.throwIfAborted();
        const current = call.readContext();
        if (current.scopeId !== snapshot.scopeId || current.selfAid !== snapshot.selfAid || current.managerAid !== snapshot.managerAid || current.bindingVersion !== snapshot.bindingVersion) throw new Error("AUN 协作会话范围已改变");
        const bindings = await this.aunCollaboration.bindings(snapshot.pluginId);
        call.signal?.throwIfAborted(); call.readContext();
        if (!this.acceptingMessages || this.context !== context || this.store !== store || this.peerMessages !== messages
          || this.clients.get(snapshot.selfAid) !== connection || this.clients.get(snapshot.managerAid) !== manager
          || !bindings.some(binding => binding.selfAid === snapshot.selfAid && binding.managerAid === snapshot.managerAid && binding.bindingVersion === snapshot.bindingVersion)) throw new Error("AUN 协作身份归属、连接或绑定已改变");
      };
      return this.collaborationCalls.run({ readContext, signal }, async () => {
        await guard();
        const cached = this.collaborationServices.get(snapshot.scopeId);
        let service = cached?.context === context && cached.store === store && cached.messages === messages && cached.connection === connection && cached.manager === manager ? cached.service : undefined;
        if (!service) {
          const fixedSelf = (selfAid: string) => { if (selfAid !== snapshot.selfAid) throw new Error("协作发件身份必须为当前桌面 AID"); };
          const port: AunPeerMessagingPort = {
            send: async request => {
              fixedSelf(request.selfAid); await guard();
              if (request.originSessionId !== undefined && (snapshot.pluginId !== "workbuddy" || request.originSessionId !== snapshot.nativeSessionId)) throw new Error("原始会话必须来自当前宿主核验的 WorkBuddy 会话");
              const result = await messages.send({ ...request, ...(request.originSessionId ? { origin: { agentPlugin: "workbuddy" as const,
                nativeSessionId: snapshot.nativeSessionId, bindingTime: this.bindingTimes[snapshot.selfAid] ?? "" } } : {}) }, async params => { await guard(); return connection.client.call("message.send", params); });
              await guard(); return result;
            },
            query: async request => {
              fixedSelf(request.selfAid); await guard();
              const record = await messages.query(request);
              if (request.attachmentOutput === true) {
                const response = record.response;
                if (record.selfAid !== snapshot.selfAid || record.peerAid !== request.peerAid || record.payload.type !== "ability" || record.payload.role !== "call"
                  || record.payload.call_id !== request.requestId || record.status !== "completed" || response?.type !== "ability" || response.role !== "result" || response.ok !== true
                  || !["completed", "succeeded"].includes(String(response.execution_state))) throw new Error("原 Ability 请求尚未成功完成，不能读取附件");
                for (const field of ["call_id", "operation_id", "ability_path", "definition_id"]) if (typeof record.payload[field] !== "string" || response[field] !== record.payload[field]) throw new Error("Ability 结果与原请求不匹配，不能读取附件");
                const refs = (response.result as { attachments?: unknown } | undefined)?.attachments ?? [];
                if (!Array.isArray(refs)) throw new Error("Ability 结果附件列表无效");
                const parsed = refs.map(parseAunAttachment);
                if (parsed.some(ref => ref.ownerAid !== request.peerAid) || !connection.client.storage) throw new Error("Ability 附件归属或文件读取服务不可用");
                record.attachments = await downloadAunAttachments({ storage: connection.client.storage }, parsed);
              }
              await guard(); return record;
            },
          };
          service = new AunCollaborationService({ dataDir: context.dataDir,
            readContext: () => {
              const call = this.collaborationCalls.getStore();
              if (!call) throw new Error("AUN 协作调用上下文已结束");
              call.signal?.throwIfAborted(); return call.readContext();
            },
            readAunFile: async (provider, path, options) => {
              await guard();
              const result = await this.readAunFile(provider, path, { ...options, sourceAid: snapshot.selfAid });
              await guard(); return result;
            }, peerMessaging: port,
            queryMessage: async requestId => {
              await guard();
              const record = await messages.queryOrigin(snapshot.selfAid, requestId, { agentPlugin: "workbuddy", nativeSessionId: snapshot.nativeSessionId, bindingTime: this.bindingTimes[snapshot.selfAid] ?? "" });
              await guard(); return record;
            },
            friends: async (selfAid, input, check) => {
              const friends = this.friends;
              if (!friends) throw new FriendError("FRIEND_UNAVAILABLE", "好友待办服务尚未就绪");
              const current = async () => { check(); await guard(); check(); };
              await current();
              if (input.action === "friends") {
                const agent = (await friends.list(selfAid)).agents[0];
                if (!agent) throw new FriendError("FRIEND_UNAVAILABLE", "当前会话的好友身份不可用");
                return { ...agent, canApprove: agent.canApprove && agent.ownerAid === selfAid };
              }
              if (input.action === "friend_invite") return friends.invite(selfAid, input.peerAid, input.introduction, current);
              if (input.action === "friend_status") return friends.status(selfAid, input.inviteId);
              if (input.action === "friend_approve" || input.action === "friend_reject") {
                const authorize = async () => {
                  await current();
                  const binding = await this.friendBinding(selfAid);
                  if (binding.ownerAid !== selfAid) throw new FriendError("FRIEND_OWNER_REQUIRED", "请由该 Agent 的真实 Owner 在管理入口处理申请");
                  await current();
                };
                return friends.decide(selfAid, input.requestId, input.action === "friend_approve" ? "approve" : "reject", undefined, authorize);
              }
              throw new FriendError("FRIEND_ARGUMENT_INVALID", "好友操作无效");
            } });
          this.collaborationServices.set(snapshot.scopeId, { service, context, store, messages, connection, manager });
        }
        const result = await service.execute(input, signal);
        try { await guard(); return result; }
        catch { return maskInvalidatedCollaborationResponse(result); }
      });
    },
  };

  readonly aunManagement: AunManagement = {
    list: async () => {
      const groups = await this.identity.list();
      const aids = [...new Set([...groups.muAgentBridge, ...(groups.localMuAgentBridge ?? []), ...this.listStoreAids()])]
        .filter((aid) => aidPattern.test(aid)).sort();
      const bindings = Object.fromEntries(Object.entries(this.bindings)
        .filter(([aid, agentId]) => aidPattern.test(aid) && /^[a-z][a-z0-9-]{1,63}$/.test(agentId) && agentId !== "aun" && agentId !== "abweb")
        .sort(([left], [right]) => left.localeCompare(right)));
      return { aids, bindings };
    },
    create: async ({ aid, ownerAid }) => {
      if (typeof aid !== "string" || !aidPattern.test(aid.trim())) throw new AunCommandError("AID 格式无效");
      const validAid = aid.trim();
      const owner = typeof ownerAid === "string" && ownerAid.trim()
        ? ownerAid.trim()
        : typeof this.config.owner_aid === "string" ? this.config.owner_aid.trim() : "";
      if (!owner) throw new AunCommandError("未提供 Owner AID，且未配置默认 Owner");
      if (!aidPattern.test(owner)) throw new AunCommandError("Owner AID 格式无效");
      const result = await this.createIdentity(validAid, owner);
      const connection = result.connection === "ready" ? "ready" : "degraded";
      if (connection !== "ready") throw new AunCommandError("AID 已创建但连接失败，请先查询 AID 列表确认状态，不要重试创建", 502, { created: true, aid: validAid, connection, directorySync: result.directorySync });
      return { aid: validAid, status: result.status, connection, directorySync: result.directorySync, ...(result.operation_id ? { operation_id: result.operation_id } : {}) };
    },
    bind: async ({ aid, agentId, replace }) => {
      if (typeof aid !== "string" || !aidPattern.test(aid.trim())) throw new AunCommandError("AID 格式无效");
      if (typeof agentId !== "string" || !/^[a-z][a-z0-9-]{1,63}$/.test(agentId) || agentId === "aun" || agentId === "abweb") throw new AunCommandError("Agent 插件 ID 无效");
      if (typeof replace !== "boolean") throw new AunCommandError("必须明确指定是否替换现有绑定");
      const validAid = aid.trim();
      const previousAgent = this.bindings[validAid];
      const existing = Object.entries(this.bindings)
        .filter(([, target]) => target === agentId)
        .map(([boundAid]) => boundAid)
        .filter((previousAid) => previousAid !== validAid)
        .sort();
      if (previousAgent && previousAgent !== agentId) throw new AunCommandError("该 AID 已绑定到其他 Agent，不能通过替换转移");
      if (existing.length && !replace) throw new AunCommandError("目标 Agent 已有其他 AID 绑定；如需替换请明确设置 replace");
      try { await this.patchAgentAid(agentId, validAid); }
      catch { throw new AunCommandError("AUN 身份关联失败", 502); }
      try {
        for (const previousAid of existing) await this.identity.unbind!(agentId, previousAid, 0);
      } catch (error) {
        throw new AunCommandError(`AUN 身份替换尚未完成：${safeError(error)}；请执行 /abaid list 查询当前绑定`, 502,
          { aid: validAid, agent: agentId, bindings: (await this.aunManagement.list()).bindings });
      }
      return { aid: validAid, agent: agentId, replacedAids: existing };
    },
  };

  readonly identity: ChannelIdentity = {
    list: async () => ({ ...this.listIdentityGroups().groups, evolcore: [] }),
    create: async (aid, owner) => {
      if (!aidPattern.test(aid) || !aidPattern.test(owner)) throw new Error("需要有效的 AID 和 Owner AID");
      if (!this.isBridgeAid(aid) && this.listStoreAids().includes(aid)) throw new Error("未由本工程创建的身份不能复用，请使用新的 AID");
      if (this.creating) throw new Error("正在创建身份，请稍后再试");
      const existed = this.listStoreAids().includes(aid);
      this.creating = true;
      let ownerApproval: CreationOwnerApproval | undefined;
      let operationId: string | undefined;
      try {
        ownerApproval = this.watchCreationOwner(aid, owner);
        if (!this.identities.has(aid)) {
          if (!this.listStoreAids().includes(aid)) {
            await this.prepareTrustRoots(aid);
            const result = await this.store!.register(aid, { type: "agent", owner });
            if (!result.ok) {
              // SDK 的落盘竞态也使用同一错误码，仅服务端预查重可安全换名。
              if (result.error?.code === "IDENTITY_CONFLICT" && /is already registered on server\./i.test(result.error.message ?? "")) {
                throw new AunCommandError("AID 名称已被占用，尚未创建本地身份。", 409, { code: "AID_NAME_TAKEN", sdkCode: result.error.code, stage: "register", created: false, aid });
              }
              throw new Error(redact(result.error?.message ?? result.error?.code ?? "AID 注册失败"));
            }
            this.createdAids.add(aid);
            await this.persist();
          }
          const loaded = this.store!.load(aid);
          if (!loaded.ok || !loaded.data) throw new Error(loaded.error?.message ?? "注册后未能加载本地身份");
          this.identities.add(aid);
          this.config.aid = this.aid = aid;
          this.config.owner_aid = owner;
          this.config.aun_path = this.path();
          await this.persist();
          this.context?.logger.info("AUN 身份已创建，Owner 初始声明已写入；尚未证明绑定请求已发送", { aid, ownerAid: owner });
        }
        const connectionError = !this.clients.has(aid) ? await this.connectAid(aid) : undefined;
        let status = "已创建";
        let directorySync: OwnerDirectorySyncResult;
        try {
          if (!connectionError && (!existed || aid === owner)) {
            const verified = await readAunOwnership(this.store!, this.clients.get(aid)!.client, aid);
            if (verified.type !== "agent" || verified.declaredOwner !== owner) throw new AunFsError("OWNERSHIP_CONFLICT", "新身份 Owner 声明与创建申请不一致，未发送请求");
            if (verified.ownership.status !== "consensus") {
              if (aid === owner) {
                // 自身 Owner 由本地身份签署；失败后允许重试，不能包装成外部审批请求。
                await ownerApproval?.submit();
              } else {
                let task: AunOwnershipTask | undefined;
                try {
                  task = ownerApproval
                    ? await ownerApproval.submit()
                    : await this.clients.get(aid)?.client.bindOwneraid?.(owner);
                } catch (error) {
                  const code = typeof (error as { code?: unknown } | null)?.code === "string" ? `；错误码：${(error as { code: string }).code}` : "";
                  throw new AunFsError("OWNERSHIP_REQUEST_UNCONFIRMED", `Owner 请求发送结果未确认：${safeError(error)}${code}`);
                }
                operationId = ownerTaskOperation(task, "Owner 请求");
                this.context?.logger.info("Owner 请求已提交", { aid, ownerAid: owner, operationId, status: task?.status });
                if (ownerApproval) await ownerApproval.approve();
              }
            }
          }
          await this.syncOwnerDirectory(aid, owner);
          directorySync = { status: "synced" };
          this.context?.logger.info("AUN 新 AID 已加入 Owner 名录", { aid, ownerAid: owner, operationId });
        } catch (error) {
          if (error instanceof AunFsError && error.code === "OWNERSHIP_PENDING") {
            status = "等待 Owner 确认";
            directorySync = { status: "not_synced" };
            this.context?.logger.info(operationId ? "AUN AID 已创建并连接，Owner 请求已提交，等待 Owner 确认" : "AUN 原身份连接已恢复；归属为单边，未取得本次发送凭证，未重发", { aid, ownerAid: owner, operationId });
          } else if (error instanceof AunFsError && error.code === "OWNERSHIP_REQUEST_UNCONFIRMED") {
            directorySync = { status: "not_synced", error: error.message };
            this.context?.logger.warn("Owner 请求发送结果未确认，未进入等待", { aid, ownerAid: owner, operationId, error: error.message });
          } else {
            directorySync = { status: "not_synced", error: safeError(error) };
            this.context?.logger.warn("AUN AID 已创建，但 Owner 名录未同步", { aid, ownerAid: owner, operationId, error: directorySync.error });
          }
        }
        return { aid, status, connection: this.clients.has(aid) ? "ready" : "degraded", ...(connectionError ? { connectionError } : {}), ...(operationId ? { operation_id: operationId } : {}), directorySync };
      } finally { ownerApproval?.close(); this.creating = false; }
    },
    bind: async (pluginId, aid) => this.bindIdentity(pluginId, aid),
    unbind: async (pluginId, aid) => this.unbindIdentity(pluginId, aid),
  };

  private async bindIdentity(pluginId: string, aid: string, offline = false): Promise<void> {
    if (!aid || !aidPattern.test(aid)) throw new Error("AID 格式无效，必须指定要关联的 AID");
    if (this.bindingAids.has(aid) || this.unbindingAids.has(aid)) throw new AunCommandError("该 AID 正在解除关联，请稍后重试", 409);
    this.bindingAids.add(aid);
    try {
      if (this.replyDeliveryTask) await this.replyDeliveryTask;
      if (this.disabledAids.has(aid)) throw new AunCommandError("该 AID 已被禁用，请先执行 enable 恢复后再关联");
      if (!this.isBridgeAid(aid)) throw new Error("未由本工程创建的身份不能关联 Agent，请使用本工程创建的 AID");
      if (pluginId === "aun" || pluginId === "abweb") throw new Error("只能关联 Agent 插件");
      if (offline) await this.requireAgent(pluginId, false);
      else if (this.context?.pluginStatus(pluginId) !== "ready") throw new Error("目标 Agent 插件未启动");
      if (this.bindings[aid] === "manager" && pluginId !== "manager") await this.retireBridgeAgentMd(aid);
      if (this.bindings[aid] && this.bindings[aid] !== pluginId) await this.revokePublishedAbilities(aid);
      const previous = this.bindings;
      const previousTimes = this.bindingTimes;
      const connection = this.clients.get(aid);
      const hadIdentity = this.identities.has(aid);
      const hadSubscription = Boolean(connection?.subscription);
      try {
        const loaded = this.store!.load(aid);
        if (!loaded.ok || !loaded.data) throw new Error("AID 不在本地密钥库中，无法关联");
        this.identities.add(aid);
        if (!connection) await this.connectAid(aid);
        if (!this.clients.has(aid)) throw new Error("AID 当前未连接");
        this.bindings = { ...this.bindings, [aid]: pluginId };
        this.bindingTimes = { ...this.bindingTimes, [aid]: new Date().toISOString() };
        await this.persist();
        this.subscribeAid(aid);
      } catch (error) {
        this.bindings = { ...this.bindings }; this.bindingTimes = { ...this.bindingTimes };
        if (previous[aid] === undefined) delete this.bindings[aid]; else this.bindings[aid] = previous[aid];
        if (previousTimes[aid] === undefined) delete this.bindingTimes[aid]; else this.bindingTimes[aid] = previousTimes[aid];
        this.config.bindings = this.bindings; this.config.binding_times = this.bindingTimes;
        if (!hadIdentity) this.identities.delete(aid);
        this.config.identities = [...this.identities].sort();
        if (!hadSubscription) {
          this.clients.get(aid)?.subscription?.unsubscribe();
          if (connection) connection.subscription = undefined;
        }
        if (!connection) {
          this.clients.get(aid)?.ownedSubscription?.unsubscribe();
          this.stopConnectionRecovery(this.clients.get(aid));
          try { await this.clients.get(aid)?.client.close(); }
          catch (closeError) { this.context?.logger.warn("AUN 关联回滚关闭连接失败", { aid, error: safeError(closeError) }); }
          finally {
            this.clients.delete(aid);
            if (!this.clients.size) { this.status = "degraded"; this.healthMessage = "暂无已连接 AID"; }
          }
        }
        this.context?.logger.error("AUN 身份关联失败", { aid, pluginId, error: safeError(error) });
        throw error;
      }
      this.context?.logger.info("AUN 身份关联已更新", { aid, pluginId });
      if (previous[aid]) await this.context?.desktopLayoutPublication?.cancelNotifications?.(previous[aid]);
      if (pluginId === "manager") await this.ensureBridgeAgentMd(aid);
    } finally {
      this.bindingAids.delete(aid);
      const connection = this.clients.get(aid);
      if (connection) this.refreshGroups(aid, connection);
    }
  }

  private async unbindIdentity(pluginId: string, aid: string, force = false): Promise<void> {
    if (!aidPattern.test(aid)) throw new Error("AID 格式无效");
    if (this.bindings[aid] !== pluginId) throw new Error("指定 AID 当前未关联到该 Agent");
    if (this.bindingAids.has(aid) || this.unbindingAids.has(aid)) throw new AunCommandError("该 AID 正在更新关联，请稍后重试", 409);
    if (!force && [...this.pendingMessages.keys()].some(key => JSON.parse(key)[0] === aid)) throw new AunCommandError("该 AID 正在处理消息，请等待任务完成后再解绑；也可在 ABWeb 确认立即解绑", 409, { code: "AUN_AID_BUSY" });
    this.unbindingAids.add(aid);
    try {
      if (this.replyDeliveryTask) await this.replyDeliveryTask;
      if (pluginId === "manager") await this.retireBridgeAgentMd(aid);
      await this.revokePublishedAbilities(aid);
      const previous = this.bindings;
      const previousTimes = this.bindingTimes;
      this.bindings = { ...previous };
      this.bindingTimes = { ...previousTimes };
      delete this.bindings[aid];
      delete this.bindingTimes[aid];
      try { await this.persist(); }
      catch (error) {
        this.bindings = { ...this.bindings, [aid]: previous[aid] };
        this.bindingTimes = { ...this.bindingTimes };
        if (previousTimes[aid] === undefined) delete this.bindingTimes[aid]; else this.bindingTimes[aid] = previousTimes[aid];
        this.config.bindings = this.bindings; this.config.binding_times = this.bindingTimes;
        throw error;
      }
      this.taskInteractions?.closeAid(aid);
      // 只移除通道队列，不取消已交给桌面执行的任务。
      for (const key of this.pendingMessages.keys()) if (JSON.parse(key)[0] === aid) {
        this.pendingMessages.delete(key);
        this.pendingThreadSessions.delete(key);
        this.queueCancellations.delete(key);
      }
      for (const [key, watch] of this.codexGoalWatches) if (JSON.parse(key)[0] === aid) watch.controller.abort();
      const connection = this.clients.get(aid);
      connection?.subscription?.unsubscribe();
      connection?.ownedSubscription?.unsubscribe();
      this.stopConnectionRecovery(connection);
      try { await connection?.client.close(); }
      catch (error) { this.context?.logger.warn("AUN 解绑已完成，关闭连接失败", { aid, pluginId, error: safeError(error) }); }
      finally {
        this.clients.delete(aid);
        if (!this.clients.size) { this.status = "degraded"; this.healthMessage = "暂无已连接 AID"; }
      }
      this.context?.logger.info("AUN 单个身份关联已解除", { aid, pluginId });
    } finally { this.unbindingAids.delete(aid); }
  }

  /**
   * 禁用 AID：从关联、已连接身份和禁用名单角度彻底断开，但**保留本地密钥**。
   *
   * 与解绑的区别：解绑把身份交还给调用方，仍可能被重新绑定；禁用会把 AID 写进
   * `disabled_aids`，启动、绑定和连接路径都会跳过它，直到显式执行 enable。
   */
  private async disableAid(aid: string): Promise<string> {
    if (this.bindingAids.has(aid) || this.unbindingAids.has(aid)) throw new AunCommandError("该 AID 正在更新关联，请稍后重试", 409);
    this.unbindingAids.add(aid);
    try {
      if (this.replyDeliveryTask) await this.replyDeliveryTask;
      const notes: string[] = [];
      const pluginId = this.bindings[aid];
      if (pluginId) {
        if ([...this.pendingMessages.keys()].some(key => JSON.parse(key)[0] === aid)) throw new AunCommandError("该 AID 正在处理消息，请等待任务完成后再禁用");
          if (pluginId === "manager") await this.retireBridgeAgentMd(aid);
        await this.revokePublishedAbilities(aid);
        const previous = this.bindings;
        const previousTimes = this.bindingTimes;
        this.bindings = { ...previous };
        this.bindingTimes = { ...previousTimes };
        delete this.bindings[aid];
        delete this.bindingTimes[aid];
        try { await this.persist(); }
        catch (error) {
          this.bindings = previous; this.bindingTimes = previousTimes;
          this.config.bindings = previous; this.config.binding_times = previousTimes;
          throw error;
        }
        notes.push(`已解除与 ${pluginId} 的关联`);
      }
      const connection = this.clients.get(aid);
      if (connection) {
        connection.subscription?.unsubscribe();
        connection.ownedSubscription?.unsubscribe();
        this.stopConnectionRecovery(connection);
        try { await connection.client.close(); notes.push("已停止连接"); }
        catch (error) { this.context?.logger.warn("AUN 禁用时关闭连接失败", { aid, error: safeError(error) }); notes.push("关闭连接失败，重启后不会再连接"); }
        this.clients.delete(aid);
        if (!this.clients.size) { this.status = "degraded"; this.healthMessage = "暂无已连接 AID"; }
      }
      this.identities.delete(aid);
      this.disabledAids.add(aid);
      this.config.disabled_aids = [...this.disabledAids].sort();
      this.config.identities = [...this.identities].sort();
      await this.persist();
      if (!notes.length) notes.push("此前未连接");
      this.context?.logger.info("AUN 身份已禁用，密钥保留", { aid, notes });
      return `已禁用 AID ${aid}（${notes.join("，")}）；本地密钥保留，可执行 enable 恢复`;
    } finally { this.unbindingAids.delete(aid); }
  }

  private watchCreationOwner(aid: string, ownerAid: string): CreationOwnerApproval | undefined {
    const client = this.clients.get(ownerAid)?.client;
    if (aid === ownerAid) return { submit: () => this.bindCreationOwnerLocally(aid, ownerAid), approve: async () => {}, close() {} };
    const hasLocalOwner = this.listStoreAids().includes(ownerAid);
    const localBindingSupported = typeof (this.sdk!.AUNClient as unknown as { prototype?: { bindLocalSubaid?: unknown } }).prototype?.bindLocalSubaid === "function";
    const managerOwner = this.isBridgeAid(ownerAid)
      && this.bindings[ownerAid] === "manager"
      && hasLocalOwner
      && Boolean(client?.acceptOwnershipRequest);
    if (!hasLocalOwner) return undefined;
    if (!managerOwner && localBindingSupported) return {
      submit: () => this.bindCreationOwnerLocally(aid, ownerAid),
      approve: async () => {},
      close() {},
    };
    if (!managerOwner) return;
    let operationId: string | undefined;
    let received: (() => void) | undefined;
    const subscription = client!.on("ownership.request", payload => {
      const request = payload as Record<string, unknown> | null;
      if (request?.operation !== "bind" || request.action !== "bind.request" || request.owner_aid !== ownerAid || request.sub_aid !== aid || request.requester_aid !== aid || typeof request.operation_id !== "string") return;
      operationId ??= request.operation_id;
      received?.();
    });
    return {
      close: () => subscription.unsubscribe(),
      submit: async () => {
        const owner = await readAunOwnership(this.store!, client!, ownerAid);
        if (owner.type === "human") return this.bindCreationOwnerLocally(aid, ownerAid);
        if (owner.type !== "agent") throw new AunFsError("OWNERSHIP_CONFLICT", "自动批准要求管理员为 human 或 agent 类型");
        const subject = this.clients.get(aid)?.client;
        if (!subject?.bindOwneraid) throw new AunFsError("OWNERSHIP_REQUEST_UNCONFIRMED", "Owner 请求发送结果未确认：当前 AUN SDK 不支持 bindOwneraid");
        return subject.bindOwneraid(ownerAid);
      },
      approve: async () => {
        const verified = await readAunOwnership(this.store!, this.clients.get(aid)!.client, aid);
        if (verified.ownership.status === "consensus") return;
        if (verified.type !== "agent" || verified.declaredOwner !== ownerAid || verified.ownership.status !== "single_sided") throw new AunFsError("OWNERSHIP_CONFLICT", "新身份归属与创建申请不一致，管理员未自动批准");
        const owner = await readAunOwnership(this.store!, client!, ownerAid);
        if (owner.type === "human") return;
        if (owner.type !== "agent") throw new AunFsError("OWNERSHIP_CONFLICT", "自动批准要求管理员为 human 或 agent 类型");
        if (!operationId) await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 10_000);
          received = () => { clearTimeout(timer); resolve(); };
        });
        if (!operationId) return;
        // 只处理本次创建的 SDK 认证申请，离开事件回调后批准，避免阻塞 SDK 消息队列。
        if (!this.acceptingMessages || this.clients.get(ownerAid)?.client !== client || this.bindings[ownerAid] !== "manager") throw new AunFsError("OWNERSHIP_CONFLICT", "管理员身份已改变，未自动批准");
        const result = await client!.acceptOwnershipRequest!(operationId);
        if (!["pending", "completed"].includes(result.status)) throw new AunFsError("OWNERSHIP_UNAVAILABLE", "管理员批准归属申请未完成，请先核验当前归属");
        this.context?.logger.info("管理员已自动批准本次创建的归属申请", { aid, operationId });
      },
    };
  }

  private async bindCreationOwnerLocally(aid: string, ownerAid: string): Promise<AunOwnershipTask | undefined> {
    const store = this.store, context = this.context, subjectClient = this.clients.get(aid)?.client;
    const guard = () => {
      if (!this.acceptingMessages || this.context !== context || this.store !== store || !subjectClient
        || this.clients.get(aid)?.client !== subjectClient || !this.isBridgeAid(aid) || !this.listStoreAids().includes(ownerAid)) {
        throw new AunFsError("OWNERSHIP_UNAVAILABLE", "创建会话或本地身份已改变，未确认 Owner 绑定结果");
      }
    };
    guard();
    const verified = await readAunOwnership(store!, subjectClient!, aid);
    guard();
    if (verified.type !== "agent" || verified.declaredOwner !== ownerAid) throw new AunFsError("OWNERSHIP_CONFLICT", "新身份归属与创建申请不一致，未自动绑定");
    if (verified.ownership.status === "consensus") return undefined;
    if (verified.ownership.status !== "single_sided") throw new AunFsError("OWNERSHIP_CONFLICT", "新身份尚无匹配的初始 Owner 声明，未自动绑定");
    if (aid === ownerAid) {
      if (!subjectClient!.bindOwneraid) throw new AunFsError("OWNERSHIP_UNSUPPORTED", "当前 AUN SDK 不支持自身 Owner 绑定");
      // 同一身份的两个角色由 SDK 正式签署并提交 NS 验收，不向自己发送审批请求。
      const task = await subjectClient!.bindOwneraid(ownerAid);
      guard();
      if (!["pending", "completed"].includes(task.status)) throw new AunFsError("OWNERSHIP_UNAVAILABLE", `自身 Owner 绑定未完成：${task.code ?? task.status}${task.reason ? `：${task.reason}` : ""}`);
      ownerTaskOperation(task, "自身 Owner 绑定");
      this.context?.logger.info("本机 AID 已提交自身 Owner 归属绑定", { aid, operationId: task.operation_id });
      return task;
    }
    // 使用独立 slot 加载 Owner；SDK 自行用双方私钥和短连接签署，不占用 Owner 的业务连接。
    const ownerStore = this.newStore(`mab-create-owner-${randomUUID()}`);
    let ownerClient: InstanceType<AunSdk["AUNClient"]> | undefined;
    try {
      const loaded = ownerStore.load(ownerAid);
      if (!loaded.ok || !loaded.data) throw new AunFsError("OWNERSHIP_UNAVAILABLE", "本机 Owner 私钥加载失败，未执行自动绑定");
      ownerClient = new this.sdk!.AUNClient(loaded.data.aid);
      if (!ownerClient.bindLocalSubaid) throw new AunFsError("OWNERSHIP_UNSUPPORTED", "当前 AUN SDK 不支持本地 Owner 双边绑定");
      guard();
      const task = await ownerClient.bindLocalSubaid(subjectClient!);
      guard();
      if (!["pending", "completed"].includes(task.status)) throw new AunFsError("OWNERSHIP_UNAVAILABLE", `本地 Owner 绑定未完成：${task.code ?? task.status}${task.reason ? `：${task.reason}` : ""}`);
      ownerTaskOperation(task, "本地 Owner 绑定");
      // 调用方继续读取新鲜共识并同步名录，SDK 的 completed 不能单独作为成功依据。
      this.context?.logger.info("本机 Owner 已提交新 AID 的双边归属绑定", { aid, ownerAid, operationId: task.operation_id });
      return task;
    } finally {
      try { await ownerClient?.close(); }
      catch (error) { context?.logger.warn("关闭创建用 Owner 客户端失败", { error: safeError(error) }); }
      try { await ownerStore.close(); }
      catch (error) { context?.logger.warn("关闭创建用 Owner 密钥库失败", { error: safeError(error) }); }
    }
  }

  private async syncOwnerDirectory(aid: string, ownerAid: string): Promise<void> {
    const subClient = this.clients.get(aid)?.client;
    if (this.store?.resolve && subClient?.checkOwnershipConsensus) {
      const verified = await readAunOwnership(this.store, subClient, aid);
      if (verified.declaredOwner !== ownerAid) throw new AunFsError("OWNERSHIP_CONFLICT", "指定 Owner 与已验签的现有 Owner 不同，未同步名录");
      if (verified.ownership.status === "single_sided") throw new AunFsError("OWNERSHIP_PENDING", "归属仍为单边，尚待 Owner 确认；此状态不能单独证明绑定请求已发送，确认前暂不加入通信名录");
      if (verified.ownership.status !== "consensus") throw new AunFsError("OWNERSHIP_UNAVAILABLE", `Owner 归属尚未核验完成（${verified.ownership.status}），未同步名录`);
    }
    let client = this.ownerClients.get(ownerAid)?.client ?? this.clients.get(ownerAid)?.client;
    let temporary = false;
    if (!client) {
      const loaded = this.store?.load(ownerAid);
      if (!loaded?.ok || !loaded.data) throw new Error("Owner AID 不在本地密钥库，AID 已创建但无法同步 Owner 名录");
      // SDK load() 成功也可能只有公钥证书；list() 只返回持有有效私钥的身份。
      if (!this.listStoreAids().includes(ownerAid)) throw new Error("本机没有 Owner 的有效私钥，AID 已创建但无法在本机同步 Owner 名录");
      await this.prepareTrustRoots(ownerAid);
      const trusted = this.store?.load(ownerAid);
      if (!trusted?.ok || !trusted.data) throw new Error("Owner AID 加载失败，AID 已创建但无法同步 Owner 名录");
      client = new this.sdk!.AUNClient(trusted.data.aid);
      if (!client.storage) throw new Error("Owner AUN SDK 未提供 Storage，AID 已创建但无法同步名录");
      temporary = true;
      try { await client.connect({ connection_kind: "short", background_sync: false, auto_reconnect: false }); }
      catch (error) {
        try { await client.close(); }
        catch (closeError) { this.context?.logger.warn("关闭临时 Owner AUN 连接失败", { ownerAid, error: safeError(closeError) }); }
        throw error;
      }
    }
    try {
      if (!client.storage) throw new Error("Owner AUN 连接未提供 Storage，AID 已创建但无法同步名录");
      await addOwnerContact(client.storage, aid, ownerAid);
    } finally {
      if (temporary) {
        try { await client.close(); }
        catch (error) { this.context?.logger.warn("关闭临时 Owner AUN 连接失败", { error: safeError(error) }); }
      }
    }
  }

  private isBridgeAid(aid: string): boolean {
    return this.createdAids.has(aid) || this.legacyCreatedAids.has(aid);
  }

  private async persist(): Promise<void> {
    this.config.identities = [...this.identities].sort();
    this.config.created_aids = [...new Set([...this.createdAids, ...this.legacyCreatedAids])].sort();
    this.config.bindings = this.bindings;
    this.config.binding_times = this.bindingTimes;
    this.config.ability_selections = this.abilitySelections;
    this.config.ability_ledgers = this.abilityLedgers;
    this.config.ability_owners = this.abilityOwners;
    this.config.ability_owner_verifications = this.abilityOwnerVerifications;
    await mkdir(this.context!.dataDir, { recursive: true });
    await writeFile(join(this.context!.dataDir, "config.json"), `${JSON.stringify(this.config, null, 2)}\n`, { mode: 0o600 });
  }

  private async saveAbilityOwnerVerification(aid: string, ownerAid: string): Promise<void> {
    const pending = this.abilityOwnerVerificationWrites.get(aid);
    if (pending) return pending;
    if (this.isAbilityOwnerVerified(aid, ownerAid)) return;
    const operation = Promise.resolve().then(async () => {
      if (this.abilityOwners[aid] !== ownerAid) throw new Error("Provider 的 Owner 配置已改变");
      const previous = this.abilityOwnerVerifications[aid];
      this.abilityOwnerVerifications = { ...this.abilityOwnerVerifications, [aid]: ownerAid };
      try { await this.persist(); }
      catch (error) {
        if (previous === undefined) delete this.abilityOwnerVerifications[aid];
        else this.abilityOwnerVerifications[aid] = previous;
        throw error;
      }
    });
    this.abilityOwnerVerificationWrites.set(aid, operation);
    try { await operation; }
    finally { if (this.abilityOwnerVerificationWrites.get(aid) === operation) this.abilityOwnerVerificationWrites.delete(aid); }
  }

  private isAbilityOwnerVerified(aid: string, ownerAid: string): boolean {
    return !this.abilityOwnerVerificationWrites.has(aid) && this.abilityOwners[aid] === ownerAid && this.abilityOwnerVerifications[aid] === ownerAid;
  }

  async activate(context: PluginContext): Promise<void> {
    assertIndependentAunStore(context.dataDir);
    this.context = context;
    this.config = { ...context.config };
    this.identities.clear();
    this.legacyCreatedAids.clear();
    this.createdAids.clear();
    try {
      const created = JSON.parse(await readFile(join(context.dataDir, "..", "created-aids.json"), "utf8"));
      if (Array.isArray(created)) for (const aid of created) if (typeof aid === "string" && aidPattern.test(aid)) this.legacyCreatedAids.add(aid);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") context.logger.warn("读取旧版身份创建记录失败", { error: safeError(error) });
    }
    for (const aid of Array.isArray(this.config.created_aids) ? this.config.created_aids : []) {
      if (typeof aid === "string" && aidPattern.test(aid)) this.createdAids.add(aid);
    }
    // 禁用名单只做字符串级校验：历史上可能已经登记过不合当前 AID 口径的名字，仍需能被识别并跳过。
    this.disabledAids = new Set((Array.isArray(this.config.disabled_aids) ? this.config.disabled_aids : [])
      .filter((aid): aid is string => typeof aid === "string" && aid.length > 0));
    for (const key of ["aid", "owner_aid", "aun_path", "encryption_seed", "root_ca_path", "allow_from"]) {
      if (this.config[key] !== undefined && typeof this.config[key] !== "string") throw new Error(`${key} 必须是字符串`);
    }
    if (this.config.verify_ssl !== undefined && typeof this.config.verify_ssl !== "boolean") throw new Error("verify_ssl 必须是布尔值");
    if (this.config.owner_watch_aids !== undefined && (!Array.isArray(this.config.owner_watch_aids) || !this.config.owner_watch_aids.every(aid => typeof aid === "string" && aidPattern.test(aid)))) throw new Error("owner_watch_aids 必须是有效 Owner AID 数组");
    if (this.config.delivery_mode !== undefined && !["fanout", "queue"].includes(String(this.config.delivery_mode))) throw new Error("delivery_mode 只能是 fanout 或 queue");
    if (this.config.aid && !aidPattern.test(String(this.config.aid))) throw new Error("AID 格式无效");
    if (this.config.owner_aid && !aidPattern.test(String(this.config.owner_aid))) throw new Error("Owner AID 格式无效");
    this.ingress ??= context.ingress;
    if (!this.ingress) throw new Error("运行时未提供通道消息入口");
    this.sdk ??= await loadSdk();
    const requestedHome = this.config.aun_path as string | undefined;
    const candidate = requestedHome?.trim() || process.env.AUN_HOME?.trim();
    const migration = await migrateAunHome(this.config, [...this.createdAids, ...this.legacyCreatedAids]);
    this.identityHome = migration.path;
    this.identityHomeSource = candidate && !isForeignIdentityPath(candidate) ? requestedHome?.trim() ? "config" : "AUN_HOME" : "default";
    if (migration.changed) context.logger.info("AUN 身份目录已迁入独立目录，旧外部库仅迁移本工程创建账本中的身份", { path: this.identityHome });
    assertIndependentAunStore(this.path());
    await mkdir(this.path(), { recursive: true });
    this.bridgeBindingUnavailable = false;
    try { this.bridgeBindings = await BridgeBindingStore.open(join(context.dataDir, "bridge-bindings.json")); }
    catch (error) {
      this.bridgeBindings = undefined;
      this.bridgeBindingUnavailable = true;
      context.logger.error("AUN 管家绑定账本不可读，已停止全部 AUN 到 manager 的新派发", { error: safeError(error) });
    }
    this.ownerProof.clear();
    this.abilityApprovalViews.clear();
    this.abilityAuditUnavailable = false;
    try { this.abilityOperations = await AbilityOperationStore.open(join(context.dataDir, "ability-operations.json")); }
    catch (error) {
      this.abilityOperations = undefined;
      this.abilityAuditUnavailable = true;
      context.logger.error("AUN Ability 操作账本不可读，已停用 Ability 发布与执行；普通聊天仍可用", { code: "operation_store_corrupt", error: safeError(error) });
    }
    this.taskInteractions = new AunTaskInteractions(context.dataDir);
    try { this.peerMessages = await AunPeerMessagingStore.open(join(context.dataDir, "peer-requests.json"), {
      onRecord: async record => {
        try { await context.recordPeerCall?.(record, this.bindings[record.selfAid]); }
        catch (error) { context.logger.error("通话记录同步失败，原始对端请求账本仍保留", { requestId: record.requestId, selfAid: record.selfAid, peerAid: record.peerAid, error: safeError(errorDetails(error)) }); }
      },
      onStage: (level, message, fields) => context.logger[level](message, fields),
    }); }
    catch (error) {
      this.peerMessages = undefined;
      context.logger.error("AUN 对端消息账本不可读，已停止对端发送与查询；普通聊天仍可用", { error: safeError(error) });
    }
    this.store = this.newStore();
    const localAids = new Set(this.listStoreAids(undefined, true));
    const present = (aid: string) => localAids.has(aid) || existsSync(join(this.path(), "AIDs", aid));
    const watchedOwners = this.config.owner_watch_aids as string[] | undefined;
    this.config.owner_watch_aids = watchedOwners?.filter(present);
    let removedMissingIdentity = Boolean(watchedOwners?.some(aid => !present(aid)));
    for (const created of [this.createdAids, this.legacyCreatedAids]) {
      for (const aid of created) if (!present(aid)) { created.delete(aid); removedMissingIdentity = true; }
    }
    try { this.ccMirrorStore = await CcTunnelMirrorStore.open(join(context.dataDir, "cc-tunnel-mirror.json")); }
    catch (error) { this.ccMirrorStore = undefined; context.logger.error("Claude 镜像账本不可用，已停用自动同步", { error: safeError(error) }); }
    this.ccMirrorTimer = setInterval(() => { void this.pollCcMirrors(); }, 2_000);
    this.ccMirrorTimer.unref?.();
    this.nativeTopics = new AunNativeTopics(context);
    this.threads = new AunThreadService(new AunThreadStore(join(context.dataDir, "threads.json")), {
      plugin: aid => this.bindings[aid],
      association: aid => this.bindingTimes[aid] ?? "",
      nativeOwner: aid => this.threadOwner(aid),
      nativeRecent: async (threadContext, operation) => {
        const { self, peer } = threadContext, agentPlugin = this.bindings[self], association = this.bindingTimes[self] ?? "";
        const nativeTopics = this.nativeTopics, pluginContext = this.context;
        if (!peer || !agentPlugin || !nativeTopics || !pluginContext
          || !pluginContext.listPluginAbilities || !pluginContext.callPluginAbility || !this.clients.has(self)) return;
        const guard = async () => {
          await operation?.guard?.();
          if (this.context !== pluginContext || this.nativeTopics !== nativeTopics || !this.acceptingMessages
            || !this.clients.has(self) || this.bindings[self] !== agentPlugin || (this.bindingTimes[self] ?? "") !== association
            || await this.threadOwner(self) !== peer) throw new AunThreadError("NOT_ALLOWED", "原生话题目录期间 Owner 或身份关联已变化");
        };
        await guard();
        const nativeContext = { agentPlugin, providerAid: self, callerAid: peer, association }, signal = AbortSignal.timeout(30_000);
        const capabilities = await nativeTopics.capabilities(nativeContext, signal);
        await guard();
        const readOnly = agentPlugin === "cc-tunnel" && capabilities.recent && capabilities.read;
        if ((!capabilities.recent || !capabilities.switch || !capabilities.run) && !readOnly) return;
        const startGuard = () => {
          if (this.context !== pluginContext || this.nativeTopics !== nativeTopics || !this.acceptingMessages
            || !this.clients.has(self) || this.bindings[self] !== agentPlugin || (this.bindingTimes[self] ?? "") !== association
            || pluginContext.pluginStatus(agentPlugin) !== "ready") throw Object.assign(new AunThreadError("NOT_ALLOWED", "原生话题目录启动前身份关联已变化"), { code: "provider_invalidated" });
        };
        return nativeTopics.recent(nativeContext, 50, signal, guard, startGuard, readOnly ? ["agent/task/recent"] : undefined);
      },
      ...(context.runtime?.controlUrl ? { bindings: async () => {
        const result = await this.controlPayload("/api/sessions", "GET", undefined, 16 * 1024 * 1024);
        if (!Array.isArray(result.sessions) || result.sessions.some((r: any) => !r || [r.source, r.agentPlugin, r.sessionId, r.updatedAt].some(v => typeof v !== "string"))) throw new AunThreadError("INVALID_STATE", "本机会话目录结构无效");
        return result.sessions as ThreadBinding[];
      } } : {}),
      send: async (aid, peer, payload) => {
        const sent = await this.callAunWithRecovery(aid, { to: peer, payload, encrypt: true }) as { status?: string } | undefined;
        if (!sent?.status || !successfulSendStatuses.has(sent.status)) throw new AunThreadError("SEND_FAILED", "话题事件尚未取得投递确认");
      },
      retired: record => {
        const source = JSON.stringify([record.self, record.peer, isTopicId(record.threadId) ? record.threadId : ""]);
        if (this.pendingThreadSessions.get(source) !== record.sessionId) return;
        this.pendingMessages.delete(source);
        this.pendingThreadSessions.delete(source);
        this.queueCancellations.get(source)?.abort(new Error("话题已删除"));
        this.queueCancellations.delete(source);
      },
    });
    try { this.ownedProfiles = await OwnedProfileSync.open(join(context.dataDir, "owned-profiles.json"), (ownerAid, event) => this.refreshOwnedProfile(ownerAid, event)); }
    catch (error) { context.logger.error("Owner 资料同步账本不可读，已停用资料同步；普通聊天仍可用", { error: safeError(error) }); }
    for (const [method, path, handler] of [
      ["POST", "/api/plugins/aun/aid", this.createAid],
      ["GET", "/api/plugins/aun/identities", this.listIdentities],
      ["POST", "/api/plugins/aun/bind", this.bindAgent],
      ["POST", "/api/plugins/aun/unbind", this.unbindAgent],
      ["POST", "/api/plugins/aun/settings", this.saveSettings],
      ["GET", "/api/plugins/aun/abilities", this.listAbilities],
      ["POST", "/api/plugins/aun/abilities/publish", this.publishAbilities],
      ["POST", "/api/plugins/aun/abilities/owner-challenge", this.challengeAbilityOwner],
      ["GET", "/api/plugins/aun/abilities/pending", this.pendingAbilityOperations],
      ["POST", "/api/plugins/aun/abilities/confirm", this.confirmAbilityOperation],
      ["GET", "/api/plugins/aun/abilities/grants", this.listAbilityGrants],
      ["POST", "/api/plugins/aun/abilities/grants/revoke", this.revokeAbilityGrant],
      ["GET", "/api/plugins/aun/commands", this.listCommands],
      ["POST", "/api/plugins/aun/commands", this.runCommand],
      ["GET", FS_TRANSFER_PATH, this.fsTransfer],
      ["PUT", FS_TRANSFER_PATH, this.fsTransfer],
      ...(["", "/app.js", "/style.css"].map((suffix) => ["GET", `/abweb/channels/aun${suffix}`, this.servePage] as const)),
    ] as const) { const dispose = context.http.register({ method, path, handler }); if (typeof dispose === "function") this.unregister.push(dispose); }
    this.aid = typeof this.config.aid === "string" ? this.config.aid.trim() : "";
    this.bindings = this.config.bindings && typeof this.config.bindings === "object" && !Array.isArray(this.config.bindings) ? { ...this.config.bindings as Record<string, string> } : {};
    this.bindingTimes = this.config.binding_times && typeof this.config.binding_times === "object" && !Array.isArray(this.config.binding_times) ? { ...this.config.binding_times as Record<string, string> } : {};
    this.abilitySelections = this.config.ability_selections && typeof this.config.ability_selections === "object" && !Array.isArray(this.config.ability_selections)
      ? Object.fromEntries(Object.entries(this.config.ability_selections as Record<string, unknown>).map(([aid, paths]) => [aid, Array.isArray(paths) ? paths.filter((path): path is string => typeof path === "string") : []])) : {};
    this.abilityLedgers = this.config.ability_ledgers && typeof this.config.ability_ledgers === "object" && !Array.isArray(this.config.ability_ledgers)
      ? this.config.ability_ledgers as Record<string, AbilityPublicationLedger> : {};
    const owners = this.config.ability_owners;
    if (owners !== undefined && (!owners || typeof owners !== "object" || Array.isArray(owners)
      || Object.entries(owners).some(([provider, owner]) => !aidPattern.test(provider) || typeof owner !== "string" || !aidPattern.test(owner)))) throw new Error("ability_owners 必须按 Provider AID 配置有效的 Owner AID");
    this.abilityOwners = { ...owners as Record<string, string> | undefined };
    const verifications = this.config.ability_owner_verifications;
    if (verifications !== undefined && (!verifications || typeof verifications !== "object" || Array.isArray(verifications)
      || Object.entries(verifications).some(([provider, owner]) => !aidPattern.test(provider) || typeof owner !== "string" || !aidPattern.test(owner)))) throw new Error("ability_owner_verifications 必须按 Provider AID 配置有效的 Owner AID");
    const persistedVerifications = { ...verifications as Record<string, string> | undefined };
    this.abilityOwnerVerifications = Object.fromEntries(Object.entries(persistedVerifications).filter(([provider, owner]) => this.abilityOwners[provider] === owner));
    const staleOwnerVerification = Object.keys(this.abilityOwnerVerifications).length !== Object.keys(persistedVerifications).length;
    for (const aid of Array.isArray(this.config.identities) ? this.config.identities : []) {
      if (typeof aid === "string" && aidPattern.test(aid)) this.identities.add(aid);
    }
    if (this.aid) this.identities.add(this.aid);
    let removedExternalIdentity = false;
    // 升级时先清理本地接管记录，不能为撤销旧发布而再次连接外部身份。
    for (const aid of new Set([...this.identities, ...Object.keys(this.bindings), ...Object.keys(this.bindingTimes), ...Object.keys(this.abilitySelections), ...Object.keys(this.abilityOwners), ...Object.keys(this.abilityOwnerVerifications)])) {
      if (this.isBridgeAid(aid)) continue;
      await this.invalidateAbilityOperations(aid);
      this.identities.delete(aid);
      delete this.bindings[aid];
      delete this.bindingTimes[aid];
      delete this.abilitySelections[aid];
      delete this.abilityOwners[aid];
      delete this.abilityOwnerVerifications[aid];
      if (this.aid === aid) this.config.aid = this.aid = "";
      removedExternalIdentity = true;
      context.logger.info("AUN 已解除不在独立身份库中的旧关联，不再加载该身份", { aid });
    }
    if (staleOwnerVerification || removedExternalIdentity || removedMissingIdentity || migration.changed) await this.persist();
    this.menu = new AunMenu(context.dataDir, {
      target: aid => this.acceptingMessages && this.bindings[aid] && this.clients.has(aid)
        ? JSON.stringify([this.bindings[aid], this.bindingTimes[aid] ?? ""]) : undefined,
      baseagent: aid => aunBaseagentId(this.bindings[aid]),
      runtime: (aid, includeCatalog, provider) => this.runtimeMenuSnapshot(aid, includeCatalog, provider),
      runtimeUpdate: (aid, ownerAid, request, authorized) => this.runtimeMenuUpdate(aid, ownerAid, request, authorized),
      ability: (aid, ownerAid, request, authorized) => this.handleAbilityApprovalMenu(aid, ownerAid, request, authorized),
      thread: async (aid, ownerAid, request, operationKey, authorized) => {
        const target = this.bindings[aid], bindingTime = this.bindingTimes[aid];
        const guard = async () => {
          if (!authorized() || !this.acceptingMessages || this.bindings[aid] !== target || this.bindingTimes[aid] !== bindingTime
            || await this.threadOwner(aid) !== ownerAid) throw new AunThreadError("NOT_ALLOWED", "话题操作期间身份归属或关联发生变化");
        };
        await guard();
        const result = await threadMenu(this.threads!, request, { self: aid, peer: ownerAid,
          ...(typeof request.thread_id === "string" ? { threadId: request.thread_id } : {}) }, { key: operationKey || undefined, guard });
        await guard(); return result;
      },
      log: (message, fields) => context.logger.info(message, fields),
      internalPeerOwner: (aid, peer) => this.resolveAunOwner(peer, aid),
      internalPeers: () => Object.keys(this.bindings),
      contactChange: async (aid, peer, ownerAid, target, action, revision, guard) => {
        await guard();
        const binding = await this.friendBinding(aid);
        if (binding.ownerAid !== ownerAid || binding.association !== target) throw new FriendError("CONTACT_CONFLICT", "联系人 Owner 或关联已变化");
        if (!this.friends) throw new FriendError("FRIEND_UNAVAILABLE", "联系人服务尚未就绪");
        const result = await this.friends.changeContact(aid, peer, action, { ownerAid, relationVersion: binding.relationVersion, association: target, expectedAccessRevision: revision });
        await guard();
        if (result.phase !== "completed") throw new FriendError("CONTACT_MANAGEMENT_UNCONFIRMED", "关系已限制，管理撤权仍待确认，请查询原联系人操作");
        return this.menu!.friendSnapshot(aid, ownerAid, target);
      },
      contactQuery: (aid, ownerAid, request, authorized) => this.contactMenuQuery(aid, ownerAid, request, authorized),
      contactAction: (aid, ownerAid, request, authorized) => this.contactMenuAction(aid, ownerAid, request, authorized),
      owner: async aid => {
        try { return await this.threadOwner(aid); }
        catch (error) {
          if (error instanceof AunFsError && error.code === "OWNERSHIP_UNAVAILABLE") throw error;
          return "";
        }
      },
      directory: async (aid, ownerAid) => {
        const client = this.ownerClients.get(ownerAid)?.client ?? this.clients.get(ownerAid)?.client ?? this.clients.get(aid)?.client;
        if (!client?.storage) throw new Error("Owner 名录读取不可用");
        return readOwnerDirectory(client.storage, ownerAid);
      },
      send: (aid, params) => this.callAunWithRecovery(aid, params),
      allowFrom: () => typeof this.config.allow_from === "string" ? this.config.allow_from : undefined,
      agentmd: async (aid, raw) => {
        const response = await this.agentMdMenu.handle(raw, aid, this.agentMdPort(aid), true);
        if (!response) throw new Error("名片请求无效");
        return response;
      },
    });
    await this.menu.load();
    this.friendManagement = new FriendManagementGrants(context.dataDir, {
      snapshot: binding => this.friendManagementSnapshot(binding),
      generation: (binding, peer) => this.menu!.friendSnapshot(binding.aid, binding.ownerAid, binding.association).contactGeneration[peer] ?? 0,
      patch: (binding, revision, peers, guard) => this.patchFriendManagement(binding, revision, peers, guard),
    });
    await this.friendManagement.load();
    this.contactOwnerPolicies = new ContactOwnerPolicies(context.dataDir, {
      binding: aid => this.friendBinding(aid),
      connection: aid => this.contactConnection(aid),
      send: (from, to, payload, params, guard) => this.sendFriendControl(from, to, payload, params, guard),
      queryTarget: (binding, peer, operationId, guard) => this.contactTargetSnapshot(binding, peer, operationId, guard),
      applyTarget: (binding, intent, guard) => this.applyOwnerContactTarget(binding, intent, guard),
      ownerSources: (binding, peer) => this.contactOwnerSources(binding, peer),
    });
    await this.contactOwnerPolicies.load();
    this.friends = new AunFriends(context.dataDir, {
      agents: () => Object.entries(this.bindings).map(([aid, pluginId]) => ({ aid, pluginId })),
      binding: aid => this.friendBinding(aid), peerOwner: (peer, viaAid) => this.resolveAunOwner(peer, viaAid), menu: this.menu,
      runContact: (aid, run) => this.runContact(aid, run),
      grantManagement: (binding, peer, guard, source) => {
        if (!source || !this.friendManagement) throw new FriendError("CONTACT_MANAGEMENT_UNAVAILABLE", "好友管理授权来源尚未就绪");
        return this.friendManagement.grant(binding, peer, guard, source);
      },
      revokeManagement: (binding, peer, generation, guard) => {
        if (!this.friendManagement) throw new FriendError("CONTACT_MANAGEMENT_UNAVAILABLE", "管理授权来源账本尚未就绪");
        return this.friendManagement.revoke(binding, peer, generation, guard);
      },
      authorizeOwnerContact: (binding, peer, action, authorization, guard) => this.authorizeOwnerContact(binding, peer, action, authorization, guard),
      contactApplied: async (binding, peer, _action, operationId, guard, authorization) => {
        if (authorization) return;
        const snapshot = this.menu!.friendSnapshot(binding.aid, binding.ownerAid, binding.association);
        if (!this.contactOwnerPolicies) throw new FriendError("CONTACT_OWNER_SYNC_REQUIRED", "Owner 联系人授权账本尚未就绪");
        const sources = this.menu!.contactRestrictions(binding.aid, binding.ownerAid, peer);
        const inherited = this.contactOwnerPolicies.currentPolicy(binding, peer)?.restrictions.filter(value => ["owner_directory", "channel_rule"].includes(value.restriction_source)) ?? [];
        for (const source of inherited) if (!sources.some(value => value.restriction_source === source.restriction_source)) sources.push(source);
        await this.contactOwnerPolicies.recordAppliedWithinContact(binding, peer, !!sources.length, snapshot.contactGeneration[peer] ?? 0,
          sources, guard, { accessRevision: snapshot.accessRevision, operationId });
      },
      autoReject: (binding, input, guard) => this.autoRejectFriend(binding, input, guard),
      verifyResult: async (target, viaAid, responder, relationVersion) => {
        const connection = this.clients.get(viaAid), store = this.store;
        if (!connection || !store) return false;
        const snapshot = await readAunOwnership(store, connection.client, target);
        if (!this.acceptingMessages || this.store !== store || this.clients.get(viaAid) !== connection) return false;
        if (snapshot.type === "human") return responder === target && relationVersion === undefined && snapshot.ownership.status === "not_applicable";
        return snapshot.ownership.status === "consensus" && snapshot.ownership.lock === "locked" && snapshot.ownership.owner_aid === responder && snapshot.ownership.relation_version === relationVersion;
      },
      send: (from, to, payload, params, guard) => this.sendFriendControl(from, to, payload, params, guard),
      log: (message, fields) => context.logger.info(message, fields),
    });
    await this.friends.load();
    this.acceptingMessages = true;
    this.replyDeliveryTimer = setInterval(() => { void this.flushReplyDeliveries(); }, 2_000);
    this.replyDeliveryTimer.unref?.();
    this.codexSyncTimer = setInterval(() => { void this.restoreCodexSyncs(); }, 2_000);
    this.codexSyncTimer.unref?.();
    // 只订阅本工程创建并明确关联 Agent 的身份。
    for (const aid of Object.keys(this.bindings)) {
      const target = this.bindings[aid];
      if (this.disabledAids.has(aid)) { context.logger.info("AUN 跳过已禁用的身份，不连接也不收发消息", { aid }); continue; }
      if (!target || !context.pluginStatus(target)) {
        context.logger.warn("AUN 跳过目标插件不存在的旧绑定，未连接身份", { aid, agentPlugin: target });
        if (target && aidPattern.test(aid)) this.pendingBindings.set(aid, { pluginId: target, bindingTime: this.bindingTimes[aid] });
        continue;
      }
      if (context.pluginStatus(target) !== "ready") context.logger.warn("AUN 恢复已有显式绑定，目标插件尚未就绪；关联保持不变", { aid, agentPlugin: target, status: context.pluginStatus(target) });
      if (aidPattern.test(aid)) {
        await this.connectAid(aid);
        if (target === "manager" && this.clients.has(aid)) await this.ensureBridgeAgentMd(aid);
      }
    }
    void this.flushContacts();
    this.friendsTimer = setInterval(() => { void this.flushContacts(); }, 30_000);
    this.friendsTimer.unref?.();
    if (this.ownedProfiles) {
      try { await this.retryOwnedProfiles(); }
      catch (error) { context.logger.warn("Owner 资料同步恢复失败，将继续重试；普通聊天仍可用", { stage: "恢复资料同步账本", error: safeError(error) }); }
    }
    this.ownedProfileTimer = setInterval(() => {
      void this.restorePendingBindings().catch(error => context.logger.warn("AUN 原绑定连接恢复失败", { error: safeError(error) }));
      if (this.ownedProfiles) void this.retryOwnedProfiles().catch(error => context.logger.warn("Owner 资料同步重试失败", { stage: "持久化资料同步结果", error: safeError(error) }));
      void this.retryBridgeAgentMd();
    }, 30_000);
    this.ownedProfileTimer.unref();
  }

  private restorePendingBindings(): Promise<void> {
    if (this.bindingRecovery) return this.bindingRecovery;
    const context = this.context;
    if (!context || !this.acceptingMessages) return Promise.resolve();
    return this.bindingRecovery = Promise.resolve().then(async () => {
      for (const [aid, pending] of this.pendingBindings) {
        if (!this.acceptingMessages || this.context !== context) return;
        const sameBinding = () => this.bindings[aid] === pending.pluginId && this.bindingTimes[aid] === pending.bindingTime
          && !this.disabledAids.has(aid) && this.isBridgeAid(aid);
        if (this.bindingAids.has(aid) || this.unbindingAids.has(aid)) continue;
        if (!sameBinding() || this.clients.has(aid)) { this.pendingBindings.delete(aid); continue; }
        if (context.pluginStatus(pending.pluginId) !== "ready"
          || pending.error && !isTransientAunConnectionFailure(pending.error)) continue;
        const current = () => this.acceptingMessages && this.context === context && sameBinding() && context.pluginStatus(pending.pluginId) === "ready";
        this.bindingAids.add(aid);
        try {
          context.logger.info("AUN 目标插件已就绪，恢复原身份连接", { aid, agentPlugin: pending.pluginId });
          pending.error = await this.connectAid(aid, current);
          if (!current()) { pending.error = undefined; continue; }
          if (pending.error) continue;
          this.pendingBindings.delete(aid);
          context.logger.info("AUN 补装目标的原身份连接已恢复，关联及关联时间保持不变", { aid, agentPlugin: pending.pluginId });
        } finally {
          this.bindingAids.delete(aid);
          if (current()) this.subscribeAid(aid);
        }
        if (pending.pluginId === "manager") await this.ensureBridgeAgentMd(aid);
      }
    }).finally(() => { this.bindingRecovery = undefined; });
  }

  private async ensureBridgeAgentMd(aid: string): Promise<void> {
    if (this.bindings[aid] !== "manager" || !this.clients.has(aid) || !this.isBridgeAid(aid)) return;
    const pending = this.bridgeAgentMdTasks.get(aid);
    if (pending) return pending;
    const association = this.bindingTimes[aid];
    const task = (async () => {
      try {
        const port = this.agentMdPort(aid);
        const current = () => port.current() && this.bindingTimes[aid] === association && this.bindings[aid] === "manager";
        const result = await this.agentMdMenu.ensureLocalProfile(aid, frontmatter => bridgeAgentMdProfile(aid, frontmatter), { ...port, current }) as { published: boolean };
        if (!current()) throw new Error("名片发布期间 Bridge 关联已改变");
        this.bridgeAgentMd.set(aid, { status: "ready" });
        this.context?.logger.info(result.published ? "Bridge 名片用途已发布并验签读回，Owner 名录由 Owner 端同步" : "Bridge 名片已包含标准名称与用途，无需重复发布", { aid });
      } catch (error) {
        if (this.acceptingMessages && this.bindings[aid] === "manager") {
          this.bridgeAgentMd.set(aid, { status: "pending", message: safeError(error) });
          this.context?.logger.warn("Bridge 名片用途发布未完成，关联已保留，稍后重试或使用 aba aun agentmd 更新", { aid, error: safeError(error) });
        }
      }
    })();
    this.bridgeAgentMdTasks.set(aid, task);
    try { await task; } finally { this.bridgeAgentMdTasks.delete(aid); }
  }

  private async retireBridgeAgentMd(aid: string): Promise<void> {
    await this.bridgeAgentMdTasks.get(aid);
    this.bridgeAgentMd.delete(aid);
    try {
      const port = this.agentMdPort(aid);
      await this.agentMdMenu.ensureLocalProfile(aid, frontmatter => retiredBridgeAgentMdProfile(aid, frontmatter), port);
      // 本地关联提交失败时仍由重试恢复现有管理用途；成功解绑后会自动清除该状态。
      this.bridgeAgentMd.set(aid, { status: "pending", message: "管理用途已撤下，等待本地关联提交" });
    } catch (error) {
      this.bridgeAgentMd.set(aid, { status: "pending", message: safeError(error) });
      throw new Error(`旧 Bridge 管理用途尚未撤下，关联保持不变：${safeError(error)}`);
    }
  }

  private async retryBridgeAgentMd(): Promise<void> {
    if (!this.acceptingMessages) return;
    for (const [aid, state] of this.bridgeAgentMd) {
      if (this.bindings[aid] !== "manager" || !this.clients.has(aid)) { this.bridgeAgentMd.delete(aid); continue; }
      if (state.status === "pending") await this.ensureBridgeAgentMd(aid);
    }
  }

  private async retryOwnedProfiles(): Promise<void> {
    if (this.ownedProfileRetry) return this.ownedProfileRetry;
    const run = (async () => {
      for (const ownerAid of new Set(this.config.owner_watch_aids as string[] | undefined)) {
        if (!this.acceptingMessages) return;
        if (!this.ownerClients.has(ownerAid)) await this.connectOwner(ownerAid);
      }
      if (this.acceptingMessages) await this.ownedProfiles?.retry();
    })();
    this.ownedProfileRetry = run;
    try { await run; } finally { this.ownedProfileRetry = undefined; }
  }

  private async connectOwner(ownerAid: string): Promise<void> {
    try {
      await this.prepareTrustRoots(ownerAid);
      this.ownerStore ??= this.newStore("mab-owned-profiles");
      const loaded = this.ownerStore.load(ownerAid);
      if (!loaded.ok || !loaded.data) throw new Error("Owner AID 不在本地密钥库，无法监听资料变更");
      const client = new this.sdk!.AUNClient(loaded.data.aid, { daemon_mode: "self" });
      const subscription = client.on("owned_agentmd.changed", payload => this.onOwnedProfile(ownerAid, payload));
      const connection: AunConnection = { client, subscription };
      this.ownerClients.set(ownerAid, connection);
      this.watchConnection(ownerAid, connection);
      try { await client.connect(receiveConnectionOptions); }
      catch (error) {
        this.ownerClients.delete(ownerAid);
        this.stopConnectionRecovery(connection);
        subscription.unsubscribe();
        try { await client.close(); }
        catch (closeError) { this.context?.logger.warn("Owner 资料监听连接失败后的关闭也失败", { ownerAid, error: safeError(closeError) }); }
        throw error;
      }
      this.context?.logger.info("Owner 资料监听已连接", { ownerAid });
    } catch (error) { this.context?.logger.warn("Owner 资料监听连接失败", { ownerAid, stage: "连接 Owner", error: safeError(error) }); }
  }

  private async onOwnedProfile(ownerAid: string, payload: unknown): Promise<void> {
    if (!this.acceptingMessages || !this.ownedProfiles) throw new Error("Owner 资料同步尚未就绪");
    try { await this.ownedProfiles.handle(ownerAid, payload); }
    catch (error) {
      this.context?.logger.warn("Owner 资料事件处理失败，未确认完成", { ownerAid, stage: "持久化并处理资料事件", error: safeError(error) });
      throw error;
    }
  }

  private async refreshOwnedProfile(ownerAid: string, event: OwnedAgentMdChange): Promise<void> {
    let stage = "读取最新名片及归属";
    try {
      const client = this.ownerClients.get(ownerAid)?.client ?? this.clients.get(ownerAid)?.client;
      if (!client?.storage || !this.store) throw new Error("Owner 当前未连接或 Storage 不可用，保留待同步事件");
      const verified = await readAunOwnership(this.store, client, event.aid);
      if (verified.ownership.status !== "consensus") throw new Error(`归属尚未确认：${verified.ownership.status}`);
      if (verified.ownership.owner_aid !== ownerAid) {
        this.context?.logger.info("名片已不属于原 Owner，取消旧名录同步", { ownerAid, aid: event.aid, eventId: event.event_id });
        return;
      }
      const card = verified.agentMd;
      const signedAt = Number(card.signature?.timestamp);
      if (!card.etag || !Number.isSafeInteger(signedAt) || signedAt < 0) throw new Error("已验证名片缺少有效 ETag 或签名时间");
      const document = parseDocument(card.content!.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)![1], { uniqueKeys: true }).toJS({ maxAliasCount: 0 });
      stage = "写入 Owner 名录";
      if (document.description !== undefined && typeof document.description !== "string") throw new Error("名片 description 类型无效");
      if (document.exttype !== undefined && typeof document.exttype !== "string") throw new Error("名片 exttype 类型无效");
      if (document.tags !== undefined && (!Array.isArray(document.tags) || document.tags.some((tag: unknown) => typeof tag !== "string"))) throw new Error("名片 tags 类型无效");
      const tags = document.tags as string[] | undefined;
      await addOwnerContact(client.storage, event.aid, ownerAid, Date.now(), { name: typeof document.name === "string" ? document.name : undefined, type: verified.type, signedAt, etag: card.etag,
        description: typeof document.description === "string" ? document.description : undefined,
        exttype: typeof document.exttype === "string" ? document.exttype : undefined,
        tags });
      this.context?.logger.info("Owner 名片资料已同步", { ownerAid, aid: event.aid, eventId: event.event_id, etag: card.etag });
    } catch (error) {
      this.context?.logger.warn("Owner 名片资料同步失败，将重试", { ownerAid, aid: event.aid, eventId: event.event_id, stage, error: safeError(error) });
      throw error;
    }
  }

  private subscribeAid(aid: string): void {
    const connection = this.clients.get(aid);
    if (!connection || !this.bindings[aid] && !this.peerMessages) return;
    connection.subscription ??= connection.client.on("message.received", (payload) => {
      if (this.clients.get(aid) === connection) return this.enqueueMessage(payload, aid, !this.bindings[aid]);
    });
    this.subscribeGroups(aid, connection);
    this.refreshGroups(aid, connection);
  }

  private groupBindingCurrent(aid: string, connection: AunConnection): boolean {
    return this.acceptingMessages && this.clients.get(aid) === connection && Boolean(this.bindings[aid])
      && !this.bindingAids.has(aid) && !this.unbindingAids.has(aid) && !this.disabledAids.has(aid);
  }

  private trackGroupWork(aid: string, work: Promise<void>, kind: "邀请" | "消息" | "游标"): void {
    this.inboundMessages.add(work);
    const stage = { 邀请: "核对群邀请", 消息: "处理群消息", 游标: "核对群目录" }[kind];
    void work.catch(error => this.context?.logger.warn(`AUN 群${kind}处理失败`, {
      aid, stage, ...(kind === "游标" ? {} : { error: safeError(errorDetails(error)) }),
    }))
      .finally(() => this.inboundMessages.delete(work));
  }

  private subscribeGroups(aid: string, connection: AunConnection): void {
    if (connection.groupSubscriptions || !this.bindings[aid] || !this.sdk?.normalizeGroupAid) return;
    const options = { aid, client: connection.client,
      current: () => this.groupBindingCurrent(aid, connection), normalizeGroupAid: this.sdk.normalizeGroupAid,
      log: (message: string, fields: Record<string, unknown>) => this.context?.logger.info(message, fields),
    };
    connection.groupInvites = new AunGroupInvites(options);
    const cursors = connection.groupCursors = new AunGroupCursors({
      ...options, current: () => options.current() && connection.client.state === "ready" && this.bindings[aid] !== "manager",
    });
    const subscriptions: NonNullable<AunConnection["groupSubscriptions"]> = [];
    connection.groupSubscriptions = subscriptions;
    // 直接入群的事件可能已在 SDK 事件游标之前，原始通知只触发成员游标查询。
    subscriptions.push(connection.client.on("_raw.group.changed", payload => {
      const work = cursors.onGroupChanged(payload);
      if (work) this.trackGroupWork(aid, work, "游标");
    }));
    for (const event of ["_raw.group.message_created", "_raw.group.v2.message_created"]) {
      subscriptions.push(connection.client.on(event, payload => {
        this.context?.logger.info("AUN SDK 群消息推送", { aid, ...aunGroupLogFields(payload), stage: "SDK原始推送", event });
      }));
    }
    subscriptions.push(connection.client.on("group.invite_received", () => { this.refreshGroupInvites(aid, connection); }));
    subscriptions.push(connection.client.on("group.message_created", payload => {
      this.trackGroupWork(aid, this.receiveGroupMessage(payload, aid, connection), "消息");
    }));
    subscriptions.push(connection.client.on("group.message_undecryptable", payload => {
      this.context?.logger.warn("AUN SDK 报告群消息解密失败", { aid, ...aunGroupLogFields(payload), stage: "SDK解密" });
    }));
  }

  private refreshGroups(aid: string, connection: AunConnection): void {
    if (!this.groupBindingCurrent(aid, connection) || connection.client.state !== undefined && connection.client.state !== "ready") return;
    if (connection.groupReady) return;
    connection.groupReady = true;
    if (connection.groupCursors) this.trackGroupWork(aid, connection.groupCursors.refresh(), "游标");
    this.refreshGroupInvites(aid, connection);
  }

  private refreshGroupInvites(aid: string, connection: AunConnection): void {
    if (!this.groupBindingCurrent(aid, connection) || connection.client.state !== undefined && connection.client.state !== "ready") return;
    if (connection.groupInvites) this.trackGroupWork(aid, connection.groupInvites.refresh(), "邀请");
  }

  private async receiveGroupMessage(payload: unknown, aid: string, connection: AunConnection): Promise<void> {
    const fields = { aid, ...aunGroupLogFields(payload) };
    const ignored = (stage: string, reason: string) => {
      this.context?.logger.info("AUN 群消息已忽略", { ...fields, stage, reason });
    };
    this.context?.logger.info("AUN 群入站回调", { ...fields, stage: "SDK收到" });
    if (!this.groupBindingCurrent(aid, connection) || !this.sdk?.normalizeGroupAid) {
      return ignored("关联检查", "群收件关联不可用");
    }
    const message = parseAunGroupMessage(payload, aid, this.sdk.normalizeGroupAid, reason => ignored("群消息解析", reason));
    if (!message) return;
    const routeFields = { ...fields, groupAid: message.groupAid, threadId: aunLogId(message.threadId) ?? "" };
    const agentPlugin = this.bindings[aid], association = this.bindingTimes[aid];
    const current = () => this.groupBindingCurrent(aid, connection) && this.bindings[aid] === agentPlugin && this.bindingTimes[aid] === association;
    const allowed = async () => current() && (!this.menu || await this.menu.allowsChat(aid, message.senderAid)) && current();
    const normalized = normalizeAunMessage({ from: message.senderAid, message_id: message.messageId, payload: message.payload }, aid,
      typeof this.config.allow_from === "string" ? this.config.allow_from : undefined);
    if (!normalized) return ignored("消息标准化", "发言人未通过 allow_from 或消息没有可处理内容");
    const mention = aunGroupMentionDecision(payload as Record<string, unknown>, aid, normalized.text);
    if (mention.reason) {
      this.context?.logger.info("AUN 群消息已忽略", { ...routeFields, stage: "提及策略", mentionMode: mention.mentionMode, reason: mention.reason });
      return;
    }
    normalized.text = mention.text;
    // 管理通道只接受原有私聊授权，不能把群成员身份提升为 Bridge 管理权限。
    if (agentPlugin === "manager") return ignored("关联检查", "管理身份仅处理私聊");
    const sourceKey = aunGroupConversationKey(aid, message);
    const personal = agentPlugin === "personal-assistant";
    const cancelPending = () => {
      const controller = this.queueCancellations.get(sourceKey);
      const busy = this.pendingMessages.has(sourceKey);
      controller?.abort(new Error("群任务已停止"));
      this.queueCancellations.delete(sourceKey);
      this.pendingMessages.delete(sourceKey);
      return busy;
    };
    const control = /^\/(?:stop|cancel|new|list|switch|name|rename|current|status|history|delete|help|session|sessions)(?:\s|$)/.test(normalized.text.trim());
    const immediate = personal && /^\/(?:stop|cancel|list|current|status|history|help)(?:\s|$)/.test(normalized.text.trim());
    const controller = immediate ? undefined : this.queueCancellations.get(sourceKey) ?? new AbortController();
    if (controller) this.queueCancellations.set(sourceKey, controller);
    const signal = controller?.signal;
    const guard = async (replySignal?: AbortSignal) => {
      signal?.throwIfAborted(); replySignal?.throwIfAborted();
      if (!await allowed()) throw new Error("群消息原绑定或发言人准入已失效");
      signal?.throwIfAborted(); replySignal?.throwIfAborted();
    };
    const send = async (body: Record<string, unknown>, replySignal?: AbortSignal) => {
      await guard(replySignal);
      const sending = { ...routeFields, rpc: "group.send", stage: "发送群回复" };
      this.context?.logger.info("AUN 群回复开始发送", sending);
      try {
        const result = await connection.client.call("group.send", { group_id: message.groupAid, payload: {
          ...body, role: "reply", ref_message_id: message.messageId, ...(message.threadId ? { thread_id: message.threadId } : {}),
        } }) as { status?: unknown; message_id?: unknown } | undefined;
        if (typeof result?.status !== "string" || !successfulSendStatuses.has(result.status)) throw new Error("群回复发送状态未确认");
        this.context?.logger.info("AUN 群回复发送已确认", { ...sending, status: result.status, replyMessageId: aunLogId(result.message_id) });
      } catch (error) {
        this.context?.logger.warn("AUN 群回复发送失败", { ...sending, error: safeError(errorDetails(error)) });
        throw error;
      }
    };
    const execute = async () => {
      await guard();
      if (normalized.attachmentError) { await send({ type: "text", text: `群附件处理失败：${normalized.attachmentError}` }); return; }
      let attachments: import("../../agent").AgentAttachment[] = [];
      let text = normalized.text;
      if (normalized.attachments?.length) {
        if (!connection.client.storage) throw new Error("AUN SDK 不支持群附件存储接口");
        attachments = await downloadAunAttachments({ storage: connection.client.storage }, normalized.attachments);
        if (this.context) {
          const prepared = await prepareAunModelInput(text, attachments, join(this.context.dataDir, "received-images", createHash("sha256").update(sourceKey).digest("hex")), signal);
          text = prepared.text; attachments = prepared.attachments;
        }
      }
      await guard();
      this.context?.logger.info("AUN 群消息开始路由", { ...routeFields, agentPlugin, stage: "投递Agent" });
      let pendingText = "";
      let pendingReplySignal: AbortSignal | undefined;
      const reply = async (text: string, replySignal?: AbortSignal) => {
        if (text.trim()) await send(formatAunGroupReply(text), replySignal);
      };
      await this.ingress!.publish({ channel: "aun", recipientId: aid, chatId: `group:${message.groupAid}`, peerId: message.groupAid,
        threadId: message.threadId, messageId: message.messageId, traceId: message.messageId, agentPlugin,
        text: control ? text : `群 ${message.groupAid}，发言人 ${message.senderAid}：\n${text}`,
        ...(attachments.length ? { attachments } : {}), signal, ...(personal ? { cancelPending } : {}),
        reply: async (text, replySignal) => {
          // 等下一次增量再分批，完整回调中的 Markdown 段落一起发送。
          const paragraphEnd = pendingText.lastIndexOf("\n\n");
          const cut = paragraphEnd < 0 ? 0 : readyAunReplyLength(pendingText.slice(0, paragraphEnd + 2));
          const ready = pendingText.slice(0, cut);
          pendingText = pendingText.slice(cut) + text;
          pendingReplySignal = replySignal;
          if (ready.trim()) await reply(ready, replySignal);
          else await guard(replySignal);
        },
        replyAttachments: async (items, text, replySignal) => {
          await guard(replySignal);
          if (!connection.client.storage) throw new Error("AUN SDK 不支持群附件存储接口");
          const refs = await uploadAunAttachments({ storage: connection.client.storage }, aid, message.groupAid, items);
          const caption = formatAunGroupReply(pendingText + (text ?? ""), false).text;
          for (const [index, item] of items.entries()) await send({ type: item.kind, attachments: [refs[index]], ...(caption ? { text: caption } : {}) }, replySignal);
          if (items.length) pendingText = "";
        },
      });
      await reply(pendingText, pendingReplySignal);
    };
    const dispatch = async () => {
      if (!await allowed()) return ignored("群消息准入", current() ? "发言人未获聊天准入" : "原关联已变化");
      signal?.throwIfAborted();
      if (!this.seen.add(JSON.stringify(["group", aid, message.groupAid, message.messageId]))) return ignored("消息去重", "群消息已处理");
      await execute();
    };
    if (immediate) { await dispatch(); return; }
    const previous = this.pendingMessages.get(sourceKey);
    const pending = abortable((previous ?? Promise.resolve()).catch(() => undefined), signal).then(dispatch);
    this.pendingMessages.set(sourceKey, pending);
    try { await pending; }
    catch (error) { if (!signal?.aborted) throw error; }
    finally {
      if (this.pendingMessages.get(sourceKey) === pending) {
        this.pendingMessages.delete(sourceKey);
        if (this.queueCancellations.get(sourceKey) === controller) this.queueCancellations.delete(sourceKey);
      }
    }
  }

  private enqueueMessage(payload: unknown, aid: string, replyOnly = false): void | Promise<void> {
    const raw = payload && typeof payload === "object" ? payload as Record<string, any> : undefined;
    if (!replyOnly && typeof raw?.payload?.type === "string" && raw.payload.type.startsWith("friend.")) {
      if (!this.friends || !this.acceptingMessages) return Promise.reject(new FriendError("FRIEND_STOPPED", "好友收件服务尚未就绪"));
      return this.captureFriendControl(aid, raw);
    }
    // SDK 串行等待事件回调；任务由现有入站账本排空，不能占住 SDK 的消息分发队列。
    void this.onMessage(payload, aid, replyOnly).catch(error => this.context?.logger.warn("AUN 入站消息处理失败", { aid, stage: "处理已接收消息", error: safeError(errorDetails(error)) }));
  }

  private stopConnectionRecovery(connection?: AunConnection): void {
    connection?.groupInvites?.close();
    connection?.groupCursors?.close();
    for (const subscription of connection?.groupSubscriptions ?? []) subscription.unsubscribe();
    if (connection) {
      connection.groupInvites = undefined;
      connection.groupCursors = undefined;
      connection.groupReady = false;
      connection.groupSubscriptions = undefined;
    }
    connection?.stateSubscription?.unsubscribe();
    if (connection?.recoveryTimer) clearTimeout(connection.recoveryTimer);
    if (connection) { connection.stateSubscription = undefined; connection.recoveryTimer = undefined; connection.recoveryRequired = false; }
  }

  private watchConnection(aid: string, connection: AunConnection): void {
    // 旧 SDK 没有公开状态时保持兼容；现代 SDK 必须按真实状态判断，不能只看 Map。
    if (connection.client.state === undefined) return;
    connection.stateSubscription = connection.client.on("state_change", payload => {
      const event = payload as { state?: string; error?: string } | undefined;
      const fields = { aid, state: event?.state ?? "unknown", ...(event?.error ? { error: safeError(event.error) } : {}), stage: "AUN 连接状态" };
      if (event?.state === "connection_failed" || event?.state === "closed") this.context?.logger.warn("AUN SDK 连接状态改变", fields);
      else this.context?.logger.info("AUN SDK 连接状态改变", fields);
      if (event?.state !== "ready") {
        connection.groupReady = false;
        this.contactConnections.delete(connection);
        this.contactOwnerPolicies?.invalidate();
      }
      if (event?.state === "ready") {
        if (connection.recoveryTimer) clearTimeout(connection.recoveryTimer);
        connection.recoveryTimer = undefined;
        connection.recoveryRequired = false;
        connection.recoveryDelay = 30_000;
        this.refreshGroups(aid, connection);
      } else if (event?.state === "connection_failed" && isTransientAunConnectionFailure(event.error)) {
        connection.recoveryRequired = true;
        this.scheduleConnectionRecovery(aid, connection);
      } else if (event?.state === "connection_failed" || event?.state === "closed") {
        if (connection.recoveryTimer) clearTimeout(connection.recoveryTimer);
        connection.recoveryTimer = undefined;
        connection.recoveryRequired = false;
      }
    });
  }

  private scheduleConnectionRecovery(aid: string, connection: AunConnection): void {
    const current = () => this.acceptingMessages && !this.disabledAids.has(aid) && !this.unbindingAids.has(aid)
      && (this.clients.get(aid) === connection || this.ownerClients.get(aid) === connection);
    if (!current() || !connection.recoveryRequired || connection.recoveryTimer || connection.reconnecting) return;
    const delay = connection.recoveryDelay ?? 30_000;
    connection.recoveryDelay = Math.min(delay * 2, 300_000);
    this.context?.logger.warn("AUN 临时网关故障已停止 SDK 重连，将恢复收件连接", { aid, retryAfterMs: delay });
    connection.recoveryTimer = setTimeout(() => {
      connection.recoveryTimer = undefined;
      if (!current() || !connection.recoveryRequired || connection.reconnecting) return;
      if (!["connection_failed", "standby", "authenticated"].includes(connection.client.state ?? "")) {
        this.scheduleConnectionRecovery(aid, connection);
        return;
      }
      void this.reconnect(aid, connection).then(() => {
        if (current()) this.context?.logger.info("AUN 收件连接已恢复，继续接收原请求", { aid });
      }).catch(error => {
        if (current()) this.context?.logger.warn("AUN 收件连接恢复失败", { aid, retry: connection.recoveryRequired, error: safeError(error) });
      });
    }, delay);
    connection.recoveryTimer.unref?.();
  }

  private reconnect(aid: string, connection: AunConnection): Promise<void> {
    return connection.reconnecting ??= Promise.resolve().then(() => connection.client.connect(receiveConnectionOptions))
      .then(() => { connection.recoveryRequired = false; connection.recoveryDelay = 30_000; })
      .catch(error => { connection.recoveryRequired = isTransientAunConnectionFailure(error); throw error; })
      .finally(() => {
        connection.reconnecting = undefined;
        if (connection.recoveryRequired) this.scheduleConnectionRecovery(aid, connection);
      });
  }

  private async connectAid(aid: string, current = () => true): Promise<string | undefined> {
    try {
      this.context?.logger.info("AUN 开始建立 SDK 连接", { aid, stage: "加载身份与连接" });
      await this.prepareTrustRoots(aid);
      if (!current()) return "原关联或通道状态已改变，未连接";
      const loaded = this.store!.load(aid);
      if (!loaded.ok || !loaded.data) throw new Error(loaded.error?.message ?? "本地密钥库中不存在该 AID");
      // 每个受管身份都要独立收件，SDK 自动委托可能让其它身份没有可寻址设备。
      const client = new this.sdk!.AUNClient(loaded.data.aid, { daemon_mode: "self" });
      const ownedSubscription = this.ownedProfiles && !(this.config.owner_watch_aids as string[] | undefined)?.includes(aid)
        ? client.on("owned_agentmd.changed", payload => this.onOwnedProfile(aid, payload)) : undefined;
      const subscription = this.bindings[aid]
        ? client.on("message.received", (payload) => this.enqueueMessage(payload, aid))
        : undefined;
      const connection: AunConnection = { client, subscription, ownedSubscription };
      this.clients.set(aid, connection);
      try {
        this.watchConnection(aid, connection);
        // SDK 可在 connect 返回前投递群消息，先安装订阅，再等待连接就绪。
        this.subscribeGroups(aid, connection);
        await client.connect(receiveConnectionOptions);
        this.context?.logger.info("AUN SDK 连接调用已完成", { aid, state: client.state ?? "unknown", subscribed: Boolean(subscription), boundAgent: this.bindings[aid] ?? "unbound-passive-receive", stage: "连接完成" });
        if (!current()) throw new Error("原关联或通道状态已改变，已关闭恢复连接");
      }
      catch (error) {
        if (this.clients.get(aid) === connection) this.clients.delete(aid);
        this.stopConnectionRecovery(connection);
        subscription?.unsubscribe();
        ownedSubscription?.unsubscribe();
        await client.close();
        throw error;
      }
      // 兼容直接返回就绪的 SDK，已收到 ready 事件时不重复查询。
      this.refreshGroups(aid, connection);
      this.status = "ready";
      this.healthMessage = "已连接";
    } catch (error) {
      this.status = "degraded";
      this.healthMessage = safeError(error);
      this.context?.logger.warn("AUN 通道连接失败", { aid, error: this.healthMessage });
      return this.healthMessage;
    }
  }

  async waitForPendingMessages(agentPlugin: string, signal: AbortSignal): Promise<void> {
    while (true) {
      signal.throwIfAborted();
      const messages = agentPlugin === "aun" ? [...this.inboundMessages] : [...this.pendingMessages]
        .filter(([key]) => this.bindings[JSON.parse(key)[0]] === agentPlugin).map(([, task]) => task);
      const goals = [...this.codexGoalWatches].filter(([key, watch]) => !watch.persistent && (agentPlugin === "aun" || this.bindings[JSON.parse(key)[0]] === agentPlugin)).map(([, watch]) => watch.done);
      const pending = [...messages, ...goals, ...this.toolDeliveries];
      if (!pending.length) return;
      await abortable(Promise.allSettled(pending), signal);
    }
  }

  async deactivate(_reason: "stop" | "reload" | "uninstall"): Promise<void> {
    this.status = "degraded";
    this.acceptingMessages = false;
    if (this.replyDeliveryTimer) clearInterval(this.replyDeliveryTimer);
    this.replyDeliveryTimer = undefined;
    this.taskInteractions?.closeAll();
    this.taskInteractions = undefined;
    if (this.friendsTimer) clearInterval(this.friendsTimer);
    this.friendsTimer = undefined;
    if (this.codexSyncTimer) clearInterval(this.codexSyncTimer);
    this.codexSyncTimer = undefined;
    for (const watch of this.codexGoalWatches.values()) watch.controller.abort();
    this.agentMdMenu.clear();
    if (this.ownedProfileTimer) clearInterval(this.ownedProfileTimer);
    this.ownedProfileTimer = undefined;
    if (this.bindingRecovery) await this.bindingRecovery.catch(() => undefined);
    this.pendingBindings.clear();
    if (this.ccMirrorTimer) clearInterval(this.ccMirrorTimer);
    this.ccMirrorTimer = undefined;
    this.ccMirrorStore = undefined;
    this.ownerProof.clear();
    this.abilityApprovalViews.clear();
    for (const connection of [...this.clients.values(), ...this.ownerClients.values()]) {
      connection.subscription?.unsubscribe(); connection.ownedSubscription?.unsubscribe(); this.stopConnectionRecovery(connection);
    }
    await this.replyDeliveryTask;
    await this.friends?.close();
    this.friends = undefined;
    await this.contactOwnerPolicies?.close();
    this.contactOwnerPolicies = undefined;
    if (this.codexSyncRecovery) await this.codexSyncRecovery;
    await Promise.allSettled([...this.codexGoalWatches.values()].map(watch => watch.done));
    this.codexGoalWatches.clear();
    await Promise.allSettled(this.bridgeAgentMdTasks.values());
    this.bridgeAgentMd.clear();
    await this.ownedProfileRetry?.catch(() => undefined);
    await this.ownedProfiles?.close();
    this.ownedProfiles = undefined;
    for (const [ownerAid, { client }] of this.ownerClients) {
      try { await client.close(); }
      catch (error) { this.context?.logger.warn("关闭 Owner 资料监听失败，继续清理", { ownerAid, error: safeError(error) }); }
    }
    this.ownerClients.clear();
    try { await this.ownerStore?.close(); }
    catch (error) { this.context?.logger.warn("关闭 Owner 资料密钥库失败，继续清理", { error: safeError(error) }); }
    this.ownerStore = undefined;
    await this.abilityOperations?.interruptExecuting();
    this.threads?.runtime.close();
    await Promise.allSettled(this.inboundMessages);
    await Promise.allSettled(this.toolDeliveries);
    await this.ccMirrorPoll.catch(() => undefined);
    await this.bridgeBindingWrites.catch(() => undefined);
    await Promise.allSettled(this.contactWrites.values());
    this.contactWrites.clear();
    this.friendManagement = undefined;
    await Promise.allSettled(this.pendingMessages.values());
    this.menu = undefined;
    this.threads = undefined;
    for (const { client } of this.clients.values()) await client.close();
    this.clients.clear();
    await this.store?.close();
    this.store = undefined;
    this.abilityOperations = undefined;
    this.bridgeBindings = undefined;
    this.bridgeBindingUnavailable = false;
    this.peerMessages = undefined;
    this.collaborationServices.clear();
    this.abilityAuditUnavailable = false;
    for (const dispose of this.unregister.splice(0)) dispose();
    this.context?.http.unregister("aun");
    this.context = undefined;
  }

  async health(): Promise<PluginHealth> {
    const states = (connections: Map<string, AunConnection>) => Object.fromEntries([...connections].map(([aid, { client }]) => [aid, client.state ?? "ready"]));
    const connectionStates = states(this.clients), ownerConnectionStates = states(this.ownerClients);
    const offline = [...Object.entries(connectionStates), ...Object.entries(ownerConnectionStates)].filter(([, state]) => state !== "ready");
    const pendingBindings = Object.fromEntries([...this.pendingBindings].filter(([aid, pending]) => this.bindings[aid] === pending.pluginId && this.bindingTimes[aid] === pending.bindingTime && !this.disabledAids.has(aid)).map(([aid, pending]) => [aid, pending.pluginId]));
    const pending = Object.keys(pendingBindings);
    return { status: this.bridgeBindingUnavailable || offline.length || pending.length ? "degraded" : this.clients.size || this.ownerClients.size ? "ready" : this.status, message: this.bridgeBindingUnavailable ? "管家绑定账本不可用，已停止 manager 新派发" : offline.length ? `AUN 部分连接未就绪：${offline.map(([aid, state]) => `${aid}（${state}）`).join("、")}` : pending.length ? `AUN 原绑定尚未连接：${pending.join("、")}` : this.healthMessage, details: { aid: this.aid || undefined, connected: Object.values(connectionStates).some(state => state === "ready"), connectionStates, ownerConnectionStates, pendingBindings, aids: [...this.clients.keys()], identities: [...this.identities], bindings: this.bindings, ownerWatchAids: [...this.ownerClients.keys()], ownedProfileSync: this.ownedProfiles ? "ready" : "unavailable", ownedProfilePending: this.ownedProfiles?.pending,
      bridgeAgentMd: Object.fromEntries([...this.bridgeAgentMd].filter(([aid]) => this.bindings[aid] === "manager" && this.clients.has(aid))),
      bridgeBindings: this.bridgeBindings && !this.bridgeBindingUnavailable ? "ready" : "unavailable", identityStorePath: this.path(), identityStoreSource: this.identityHomeSource } };
  }

  async handle(_request: AgentRequest): Promise<AgentResponse> { throw new Error("AUN 是入站通道插件"); }

  private identityHome = "";
  private identityHomeSource = "default";

  private path(): string { return this.identityHome; }

  private newStore(slotId?: string): InstanceType<AunSdk["AIDStore"]> {
    assertIndependentAunStore(this.path());
    // SDK 全局日志配置会把日志移到 ~/.aun，独立实例必须固定使用自己的目录。
    process.env.AUN_LOG_INI_DISABLE = "1";
    const rootCaPath = this.rootCaPath();
    return new this.sdk!.AIDStore({ aunPath: this.path(), encryptionSeed: typeof this.config.encryption_seed === "string" && this.config.encryption_seed ? this.config.encryption_seed : "evol", verifySsl: typeof this.config.verify_ssl === "boolean" ? this.config.verify_ssl : true, rootCaPath: existsSync(rootCaPath) ? rootCaPath : undefined, ...(slotId ? { slotId } : {}) });
  }

  private rootCaPath(): string {
    const path = typeof this.config.root_ca_path === "string" && this.config.root_ca_path
      ? this.config.root_ca_path
      : join(this.context!.dataDir, "CA", "root", "root.crt");
    assertIndependentAunPath(path);
    return path;
  }

  private async prepareTrustRoots(aid: string): Promise<void> {
    const rootCaPath = this.rootCaPath();
    const customPath = typeof this.config.root_ca_path === "string" && this.config.root_ca_path.trim();
    if (existsSync(rootCaPath)) {
      if (customPath) return;
      const existing = new X509Certificate(await readFile(rootCaPath, "utf8"));
      if (existing.fingerprint256 !== aunRootFingerprint) throw new Error("AUN 插件根证书指纹校验失败");
      return;
    }
    if (customPath) throw new Error("配置的 AUN 根证书文件不存在");
    try {
      const cert = new X509Certificate(await readFile(join(__dirname, "certs", "root.crt"), "utf8"));
      if (cert.fingerprint256 !== aunRootFingerprint) throw new Error("内置 AUN 根证书指纹校验失败");
      await mkdir(dirname(rootCaPath), { recursive: true });
      await writeFile(rootCaPath, cert.toString(), { mode: 0o600, flag: "wx" });
      const oldStore = this.store;
      const newStore = this.newStore();
      this.store = newStore;
      try { await oldStore?.close(); }
      catch (error) { this.context?.logger.warn("关闭旧 AUN Store 失败", { error: safeError(error) }); }
      this.context?.logger.info("AUN 固定信任根证书已安装", { aid });
    } catch (error) {
      this.context?.logger.warn("AUN Gateway 信任根证书初始化失败", { aid, error: safeError(error) });
      throw new Error(`AUN Gateway 信任根证书初始化失败：${safeError(error)}`);
    }
  }

  private createAid: PluginHttpHandler = async (request, response) => {
    let input: unknown;
    try {
      let body = "";
      for await (const chunk of request) {
        body += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
        if (body.length > 65536) throw new Error("请求内容过大");
      }
      input = JSON.parse(body);
    } catch (error) {
      return this.json(response, 400, { error: error instanceof Error && error.message === "请求内容过大" ? error.message : "JSON 请求格式无效" });
    }
    const aid = input && typeof input === "object" && typeof (input as Record<string, unknown>).aid === "string" ? ((input as Record<string, unknown>).aid as string).trim() : "";
    if (!aidPattern.test(aid)) return this.json(response, 400, { error: "AID 格式无效" });
    try {
      const body = input as Record<string, unknown>;
      const requestedOwner = body.owner_aid ?? body.ownerAid;
      const owner = typeof requestedOwner === "string" && requestedOwner.trim()
        ? requestedOwner.trim()
        : typeof this.config.owner_aid === "string" ? this.config.owner_aid.trim() : "";
      if (!owner) return this.json(response, 400, { error: "创建 AID 时必须提供 Owner AID" });
      if (!aidPattern.test(owner)) return this.json(response, 400, { error: "Owner AID 格式无效" });
      const result = await this.identity.create(aid, owner);
      return this.json(response, result.status === "等待 Owner 确认" ? 202 : 201, result);
    } catch (error) {
      this.context?.logger.warn("AUN AID 注册失败", { error: safeError(error) });
      return this.json(response, 502, { error: safeError(error) });
    }
  };

  private listStoreAids(requestId?: string, required = false): string[] {
    const started = Date.now();
    if (requestId) this.context?.logger.info("AUN 身份列表阶段开始", { requestId, stage: "本地密钥库枚举" });
    try {
      assertIndependentAunStore(this.path());
      const result = this.store?.list();
      if (required && (!result?.ok || !Array.isArray(result.data?.identities))) throw new Error("独立身份库枚举失败，未清除旧记录");
      const aids = !result?.ok || !Array.isArray(result.data?.identities)
        ? []
        : [...new Set(result.data.identities.filter((item) => item && typeof item.aid === "string" && aidPattern.test(item.aid)).map((item) => item.aid))].sort();
      if (requestId) this.context?.logger.info("AUN 身份列表阶段完成", { requestId, stage: "本地密钥库枚举", elapsedMs: Date.now() - started, identityCount: aids.length, storeAvailable: Boolean(this.store) });
      return aids;
    } catch (error) {
      if (requestId) this.context?.logger.warn("AUN 身份列表阶段失败", { requestId, stage: "本地密钥库枚举", elapsedMs: Date.now() - started, error: safeError(error) });
      throw error;
    }
  }

  private listIdentityGroups(requestId?: string): { groups: { muAgentBridge: string[]; localMuAgentBridge: string[] }; storeAids: string[] } {
    const storeAids = this.listStoreAids(requestId);
    const own = new Set([...this.createdAids, ...this.legacyCreatedAids]);
    const known = new Set([...this.clients.keys(), ...storeAids]);
    return {
      groups: {
        muAgentBridge: [...known].filter((aid) => own.has(aid)).sort(),
        localMuAgentBridge: storeAids.filter((aid) => !own.has(aid)),
      },
      storeAids,
    };
  }

  private listIdentities: PluginHttpHandler = async (_request, response) => {
    const requestId = randomUUID(), started = Date.now();
    let stage = "身份聚合";
    this.context?.logger.info("AUN 身份列表请求开始", { requestId, method: "GET", path: "/api/plugins/aun/identities" });
    try {
      const { groups, storeAids } = this.listIdentityGroups(requestId);
      const connected = new Set(groups.muAgentBridge);
      const localAids = storeAids.filter((aid) => !connected.has(aid));
      stage = "响应返回";
      this.json(response, 200, { groups: { muAgentBridge: groups.muAgentBridge, localMuAgentBridge: groups.localMuAgentBridge }, localAids, bindings: this.bindings, bindingTimes: this.bindingTimes });
      this.context?.logger.info("AUN 身份列表请求完成", { requestId, elapsedMs: Date.now() - started, identityCount: storeAids.length, bindingCount: Object.keys(this.bindings).length });
    } catch (error) {
      this.context?.logger.warn("AUN 身份列表请求失败", { requestId, stage, elapsedMs: Date.now() - started, error: safeError(error) });
      throw error;
    }
  };

  private async abilityDefinitions(aid: string): Promise<PluginAbilityDefinition[]> {
    const pluginId = this.bindings[aid];
    if (!pluginId || this.context?.pluginStatus(pluginId) !== "ready" || !this.context?.listPluginAbilities) return [];
    return (await this.context.listPluginAbilities(pluginId, aid)).map(definition => {
      const properties = definition.params_schema.properties as Record<string, Record<string, unknown>> | undefined;
      if (definition.path !== "agent/task/run" || properties?.task?.pattern !== "\\S") return definition;
      // AUN 共同 Schema 不支持 pattern，非空白校验在申请入口及原宿主执行入口保留。
      const { pattern: _pattern, ...task } = properties.task;
      return { ...definition, params_schema: { ...definition.params_schema, properties: { ...properties, task } } };
    });
  }

  private listAbilities: PluginHttpHandler = async (request, response) => {
    try {
      const result: Record<string, unknown> = {};
      const session = this.context?.managementSession?.(request);
      for (const aid of Object.keys(this.bindings)) {
        const definitions = await this.abilityDefinitions(aid);
        const ownerAid = this.abilityOwners[aid];
        const ownerVerified = Boolean(session && ownerAid && this.isAbilityOwnerVerified(aid, ownerAid));
        const publishAvailable = Boolean(this.context?.managementActor?.(request) && ownerVerified && this.context?.callPluginAbility && this.abilityOperations && !this.abilityAuditUnavailable);
        result[aid] = { agent: this.bindings[aid], selected: this.abilitySelections[aid] ?? [], definitions, published: Object.keys(this.abilityLedgers[aid] ?? {}).length > 0, pluginVersion: this.context?.pluginVersion?.(this.bindings[aid]), ownerAid, ownerVerified, publishAvailable, reason: publishAvailable ? "需本机已认证管理会话；调用须单次批准或有效的持续授权。" : "逐次 Owner 确认需本机已认证管理会话，并验证明确配置的 Owner AID；已有索引仍可撤销。" };
      }
      this.json(response, 200, { abilities: result });
    } catch (error) { this.json(response, 500, { error: safeError(error) }); }
  };

  private publishAbilities: PluginHttpHandler = async (request, response) => {
    if (!this.context?.managementActor?.(request)) return this.json(response, 403, { error: "能力发布需要本机或已配对的管理会话" });
    try {
      const body = await this.readJsonBody(request);
      const aid = typeof body.aid === "string" ? body.aid.trim() : "";
      if (!aidPattern.test(aid) || !this.bindings[aid]) return this.json(response, 400, { error: "需要已关联 Agent 的有效 AID" });
      const publish = body.publish !== false;
      const paths = publish ? (Array.isArray(body.paths) && body.paths.every((path: unknown) => typeof path === "string") ? body.paths as string[] : undefined) : [];
      if (!paths) return this.json(response, 400, { error: "发布路径必须是字符串数组" });
      const context = this.context!;
      const session = context.managementSession?.(request);
      await this.setPublishedAbilities(aid, paths, () => this.context === context && Boolean(context.managementActor?.(request))
        && (!paths.length || Boolean(session && context.managementSession?.(request)?.id === session.id)));
      return this.json(response, 200, { ok: true, aid, revoked: !paths.length });
    } catch (error) {
      this.context?.logger.warn("AUN Ability 能力索引更新失败", { error: safeError(error) });
      return this.json(response, 409, { error: safeError(error) });
    }
  };

  private async setPublishedAbilities(aid: string, paths: string[], authorized: () => boolean): Promise<void> {
    const owner = this.abilityOwners[aid];
    const assertAuthorized = () => {
      if (paths.length && (!owner || !this.isAbilityOwnerVerified(aid, owner) || !this.context?.callPluginAbility || !this.abilityOperations || this.abilityAuditUnavailable || this.revokingAbilityAids.has(aid))) throw new Error("逐次 Owner 确认需可用操作账本和已验证的 Owner AID，请重新确认");
      if (!authorized()) throw new Error("能力发布的管理身份已失效");
    };
    assertAuthorized();
    if (!paths.length) { await this.revokePublishedAbilities(aid); return; }
    const operation = (this.abilityPublications.get(aid) ?? Promise.resolve()).catch(() => undefined).then(async () => {
      assertAuthorized();
      const storage = this.clients.get(aid)?.client.storage;
      if (!storage) throw new Error("AUN 身份存储不可用");
      const pluginId = this.bindings[aid];
      const definitions = await this.abilityDefinitions(aid);
      assertAuthorized();
      const published = await publishAbilityCatalog({ storage, aid, pluginId, pluginVersion: this.context?.pluginVersion?.(pluginId) ?? "", definitions: definitions.map(definition => ({ ...definition })), selectedPaths: paths, ledger: this.abilityLedgers[aid] ?? {}, beforeIndexWrite: async pending => { assertAuthorized(); this.abilityLedgers[aid] = pending; await this.persist(); assertAuthorized(); } });
      this.abilityLedgers[aid] = published.ledger;
      this.abilitySelections[aid] = [...new Set(paths)];
      await this.persist();
    });
    this.abilityPublications.set(aid, operation);
    try { await operation; }
    finally { if (this.abilityPublications.get(aid) === operation) this.abilityPublications.delete(aid); }
  }

  private challengeAbilityOwner: PluginHttpHandler = async (request, response) => {
    const session = this.context?.managementSession?.(request);
    if (!this.context?.managementActor?.(request) || !session) return this.json(response, 403, { error: "验证 Owner 需本机已认证管理会话" });
    try {
      const body = await this.readJsonBody(request);
      const aid = typeof body.aid === "string" ? body.aid.trim() : "";
      const ownerAid = typeof body.ownerAid === "string" ? body.ownerAid.trim() : "";
      if (!aidPattern.test(aid) || !this.bindings[aid] || !aidPattern.test(ownerAid)) return this.json(response, 400, { error: "需要已关联的 Provider AID 和明确指定的 Owner AID" });
      if (this.isAbilityOwnerVerified(aid, ownerAid)) return this.json(response, 200, { ok: true, aid, ownerAid, alreadyVerified: true });
      if (this.abilityOwners[aid] !== ownerAid) {
        this.revokingAbilityAids.add(aid);
        this.abilityRevisions.set(aid, (this.abilityRevisions.get(aid) ?? 0) + 1);
        this.ownerProof.clear(aid);
        for (const key of this.abilityApprovalViews.keys()) if (JSON.parse(key)[0] === aid) this.abilityApprovalViews.delete(key);
        try {
          await this.invalidateAbilityOperations(aid);
          const previous = this.abilityOwners;
          const previousVerifications = this.abilityOwnerVerifications;
          this.abilityOwners = { ...previous, [aid]: ownerAid };
          this.abilityOwnerVerifications = { ...previousVerifications };
          delete this.abilityOwnerVerifications[aid];
          try { await this.persist(); } catch (error) { this.abilityOwners = previous; this.abilityOwnerVerifications = previousVerifications; throw error; }
        } finally { this.revokingAbilityAids.delete(aid); }
      }
      const challenge = this.ownerProof.start(session, aid, ownerAid);
      await this.callAunWithRecovery(aid, { to: ownerAid, encrypt: true, payload: { type: "text", text: `AUN Ability 管理授权确认\nProvider AID：${aid}\nOwner AID：${ownerAid}\n用途：管理本 Provider 已公开的 Ability，并逐项确认能力调用。\n请直接回复：确认\n确认截止：${new Date(challenge.expiresAt).toLocaleString("zh-CN")}（最长 12 小时，受发起管理会话有效期限制）。\n此操作只验证 Owner 身份，不批准任何能力调用。` } });
      this.context?.logger.info("AUN Owner 会话验证已发起，需本机已认证管理会话", { aid, ownerAid });
      this.json(response, 200, { ok: true, aid, ownerAid, expiresAt: challenge.expiresAt });
    } catch (error) { this.json(response, 409, { error: safeError(error) }); }
  };

  private pendingAbilityOperations: PluginHttpHandler = async (request, response) => {
    if (!this.context?.managementActor?.(request) || !this.context?.managementSession?.(request)) return this.json(response, 403, { error: "读取待确认能力需本机已认证管理会话" });
    try { this.json(response, 200, { operations: await this.abilityOperations?.pending() ?? [] }); }
    catch (error) { this.json(response, 503, { error: safeError(error) }); }
  };

  private async handleAbilityApprovalMenu(aid: string, ownerAid: string, request: Record<string, any>, menuAuthorized: () => boolean): Promise<unknown> {
    const context = this.context, store = this.abilityOperations;
    if (!context || !store || this.abilityAuditUnavailable) throw new AbilityApprovalMenuError("UNAVAILABLE", "持久操作账本不可用");
    const revision = this.abilityRevisions.get(aid) ?? 0;
    const pluginId = this.bindings[aid], pluginVersion = context.pluginVersion?.(pluginId);
    const authorized = () => menuAuthorized() && this.context === context && this.abilityOperations === store
      && !this.abilityAuditUnavailable && this.acceptingMessages && !this.revokingAbilityAids.has(aid)
      && this.clients.has(aid) && this.bindings[aid] === pluginId && this.abilityOwners[aid] === ownerAid
      && (this.abilityRevisions.get(aid) ?? 0) === revision && context.pluginVersion?.(pluginId) === pluginVersion;
    try {
      return await abilityApprovalMenu(request, aid, ownerAid, {
        store, authorized,
        verifyOwner: async () => {
          const client = this.clients.get(aid)?.client;
          if (!client || !this.store) throw new AbilityApprovalMenuError("NOT_ALLOWED", "Owner 验证通道不可用");
          const snapshot = await readAunOwnership(this.store, client, aid);
          if (snapshot.ownership.status !== "consensus" || snapshot.ownership.owner_aid !== ownerAid || !authorized()) {
            throw new AbilityApprovalMenuError("NOT_ALLOWED", "当前身份的 Owner 共识或菜单授权已变化");
          }
          await this.saveAbilityOwnerVerification(aid, ownerAid);
        },
        decide: (key, fingerprint, approved, grantDurationMs) => this.decideAbilityOperation(key, fingerprint, approved, authorized, aid, { grantDurationMs }),
      });
    } catch (error) {
      if (error instanceof AbilityApprovalMenuError) throw error;
      if (error instanceof AunCommandError) {
        const code = error.statusCode === 404 ? "NOT_FOUND" : error.statusCode === 403 ? "NOT_ALLOWED" : error.statusCode === 400 ? "INVALID_ARGUMENT" : "CONFLICT";
        throw new AbilityApprovalMenuError(code, error.message);
      }
      if ((error as { code?: string }).code === "permission_denied") throw new AbilityApprovalMenuError("NOT_ALLOWED", "持续授权管理会话已失效");
      throw error;
    }
  }

  private confirmAbilityOperation: PluginHttpHandler = async (request, response) => {
    const session = this.context?.managementSession?.(request);
    if (!this.context?.managementActor?.(request) || !session) return this.json(response, 403, { error: "逐次 Owner 确认需本机已认证管理会话" });
    try {
      const body = await this.readJsonBody(request);
      if (typeof body.key !== "string" || typeof body.confirmationFingerprint !== "string" || typeof body.approved !== "boolean") return this.json(response, 400, { error: "必须明确提交操作键、完整确认指纹和批准或拒绝决定" });
      const grantDurationMs = body.grantDurationMs === undefined ? undefined : body.grantDurationMs === null ? null : body.grantDurationMs === 43_200_000 ? 43_200_000 : undefined;
      if (body.grantDurationMs !== undefined && grantDurationMs === undefined) return this.json(response, 400, { error: "持续授权只支持批准 12 小时（grantDurationMs=43200000）或永久（grantDurationMs=null）" });
      if (grantDurationMs !== undefined && body.approved !== true) return this.json(response, 400, { error: "持续授权只能随批准提交" });
      const context = this.context!;
      const result = await this.decideAbilityOperation(body.key, body.confirmationFingerprint, body.approved, () => this.context === context && Boolean(context.managementActor?.(request)) && context.managementSession?.(request)?.id === session.id, undefined, { grantDurationMs });
      this.json(response, 200, result);
    } catch (error) { this.json(response, error instanceof AunCommandError ? error.statusCode : 409, { error: safeError(error) }); }
  };

  private listAbilityGrants: PluginHttpHandler = async (request, response) => {
    if (!this.context?.managementActor?.(request) || !this.context?.managementSession?.(request)) return this.json(response, 403, { error: "读取持续授权需本机已认证管理会话" });
    try { this.json(response, 200, { grants: await this.abilityOperations?.listGrants() ?? [] }); }
    catch (error) { this.json(response, 503, { error: safeError(error) }); }
  };

  private revokeAbilityGrant: PluginHttpHandler = async (request, response) => {
    if (!this.context?.managementActor?.(request) || !this.context?.managementSession?.(request)) return this.json(response, 403, { error: "撤销持续授权需本机已认证管理会话" });
    try {
      const body = await this.readJsonBody(request);
      const aid = typeof body.aid === "string" ? body.aid.trim() : "";
      const grantId = typeof body.grantId === "string" ? body.grantId.trim() : "";
      if (!aid || !grantId) return this.json(response, 400, { error: "需要 Provider AID 和授权 ID" });
      const grant = await this.abilityOperations?.revokeGrant(aid, grantId);
      if (!grant) return this.json(response, 503, { error: "持久操作账本不可用" });
      this.context?.logger.info("AUN Ability 持续授权已撤销", { aid, grantId });
      this.json(response, 200, { ok: true, grant });
    } catch (error) { this.json(response, error instanceof AunCommandError ? error.statusCode : 409, { error: safeError(error) }); }
  };

  private async decideAbilityOperation(key: string, fingerprint: string, approved: boolean, authorized: () => boolean, providerAid?: string, options: { grantDurationMs?: number | null; grantId?: string; deliver?: boolean; beforeStart?: (entry: AbilityOperationEntry) => void | Promise<void> } = {}): Promise<Record<string, unknown>> {
    const store = this.abilityOperations;
    if (!store || this.abilityAuditUnavailable) throw new AunCommandError("持久操作账本不可用", 503);
    const original = await store.get(key);
    if (!original || (providerAid !== undefined && original.providerAid !== providerAid)) throw new AunCommandError("能力操作不存在", 404);
    const ownerAid = this.abilityOwners[original.providerAid];
    if (!ownerAid || !this.isAbilityOwnerVerified(original.providerAid, ownerAid)) throw new AunCommandError("需完成该 Provider 的 Owner AID 验证", 403);
    if (original.confirmationFingerprint !== fingerprint) throw new AunCommandError("确认指纹与待确认请求不一致", 409);
    const revision = this.abilityRevisions.get(original.providerAid) ?? 0;
    if (approved && (original.state === "pending_confirmation" || options.grantDurationMs !== undefined)) {
      const failure = await this.abilityInvocationFailure(original.providerAid, original.authenticatedCaller, original.path, original.definitionId, original.params);
      const pluginId = this.bindings[original.providerAid];
      if (failure || (this.abilityRevisions.get(original.providerAid) ?? 0) !== revision || this.revokingAbilityAids.has(original.providerAid) || original.executionTarget.pluginId !== pluginId || original.executionTarget.ownerAid !== ownerAid || original.executionTarget.pluginVersion !== (this.context?.pluginVersion?.(pluginId) ?? "")) throw new AunCommandError(failure?.message ?? "能力执行目标或 Owner 配置已改变，请重新发起调用", 409);
    }
    if (!authorized() || !this.acceptingMessages || !this.isAbilityOwnerVerified(original.providerAid, ownerAid)) throw new AunCommandError("通道或 Owner 管理会话已失效", 403);
    const grantAuthorized = () => authorized() && this.acceptingMessages && this.isAbilityOwnerVerified(original.providerAid, ownerAid)
      && !this.revokingAbilityAids.has(original.providerAid) && (this.abilityRevisions.get(original.providerAid) ?? 0) === revision
      && this.abilityOwners[original.providerAid] === original.executionTarget.ownerAid && this.bindings[original.providerAid] === original.executionTarget.pluginId
      && (this.context?.pluginVersion?.(String(original.executionTarget.pluginId)) ?? "") === original.executionTarget.pluginVersion;
    const confirmation = approved ? await store.approve(original.key, fingerprint, { ...options, authorized: options.grantDurationMs !== undefined ? grantAuthorized : authorized }) : await store.reject(original.key, fingerprint, authorized);
    let entry = confirmation.entry;
    const grantId = options.grantId ?? confirmation.grant?.id;
    if (options.grantDurationMs !== undefined && confirmation.grant) this.context?.logger.info("AUN Ability 持续授权已保存", { aid: entry.providerAid, callerAid: entry.authenticatedCaller, path: entry.path, grantId, expiresAt: confirmation.grant.expiresAt, ownerAid });
    if (confirmation.started) {
      if (options.grantId) await this.sendAbilityResponse(entry.providerAid, entry.authenticatedCaller, this.abilityOperationResponse(entry));
      let result: Record<string, unknown>;
      let state: "succeeded" | "failed";
      let handlerAuthorized = false;
      try {
        const failure = await this.abilityInvocationFailure(entry.providerAid, entry.authenticatedCaller, entry.path, entry.definitionId, entry.params);
        const messageExpired = Date.now() >= entry.expiresAt;
        const confirmationExpired = Date.now() >= entry.confirmationExpiresAt;
        const expired = messageExpired || confirmationExpired;
        const invalidated = (this.abilityRevisions.get(entry.providerAid) ?? 0) !== revision || this.revokingAbilityAids.has(entry.providerAid);
        const grantUnavailable = grantId !== undefined && !store.grantActive(grantId, entry);
        if (failure || expired || invalidated || grantUnavailable || !authorized() || !this.isAbilityOwnerVerified(entry.providerAid, ownerAid) || this.abilityOwners[entry.providerAid] !== entry.executionTarget.ownerAid || this.bindings[entry.providerAid] !== entry.executionTarget.pluginId || (this.context?.pluginVersion?.(String(entry.executionTarget.pluginId)) ?? "") !== entry.executionTarget.pluginVersion) {
          result = { ...abilityFailureResult({ call_id: entry.callId, operation_id: entry.operationId, ability_path: entry.path, definition_id: entry.definitionId }, expired ? (messageExpired ? "message_expired" : "confirmation_expired") : grantUnavailable ? "grant_unavailable" : failure?.code ?? (invalidated ? "provider_invalidated" : "permission_denied"), messageExpired ? "调用已超过最晚启动时间" : confirmationExpired ? "Owner 确认申请已过期，不会执行" : grantUnavailable ? "持续授权已到期或撤销，本次能力没有执行" : failure?.message ?? "Owner 管理会话或执行目标已改变，本次能力没有执行"), execution_state: "not_executed" }; state = "failed";
        } else {
          const context = this.context!;
          const confirmed = entry;
          const beforeStart = async () => {
            if (grantId !== undefined && !store.grantActive(grantId, confirmed)) throw Object.assign(new Error("持续授权已到期或撤销，本次能力没有执行"), { code: "grant_unavailable" });
            if (this.context !== context || this.abilityOperations !== store || this.abilityAuditUnavailable || !this.acceptingMessages || !authorized() || !this.isAbilityOwnerVerified(confirmed.providerAid, ownerAid) || this.abilityOwners[confirmed.providerAid] !== ownerAid) throw Object.assign(new Error("管理会话、Owner 证明或操作账本已失效，本次能力没有执行"), { code: "confirmation_unavailable" });
            const pluginId = String(confirmed.executionTarget.pluginId);
            const rules = String(this.config.allow_from ?? "").split(",").map(value => value.trim()).filter(Boolean);
            if ((this.abilityRevisions.get(confirmed.providerAid) ?? 0) !== revision || this.revokingAbilityAids.has(confirmed.providerAid) || !this.clients.has(confirmed.providerAid) || this.bindings[confirmed.providerAid] !== pluginId || this.abilityOwners[confirmed.providerAid] !== confirmed.executionTarget.ownerAid || (context.pluginVersion?.(pluginId) ?? "") !== confirmed.executionTarget.pluginVersion || context.pluginStatus(pluginId) !== "ready" || !this.abilitySelections[confirmed.providerAid]?.includes(confirmed.path) || this.abilityLedgers[confirmed.providerAid]?.[confirmed.path]?.definition_id !== confirmed.definitionId || (rules.length && !rules.includes("*") && !rules.includes(confirmed.authenticatedCaller))) throw Object.assign(new Error("Provider 发布、Owner policy 或执行目标已改变，本次能力没有执行"), { code: "provider_invalidated" });
            await options.beforeStart?.(confirmed);
            handlerAuthorized = true;
          };
          const value = await this.callPluginAbility(String(entry.executionTarget.pluginId), entry.path, entry.params, {
            providerAid: entry.providerAid, callerAid: entry.authenticatedCaller, requestId: entry.callId, ...(entry.collaboration ? { chain: entry.collaboration } : {}), expiresAt: entry.expiresAt, beforeStart,
          });
          result = { type: "ability", role: "result", ok: true, execution_state: "completed", result: value }; state = "succeeded";
        }
      } catch (error) {
        this.context?.logger.warn("AUN Ability 执行失败，结果将持久保存", { aid: entry.providerAid, path: entry.path, error: safeError(error) });
        const code = (error as { code?: string }).code;
        const notExecuted = !handlerAuthorized;
        result = { ...abilityFailureResult({ call_id: entry.callId, operation_id: entry.operationId, ability_path: entry.path, definition_id: entry.definitionId }, notExecuted ? code ?? "execution_failed" : "execution_failed", notExecuted ? (code === "message_expired" ? "调用已超过最晚启动时间" : code === "confirmation_expired" ? "Owner 确认申请已过期，不会执行" : code === "grant_unavailable" ? "持续授权已到期或撤销，本次能力没有执行" : "管理会话或 Provider 状态已改变，本次能力没有执行") : "能力执行失败，请检查 Provider 运行日志；不会自动重试"), execution_state: notExecuted ? "not_executed" : "failed" }; state = "failed";
      }
      entry = await store.finish(entry.key, state, result);
    }
    const delivered = options.deliver !== false ? await this.sendAbilityResponse(entry.providerAid, entry.authenticatedCaller, this.abilityOperationResponse(entry)) : false;
    this.context?.logger.info("AUN Ability 逐次确认完成", { aid: entry.providerAid, callerAid: entry.authenticatedCaller, operationId: entry.operationId, state: entry.state, delivered, ...(grantId ? { grantId, grantExpiresAt: confirmation.grant?.expiresAt } : {}) });
    return { ok: true, state: entry.state, result: entry.result, delivered, ...(confirmation.grant ? { grant: confirmation.grant } : {}) };
  }

  private abilityApprovalViewKey(aid: string, ownerAid: string, threadId?: string): string {
    return JSON.stringify([aid, ownerAid, threadId ?? ""]);
  }

  private async sendAbilityControlText(aid: string, ownerAid: string, text: string, threadId?: string): Promise<void> {
    const chunks: string[] = [];
    const characters = Array.from(text);
    for (let offset = 0; offset < characters.length; offset += 4000) chunks.push(characters.slice(offset, offset + 4000).join(""));
    for (const [index, part] of chunks.entries()) {
      const message = chunks.length > 1 ? `Ability 管理消息（第 ${index + 1}/${chunks.length} 段，收全后再确认）\n${part}` : part;
      const sent = await this.callAunWithRecovery(aid, { to: ownerAid, encrypt: true, payload: { type: "text", text: message, ...(threadId ? { thread_id: threadId } : {}) } }) as { status?: unknown } | undefined;
      if (typeof sent?.status !== "string" || !successfulSendStatuses.has(sent.status)) throw new Error(`AUN 管理回复投递状态未确认：${String(sent?.status ?? "未返回状态")}`);
    }
  }

  private abilityEntrySummary(entry: AbilityOperationEntry): string {
    return [
      `操作键：${entry.key}`,
      `确认指纹：${entry.confirmationFingerprint}`,
      `调用方：${entry.authenticatedCaller}`,
      `Provider AID：${entry.providerAid}`,
      `能力路径：${entry.path}`,
      `definition_id：${entry.definitionId}`,
      `原始参数：${JSON.stringify(entry.params)}`,
      `影响：${entry.effects.join("、")}`,
      `执行目标：${String(entry.executionTarget.pluginId)}（${String(entry.executionTarget.pluginVersion)}）`,
      `operation_id：${entry.operationId}`,
      `审批截止：${new Date(entry.confirmationExpiresAt).toLocaleString("zh-CN")}`,
      `最晚启动：${new Date(entry.expiresAt).toLocaleString("zh-CN")}`,
      `确认：/ability approve ${entry.key} ${entry.confirmationFingerprint}`,
      `拒绝：/ability reject ${entry.key} ${entry.confirmationFingerprint}`,
      `允许该 Peer 使用此能力12小时：/ability approve ${entry.key} ${entry.confirmationFingerprint} 12h`,
      `永久允许该 Peer 使用此能力：/ability approve ${entry.key} ${entry.confirmationFingerprint} permanent`,
      "持续授权涵盖所示 Peer 对此 Provider 的此项能力的所有合法参数；不是只批准本次参数。可用 /ability grants 查看并撤销。",
    ].join("\n");
  }

  private async showAbilityPending(aid: string, ownerAid: string, threadId?: string): Promise<void> {
    const store = this.abilityOperations;
    if (!store || this.abilityAuditUnavailable) throw new AunCommandError("持久操作账本不可用", 503);
    const entries = (await store.pending()).filter(entry => entry.providerAid === aid);
    if (!entries.length) {
      this.abilityApprovalViews.delete(this.abilityApprovalViewKey(aid, ownerAid, threadId));
      await this.sendAbilityControlText(aid, ownerAid, "当前没有待确认的 Ability 调用。", threadId);
      return;
    }
    const viewKey = this.abilityApprovalViewKey(aid, ownerAid, threadId);
    const view = { explicit: true, entries: undefined as Array<{ key: string; confirmationFingerprint: string }> | undefined };
    this.abilityApprovalViews.set(viewKey, view);
    const text = `待确认 Ability 调用清单（${entries.length} 项，仅包含本条消息展示的固定记录）\n\n${entries.map((entry, index) => `第 ${index + 1} 项\n${this.abilityEntrySummary(entry)}`).join("\n\n---\n\n")}\n\n回复编号（例如 1,2,4）只处理选中项；回复“确认”或“拒绝”处理全部；回复“允许12小时”或“永久允许”为本清单各项授予相应持续授权，覆盖对应能力的所有合法参数。清单之后的新请求不会加入。`;
    await this.sendAbilityControlText(aid, ownerAid, text, threadId);
    if (this.abilityApprovalViews.get(viewKey) === view && this.abilityOperations === store && this.abilityOwners[aid] === ownerAid && this.acceptingMessages) view.entries = entries.map(({ key, confirmationFingerprint }) => ({ key, confirmationFingerprint }));
  }

  private async processAbilityControl(payload: unknown, aid: string): Promise<boolean> {
    const raw = payload && typeof payload === "object" ? payload as Record<string, unknown> : undefined;
    const body = raw?.payload && typeof raw.payload === "object" && !Array.isArray(raw.payload) ? raw.payload as Record<string, unknown> : undefined;
    const text = abilityControlText(raw);
    const cardReply = body?.type === "action_card_reply";
    const isCommand = /^ *\/ability(?:\s|$)/.test(text);
    const ownerAid = this.abilityOwners[aid];
    const envelope = raw?.envelope && typeof raw.envelope === "object" ? raw.envelope as Record<string, unknown> : undefined;
    const sender = typeof raw?.from === "string" ? raw.from : typeof envelope?.from === "string" ? envelope.from : undefined;
    const threadId = typeof body?.thread_id === "string" ? body.thread_id : undefined;
    const isSelectionForView = Boolean(ownerAid && sender === ownerAid && isAbilitySelectionText(text)
      && this.abilityApprovalViews.has(this.abilityApprovalViewKey(aid, ownerAid, threadId)));
    const isReply = !cardReply && !isCommand && !isAbilitySelectionText(text) && parseAbilityControl(text) !== undefined;
    const isControlText = cardReply || isCommand || isReply || isSelectionForView;
    if (!isControlText) return false;
    if (ownerAid && sender !== ownerAid) return !isReply && !isSelectionForView;
    if (!ownerAid && (isReply || isSelectionForView)) return false;
    let authenticated = false;
    const context = this.context;
    const store = this.abilityOperations;
    const revision = this.abilityRevisions.get(aid) ?? 0;
    const authorized = () => this.context === context && this.abilityOperations === store && this.acceptingMessages && !this.revokingAbilityAids.has(aid) && this.clients.has(aid) && Boolean(this.bindings[aid]) && (this.abilityRevisions.get(aid) ?? 0) === revision && this.abilityOwners[aid] === ownerAid && this.isAbilityOwnerVerified(aid, ownerAid!);
    try {
      const authPayload = typeof raw?.payload === "string" ? "/ability help" : { ...body, ...(cardReply ? { type: "text" } : {}), text: "/ability help" };
      parseAbilityControlMessage({ ...raw, ...(cardReply && raw?.type === "action_card_reply" ? { type: "message" } : {}), payload: authPayload }, aid, ownerAid);
      authenticated = true;
      const message = parseAbilityControlMessage(payload, aid, ownerAid);
      if (!message) return false;
      if (message.messageId && !this.seen.add(`ability-control:${aid}:${message.messageId}`)) return true;
      if (!this.isAbilityOwnerVerified(aid, ownerAid!)) await this.saveAbilityOwnerVerification(aid, ownerAid!);
      const { command, peerId, threadId } = message;
      if (command.action === "confirm-view" || command.action === "reject-view" || command.action === "grant-view" || command.action === "select-view") {
        const key = this.abilityApprovalViewKey(aid, ownerAid!, threadId);
        const view = this.abilityApprovalViews.get(key);
        if (command.action !== "select-view") this.abilityApprovalViews.delete(key);
        if (!view?.entries?.length) {
          await this.sendAbilityControlText(aid, peerId, "当前话题没有完整的待确认清单，本次尚未批准任何调用。下面重新发送清单，请核对后再回复“确认”、“拒绝”、“允许12小时”或“永久允许”。", threadId);
          await this.showAbilityPending(aid, peerId, threadId);
          return true;
        }
        const selected = command.action === "select-view" ? command.indexes.map(index => view.entries![index - 1]) : view.entries;
        if (selected.some(entry => !entry)) {
          await this.sendAbilityControlText(aid, peerId, `Ability 清单编号无效：请输入 1 到 ${view.entries.length} 之间的编号，可用逗号或空格分隔。`, threadId);
          return true;
        }
        this.abilityApprovalViews.delete(key);
        const approved = command.action !== "reject-view";
        const results: string[] = [];
        for (const entry of selected as Array<{ key: string; confirmationFingerprint: string }>) {
          try {
            const result = await this.decideAbilityOperation(entry.key, entry.confirmationFingerprint, approved, authorized, aid, command.action === "grant-view" ? { grantDurationMs: command.grantDurationMs } : {});
            results.push(`${entry.key.slice(0, 12)}：${String(result.state)}${result.grant ? `；${this.abilityGrantSummary(result.grant as AbilityGrant)}` : command.action === "grant-view" ? "；未保存持续授权" : "；仅处理本次调用，未授予持续授权"}`);
          } catch (error) { results.push(`${entry.key.slice(0, 12)}：未处理（${safeError(error)}）`); }
        }
        const remaining = command.action === "select-view" ? view.entries.filter((entry, index) => !command.indexes.includes(index + 1)) : [];
        if (remaining.length && this.abilityOperations === store && this.abilityOwners[aid] === ownerAid && this.acceptingMessages) this.abilityApprovalViews.set(key, { explicit: true, entries: remaining });
        const remainingChoices = remaining.map((entry, index) => `${index + 1}（原第 ${view.entries!.indexOf(entry) + 1} 项）`).join("、");
        await this.sendAbilityControlText(aid, peerId, `${command.action === "select-view" ? "选中项" : approved ? "确认" : "拒绝"}处理完成：\n${results.join("\n")}${remaining.length ? `\n仍有 ${remaining.length} 项待处理，请按剩余项重新编号回复：${remainingChoices}。` : ""}`, threadId);
        return true;
      }
      if (command.action === "help") {
        await this.sendAbilityControlText(aid, peerId, "AUN Ability 管理命令：\n/ability list：查看当前 Provider 的能力\n/ability publish <路径...>：按完整路径列表发布\n/ability revoke：撤销本 Provider 的 Ability 索引\n/ability pending：展示固定待确认清单\n/ability approve <操作键> <确认指纹>：批准单项\n/ability reject <操作键> <确认指纹>：拒绝单项\n/ability approve <操作键> <确认指纹> 12h：授权所示 Peer 使用此能力12小时（所有合法参数）\n/ability approve <操作键> <确认指纹> permanent：永久授权所示 Peer 使用此能力（所有合法参数）\n/ability grants：查看持续授权及到期时间\n/ability revoke-grant <授权ID>：撤销持续授权\n也可在清单投递成功后回复编号（如 1,2,4）批准选中项；回复“确认”“拒绝”处理全部，或回复“允许12小时”“永久允许”授予持续授权。", threadId);
      } else if (command.action === "list") {
        const definitions = await this.abilityDefinitions(aid);
        const selected = new Set(this.abilitySelections[aid] ?? []);
        const lines = definitions.map(item => `${selected.has(item.path) ? "已发布" : "未发布"} ${item.path} | ${item.name} | ${abilityDefinitionId({ ...item })}`);
        await this.sendAbilityControlText(aid, peerId, lines.length ? lines.join("\n") : "当前关联 Agent 没有可发布的 Ability。", threadId);
      } else if (command.action === "publish") {
        await this.setPublishedAbilities(aid, command.paths, authorized);
        await this.sendAbilityControlText(aid, peerId, `已发布 ${command.paths.length} 项 Ability：\n${command.paths.join("\n")}`, threadId);
      } else if (command.action === "revoke") {
        this.abilityApprovalViews.delete(this.abilityApprovalViewKey(aid, ownerAid!, threadId));
        await this.setPublishedAbilities(aid, [], authorized);
        await this.sendAbilityControlText(aid, peerId, "已撤销本 Provider 的 Ability 索引，并使现有待确认操作失效。", threadId);
      } else if (command.action === "pending") await this.showAbilityPending(aid, peerId, threadId);
      else if (command.action === "grants") {
        if (!store || this.abilityAuditUnavailable) throw new Error("持久操作账本不可用");
        const grants = await store.listGrants(aid);
        const lines = grants.map(grant => `${grant.revokedAt !== undefined ? "已撤销" : grant.expiresAt !== null && grant.expiresAt <= Date.now() ? "已到期" : "有效"} | ${grant.authenticatedCaller} | ${grant.path}\n授权ID：${grant.id}\n到期：${grant.expiresAt === null ? "永久（可随时撤销）" : new Date(grant.expiresAt).toLocaleString("zh-CN")}\n撤销：/ability revoke-grant ${grant.id}`);
        await this.sendAbilityControlText(aid, peerId, lines.length ? lines.join("\n\n") : "当前没有持续授权。", threadId);
      } else if (command.action === "revoke-grant") {
        if (!store || this.abilityAuditUnavailable || !authorized()) throw new Error("持久操作账本或 Owner 会话不可用");
        await store.revokeGrant(aid, command.grantId);
        this.context?.logger.info("AUN Ability 持续授权已撤销", { aid, ownerAid, grantId: command.grantId });
        await this.sendAbilityControlText(aid, peerId, `持续授权已撤销：${command.grantId}。此后新调用将重新审批。`, threadId);
      }
      else if (command.action === "approve" || command.action === "reject") {
        const result = await this.decideAbilityOperation(command.key, command.confirmationFingerprint, command.action === "approve", authorized, aid, { grantDurationMs: command.grantDurationMs });
        await this.sendAbilityControlText(aid, peerId, `Ability 操作状态：${String(result.state)}；结果已${result.delivered ? "回传 Peer" : "保存，等待重投"}。${result.grant ? this.abilityGrantSummary(result.grant as AbilityGrant) : command.grantDurationMs !== undefined ? "未保存持续授权。" : "仅处理本次调用，未授予持续授权。"}`, threadId);
      }
    } catch (error) {
      const replyAid = authenticated ? ownerAid : (error as { code?: string }).code === "ability_owner_unconfigured" ? sender : undefined;
      if (replyAid) {
        try { await this.sendAbilityControlText(aid, replyAid, `Ability 管理操作未完成：${safeError(error)}`, typeof body?.thread_id === "string" ? body.thread_id : undefined); }
        catch (replyError) { this.context?.logger.warn("AUN Ability 管理错误回复失败", { aid, ownerAid, error: safeError(replyError) }); }
      }
    }
    return true;
  }

  private abilityGrantSummary(grant: AbilityGrant): string {
    return `已${grant.expiresAt === null ? "永久授权" : "授权12小时"}：Peer ${grant.authenticatedCaller} → ${grant.providerAid} 的 ${grant.path}（所有合法参数）。其他能力仍需分别授权；发送 /ability grants 查看期限和撤销命令。`;
  }

  private async revokePublishedAbilities(aid: string): Promise<void> {
    if (this.bindings[aid]) await this.context?.desktopLayoutPublication?.cancelNotifications?.(this.bindings[aid]);
    this.revokingAbilityAids.add(aid);
    this.abilityRevisions.set(aid, (this.abilityRevisions.get(aid) ?? 0) + 1);
    for (const key of this.abilityApprovalViews.keys()) if (JSON.parse(key)[0] === aid) this.abilityApprovalViews.delete(key);
    const operation = (this.abilityPublications.get(aid) ?? Promise.resolve()).catch(() => undefined).then(async () => {
      await this.invalidateAbilityOperations(aid);
      this.abilitySelections[aid] = [];
      await this.persist();
      const ledger = this.abilityLedgers[aid] ?? {};
      if (!Object.keys(ledger).length) return;
      const storage = this.clients.get(aid)?.client.storage;
      if (!storage) throw new Error("AUN 能力撤销失败：身份存储不可用；调用已停用，请恢复连接后重试解绑");
      const pluginId = this.bindings[aid];
      const version = this.context?.pluginVersion?.(pluginId) ?? Object.values(ledger)[0].plugin_version;
      const published = await publishAbilityCatalog({ storage, aid, pluginId, pluginVersion: version, definitions: [], selectedPaths: [], ledger, beforeIndexWrite: async pending => { this.abilityLedgers[aid] = pending; await this.persist(); } });
      this.abilityLedgers[aid] = published.ledger;
      await this.persist();
      this.context?.logger.info("AUN 已撤销解绑身份的能力索引", { aid, catalogRevision: published.index.catalog_revision });
    });
    this.abilityPublications.set(aid, operation);
    try { await operation; }
    finally {
      if (this.abilityPublications.get(aid) === operation) this.abilityPublications.delete(aid);
      this.revokingAbilityAids.delete(aid);
    }
  }

  private async invalidateAbilityOperations(aid: string): Promise<void> {
    try { await this.abilityOperations?.invalidateProvider(aid); }
    catch (error) {
      this.abilityAuditUnavailable = true;
      this.context?.logger.error("AUN Ability 待确认记录失效结果无法持久保存，已停用 Ability 发布与执行", { aid, code: "audit_unavailable", error: safeError(error) });
      throw error;
    }
  }

  private async readJsonBody(request: import("node:http").IncomingMessage): Promise<Record<string, unknown>> {
    let raw = "";
    for await (const chunk of request) { raw += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk); if (raw.length > 65536) throw new Error("请求内容过大"); }
    const body = JSON.parse(raw || "{}");
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("请求正文必须是 JSON 对象");
    return body as Record<string, unknown>;
  }

  private saveSettings: PluginHttpHandler = async (request, response) => {
    try {
      let raw = ""; for await (const chunk of request) { raw += chunk; if (raw.length > 65536) throw new Error("请求内容过大"); }
      const body = JSON.parse(raw || "{}");
      for (const key of ["allow_from", "aun_path"]) if (typeof body[key] !== "string") return this.json(response, 400, { error: `${key} 必须是字符串` });
      if (body.encryption_seed !== undefined && typeof body.encryption_seed !== "string") return this.json(response, 400, { error: "encryption_seed 必须是字符串" });
      if (body.aun_path.trim()) { assertIndependentAunPath(body.aun_path); assertIndependentAunStore(body.aun_path); }
      this.config = { ...this.config, allow_from: body.allow_from, aun_path: body.aun_path, ...(body.encryption_seed ? { encryption_seed: body.encryption_seed } : {}) };
      await this.persist(); this.context?.logger.info("AUN 通道配置已保存"); this.json(response, 200, { ok: true });
    } catch (error) { this.context?.logger.warn("AUN 通道配置失败", { error: safeError(error) }); this.json(response, 400, { error: safeError(error) }); }
  };

  private bindAgent: PluginHttpHandler = async (request, response) => {
    try {
      let raw = ""; for await (const chunk of request) { raw += chunk; if (raw.length > 65536) throw new Error("请求内容过大"); }
      const body = JSON.parse(raw || "{}");
      const aid = typeof body.aid === "string" ? body.aid.trim() : "";
      const pluginId = typeof body.pluginId === "string" ? body.pluginId.trim() : "";
      const port = Number(body.port);
      if (!aidPattern.test(aid) || !/^[a-z][a-z0-9-]{1,63}$/.test(pluginId) || !Number.isInteger(port) || port < 1 || port > 65535) return this.json(response, 400, { error: "关联参数无效" });
      await this.identity.bind(pluginId, aid, port);
      this.json(response, 200, { ok: true });
    } catch (error) { this.json(response, 400, { error: safeError(error) }); }
  };

  private unbindAgent: PluginHttpHandler = async (request, response) => {
    try {
      let raw = ""; for await (const chunk of request) { raw += chunk; if (raw.length > 65536) throw new Error("请求内容过大"); }
      const body = JSON.parse(raw || "{}");
      const aid = typeof body.aid === "string" ? body.aid.trim() : "";
      if (!aidPattern.test(aid)) return this.json(response, 400, { error: "AID 格式无效" });
      const pluginId = this.bindings[aid];
      if (!pluginId) return this.json(response, 404, { error: "指定 AID 当前未关联 Agent" });
      if (body.force !== undefined && typeof body.force !== "boolean") return this.json(response, 400, { error: "force 必须是布尔值" });
      await this.unbindIdentity(pluginId, aid, body.force === true);
      this.json(response, 200, { ok: true, aid, pluginId });
    } catch (error) { this.json(response, error instanceof AunCommandError ? error.statusCode : 400, { error: safeError(error), ...(error instanceof AunCommandError && error.data ? error.data as object : {}) }); }
  };

  private listCommands: PluginHttpHandler = async (_request, response) => {
    response.setHeader("cache-control", "no-store");
    this.json(response, 200, { protocolVersion: 1, plugin: "aun", version: manifest.version, commands: cliCommands });
  };

  private runCommand: PluginHttpHandler = async (request, response) => {
    const controller = new AbortController();
    const onClose = () => { if (!response.writableEnded) controller.abort(); };
    if (typeof response.on === "function") response.on("close", onClose);
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of request) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        size += buffer.length;
        if (size > 65536) throw new AunCommandError("请求内容过大");
        chunks.push(buffer);
      }
      let input: { protocolVersion?: unknown; argv?: unknown };
      try { input = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { protocolVersion?: unknown; argv?: unknown }; }
      catch { throw new AunCommandError("命令请求 JSON 格式无效"); }
      if (!input || typeof input !== "object" || input.protocolVersion !== 1 || !Array.isArray(input.argv) || !input.argv.every((arg) => typeof arg === "string")) {
        throw new AunCommandError("命令请求格式无效");
      }
      const command = input.argv[0];
      const legacyLocalCommand = !this.context?.managementActor && ["directory", "repair-owner", "desktop-owner", "friends", "repair-old-aids"].includes(command) && isLoopback(request.socket?.remoteAddress);
      if (["pair", "fs", "directory", "bridge", "message", "ability", "repair-owner", "desktop-owner", "friends", "repair-old-aids", "agentmd", "thread", "ownership", "desktop-history"].includes(command) && !this.context?.managementActor?.(request) && !legacyLocalCommand) throw new AunCommandError("AUN 绑定、文件、话题、名片、名录、Bridge、消息、能力及归属命令需要本机或已认证的管理身份", 403, { code: "MANAGEMENT_AUTH_REQUIRED" });
      const result = command === "pair" ? await this.pairCommand(input.argv.slice(1), request, controller.signal) : await this.executeCommand(input.argv, controller.signal);
      const batchFailed = command === "repair-old-aids" && !!result.data && typeof result.data === "object" && Number((result.data as Record<string, unknown>).failed) > 0;
      this.commandResult(response, batchFailed ? 502 : 200, !batchFailed, result.message, result.data);
    } catch (error) {
      const failure = error instanceof AunCommandError ? error : error instanceof BridgeDirectoryError || error instanceof DirectoryQueryError ? new AunCommandError(error.message, 400, { code: error.code, ...error.details }) : error instanceof AunThreadError ? new AunCommandError(error.message, 400, { code: error.code }) : error instanceof AunFsError ? new AunCommandError(safeError(error), 400, { code: error.code, ...(error.sdkCode === undefined ? {} : { sdkCode: error.sdkCode }) }) : new AunCommandError(safeError(error), 502);
      this.commandResult(response, failure.statusCode, false, failure.message, failure.data);
    } finally { if (typeof response.off === "function") response.off("close", onClose); }
  };

  private async executeCommand(argv: string[], signal?: AbortSignal): Promise<{ message: string; data?: unknown }> {
    const [command, ...args] = argv;
    if (command === "ownership") {
      const [aid] = args;
      if (args.length !== 1 || !aidPattern.test(aid ?? "") || !this.isBridgeAid(aid)) throw new AunCommandError("需要本工程创建的有效 AID");
      const client = this.clients.get(aid)?.client;
      if (!this.store || !client) throw new AunCommandError("此 AID 尚未连接，请先恢复原身份连接，不要重新注册", 409);
      const snapshot = await readAunOwnership(this.store, client, aid);
      signal?.throwIfAborted();
      if (!this.acceptingMessages || this.clients.get(aid)?.client !== client) throw new AunCommandError("核验期间身份连接已改变，请重新查询", 409);
      return { message: snapshot.ownership.status === "consensus" ? "Owner 审批已确认" : "Owner 审批尚未确认", data: { aid, type: snapshot.type, declaredOwner: snapshot.declaredOwner, ownership: snapshot.ownership } };
    }
    if (command === "desktop-history") {
      const [verb, manager, aid, threadId] = args;
      const threads = this.threads, nativeTopics = this.nativeTopics, context = this.context;
      const agentPlugin = this.bindings[aid], association = this.bindingTimes[aid] ?? "", managerTime = this.bindingTimes[manager] ?? "";
      const connection = this.clients.get(aid), managerConnection = this.clients.get(manager);
      if (!["list", "read"].includes(verb) || args.length !== (verb === "list" ? 3 : 4)
        || !aidPattern.test(manager ?? "") || !aidPattern.test(aid ?? "") || manager === aid
        || !["doubao", "workbuddy", "dsh"].includes(agentPlugin) || this.bindings[manager] !== "manager"
        || !threads || !nativeTopics || !context || !connection || !managerConnection
        || verb === "read" && !isTopicId(threadId)) throw new AunThreadError("NOT_ALLOWED", "需要已连接的本机管理员及豆包、WorkBuddy 或 DSH 历史目标");
      const guard = () => {
        signal?.throwIfAborted();
        if (this.context !== context || this.threads !== threads || this.nativeTopics !== nativeTopics || !this.acceptingMessages
          || this.clients.get(aid) !== connection || this.clients.get(manager) !== managerConnection
          || this.unbindingAids.has(aid) || this.unbindingAids.has(manager)
          || this.bindings[aid] !== agentPlugin || (this.bindingTimes[aid] ?? "") !== association
          || this.bindings[manager] !== "manager" || (this.bindingTimes[manager] ?? "") !== managerTime
          || context.pluginStatus(agentPlugin) !== "ready") throw new AunThreadError("NOT_ALLOWED", "本机历史的身份或关联已变化");
      };
      guard();
      const budget = AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]);
      const nativeContext = { agentPlugin, providerAid: aid, callerAid: manager, association };
      const page = await nativeTopics.recent(nativeContext, 50, budget, guard, guard);
      const historyId = (id: string) => {
        const hash = createHash("sha256").update(JSON.stringify([manager, managerTime, aid, agentPlugin, association, id])).digest("hex");
        return `thread-${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
      };
      const records = (await threads.store.read()).records;
      const sessions = page.sessions.map(session => ({ ...session, threadId: records.find(record => !record.deleted && record.self === aid && record.peer === manager
        && record.nativeTask?.state === "ready" && record.nativeTask.agentPlugin === agentPlugin && record.nativeTask.association === association
        && record.nativeTask.sessionId === session.id)?.threadId ?? historyId(session.id) }));
      guard();
      if (verb === "list") return { message: "已读取桌面可见历史目录", data: { ...page, sessions } };
      const selected = sessions.find(session => session.threadId === threadId);
      if (!selected) throw new AunThreadError("TOPIC_NOT_FOUND", "原生会话不在当前可读取目录，请在桌面加载后刷新");
      const history = await nativeTopics.loadHistory(nativeContext, selected.id, budget, guard, guard);
      guard();
      if (!history.turns.some(turn => turn.text.trim())) throw new AunThreadError("TOPIC_NOT_FOUND", "该原生会话没有可读取的对话正文，请在桌面确认后重试");
      await threads.importNativeTask({ self: aid, peer: manager, threadId }, selected.title,
        { agentPlugin, association, state: "ready", sessionId: selected.id }, guard);
      guard();
      return { message: "已读取并关联原生历史", data: { ...history, threadId, peer: aid } };
    }
    if (command === "thread") {
      if (!args.length || args.length === 1 && ["help", "--help"].includes(args[0])) return { message: AUN_THREAD_USAGE };
      const parsed = parseThreadCommand(args);
      const self = String(parsed.options.self || (this.clients.size === 1 ? [...this.clients.keys()][0] : ""));
      const target = this.bindings[self], bindingTime = this.bindingTimes[self];
      if (!this.threads || !target || !this.clients.has(self)) throw new AunThreadError("INVALID_ARGUMENT", "需要 --self 指定当前已连接且关联的本端 AID");
      const data = await this.threads.execute(args, { self }, false, { guard: () => {
        signal?.throwIfAborted();
        if (!this.acceptingMessages || this.bindings[self] !== target || this.bindingTimes[self] !== bindingTime) throw new AunThreadError("NOT_ALLOWED", "AUN 身份关联已变更");
      } });
      return { message: JSON.stringify(data, null, 2), data };
    }
    if (command === "agentmd") {
      if (!args.length || args.length === 1 && ["help", "--help"].includes(args[0])) return { message: cliCommands.find(item => item.name === "agentmd")!.usage };
      const [verb, aid, ...values] = args;
      if (!aidPattern.test(aid ?? "")) throw new AunCommandError("需要有效的目标 AID");
      if (verb === "get") {
        if (values.length) throw new AunCommandError("用法：aba aun agentmd get <任意远端AID>", 400, { code: "INVALID_ARGUMENT" });
        const store = this.store;
        if (!store) throw new AunCommandError("AUN 身份存储尚未就绪，请先启动 AUN 插件", 409, { code: "AUN_NOT_READY" });
        try {
          signal?.throwIfAborted();
          const data = await readRemoteAgentMd(store, aid);
          signal?.throwIfAborted();
          if (this.store !== store) throw new AunCommandError("读取期间 AUN 身份存储已改变，请重新查询", 409, { code: "CONNECTION_CHANGED" });
          return { message: data.content, data };
        } catch (error) {
          if (error instanceof AunCommandError) throw error;
          throw new AunCommandError(safeError(error), 502, { code: typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : "REMOTE_READ_FAILED" });
        }
      }
      const port = this.agentMdPort(aid);
      let data: unknown;
      try { data = await this.agentMdMenu.local(aid, verb, values, { ...port, current: () => !signal?.aborted && port.current() }); }
      catch (error) { throw new AunCommandError(safeError(error), 409, { code: typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : "REQUEST_FAILED" }); }
      return { message: verb === "get" ? String((data as { content: string }).content) : "名片已发布并通过远端读回确认", data };
    }
    if (command === "directory") return this.directoryCommand(args);
    if (command === "bridge") return this.bridgeCommand(args, signal);
    if (command === "message") return this.messageCommand(args, signal);
    if (command === "ability") return this.remoteAbilityCommand(args, signal);
    if (command === "repair-owner") return this.repairOwnerCommand(args);
    if (command === "desktop-owner") return this.desktopOwnerCommand(args);
    if (command === "friends") return this.friendsCommand(args);
    if (command === "repair-old-aids") return this.repairOldAidsCommand(args, signal);
    if (command === "fs") {
      if (!args.length || args.length === 1 && ["help", "--help"].includes(args[0])) return { message: AUN_FS_USAGE };
      const { request, asAid } = parseAunFsCommand(args);
      const result = fsOutput(await this.executeFs(request, asAid), true);
      return { message: "AUN FS 操作完成", data: result };
    }
    if (command === "status" && !args.length) return { message: this.healthMessage, data: await this.health() };
    if (command === "list" && !args.length) {
      const groups = await this.identity.list();
      const aids = [...new Set([...groups.muAgentBridge, ...(groups.localMuAgentBridge ?? []), ...this.listStoreAids()])].sort();
      return { message: aids.length ? `AID 列表：\n${aids.join("\n")}` : "暂无本地 AID", data: {
        aids,
        bindings: this.bindings,
        bindingTimes: this.bindingTimes,
      } };
    }
    if (command === "agents" && !args.length) {
      const agents = await this.agents();
      return { message: agents.length ? `当前已就绪的 Agent 插件：\n${agents.map((agent) => `${agent.id}（${agent.displayName}）`).join("\n")}` : "暂无已就绪的 Agent 插件", data: agents };
    }
    if (command === "default-owner") return this.defaultOwnerCommand(args);
    if (command === "create") return this.createCommand(args);
    if (command === "bind" && (args.length === 2 || args.length === 3 && args[2] === "--offline")) {
      const [aid, pluginId] = args;
      const offline = args[2] === "--offline";
      if (!aidPattern.test(aid)) throw new AunCommandError("AID 格式无效");
      this.validatePluginId(pluginId);
      if (!offline) await this.requireAgent(pluginId);
      try {
        if (offline) await this.bindIdentity(pluginId, aid, true);
        else await this.patchAgentAid(pluginId, aid);
      }
      catch (error) {
        const bindingState = await this.bindingState(pluginId).catch(() => undefined);
        throw new AunCommandError(`AID 关联请求失败，已回读当前状态：${safeError(error)}`, error instanceof AunCommandError ? error.statusCode : 502, { aid, agent: pluginId, ...(bindingState ? { bindingState } : { bindingState: "unknown" }) });
      }
      return {
        message: `AID ${aid} 已关联到 ${pluginId}`,
        data: { aid, agent: pluginId },
      };
    }
    if (command === "unbind" && args.length === 1) {
      const [aid] = args;
      if (!aidPattern.test(aid)) throw new AunCommandError("AID 格式无效");
      const pluginId = this.bindings[aid];
      if (!pluginId) throw new AunCommandError("指定 AID 当前未关联 Agent");
      try { await this.identity.unbind(pluginId, aid, 0); }
      catch (error) {
        const bindingState = await this.bindingState(pluginId).catch(() => undefined);
        throw new AunCommandError(`解除关联请求失败，已回读当前状态：${safeError(error)}`, error instanceof AunCommandError ? error.statusCode : 502, { aid, agent: pluginId, ...(bindingState ? { bindingState } : { bindingState: "unknown" }) });
      }
      return { message: `已解除 AID ${aid} 与 ${pluginId} 的关联`, data: { aid, agent: pluginId } };
    }
    if (command === "disable" && args.length === 1) {
      const [aid] = args;
      if (aid === "--help" || aid === "help") return { message: cliCommands.find(item => item.name === "disable")!.usage };
      // 禁用只做长度与字符层面的基本校验：历史上登记过的非法 AID 也必须能被禁用，
      // 否则收紧规则后这些身份将无法通过任何入口解除关联。
      if (!aid || aid.startsWith("-") || /[\s\x00-\x1f\x7f]/.test(aid)) throw new AunCommandError("AID 格式无效");
      return { message: await this.disableAid(aid), data: { aid, disabled: true } };
    }
    if (command === "enable" && args.length === 1) {
      const [aid] = args;
      if (!aidPattern.test(aid)) throw new AunCommandError("AID 格式无效");
      if (!this.disabledAids.delete(aid)) throw new AunCommandError("指定 AID 未被禁用");
      this.config.disabled_aids = [...this.disabledAids].sort();
      await this.persist();
      return { message: `已解除对 ${aid} 的禁用；下次启动或绑定时会重新连接`, data: { aid, disabled: false } };
    }
    if (!["status", "list", "agents", "default-owner", "create", "bind", "unbind", "disable", "enable"].includes(command ?? "")) throw new AunCommandError(`未知 AUN 命令：${command ?? ""}`);
    throw new AunCommandError(`AUN 命令参数无效：${command}`);
  }

  private async bridgeCommand(args: string[], signal?: AbortSignal): Promise<{ message: string; data?: unknown }> {
    if (!args.length || args.length === 1 && ["help", "--help"].includes(args[0])) return { message: AUN_BRIDGE_USAGE };
    const query = parseBridgeCommand(args);
    const ownerConnection = this.ownerClients.get(query.selfAid)?.client ?? this.clients.get(query.selfAid)?.client;
    if (!ownerConnection?.storage) throw new AunFsError("INVALID_REQUEST", "--self 必须选择当前已连接且可读 Owner Storage 的 AID");
    const guard = () => {
      signal?.throwIfAborted();
      if (!this.acceptingMessages || (this.ownerClients.get(query.selfAid)?.client ?? this.clients.get(query.selfAid)?.client) !== ownerConnection) throw new AunFsError("CONNECTION_CHANGED", "Bridge 操作期间 Owner 连接已改变，请重新查询");
    };
    guard();
    if (!this.store) throw new AunFsError("AUN_NOT_READY", "AUN 身份存储尚未就绪，请先启动 AUN 插件");
    const selfVerified = await readAunOwnership(this.store, ownerConnection, query.selfAid);
    const ownerAid = selfVerified.ownership.status === "consensus" ? selfVerified.ownership.owner_aid
      : ["human", "agent"].includes(selfVerified.type) && ["unbound", "not_applicable"].includes(selfVerified.ownership.status) && !selfVerified.declaredOwner ? query.selfAid : undefined;
    guard();
    if (query.action === "register") {
      if (ownerAid !== query.selfAid) throw new AunFsError("BRIDGE_OWNERSHIP_UNCONFIRMED", "只有当前 Owner AID 可登记 Bridge 联系人备注");
      const verify = async (contact: Record<string, any>) => {
        guard();
        const verified = await readAunOwnership(this.store!, ownerConnection, query.aid!);
        const { description } = verifyBridgeCandidate(query.aid!, ownerAid!, verified);
        guard();
        return description;
      };
      const data = await addOwnerBridgeRemark(ownerConnection.storage, query.aid!, ownerAid, query.alias!, verify);
      return { message: "Bridge 已验签；Owner 联系人描述和主机备注已同步，没有创建管家绑定或修改访问权限", data };
    }
    if (!ownerAid) throw new AunFsError("BRIDGE_OWNERSHIP_UNCONFIRMED", "本端的 Owner 归属尚未确认");
    if (query.action === "cleanup") return this.cleanupBridges(ownerConnection, query.selfAid, ownerAid, query.remove!, guard);
    const directory = await readOwnerDirectory(ownerConnection.storage, ownerAid);
    const entry = resolveBridgeDirectory(directory, ownerAid, query.hostAlias!);
    let verified;
    try { verified = await readAunOwnership(this.store, ownerConnection, entry.aid); }
    catch (error) { throw new AunFsError("BRIDGE_OWNERSHIP_UNCONFIRMED", `Bridge 当前归属核验失败：${safeError(error)}`); }
    const candidate = verifyBridgeCandidate(entry.aid, ownerAid, verified);
    verifyBridgeHost(entry, query.hostAlias!, candidate.name);
    const signedDescription = candidate.description;
    if (signedDescription !== entry.description) throw new BridgeDirectoryError("BRIDGE_PURPOSE_MISMATCH", "Owner 联系人描述与 Bridge 已验签名片不一致");
    const latest = await readOwnerDirectory(ownerConnection.storage, ownerAid);
    if (latest.content_digest !== directory.content_digest) throw new AunFsError("DIRECTORY_CHANGED", "核验期间 Owner 名录已变化，请重新解析当前路由");
    // 声明摘要可能由不同版本生成，重新匹配实际条目以确认该别名仍指向已核验的目标。
    const latestEntry = resolveBridgeDirectory(latest, ownerAid, query.hostAlias!);
    if (latestEntry.aid !== entry.aid || latestEntry.name !== entry.name || latestEntry.remark !== entry.remark || latestEntry.description !== entry.description) throw new AunFsError("DIRECTORY_CHANGED", "核验期间 Bridge 联系人资料已变化，请重新解析当前路由");
    guard();
    return { message: `Bridge 路由已解析：${entry.aid}`, data: { ...bridgeResolutionData(latest, entry.aid, ownerAid, query.hostAlias!), bridge: latestEntry } };
  }

  private async cleanupBridges(client: AunConnection["client"], selfAid: string, ownerAid: string, remove: string[], guard: () => void) {
    const snapshot = await readOwnerDirectorySnapshot(client.storage!, ownerAid);
    const { directory, version } = snapshot;
    const blocked = new Set(directory.blocked_aids.map((item: { target_id: string }) => item.target_id));
    const aids: string[] = directory.entries
      .filter((entry: { aid: string }) => entry.aid.startsWith("bridge") && usableBridgeContact(entry, ownerAid, blocked))
      .map((entry: { aid: string }) => entry.aid);
    const access = await client.call("storage.check_access", {
      owner_aid: ownerAid, bucket: "default", path: OWNER_CONTACTS_PATH.slice(1), operation: "write",
    }) as { allowed?: boolean; reason?: string };
    const canWrite = access?.allowed === true;
    const protectedAids = new Set([selfAid, ownerAid, directory.personal_assistant?.aid]);
    for (const record of await this.bridgeBindings?.list() ?? []) {
      if (["created", "pending", "applying", "bound"].includes(record.state)) protectedAids.add(record.bridgeAid);
    }
    const isProtected = (aid: string) => protectedAids.has(aid) || this.bindings[aid] || this.clients.has(aid)
      || this.ownerClients.has(aid) || this.bindingAids.has(aid) || this.unbindingAids.has(aid);
    const status = aids.length ? await client.call("message.query_online", { aids }) as { online?: Record<string, boolean> } : undefined;
    const bridges = aids.map(aid => {
      const online = status?.online?.[aid];
      return { aid, online: typeof online === "boolean" ? online : null, protected: Boolean(isProtected(aid)) };
    });
    const eligible = bridges.filter(item => item.online === false && !item.protected).map(item => item.aid);
    const data = { selfAid, ownerAid, version, bridges, eligible, canWrite, reason: access?.reason, removed: [] as string[] };
    guard();
    if (!remove.length) {
      const rows = bridges.map(item => `${item.aid} ${item.online === true ? "在线" : item.online === false ? "离线" : "状态未知"}${item.protected ? "（保留）" : ""}`);
      return { message: [`Owner ${ownerAid} 名录第 ${version} 版，${canWrite ? "可写" : "无写权限"}`, ...rows].join("\n"), data };
    }
    if (remove.some(aid => !eligible.includes(aid))) throw new AunCommandError("指定 Bridge 未确认离线、仍有关联或不属于当前 Owner，已取消整批移除", 409, data);
    if (!canWrite) throw new AunCommandError(`当前身份无权修改 ${ownerAid} 的名录，请使用有写权限的 Owner 身份或在 Owner 的联系人中删除`, 403, data);
    await Promise.all(remove.map(async aid => {
      const verified = await readAunOwnership(this.store!, client, aid);
      if (verified.type !== "agent" || verified.ownership.status !== "consensus" || verified.ownership.lock !== "locked" || verified.ownership.owner_aid !== ownerAid) {
        throw new AunCommandError(`无法确认 ${aid} 的当前归属，已取消整批移除`, 409, data);
      }
    }));
    const latest = await client.call("message.query_online", { aids: remove }) as { online?: Record<string, boolean> };
    guard();
    if (this.bridgeBindingUnavailable || remove.some(aid => latest?.online?.[aid] !== false || isProtected(aid))) {
      throw new AunCommandError("桥接状态或关联已变化，请重新核对", 409, data);
    }
    const newVersion = await removeOwnerBridges(client.storage!, ownerAid, snapshot, remove);
    return { message: `已从 ${ownerAid} 的共享名录移除 ${remove.join("、")}，回读确认第 ${newVersion} 版`, data: { selfAid, ownerAid, version: newVersion, removed: remove } };
  }

  private async directoryCommand(args: string[]): Promise<{ message: string; data?: unknown }> {
    if (!args.length || args.length === 1 && ["help", "--help"].includes(args[0])) return { message: AUN_DIRECTORY_USAGE };
    const query = parseDirectoryCommand(args);
    let connection: ReturnType<AunPlugin["fsConnection"]>;
    try { connection = this.fsConnection(query.selfAid); }
    catch (error) { throw new AunFsError("INVALID_REQUEST", safeError(error).replace(/--as/g, "--self")); }
    const { aid, client } = connection;
    const verified = await readAunOwnership(this.store!, client, aid);
    const ownerAid = verified.ownership.status === "consensus" ? verified.ownership.owner_aid!
      : ["human", "agent"].includes(verified.type) && ["unbound", "not_applicable"].includes(verified.ownership.status) && !verified.declaredOwner ? aid : undefined;
    if (!ownerAid) throw new AunFsError("OWNERSHIP_PENDING", `Owner 归属尚未确认（${verified.ownership.status}），请由合法 Owner 确认或显式执行 aba aun repair-owner`);
    if (!client.storage) throw new AunFsError("UNSUPPORTED", "AUN SDK 未提供名录读取所需的 Storage");
    if (query.action === "refresh") {
      const data = await refreshDirectorySnapshot(this.context!.dataDir, aid, () => readOwnerDirectory(client.storage!, ownerAid));
      return { message: "Owner 名录已拉取并更新本工程快照", data: { selfAid: aid, ownerAid, ...data } };
    }
    const local = await readDirectoryLocalState(this.context!.dataDir, aid);
    return queryOwnerDirectory(await readOwnerDirectory(client.storage, ownerAid), query, aid, ownerAid, local);
  }

  private cliMessagingContext(selfAid: string, signal?: AbortSignal): { port: AunPeerMessagingPort; guard: () => void } {
    const context = this.context;
    const initial = this.peerConnection(selfAid, true);
    const guard = () => {
      signal?.throwIfAborted();
      const current = this.peerConnection(selfAid, true);
      if (context !== this.context || current.client !== initial.client || current.store !== initial.store
        || current.binding !== initial.binding || current.bindingTime !== initial.bindingTime) throw new AunCommandError("命令期间 AUN 身份连接或关联已改变", 409, { code: "CONNECTION_CHANGED" });
    };
    return { guard, port: {
      send: async input => { guard(); return this.cliPeerMessaging.send(input); },
      query: async input => { guard(); return this.cliPeerMessaging.query(input); },
    } };
  }

  private async messageCommand(args: string[], signal?: AbortSignal): Promise<{ message: string; data?: unknown }> {
    if (!args.length || args.length === 1 && ["help", "--help"].includes(args[0])) return { message: AUN_MESSAGE_USAGE };
    try {
      const query = parseMessageCommand(args);
      const { port } = this.cliMessagingContext(query.selfAid, signal);
      const data = await executeMessageCommand(query, port);
      return { message: query.action === "send" ? "消息已落账；业务结果以原请求查询为准" : "已查询原消息请求", data };
    } catch (error) {
      if (error instanceof AunCommandError) throw error;
      const details = error as { code?: unknown; requestId?: unknown; selfAid?: unknown; peerAid?: unknown; status?: unknown };
      const requestId = typeof details?.requestId === "string" ? details.requestId : undefined;
      throw new AunCommandError(safeError(error), requestId ? 502 : 400, {
        code: typeof details?.code === "string" ? details.code : "MESSAGE_REQUEST_FAILED",
        ...(requestId ? { requestId, selfAid: details.selfAid, peerAid: details.peerAid, status: "unknown", sent: null,
          next_action: { action: "query", requestId, resend_allowed: false } } : {}),
      });
    }
  }

  private async remoteAbilityCommand(args: string[], signal?: AbortSignal): Promise<{ message: string; data?: unknown }> {
    if (!args.length || args.length === 1 && ["help", "--help"].includes(args[0]) || args.length === 2 && args[0] === "remote" && ["help", "--help"].includes(args[1])) return { message: AUN_REMOTE_ABILITY_USAGE };
    try {
      if (args[0] !== "remote") throw new AunCommandError(AUN_REMOTE_ABILITY_USAGE, 400, { code: "ARGUMENT_INVALID" });
      const query = parseRemoteAbilityCommand(args);
      const { aid } = this.fsConnection(query.selfAid);
      const { port, guard } = this.cliMessagingContext(aid, signal);
      const service = new AunRemoteAbilityService({ selfAid: aid, dataDir: this.context!.dataDir, peerMessaging: port,
        readAunFile: async (provider, path, options) => {
          guard();
          const result = await this.readAunFile(provider, path, options);
          guard();
          return result;
        } });
      const result = await service.execute(query, signal);
      if (!result.ok) throw new AunCommandError(result.message, result.data.sent === false ? 400 : 409, result.data);
      return { message: result.message, data: result.data };
    } catch (error) {
      if (error instanceof AunCommandError) throw error;
      const details = error as { code?: unknown };
      throw new AunCommandError(safeError(error), 400, { code: typeof details?.code === "string" ? details.code : "REMOTE_ABILITY_FAILED", sent: false });
    }
  }

  private async desktopOwnerCommand(args: string[]): Promise<{ message: string; data: unknown }> {
    const [aid, flag, ownerAid] = args;
    if (args.length !== 3 || flag !== "--owner" || !aidPattern.test(aid ?? "") || !aidPattern.test(ownerAid ?? "")) throw new AunFsError("INVALID_REQUEST", "用法：aba aun desktop-owner <已连接管理员 AID> --owner <用户 Owner AID>");
    const client = this.clients.get(aid)?.client, store = this.store, context = this.context, bindingTime = this.bindingTimes[aid];
    const guard = () => {
      if (!client || !store || !this.acceptingMessages || this.context !== context || this.store !== store || this.clients.get(aid)?.client !== client
        || this.unbindingAids.has(aid) || this.bindings[aid] !== "manager" || this.bindingTimes[aid] !== bindingTime || !this.isBridgeAid(aid) || !this.listStoreAids().includes(aid)) throw new AunFsError("OWNERSHIP_CONFLICT", "桌面归属仅支持本工程当前已连接并绑定管理员的本地 AID");
    };
    guard();
    let verified = await readAunOwnership(store!, client!, aid);
    guard();
    const unlocked = ["unbound", "single_sided"].includes(verified.ownership.status) && verified.ownership.lock === "unlocked" && verified.ownership.owner_aid == null;
    if (verified.type !== "agent" || !["consensus", "single_sided", "unbound"].includes(verified.ownership.status)
      || verified.declaredOwner && verified.declaredOwner !== aid && verified.declaredOwner !== ownerAid && !unlocked) throw new AunFsError("OWNERSHIP_CONFLICT", "桌面归属不能改写已锁定的外部 Owner，需由原 Owner 正式转移");
    if (verified.declaredOwner === ownerAid) {
      let data: Record<string, unknown> | undefined;
      try {
        const result = await this.repairOwnerCommand(args, guard);
        data = result.data as Record<string, unknown>;
        guard();
        if (data.status === "pending" && (typeof data.operationId !== "string" || !operationIdPattern.test(data.operationId))) throw new AunCommandError("SDK 未返回有效的操作凭证", 502, data);
        return { ...result, data: { ...data, directorySync: data.directorySync ?? { status: "not_synced", error: "等待用户 Owner 审批" } } };
      } catch (error) {
        if (!(error instanceof AunCommandError) && !data) throw error;
        const details = error instanceof AunCommandError && error.data && typeof error.data === "object" ? error.data as Record<string, unknown> : data;
        throw new AunCommandError(`桌面归属结果未知，请凭原操作查询，不能自动重发：${safeError(error)}`, 502,
          { ownership: verified.ownership, ...details, code: "OWNERSHIP_RESULT_UNKNOWN", aid, ownerAid, resendAllowed: false });
      }
    }
    const transfer = verified.declaredOwner === aid && !unlocked;
    if (transfer && (verified.ownership.status !== "consensus" || verified.ownership.owner_aid !== aid)) throw new AunFsError("OWNERSHIP_CONFLICT", "自身 Owner 尚无有效共识，请先核验原归属，未发起转移");
    if (transfer ? !client!.transferSubaid : !client!.bindOwneraid) throw new AunFsError("OWNERSHIP_UNSUPPORTED", "当前 AUN SDK 不支持桌面用户归属操作");
    if (this.repairingOwners.has(aid)) throw new AunFsError("OWNERSHIP_BUSY", "此 AID 正在处理归属，请先查询原结果，不要重复提交");
    this.repairingOwners.add(aid);
    let task: AunOwnershipTask | undefined, operationError: unknown;
    try {
      // self-owner 同时承担原 Owner 与 sub；SDK 在同一次标准转移中签署本人的全部角色，不伪造审批事件。
      try { task = transfer ? await client!.transferSubaid!(aid, ownerAid) : await client!.bindOwneraid!(ownerAid); }
      catch (error) { operationError = error; }
      const errorOperation = (operationError as { operation_id?: unknown } | undefined)?.operation_id;
      const operationId = typeof task?.operation_id === "string" && operationIdPattern.test(task.operation_id) ? task.operation_id
        : typeof errorOperation === "string" && operationIdPattern.test(errorOperation) ? errorOperation : undefined;
      const unknown = (error: unknown, stage: string): never => {
        throw new AunCommandError(`桌面归属结果未知，请凭原操作查询，不能自动重发：${safeError(error)}`, 502,
          { code: "OWNERSHIP_RESULT_UNKNOWN", stage, aid, ownerAid, operationId, ownership: verified.ownership, resendAllowed: false });
      };
      try { guard(); verified = await readAunOwnership(store!, client!, aid); guard(); }
      catch (error) { return unknown(error, "verify"); }
      if (verified.ownership.status === "consensus" && verified.ownership.owner_aid === ownerAid) {
        let directorySync: OwnerDirectorySyncResult;
        try { await this.syncOwnerDirectory(aid, ownerAid); directorySync = { status: "synced" }; }
        catch (error) { directorySync = { status: "not_synced", error: safeError(error) }; }
        return { message: "桌面用户归属已核验", data: { aid, ownerAid, status: "repaired", operationId, ownership: verified.ownership, directorySync } };
      }
      if (operationError || !task || !["pending", "completed"].includes(task.status) || !operationId) return unknown(operationError ?? task?.reason ?? "SDK 未返回有效的操作凭证", transfer ? "transfer" : "bind");
      const original = transfer && verified.ownership.status === "consensus" && verified.ownership.owner_aid === aid;
      const candidate = verified.declaredOwner === ownerAid && ["single_sided", "unbound"].includes(verified.ownership.status);
      if (!original && !candidate) return unknown("当前归属与原请求不一致，请先核验", "verify");
      return { message: "用户 Owner 审批请求已提交，请在用户端确认；尚未形成目标共识", data: { aid, ownerAid, status: "pending", operationId, ownership: verified.ownership, directorySync: { status: "not_synced", error: "等待用户 Owner 审批" } } };
    } finally { this.repairingOwners.delete(aid); }
  }

  private async friendBinding(aid: string): Promise<FriendBinding> {
    const connection = this.clients.get(aid), pluginId = this.bindings[aid], association = JSON.stringify([pluginId, this.bindingTimes[aid] ?? ""]);
    if (!this.acceptingMessages || !connection || !this.store || !pluginId || !this.isBridgeAid(aid) || this.unbindingAids.has(aid)) throw new FriendError("FRIEND_AGENT_UNAVAILABLE", "好友目标不是本工程当前已连接的受管 Agent");
    const verified = await readAunOwnership(this.store, connection.client, aid), snapshot = verified.ownership;
    if (verified.type !== "agent" || snapshot.status !== "consensus" || snapshot.lock !== "locked" || !snapshot.owner_aid
      || !Number.isSafeInteger(snapshot.relation_version) || snapshot.relation_version! < 1) throw new FriendError("FRIEND_OWNERSHIP_UNAVAILABLE", "好友目标尚无可验证的锁定 Owner 与关系版本");
    if (!this.acceptingMessages || this.clients.get(aid) !== connection || JSON.stringify([this.bindings[aid], this.bindingTimes[aid] ?? ""]) !== association || this.unbindingAids.has(aid)) throw new FriendError("FRIEND_OWNERSHIP_CHANGED", "好友核验期间 Agent 关联已变化");
    const ownerAid = snapshot.owner_aid;
    let canApprove = false;
    if (this.bindings[ownerAid] === "manager" && this.clients.has(ownerAid) && this.isBridgeAid(ownerAid)
      && !this.unbindingAids.has(ownerAid) && this.listStoreAids().includes(ownerAid)) {
      const loaded = this.store.load(ownerAid); canApprove = loaded.ok && !!loaded.data;
    }
    return { aid, pluginId, ownerAid, relationVersion: snapshot.relation_version!, association, canApprove };
  }

  readonly updateAunManagementPeers = async <T>(aid: string, expectedRevision: string, peers: string[], apply: () => Promise<T>): Promise<T> => {
    if (this.managementConfigWrite.getStore()) return apply();
    if (!this.friendManagement || !this.acceptingMessages) throw new FriendError("CONTACT_MANAGEMENT_UNAVAILABLE", "管理授权来源账本尚未就绪，未修改 manager 名单");
    const binding = await this.friendBinding(aid);
    return this.runContact(aid, async () => {
      const guard = async () => {
        const latest = await this.friendBinding(aid);
        if (latest.ownerAid !== binding.ownerAid || latest.relationVersion !== binding.relationVersion || latest.association !== binding.association) throw new FriendError("CONTACT_MANAGEMENT_INVALIDATED", "手工管理授权期间 Owner 或关联已变化");
      };
      return this.friendManagement!.updateManual(binding, expectedRevision, peers, guard, () => this.managementConfigWrite.run(true, apply));
    });
  };

  private runContact<T>(aid: string, run: () => Promise<T>): Promise<T> {
    const previous = this.contactWrites.get(aid) ?? Promise.resolve();
    const operation = previous.catch(() => undefined).then(() => this.bindingWrite(run));
    this.contactWrites.set(aid, operation);
    void operation.finally(() => { if (this.contactWrites.get(aid) === operation) this.contactWrites.delete(aid); }).catch(() => undefined);
    return operation;
  }

  private contactConnection(aid: string): string {
    const connection = this.clients.get(aid);
    if (!connection || !this.acceptingMessages || connection.client.state !== undefined && connection.client.state !== "ready") return "";
    let token = this.contactConnections.get(connection);
    if (!token) { token = randomUUID(); this.contactConnections.set(connection, token); }
    return token;
  }

  private sendFriendControl(from: string, to: string, payload: Record<string, unknown>, params: Record<string, unknown>, guard: () => Promise<void>): Promise<unknown> {
    const sending: Record<string, unknown> = { ...params, to, payload };
    return this.callAunWithRecovery(from, sending, async () => {
      await guard();
      sending.message_id = typeof params.message_id === "string" && params.message_id.startsWith("friend-auto-") ? params.message_id : `friend-${randomUUID()}`;
    });
  }

  private async captureFriendControl(aid: string, raw: Record<string, any>): Promise<void> {
    if (await this.contactOwnerPolicies?.capture(aid, raw)) {
      void this.contactOwnerPolicies?.flush().catch(error => this.context?.logger.warn("联系人 Owner 静默回执仍待投递", { aid, error: safeError(error) }));
      return;
    }
    await this.friends!.capture(aid, raw);
  }

  private async flushContacts(): Promise<void> {
    if (!this.acceptingMessages) return;
    try {
      for (const aid of Object.keys(this.bindings)) {
        try {
          const binding = await this.friendBinding(aid);
          await this.runContact(aid, async () => {
            const guard = async () => {
              const latest = await this.friendBinding(aid);
              if (latest.ownerAid !== binding.ownerAid || latest.relationVersion !== binding.relationVersion || latest.association !== binding.association) throw new FriendError("CONTACT_CONFLICT", "联系人恢复期间归属或关联已变化");
            };
            await this.friendManagement?.recover(binding, guard);
            if (binding.canApprove) {
              const snapshot = this.menu!.friendSnapshot(aid, binding.ownerAid, binding.association);
              for (const peer of snapshot.deniedAids) if (!this.contactOwnerPolicies?.currentPolicy(binding, peer)) {
                await this.contactOwnerPolicies?.recordAppliedWithinContact(binding, peer, true, snapshot.contactGeneration[peer] ?? 0,
                  this.menu!.contactRestrictions(binding.aid, binding.ownerAid, peer), guard, { accessRevision: snapshot.accessRevision });
              }
            }
          });
          if (this.contactOwnerPolicies && !this.contactOwnerPolicies.supported(binding)) await this.contactOwnerPolicies.discover(binding, async () => {});
        } catch (error) { this.context?.logger.warn("联系人身份恢复仍待核验", { aid, error: safeError(error) }); }
      }
      await this.contactOwnerPolicies?.recover();
      await this.contactOwnerPolicies?.flush();
      await this.friends?.flush();
    } catch (error) { this.context?.logger.warn("联系人恢复尚未完成", { error: safeError(error) }); }
  }

  private async friendManagementSnapshot(binding: FriendBinding): Promise<FriendManagementSnapshot> {
    const snapshot = await this.bridgeSnapshot(binding.aid);
    if (snapshot.ownerAid !== binding.ownerAid || JSON.stringify(["manager", snapshot.association]) !== binding.association) throw new FriendError("CONTACT_MANAGEMENT_INVALIDATED", "Bridge 管理授权的 Owner 或关联已变化");
    return { ...snapshot, allowedAgents: snapshot.allowedAgents ?? [], association: binding.association, ready: this.context?.pluginStatus("manager") === "ready" };
  }

  private async patchFriendManagement(binding: FriendBinding, revision: string, peers: string[], guard: () => void | Promise<void>): Promise<FriendManagementSnapshot> {
    await guard();
    const context = this.context;
    if (!context?.saveAunManagementPeers) throw new FriendError("CONTACT_MANAGEMENT_UNAVAILABLE", "后台尚未提供同链管理授权条件写入端口");
    const saved = await this.managementConfigWrite.run(true, () => context.saveAunManagementPeers!(binding.aid, revision, peers)).catch((error: unknown) => {
      if ((error as { statusCode?: unknown })?.statusCode === 409) throw new BindingPeerWriteConflict(safeError(error), { cause: error });
      throw error;
    });
    if (saved.restartRequired === true || saved.action === "restart") throw new FriendError("CONTACT_MANAGEMENT_UNCONFIRMED", "管理名单已保存，manager 重启仍待确认");
    if (saved.action === "hot") { await guard(); await this.controlRequest("/api/plugins/manager/reload", "POST"); }
    await guard();
    return this.friendManagementSnapshot(binding);
  }

  private async contactOwnerSources(binding: FriendBinding, peer: string): Promise<ContactRestriction[]> {
    const owner = this.clients.get(binding.ownerAid);
    if (!binding.canApprove || !owner?.client.storage) throw new FriendError("CONTACT_OWNER_SYNC_REQUIRED", "本机没有真实 Owner 名录读取权限");
    const snapshot = await readOwnerDirectorySnapshot(owner.client.storage, binding.ownerAid);
    const result: ContactRestriction[] = [];
    if (snapshot.directory.blocked_aids.some((value: { target_type: string; target_id: string }) => value.target_type === "aid" && value.target_id === peer)) {
      result.push({ restriction_source: "owner_directory", source_revision: String(snapshot.version) });
    }
    const allowFrom = typeof this.config.allow_from === "string" ? this.config.allow_from : "";
    const rules = allowFrom.split(",").map(value => value.trim()).filter(Boolean);
    if (rules.length && !rules.includes("*") && !rules.includes(peer)) result.push({ restriction_source: "channel_rule", source_revision: createHash("sha256").update(allowFrom).digest("hex") });
    return result;
  }

  private async autoRejectFriend(binding: FriendBinding, input: AutoRejectContext, guard: () => Promise<void>) {
    if (!this.contactOwnerPolicies) throw new FriendError("CONTACT_OWNER_SYNC_REQUIRED", "Owner 静默拒绝服务尚未就绪");
    if (binding.canApprove) await this.runContact(binding.aid, async () => {
      await guard();
      const peer = input.invite.applicant_aid, snapshot = this.menu!.friendSnapshot(binding.aid, binding.ownerAid, binding.association);
      let sources = this.menu!.contactRestrictions(binding.aid, binding.ownerAid, peer);
      if (input.policySource === "owner_directory" || input.policySource === "channel_rule") {
        const inherited = await this.contactOwnerSources(binding, peer);
        sources = [...sources.filter(value => !["owner_directory", "channel_rule"].includes(value.restriction_source)), ...inherited];
      }
      if (!sources.length || (snapshot.contactGeneration[peer] ?? 0) !== input.policyGeneration) return;
      await this.contactOwnerPolicies!.recordAppliedWithinContact(binding, peer, true, input.policyGeneration, sources, guard, { accessRevision: snapshot.accessRevision });
    });
    return this.contactOwnerPolicies.remoteAutoReject(binding, input, guard);
  }

  private async authorizeOwnerContact(binding: FriendBinding, peer: string, action: ContactAction, authorization: ContactOwnerAuthorization, guard: () => Promise<void>): Promise<void> {
    await guard();
    const record = this.contactOwnerPolicies?.currentPolicy(binding, peer), intent = record?.intent;
    if (!record || record.authority !== "mirror" || !intent || record.operationId !== authorization.operationId || record.policyRevision !== authorization.policyRevision
      || intent.action !== `contact_${action}` || intent.expectedContactGeneration !== authorization.expectedContactGeneration
      || intent.restriction_source !== authorization.restrictionSource || JSON.stringify(intent.restrictions) !== JSON.stringify(authorization.restrictions)) throw new FriendError("CONTACT_OWNER_SYNC_REQUIRED", "联系人操作缺少当前真实 Owner 已登记的原同步意图");
  }

  private async contactTargetSnapshot(binding: FriendBinding, peer: string, operationId: string | undefined, guard: () => Promise<void>): Promise<ContactTargetSnapshot> {
    await guard();
    const current = await this.friendBinding(binding.aid);
    if (current.ownerAid !== binding.ownerAid || current.relationVersion !== binding.relationVersion || current.association !== binding.association) throw new FriendError("CONTACT_CONFLICT", "联系人查询期间归属或关联已变化");
    const snapshot = this.menu!.friendSnapshot(binding.aid, binding.ownerAid, binding.association);
    const record = this.contactOwnerPolicies?.currentPolicy(binding, peer);
    const operation = operationId && (await this.friends!.list(binding.aid)).agents[0]?.contactOperations?.find(row => row.operationId === operationId && row.peerAid === peer
      && row.ownerAid === binding.ownerAid && row.relationVersion === binding.relationVersion && row.association === binding.association
      && Number.isSafeInteger(row.policyRevision) && row.policyRevision! > 0 && (row.phase === "completed"
        || row.phase === "invalidated" && row.state === "unconfirmed" && row.retryable === true && row.result === undefined
          && record?.operationId === row.operationId && record.policyRevision === row.policyRevision));
    const access = await this.menu!.bindingAccess(binding.aid, peer), latest = await this.friendBinding(binding.aid);
    if (latest.ownerAid !== binding.ownerAid || latest.relationVersion !== binding.relationVersion || latest.association !== binding.association
      || this.menu!.friendSnapshot(binding.aid, binding.ownerAid, binding.association).accessRevision !== snapshot.accessRevision) throw new FriendError("CONTACT_CONFLICT", "联系人回读期间策略、归属或关联已变化，请刷新原操作");
    await guard();
    return { aid: binding.aid, peerAid: peer, ownerAid: binding.ownerAid, relationVersion: binding.relationVersion, association: binding.association,
      accessRevision: snapshot.accessRevision, contactGeneration: snapshot.contactGeneration[peer] ?? 0, blocked: access.blocked,
      ...(operation && operation.policyRevision !== undefined ? { operationId: operation.operationId, policyRevision: operation.policyRevision,
        ...(operation.phase === "invalidated" ? { invalidated: true as const } : {}) }
        : record?.phase === "applied" && (!operationId || record.operationId === operationId) ? { operationId: record.operationId, policyRevision: record.policyRevision } : {}) };
  }

  private async applyOwnerContactTarget(binding: FriendBinding, intent: ContactPolicyIntent, guard: () => Promise<void>): Promise<ContactTargetSnapshot> {
    await guard();

    const action = intent.action.slice("contact_".length) as ContactAction;
    const result = await this.friends!.applyOwnerContact(binding.aid, intent.applicant_aid, action,
      { ownerAid: binding.ownerAid, relationVersion: binding.relationVersion, association: binding.association, expectedAccessRevision: intent.expectedAccessRevision },
      { operationId: intent.operation_id, policyRevision: intent.policy_revision, expectedContactGeneration: intent.expectedContactGeneration, restrictions: intent.restrictions, restrictionSource: intent.restriction_source });
    if (result.phase !== "completed") throw new ContactOwnerPolicyError("CONTACT_POLICY_UNCONFIRMED", "联系人限制已保存，原操作的管理撤权仍待回读确认");
    return this.contactTargetSnapshot(binding, intent.applicant_aid, intent.operation_id, guard);
  }

  private async contactMenuQuery(aid: string, ownerAid: string, request: Record<string, any>, authorized: () => boolean): Promise<ContactTargetSnapshot> {
    const args = request.args;
    if (!args || Object.keys(args).some(key => !["self", "view", "peerAid", "operation_id"].includes(key)) || args.self !== aid || args.view !== "contact"
      || typeof args.peerAid !== "string" || !aidPattern.test(args.peerAid) || args.operation_id !== undefined && (typeof args.operation_id !== "string" || !/^[A-Za-z0-9_.:-]{1,512}$/.test(args.operation_id))) throw new FriendError("CONTACT_ARGUMENT_INVALID", "联系人单项查询参数无效");
    const binding = await this.friendBinding(aid);
    const guard = async () => { if (!authorized() || binding.ownerAid !== ownerAid) throw new FriendError("CONTACT_OWNER_SYNC_REQUIRED", "联系人 Owner 管理会话已失效"); };
    return this.contactTargetSnapshot(binding, args.peerAid, args.operation_id, guard);
  }

  private async contactMenuAction(aid: string, ownerAid: string, request: Record<string, any>, authorized: () => boolean): Promise<ContactTargetSnapshot> {
    const args = request.args, fields = ["self", "action", "operation_id", "policy_revision", "target_agent_aid", "applicant_aid", "owner_aid", "relation_version", "association", "expectedAccessRevision", "expectedContactGeneration", "restriction_source", "source_revision", "restrictions"];
    const validText = (value: unknown, maximum: number) => typeof value === "string" && !!value.trim() && value.length <= maximum && !/[\u0000-\u001f\u007f]/.test(value);
    const sources = ["manual", "legacy_local", "owner_directory", "channel_rule"];
    if (!args || Object.keys(args).some(key => !fields.includes(key)) || args.self !== aid || args.target_agent_aid !== aid || args.owner_aid !== ownerAid
      || !["contact_block", "contact_unblock", "contact_remove"].includes(args.action) || !aidPattern.test(args.applicant_aid ?? "")
      || !/^[A-Za-z0-9_.:-]{1,512}$/.test(args.operation_id ?? "") || !Number.isSafeInteger(args.policy_revision) || args.policy_revision < 1
      || !Number.isSafeInteger(args.relation_version) || args.relation_version < 1 || !validText(args.association, 4096)
      || !validText(args.expectedAccessRevision, 256) || !Number.isSafeInteger(args.expectedContactGeneration) || args.expectedContactGeneration < 0
      || !sources.includes(args.restriction_source) || args.source_revision !== undefined && !/^[A-Za-z0-9_.:-]{1,512}$/.test(args.source_revision)
      || !Array.isArray(args.restrictions) || args.restrictions.length > sources.length || args.restrictions.some((value: any) => !value || typeof value !== "object" || Array.isArray(value)
        || Object.keys(value).some(key => !["restriction_source", "source_revision"].includes(key)) || !sources.includes(value.restriction_source)
        || value.source_revision !== undefined && (typeof value.source_revision !== "string" || !/^[A-Za-z0-9_.:-]{1,512}$/.test(value.source_revision)))
      || new Set(args.restrictions.map((value: any) => value.restriction_source)).size !== args.restrictions.length) throw new FriendError("CONTACT_ARGUMENT_INVALID", "联系人 Owner 同步意图的字段、范围或版本无效");
    const binding = await this.friendBinding(aid);
    const guard = async () => {
      if (!authorized() || binding.ownerAid !== ownerAid || binding.relationVersion !== args.relation_version || binding.association !== args.association) throw new FriendError("CONTACT_OWNER_SYNC_REQUIRED", "联系人 Owner 管理会话、归属或关联已失效");
    };
    await guard();
    if (!this.contactOwnerPolicies) throw new FriendError("CONTACT_OWNER_SYNC_REQUIRED", "Owner 联系人同步服务尚未就绪");
    const { self: _self, ...intent } = args;
    await this.contactOwnerPolicies.applyOwnerIntent(binding, ownerAid, intent as ContactPolicyIntent, guard);
    return this.contactTargetSnapshot(binding, args.applicant_aid, args.operation_id, guard);
  }

  private async friendsCommand(args: string[]): Promise<{ message: string; data: unknown }> {
    if (!this.friends) throw new AunCommandError("好友待办服务尚未就绪", 503, { code: "FRIEND_UNAVAILABLE" });
    try {
      if (args.length === 1 && args[0] === "list") return { message: "已读取各 Agent 好友白名单与待办", data: await this.friends.list() };
      if (args.length === 2 && args[0] === "list" && args[1] === "--desktop") {
        const data = await this.friends.list();
        return { message: "已读取桥接与桌面 Agent 联系人", data: { ...data, agents: data.agents.filter(agent => agent.pluginId === "manager" || isDesktopAgent(agent.pluginId)) } };
      }
      if (args.length === 3 && args[0] === "list" && args[1] === "--self" && aidPattern.test(args[2])) return { message: "已读取目标 Agent 好友白名单与待办", data: await this.friends.list(args[2]) };
      if (args.length === 12 && ["remove", "block", "unblock"].includes(args[0]) && aidPattern.test(args[1]) && args[2] === "--self" && aidPattern.test(args[3])
        && args[4] === "--owner" && aidPattern.test(args[5]) && args[6] === "--relation-version" && /^[1-9]\d*$/.test(args[7]) && Number.isSafeInteger(Number(args[7]))
        && args[8] === "--association" && !!args[9].trim() && args[9].length <= 4096 && !/[\u0000-\u001f\u007f]/.test(args[9])
        && args[10] === "--revision" && !!args[11].trim() && args[11].length <= 256 && !/[\u0000-\u001f\u007f]/.test(args[11])) {
        const data = await this.friends.changeContact(args[3], args[1], args[0] as ContactAction,
          { ownerAid: args[5], relationVersion: Number(args[7]), association: args[9], expectedAccessRevision: args[11] });
        return { message: data.phase === "completed" ? args[0] === "remove" ? "联系人已删除" : args[0] === "block" ? "联系人已加入黑名单" : "联系人已移出黑名单，不会自动恢复好友" : "关系已限制，管理撤权仍待确认，请查询原操作", data };
      }
      if ([4, 6].includes(args.length) && args[0] === "invite" && aidPattern.test(args[1]) && args[2] === "--self" && aidPattern.test(args[3])
        && (args.length === 4 || args[4] === "--note" && args[5].trim())) {
        const data = await this.friends.invite(args[3], args[1], args.length === 6 ? args[5] : undefined);
        return { message: `好友邀请已保存，当前状态：${data.state}`, data };
      }
      if (args.length === 4 && args[0] === "status" && /^[A-Za-z0-9_.:-]{1,512}$/.test(args[1]) && args[2] === "--self" && aidPattern.test(args[3])) {
        const data = await this.friends.status(args[3], args[1]); return { message: `好友邀请状态：${data.state}`, data };
      }
      if ([4, 8].includes(args.length) && (args.length === 4 || args[4] === "--owner" && aidPattern.test(args[5]) && args[6] === "--revision" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(args[7])) && ["approve", "reject"].includes(args[0]) && args[2] === "--self" && aidPattern.test(args[3])) {
        const data = await this.friends.decide(args[3], args[1], args[0] as "approve" | "reject", args.length === 8 ? { ownerAid: args[5], revision: args[7] } : undefined);
        return { message: data.state === "approved" ? "该 Agent 好友白名单已保存并回读确认" : "该 Agent 好友申请已拒绝", data };
      }
      throw new FriendError("FRIEND_ARGUMENT_INVALID", "用法：aba aun friends list [--self <Agent AID> | --desktop]；invite <目标 AID> --self <Agent AID> [--note <介绍>]；status <邀请ID> --self <Agent AID>；approve|reject <申请ID> --self <Agent AID>；remove|block|unblock <对方 AID> --self <自身 AID> --owner <Owner AID> --relation-version <关系版本> --association <关联> --revision <策略版本>");
    } catch (error) { throw new AunCommandError(safeError(error), 409, { code: error instanceof FriendError ? error.code : "FRIEND_FAILED" }); }
  }

  private async repairOwnerCommand(args: string[], guard?: () => void): Promise<{ message: string; data: unknown }> {
    const [aid, flag, ownerAid] = args;
    if (args.length !== 3 || flag !== "--owner" || !aidPattern.test(aid) || !aidPattern.test(ownerAid)) throw new AunFsError("INVALID_REQUEST", "用法：aba aun repair-owner <已连接 AID> --owner <Owner AID>");
    const client = this.clients.get(aid)?.client;
    if (!client) throw new AunFsError("INVALID_REQUEST", "修复对象必须是当前已连接的 AID");
    if (this.repairingOwners.has(aid)) throw new AunFsError("OWNERSHIP_BUSY", "此 AID 正在修复归属，请先查询结果，不要重复提交");
    this.repairingOwners.add(aid);
    try {
      let verified = await readAunOwnership(this.store!, client, aid);
      guard?.();
      if (verified.type !== "agent" || !["consensus", "single_sided", "unbound"].includes(verified.ownership.status)) throw new AunFsError("OWNERSHIP_CONFLICT", "仅支持 agent 旧身份的同 Owner 修复，当前类型或归属状态不允许此操作");
      if (verified.declaredOwner && verified.declaredOwner !== ownerAid) throw new AunFsError("OWNERSHIP_CONFLICT", "指定 Owner 与已验签的现有 Owner 不同，修复命令不执行归属转移");
      let task: AunOwnershipTask | undefined;
      let operationError: unknown;
      if (verified.ownership.status !== "consensus") {
        const local = this.listStoreAids().includes(ownerAid) ? this.store?.load(ownerAid) : undefined;
        const connectedOwner = this.ownerClients.get(ownerAid)?.client ?? this.clients.get(ownerAid)?.client;
        let temporary: InstanceType<AunSdk["AUNClient"]> | undefined;
        try {
          if (aid !== ownerAid && (connectedOwner || local?.ok && local.data)) {
            const ownerClient = connectedOwner ?? (temporary = new this.sdk!.AUNClient(local!.data!.aid));
            if (!ownerClient.bindLocalSubaid) throw new AunFsError("OWNERSHIP_UNSUPPORTED", "当前 SDK 不支持本地 Owner 双边修复");
            task = await ownerClient.bindLocalSubaid(client);
          } else {
            if (!client.bindOwneraid) throw new AunFsError("OWNERSHIP_UNSUPPORTED", "当前 SDK 不支持向 Owner 提交归属请求");
            task = await client.bindOwneraid(ownerAid);
          }
        } catch (error) { operationError = error; }
        finally {
          if (temporary) try { await temporary.close(); }
          catch (error) { this.context?.logger.warn("关闭临时归属客户端失败", { error: safeError(error) }); }
        }
        try { verified = await readAunOwnership(this.store!, client, aid); guard?.(); }
        catch (error) {
          throw new AunCommandError(`归属请求后核验失败，结果未知，请先核验后再决定是否重试：${safeError(error)}`, 502, { code: "OWNERSHIP_RESULT_UNKNOWN", stage: "verify", aid, ownerAid, operationId: task?.operation_id ?? (operationError as { operation_id?: unknown } | undefined)?.operation_id });
        }
      }
      if (verified.ownership.status !== "consensus" || verified.ownership.owner_aid !== ownerAid) {
        if (operationError || task && !["pending", "completed"].includes(task.status) || verified.declaredOwner !== ownerAid) {
          const sdkError = operationError as { stringCode?: string; code?: string | number } | undefined;
          throw new AunCommandError(`Owner 归属修复未完成：${operationError ? safeError(operationError) : `${task?.code ?? verified.ownership.status}：${task?.reason ?? "当前材料未形成目标 Owner 共识"}`}`, 502, { code: sdkError?.stringCode || sdkError?.code || task?.code || "OWNERSHIP_REPAIR_FAILED", stage: "bind", aid, ownerAid, operationId: task?.operation_id ?? (operationError as { operation_id?: unknown } | undefined)?.operation_id, ownership: verified.ownership });
        }
        return { message: "归属请求已提交，等待合法 Owner 确认；尚未达成双边共识", data: { aid, ownerAid, status: "pending", operationId: task?.operation_id, ownership: verified.ownership } };
      }
      let directorySync: OwnerDirectorySyncResult;
      try { await this.syncOwnerDirectory(aid, ownerAid); directorySync = { status: "synced" }; }
      catch (error) { directorySync = { status: "not_synced", error: safeError(error) }; }
      this.context?.logger.info("AUN 旧身份 Owner 修复完成", { aid, ownerAid, directorySync });
      return { message: directorySync.status === "synced" ? "Owner 归属已核验，名录已同步" : `Owner 归属已核验，但名录未同步：${directorySync.error}`, data: { aid, ownerAid, status: "repaired", operationId: task?.operation_id, ownership: verified.ownership, directorySync } };
    } finally { this.repairingOwners.delete(aid); }
  }

  private async repairOldAidsCommand(args: string[], signal?: AbortSignal): Promise<{ message: string; data: unknown }> {
    if (args.length) throw new AunCommandError("用法：aba aun repair-old-aids [--json]");
    const aids = Object.keys(this.bindings).filter(aid => this.clients.has(aid)).sort();
    const results: Array<Record<string, unknown>> = [];
    let scanned = 0;
    for (const aid of aids) {
      if (signal?.aborted) break;
      scanned++;
      try {
        const client = this.clients.get(aid)!.client;
        const verified = await readAunOwnership(this.store!, client, aid);
        if (signal?.aborted) {
          results.push({ aid, status: "cancelled", reason: "CLI 连接已关闭，未开始归属修复" });
          break;
        }
        if (verified.type !== "agent" || !verified.declaredOwner || !["consensus", "single_sided", "unbound"].includes(verified.ownership.status)) {
          results.push({ aid, status: "skipped", reason: "没有可验证的同 Owner 旧关系，未执行修复" });
          continue;
        }
        const repaired = await this.repairOwnerCommand([aid, "--owner", verified.declaredOwner]);
        results.push({ aid, ...(repaired.data as Record<string, unknown>), message: repaired.message });
      } catch (error) {
        const details = error instanceof AunCommandError && error.data && typeof error.data === "object" ? error.data as Record<string, unknown> : undefined;
        const ownerAid = typeof details?.ownerAid === "string" ? details.ownerAid : undefined;
        results.push({
          aid,
          ...(ownerAid ? { ownerAid } : {}),
          nextAction: ownerAid ? "请将 AID、Owner AID 和错误码交给对应 Owner 或主机管理员" : "请将 AID 和错误码交给本机 AUN 或主机管理员核查签名归属；不要猜测 Owner",
          status: "failed",
          code: details?.code ?? (error instanceof AunFsError ? error.code : "OWNERSHIP_REPAIR_FAILED"),
          ...(details?.stage ? { stage: details.stage } : {}),
          ...(details?.operationId ? { operationId: details.operationId } : {}),
          ...(error instanceof AunFsError && error.sdkCode !== undefined ? { sdkCode: error.sdkCode } : {}),
          message: safeError(error),
        });
      }
    }
    const count = (status: string) => results.filter(result => result.status === status).length;
    const summary = { scanned, repaired: count("repaired"), pending: count("pending"), skipped: count("skipped"), failed: count("failed"), cancelled: signal?.aborted ?? false, results };
    this.context?.logger.info(signal?.aborted ? "AUN 批量旧身份修复因 CLI 连接关闭而停止" : "AUN 批量旧身份修复完成", { scanned: summary.scanned, repaired: summary.repaired, pending: summary.pending, skipped: summary.skipped, failed: summary.failed, cancelled: summary.cancelled });
    return { message: `已检查 ${summary.scanned} 个已连接并关联桌面 Agent 的 AID：修复 ${summary.repaired}，等待 Owner ${summary.pending}，跳过 ${summary.skipped}，失败 ${summary.failed}`, data: summary };
  }

  private async defaultOwnerCommand(args: string[]): Promise<{ message: string; data: unknown }> {
    const owner = typeof this.config.owner_aid === "string" ? this.config.owner_aid.trim() : "";
    if (!args.length) return { message: owner ? `默认 Owner：${owner}` : "未配置默认 Owner", data: { owner_aid: owner || undefined } };
    if (args.length !== 2 || args[0] !== "set") throw new AunCommandError("AUN 默认 Owner 命令参数无效");
    const nextOwner = args[1].trim();
    if (!aidPattern.test(nextOwner)) throw new AunCommandError("Owner AID 格式无效");
    this.config.owner_aid = nextOwner;
    try { await this.persist(); }
    catch (error) { this.config.owner_aid = owner; throw error; }
    return { message: "默认 Owner 已保存", data: { configured: true } };
  }

  private async createCommand(args: string[]): Promise<{ message: string; data: unknown }> {
    const aid = args[0] ?? "";
    if (!aidPattern.test(aid)) throw new AunCommandError("AID 格式无效");
    let owner = "";
    let agent = "";
    for (let index = 1; index < args.length; index++) {
      const option = args[index];
      const value = args[++index];
      if (!value || value.startsWith("--")) throw new AunCommandError(`${option} 需要参数`);
      if (option === "--owner" && !owner) owner = value;
      else if (option === "--agent" && !agent) agent = value;
      else throw new AunCommandError(`不支持的创建参数：${option}`);
    }
    if (!owner) owner = typeof this.config.owner_aid === "string" ? this.config.owner_aid.trim() : "";
    if (!owner || !aidPattern.test(owner)) throw new AunCommandError("需要有效的 --owner AID，或先设置默认 Owner");
    if (agent) {
      this.validatePluginId(agent);
      await this.requireAgent(agent);
    }
    const created = await this.createIdentity(aid, owner);
    const data = { created: true, aid, connection: created.connection ?? "ready", directorySync: created.directorySync, ...(created.operation_id ? { operationId: created.operation_id } : {}), ...(created.status === "等待 Owner 确认" ? { status: created.status } : {}) };
    if (created.connection !== "ready") throw new AunCommandError("AID 已创建，但连接失败；请先执行 aba aun list 确认，不要重试创建", 502, { ...data, connectionError: created.connectionError });
    if (agent) {
      try {
        await this.patchAgentAid(agent, aid);
      }
      catch (error) {
        const bindingState = await this.bindingState(agent).catch(() => undefined);
        throw new AunCommandError(`AID 已创建，但 Agent 关联失败，已回读当前状态：${safeError(error)}`, 502, { ...data, agent, ...(bindingState ? { bindingState } : { bindingState: "unknown" }) });
      }
    }
    return {
      message: created.status === "等待 Owner 确认" ? `AID 已创建并连接${agent ? `并关联到 ${agent}` : ""}，${created.operation_id ? `Owner 请求已提交；operation_id=${created.operation_id}，` : ""}等待 Owner 确认`
        : created.directorySync?.status === "not_synced"
        ? `AID 已创建${agent ? `并关联到 ${agent}` : "并连接"}，但 Owner 名录未同步：${created.directorySync.error ?? "原因未知"}`
        : agent ? `AID 已创建并关联到 ${agent}` : "AID 已创建并连接",
      data: { ...data, ...(agent ? { agent } : {}) },
    };
  }

  private async createIdentity(aid: string, owner: string): Promise<Awaited<ReturnType<NonNullable<Plugin["identity"]>["create"]>>> {
    try { return await this.identity.create(aid, owner); }
    catch (error) {
      if (!this.isBridgeAid(aid) && this.listStoreAids().includes(aid)) throw new AunCommandError("未由本工程创建的身份不能复用，请使用新的 AID");
      if (this.identities.has(aid) || this.listStoreAids().includes(aid)) {
        throw new AunCommandError("AID 可能已创建，但后续连接或保存失败；请先执行 aba aun list 确认，不要重试创建", 502, { created: true, aid });
      }
      if (error instanceof AunCommandError) throw error;
      throw new AunCommandError(`AID 创建失败：${safeError(error).replaceAll(owner, "[已隐藏]")}`, 502);
    }
  }

  private async agents(readyOnly = true): Promise<Array<{ id: string; displayName: string }>> {
    const payload = await this.controlRequest("/api/plugins");
    if (!Array.isArray(payload.plugins)) throw new AunCommandError("控制 API 插件列表格式无效", 502);
    return payload.plugins.filter((plugin): plugin is Record<string, unknown> => !!plugin && typeof plugin === "object" && !Array.isArray(plugin))
      .filter((plugin) => plugin.type === "agent" && (!readyOnly || plugin.status === "ready") && typeof plugin.id === "string" && /^[a-z][a-z0-9-]{1,63}$/.test(plugin.id))
      .map((plugin) => ({ id: plugin.id as string, displayName: typeof plugin.displayName === "string" ? plugin.displayName : plugin.id as string }))
      .sort((left, right) => left.id.localeCompare(right.id));
  }

  private async requireAgent(pluginId: string, readyOnly = true): Promise<void> {
    if (!(await this.agents(readyOnly)).some((agent) => agent.id === pluginId)) throw new AunCommandError(readyOnly ? "目标 Agent 不存在或尚未就绪" : "目标插件不存在或不是 Agent 插件");
  }

  private validatePluginId(pluginId: string): void {
    if (!/^[a-z][a-z0-9-]{1,63}$/.test(pluginId) || pluginId === "aun" || pluginId === "abweb") throw new AunCommandError("Agent 插件 ID 无效");
  }

  private async patchAgentAid(pluginId: string, aid: string): Promise<void> {
    await this.controlRequest(`/api/plugins/${encodeURIComponent(pluginId)}/aid`, "PATCH", { aid });
  }

  private async agentBindings(pluginId: string): Promise<string[]> {
    const aun = await this.controlPayload("/api/plugins/aun/identities");
    if (!aun.bindings || typeof aun.bindings !== "object" || Array.isArray(aun.bindings)) throw new AunCommandError("AUN 身份列表格式无效", 502);
    const bindings = aun.bindings as Record<string, unknown>;
    return Object.entries(bindings).filter(([, target]) => target === pluginId).map(([aid]) => aid).sort();
  }

  private async bindingState(pluginId: string): Promise<{ aunAids: string[]; agentAid: string }> {
    const [aun, agent] = await Promise.all([
      this.agentBindings(pluginId),
      this.controlPayload(`/api/plugins/${encodeURIComponent(pluginId)}/config`),
    ]);
    return {
      aunAids: aun,
      agentAid: typeof agent.aid === "string" ? agent.aid : "",
    };
  }

  private async controlRequest(path: string, method: "GET" | "PATCH" | "POST" = "GET", body?: unknown): Promise<Record<string, unknown>> {
    const result = await this.controlPayload(path, method, body);
    if (result.ok !== true) throw new AunCommandError("本机控制 API 响应未确认操作成功", 502);
    return result;
  }

  private bindingStore(): BridgeBindingStore {
    if (!this.bridgeBindings || this.bridgeBindingUnavailable) throw new AunCommandError("管家绑定账本不可用，已停止 manager 新派发", 503, { code: "BINDING_STORE_UNAVAILABLE" });
    return this.bridgeBindings;
  }

  private async bridgeSnapshot(aid: string): Promise<BridgeBindingIdentity & { allowedPeers: string[]; revision: string }> {
    if (!this.acceptingMessages || !this.clients.has(aid) || this.bindings[aid] !== "manager"
      || Object.values(this.bindings).filter(target => target === "manager").length !== 1) throw new AunCommandError("请选择已连接且唯一关联 manager 的 Bridge AID；请先通过身份管理处理关联", 409);
    const config = await this.controlPayload("/api/plugins/manager/config");
    if (config.aid && config.aid !== aid || config.allowedPeers !== undefined && (!Array.isArray(config.allowedPeers) || !config.allowedPeers.every(peer => typeof peer === "string" && aidPattern.test(peer)))
      || !Array.isArray(config.allowedAgents) || !config.allowedAgents.every(agent => typeof agent === "string")) throw new AunCommandError("manager 管理 AID 或具体 allowedPeers/allowedAgents 配置无效", 409);
    if (typeof config._revision !== "string" || !config._revision) throw new AunCommandError("控制 API 不支持条件配置保存，请先更新后台", 503);
    const ownerAid = await this.threadOwner(aid);
    if (!ownerAid || !this.acceptingMessages || !this.clients.has(aid) || this.bindings[aid] !== "manager") throw new AunCommandError("Bridge 需要新鲜且已确认的 Owner 共识", 409);
    return { bridgeAid: aid, ownerAid, association: this.bindingTimes[aid] ?? "", allowedAgents: [...config.allowedAgents], allowedPeers: Array.isArray(config.allowedPeers) ? [...config.allowedPeers] : [], revision: config._revision };
  }

  private sameBridge(left: BridgeBindingIdentity, right: BridgeBindingIdentity): boolean {
    return left.bridgeAid === right.bridgeAid && left.ownerAid === right.ownerAid && left.association === right.association;
  }

  private async currentBinding(record: BridgeBindingRecord): Promise<BridgeBindingRecord> {
    if (record.state !== "bound") return record;
    let valid = false;
    try {
      const snapshot = await this.bridgeSnapshot(record.bridgeAid);
      const access = await this.menu!.bindingAccess(record.bridgeAid, record.callerAid!);
      const sameOwner = record.callerAid === snapshot.ownerAid || await this.resolveAunOwner(record.callerAid!, record.bridgeAid) === snapshot.ownerAid;
      valid = this.sameBridge(record, snapshot) && (sameOwner || snapshot.allowedPeers.includes(record.callerAid!) && !!this.friendManagement && await this.friendManagement.allows(await this.friendBinding(record.bridgeAid), record.callerAid!)) && access.allowed && !access.blocked;
    } catch { /* 无法确认当前准入时使绑定失效，保留既有手工授权。 */ }
    return valid ? record : this.bindingStore().invalidate(record.invitationId);
  }

  private bindingWrite<T>(run: () => Promise<T>): Promise<T> {
    const operation = this.bridgeBindingWrites.catch(() => undefined).then(run);
    this.bridgeBindingWrites = operation;
    return operation;
  }

  private async approveBinding(record: BridgeBindingRecord, guard: () => void): Promise<BridgeBindingRecord> {
    const store = this.bindingStore();
    const snapshot = await this.bridgeSnapshot(record.bridgeAid);
    if (!this.sameBridge(record, snapshot)) throw new AunCommandError("Owner 或管理 AID 关联已变化，请重新创建邀请", 409);
    if (JSON.stringify(record.allowedAgents) !== JSON.stringify(snapshot.allowedAgents)) throw new AunCommandError("桌面授权范围已变化，请重新生成邀请并重新确认", 409);
    if (!record.callerAid) throw new AunCommandError("尚未收到管家申请", 409);
    const peer = record.callerAid, sameOwner = peer === snapshot.ownerAid || await this.resolveAunOwner(peer, record.bridgeAid) === snapshot.ownerAid, access = await this.menu!.bindingAccess(record.bridgeAid, peer);
    if (access.blocked) throw new AunCommandError("当前来源被明确禁止，不能通过绑定解除", 403);
    const target = JSON.stringify(["manager", snapshot.association]);
    if (access.ownerAid !== snapshot.ownerAid || access.target !== target) throw new AunCommandError("联系人 Owner 或关联已变化", 409);
    guard();
    return store.approve(record.invitationId, { ...snapshot, addedPeer: !snapshot.allowedPeers.includes(peer) && !sameOwner, addedContact: !access.allowed }, async (applying, updateSources) => {
      let peerAttempted = false, contactAttempted = false;
      try {
        guard();
        const current = await this.bridgeSnapshot(record.bridgeAid);
        if (!this.sameBridge(snapshot, current) || JSON.stringify(current.allowedAgents) !== JSON.stringify(record.allowedAgents)) throw new AunCommandError("manager 身份或桌面授权范围已变化，请重新确认", 409);
        const currentSameOwner = peer === current.ownerAid || await this.resolveAunOwner(peer, applying.bridgeAid) === current.ownerAid;
        if (currentSameOwner !== sameOwner) throw new AunCommandError("调用者归属在授权期间变化，请重新确认", 409);
        guard(); contactAttempted = true;
        const grant = await this.menu!.grantBindingAccess(record.bridgeAid, peer, snapshot.ownerAid, target, guard);
        if (!grant.added) await updateSources({ addedContact: false });
        const latest = await this.bridgeSnapshot(record.bridgeAid);
        if (!this.sameBridge(snapshot, latest) || JSON.stringify(latest.allowedAgents) !== JSON.stringify(record.allowedAgents)) throw new AunCommandError("保存联系人期间 manager 身份或授权范围已变化", 409);
        guard();
        const latestSameOwner = peer === latest.ownerAid || await this.resolveAunOwner(peer, applying.bridgeAid) === latest.ownerAid;
        if (latestSameOwner !== sameOwner) throw new AunCommandError("调用者归属在授权期间变化，请重新确认", 409);
        if (latest.allowedPeers.includes(peer) || latestSameOwner) await updateSources({ addedPeer: false });
        if (!latestSameOwner) {
          if (!this.friendManagement || !applying.bindingId) throw new FriendError("CONTACT_MANAGEMENT_UNAVAILABLE", "正式绑定缺少可登记的管理授权来源");
          peerAttempted = true;
          const friendBinding = await this.friendBinding(applying.bridgeAid);
          await this.friendManagement.recordSource(friendBinding, peer, "binding", applying.bindingId, guard);
        }
        const verified = await this.bridgeSnapshot(applying.bridgeAid), contact = await this.menu!.bindingAccess(applying.bridgeAid, peer);
        guard();
        if (!this.sameBridge(applying, verified) || JSON.stringify(verified.allowedAgents) !== JSON.stringify(record.allowedAgents)
          || !(verified.allowedPeers.includes(peer) || peer === verified.ownerAid || await this.resolveAunOwner(peer, applying.bridgeAid) === verified.ownerAid) || !contact.allowed || contact.blocked || this.context?.pluginStatus("manager") !== "ready") throw new AunCommandError("授权写入后回读或 manager 就绪状态未通过", 409);
      } catch (error) {
        await updateSources({ ...(!peerAttempted || error instanceof BindingPeerWriteConflict ? { addedPeer: false } : {}),
          ...(!contactAttempted || (error as { bindingAccessAdded?: boolean }).bindingAccessAdded === false ? { addedContact: false } : {}) });
        throw error;
      }
    }, guard);
  }

  private async pairCommand(argv: string[], request: Parameters<PluginHttpHandler>[0], signal: AbortSignal): Promise<{ message: string; data?: unknown }> {
    const args = argv.filter(arg => arg !== "--json"), [verb, ...values] = args;
    if (!verb || ["help", "--help"].includes(verb)) return { message: cliCommands.find(command => command.name === "pair")!.usage };
    const context = this.context, session = context?.managementSession?.(request), actor = context?.managementActor?.(request);
    const decision = ["create", "approve", "reject", "revoke", "unbind"].includes(verb);
    if (decision && !session) throw new AunCommandError("创建邀请、批准、拒绝和解绑需要有效 managementSession，请使用已登录的管理页面", 403, { code: "MANAGEMENT_SESSION_REQUIRED" });
    const guard = () => {
      signal.throwIfAborted();
      if (!this.acceptingMessages || this.context !== context || !actor || !["local", "authenticated"].includes(actor) || context?.managementActor?.(request) !== actor
        || decision && context.managementSession?.(request)?.id !== session!.id) throw new AunCommandError("管理身份或会话已改变，请重新登录管理页面", 403);
    };
    const run = async (): Promise<{ message: string; data?: unknown }> => {
      guard();
      const store = this.bindingStore();
      if (["create", "list"].includes(verb)) {
        let self: string | undefined, caller: string | undefined;
        for (let index = 0; index < values.length; index += 2) {
          const key = values[index], value = values[index + 1];
          if (!value || key === "--self" && self !== undefined || key === "--caller" && caller !== undefined || !["--self", "--caller"].includes(key)) throw new AunCommandError("pair 参数无效或重复");
          if (key === "--self") self = value; else caller = value;
        }
        if (self !== undefined && !aidPattern.test(self) || caller !== undefined && !aidPattern.test(caller) || verb === "list" && caller !== undefined) throw new AunCommandError("pair 参数无效");
        if (verb === "list") {
          const records: BridgeBindingRecord[] = [];
          for (const record of await store.list(self)) records.push(await this.currentBinding(record));
          guard(); return { message: "管家邀请与绑定列表", data: { records } };
        }
        if (!self) throw new AunCommandError("创建邀请需要 --self 指定已连接的 Bridge AID");
        if (!caller) throw new AunCommandError("创建邀请需要 --caller 指定上级管家自身的 AID");
        return this.runContact(self, async () => {
          guard();
          if (context?.pluginStatus("manager") !== "ready") throw new AunCommandError("manager 已停止或未就绪，请通过原管理入口恢复 manager 后再创建邀请", 409);
          const snapshot = await this.bridgeSnapshot(self);
          await this.menu!.bindingAccess(self, snapshot.ownerAid);
          guard();
          const created = await store.create({ ...snapshot, expectedCallerAid: caller, preauthorized: true }, guard);
          return { message: "已授权指定管家并生成短期邀请，管家执行一次引导即可绑定", data: { ...created, qrSvg: await QRCode.toString(JSON.stringify(created.invitation), { type: "svg" }) } };
        });
      }
      if (values.length !== 1 || !["approve", "reject", "revoke", "unbind", "skill"].includes(verb)) throw new AunCommandError("pair 子命令或参数无效");
      let record = await store.get(values[0]);
      if (!record) throw new AunCommandError("绑定记录不可用", 404);
      if (verb === "approve" && record.state === "bound") {
        record = await this.currentBinding(record);
        if (record.state !== "bound") throw new AunCommandError("必要授权已变化，旧绑定已失效，请重新创建邀请", 409);
      }
      guard();
      if (verb === "skill") {
        const current = await this.currentBinding(record);
        guard(); return { message: "可移植技能材料；调用端需自行完成持久登记", data: await store.skill(current.invitationId) };
      }
      let result: BridgeBindingRecord;
      if (verb === "reject") { guard(); result = await store.reject(record.invitationId, guard); }
      else if (verb === "approve") {
        result = await this.approveBinding(record, guard);
      } else {
        guard();
        result = await store.revoke(record.invitationId, async revoked => {
          if (!revoked.bindingId) return;
          const snapshot = await this.bridgeSnapshot(revoked.bridgeAid);
          guard();
          if (!this.sameBridge(revoked, snapshot)) throw new AunCommandError("绑定已撤销，Owner 或关联变化使旧白名单不能自动清理", 409);
          const peer = revoked.callerAid!;
          if (!this.friendManagement) throw new FriendError("CONTACT_MANAGEMENT_UNAVAILABLE", "正式绑定的管理授权来源尚未就绪");
          await this.friendManagement.invalidate(await this.friendBinding(revoked.bridgeAid), peer, "binding", revoked.bindingId, guard);
          guard();
          if (revoked.addedContact) await this.menu!.removeBindingAccess(revoked.bridgeAid, peer, revoked.ownerAid, JSON.stringify(["manager", revoked.association]), guard);
        }, guard);
      }
      await this.notifyBinding(result);
      const managerStopped = ["disabled", "stopped"].includes(String(this.context?.pluginStatus("manager")));
      const cleanupInstruction = result.state === "revoked" && result.callerAid && result.bindingId ? bridgeSkillRemovalGuidance(result) : undefined;
      const message = result.state === "bound" ? "Bridge 已授权，等待调用端持久登记" : result.state === "revoked"
        ? `已解绑，请停止旧技能调用；已有独立手工授权和已进入桌面的任务不受影响${managerStopped ? "。manager 已停止，请通过原管理入口配置真实管理来源并恢复服务" : ""}${cleanupInstruction ? `\n\n请将以下清理说明交给上级管家：\n${cleanupInstruction}` : ""}`
        : "邀请已拒绝";
      return { message, data: { ...result, ...(verb === "unbind" ? { managerStopped } : {}), ...(cleanupInstruction ? { cleanupInstruction } : {}) } };
    };
    if (!decision || verb === "create") return run();
    const selected = (await this.bindingStore().get(values[0]))?.bridgeAid;
    if (!selected || !aidPattern.test(selected)) throw new AunCommandError("无法核验绑定操作的 Bridge 身份", 409);
    return this.runContact(selected, run);
  }

  private async notifyBinding(record: BridgeBindingRecord): Promise<void> {
    if (!record.callerAid) return;
    try { await this.sendText(record.bridgeAid, record.callerAid, JSON.stringify(await this.bindingResult(record)), undefined, true); }
    catch (error) { this.context?.logger.warn("管家绑定结果回包未确认，可通过 /bridge status 恢复", { invitationId: record.invitationId, bindingState: record.state, error: safeError(error) }); }
  }

  private async bindingResult(record: BridgeBindingRecord): Promise<Record<string, unknown>> {
    const cleanupInstruction = ["revoked", "invalidated"].includes(record.state) && record.callerAid && record.bindingId
      ? bridgeSkillRemovalGuidance(record) : undefined;
    const nextAction = record.state === "bound"
      ? `Bridge 已授权，无需人工允许，不发送或猜测 confirm，不创建定时轮询。使用本回包 skill 的三文件材料继续：通过 AUN 查询 /abhelp --json 和 /ablist --json，把真实目录保存到安装快照。${BRIDGE_SKILL_SETUP_GUIDANCE} 新会话验证发现与真实调用后，按 connection.json 的 ready 命令报告；ready 只记录自报就绪。解绑重绑遇到同名技能时，按 SKILL.md 核对同一 AID 组合与旧绑定已为 revoked/invalidated 后才替换旧材料。`
      : record.state === "revoked" || record.state === "invalidated"
        ? `${cleanupInstruction ?? "绑定已解绑或失效，立即停止旧技能调用；不要恢复白名单。"} 已有独立手工授权和已进入桌面的任务不受影响。`
        : record.state === "pending" && !record.preauthorized
          ? "这是旧式邀请，等待本机管理员通过原 approve 流程批准；不猜测 confirm，不创建定时轮询，不重复申请。"
          : "本次尚未完成绑定，请报告真实状态并暂停，不调用桌面、不猜测 confirm、不创建定时轮询；失败重试或重新邀请由本机管理员处理。";
    return { kind: "bridge.binding.result", status: record.state, ...record, nextAction, ...(cleanupInstruction ? { cleanupInstruction } : {}), ...(record.state === "bound" ? { skill: await this.bindingStore().skill(record.invitationId) } : {}) };
  }

  private async runtimeMenuSnapshot(aid: string, includeCatalog = false, provider?: string): Promise<import("./runtime-menu").RuntimeMenuSnapshot> {
    const pluginId = this.bindings[aid];
    if (!pluginId) throw new Error("当前身份未关联 Agent");
    const keys = [...this.activeRuntimeSources].map(key => JSON.parse(key) as string[]).filter(key => key[0] === aid && (key[3] === undefined || key[3] === (this.bindingTimes[aid] ?? "")));
    const status = this.context?.pluginStatus(pluginId);
    const runtime = { status: status === "ready" ? "running" : status ?? "unknown", connected: this.clients.has(aid),
      activePeers: new Set(keys.map(key => key[1])).size, activeSessions: keys.length };
    if (pluginId === "codex-tunnel") {
      let native: import("../codex-tunnel/app-server-client").CodexModelSnapshot | undefined;
      if (status === "ready") {
        native = await this.context?.callPluginAbility?.(pluginId, "agent/model/read", { includeCatalog, ...(provider ? { provider } : {}) }, { providerAid: aid, signal: AbortSignal.timeout(9000) }) as typeof native;
      }
      const nativeWritable = native?.writable === true;
      return { ...runtime, model: native?.model ?? null, effort: native?.effort ?? null, source: native ? "agent" : "client", native, nativeWritable };
    }
    let config: Record<string, unknown> = {};
    try { config = await this.controlPayload(`/api/plugins/${encodeURIComponent(pluginId)}/config`); }
    catch { /* 无法读取配置时明确展示客户端管理，不猜测模型。 */ }
    const text = (value: unknown) => typeof value === "string" && value.trim() && value.length <= 256 && !value.includes("******") ? value.trim() : undefined;
    const desktop = !["personal-assistant", "claude-cli", "codex-cli"].includes(pluginId);
    const delegated = pluginId === "personal-assistant" && config.modelProvider !== "openai" && config.modelProvider !== undefined;
    const configured = !desktop && !delegated ? text(config.model) : undefined;
    const model = configured ?? (delegated ? `由 ${text(config.modelPlugin) ?? text(config.modelProvider) ?? "模型来源"} 管理` : desktop ? "由桌面客户端管理（未上报具体模型）" : pluginId === "personal-assistant" ? "模型配置未上报" : "使用 CLI 默认模型（未上报具体模型）");
    return { ...runtime, model, effort: "由客户端管理（未上报推理强度）", source: configured ? "agent" : "client" };
  }

  private async runtimeMenuUpdate(aid: string, ownerAid: string, request: Record<string, any>, authorized: () => boolean): Promise<unknown> {
    const target = this.bindings[aid], bindingTime = this.bindingTimes[aid];
    const guard = async () => {
      if (!authorized() || target !== "codex-tunnel" || !this.acceptingMessages || this.bindings[aid] !== target
        || this.bindingTimes[aid] !== bindingTime || await this.threadOwner(aid) !== ownerAid) throw new AunThreadError("NOT_ALLOWED", "模型操作期间身份归属或关联发生变化");
    };
    await guard();
    const args = request.args ?? {}, action = request.type === "menu.action", name = request.name ?? String(request.cmd).slice(1);
    if (args.scope !== "agent" || args.self !== undefined && args.self !== aid || args.aid !== undefined && args.aid !== aid
      || args.baseagent !== undefined && args.baseagent !== "codex" || args.peerKey !== undefined
      || Object.keys(args).some(key => !["scope", "self", "aid", "baseagent", ...(action ? ["patch"] : [])].includes(key))) throw new AunThreadError("INVALID_ARGUMENT", "模型设置仅支持当前 Agent 作用域");
    const patch = action ? args.patch : { [name]: request.value };
    if (!patch || typeof patch !== "object" || Array.isArray(patch) || !Object.keys(patch).length
      || Object.keys(patch).some(key => !["provider", "model", "effort"].includes(key))
      || Object.values(patch).some(value => typeof value !== "string" || !value.trim() || value.length > 160 || /[\u0000-\u001f\u007f]/.test(value))
      || action && (typeof patch.provider !== "string" || typeof patch.model !== "string")) throw new AunThreadError("INVALID_ARGUMENT", "需要有效的模型、服务商或推理强度");
    const snapshot = await this.runtimeMenuSnapshot(aid, true);
    if (!snapshot.nativeWritable) throw new AunThreadError("NOT_SUPPORTED", "请升级 Codex Tunnel 以支持模型切换");
    let native = snapshot.native!;
    if (patch.provider !== undefined && patch.provider !== (native.provider ?? "codex")) {
      if (!native.providers?.some(item => item.id === patch.provider)) throw new AunThreadError("INVALID_ARGUMENT", "服务商不在原生目录中");
      native = (await this.runtimeMenuSnapshot(aid, true, patch.provider)).native!;
    }
    const selected = native.models.find(item => item.value === (patch.model ?? native.model));
    if (!selected || patch.effort !== undefined && !selected.efforts.includes(patch.effort)) throw new AunThreadError("INVALID_ARGUMENT", "模型或推理强度不在原生目录中");
    await guard();
    const result = await this.context!.callPluginAbility!(target, "agent/model/write", patch, {
      providerAid: aid, callerAid: ownerAid, beforeStart: guard, signal: AbortSignal.timeout(15_000),
    }) as import("../codex-tunnel/app-server-client").CodexModelSnapshot;
    await guard();
    if (patch.model !== undefined && result.model !== patch.model || patch.effort !== undefined && result.effort !== patch.effort
      || patch.provider !== undefined && (result.provider ?? "codex") !== patch.provider) throw new AunThreadError("INVALID_STATE", "原生模型设置尚未确认保存，请重新读取");
    if (action) return { aid, baseagent: "codex", provider: result.provider ?? "codex", model: result.model, saved: true };
    return { [name]: name === "model" ? result.model : result.effort, baseagent: "codex", scope: "agent", self: aid,
      source: "agent", field: `baseagents.codex.${name}`, writable: true, saved: true };
  }

  private async controlPayload(path: string, method: "GET" | "PATCH" | "POST" = "GET", body?: unknown, maxBytes = 65536): Promise<Record<string, unknown>> {
    const base = this.controlUrl();
    let response: Response;
    try {
      response = await fetch(new URL(path, base), {
        method,
        headers: { accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(method === "PATCH" ? 120_000 : 5000),
        redirect: "error",
      });
    } catch (error) { throw new AunCommandError(`本机控制 API 请求失败：${safeError(error)}`, 502); }
    let raw: string;
    try { raw = await readResponse(response, maxBytes); }
    catch (error) {
      if (error instanceof AunCommandError) throw error;
      throw new AunCommandError(`本机控制 API 响应读取失败：${safeError(error)}`, 502);
    }
    let payload: unknown;
    try { payload = JSON.parse(raw); }
    catch { throw new AunCommandError("本机控制 API 返回的 JSON 无效", 502); }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new AunCommandError("本机控制 API 响应格式无效", 502);
    const result = payload as Record<string, unknown>;
    if (!response.ok) {
      const message = typeof result.error === "string" ? result.error : `HTTP ${response.status}`;
      throw new AunCommandError(`本机控制 API 操作失败：${message}`, response.status >= 400 && response.status < 500 ? response.status : 502);
    }
    return result;
  }

  private controlUrl(): URL {
    const controlUrl = (this.context as { runtime?: { controlUrl?: string } } | undefined)?.runtime?.controlUrl;
    if (!controlUrl) throw new AunCommandError("运行时未提供 controlUrl，请更新核心服务", 502);
    let url: URL;
    try { url = new URL(controlUrl); } catch { throw new AunCommandError("运行时 controlUrl 无效", 502); }
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    if (url.protocol !== "http:" || !["127.0.0.1", "::1"].includes(hostname) || url.username || url.password || (url.pathname !== "/") || url.search || url.hash) {
      throw new AunCommandError("运行时 controlUrl 必须指向本机回环地址", 502);
    }
    return url;
  }

  private commandResult(response: import("node:http").ServerResponse, status: number, ok: boolean, message: string, data?: unknown): void {
    response.statusCode = status;
    response.setHeader("content-type", "application/json; charset=utf-8");
    response.setHeader("cache-control", "no-store");
    response.end(JSON.stringify({ ok, message, ...(data === undefined ? {} : { data }) }));
  }

  private servePage: PluginHttpHandler = async (request, response) => {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    const file = path.endsWith("/app.js") ? "app.js" : path.endsWith("/style.css") ? "style.css" : "index.html";
    try {
      const content = await readFile(join(__dirname, "public", file));
      response.statusCode = 200; response.setHeader("content-type", file.endsWith(".js") ? "text/javascript; charset=utf-8" : file.endsWith(".css") ? "text/css; charset=utf-8" : "text/html; charset=utf-8");
      response.setHeader("cache-control", "no-store"); response.end(content);
    } catch { this.json(response, 503, { error: "AUN 设置页面资源不可用" }); }
  };

  private onMessage(payload: unknown, aid: string, replyOnly = false): Promise<void> {
    const raw = payload as { from?: unknown; message_id?: unknown; envelope?: { from?: unknown }; payload?: { request_id?: unknown; task_id?: unknown; text?: unknown } } | undefined;
    const completeReply = typeof raw?.payload?.request_id === "string"
      || this.bindings[aid] === "manager" && typeof raw?.payload?.text === "string" && /^\/abcall\s/.test(raw.payload.text);
    const pending = this.replyContext.run({ aid, peer: raw?.from ?? raw?.envelope?.from, requestId: raw?.payload?.request_id,
      ...(completeReply && typeof raw?.message_id === "string" ? { messageId: raw.message_id } : {}),
      ...(completeReply && typeof raw?.payload?.task_id === "string" ? { taskId: raw.payload.task_id } : {}),
    }, () => this.receiveMessage(payload, aid, replyOnly));
    this.inboundMessages.add(pending);
    return pending.finally(() => this.inboundMessages.delete(pending));
  }

  private async receiveMessage(payload: unknown, aid: string, replyOnly = false): Promise<void> {
    const raw = payload && typeof payload === "object" ? payload as Record<string, unknown> : undefined;
    const agentPlugin = this.bindings[aid], connection = this.clients.get(aid), association = this.bindingTimes[aid];
    const body = raw?.payload && typeof raw.payload === "object" && !Array.isArray(raw.payload) ? raw.payload as Record<string, unknown> : undefined;
    const requestId = aunLogId(body?.request_id) ?? aunLogId(body?.call_id);
    const messageId = typeof raw?.message_id === "string" ? raw.message_id : undefined;
    const inboundId = messageId ?? randomUUID();
    const envelope = raw?.envelope && typeof raw.envelope === "object" ? raw.envelope as Record<string, unknown> : undefined;
    const sender = typeof raw?.from === "string" ? raw.from : typeof envelope?.from === "string" ? envelope.from : undefined;
    const trace = { traceId: requestId ?? aunLogId(inboundId), requestId, aid, peer: aunLogId(sender), messageId: aunLogId(messageId), agentPlugin };
    this.context?.logger.info("AUN 入站回调", { ...trace,
      payloadType: aunLogId(body?.type) ?? (typeof raw?.payload === "string" ? "text" : "unknown"), role: aunLogId(body?.role), connectionState: connection?.client?.state ?? "unknown",
      agentPlugin: agentPlugin ?? "unbound", stage: "SDK收到" });
    const currentBinding = () => Boolean(connection && this.clients.get(aid) === connection && this.bindings[aid] === agentPlugin && this.bindingTimes[aid] === association && !this.unbindingAids.has(aid));
    if (!this.acceptingMessages || this.unbindingAids.has(aid)) { this.context?.logger.warn("AUN 入站消息已忽略", { traceId: inboundId, aid, stage: "通道未接收", reason: "通道未就绪" }); return; }
    try {
      if ((!replyOnly || body?.role === "reply" || body?.type === "ability" && (body.role === "ack" || body.role === "result"))
        && await this.peerMessages?.accept(aid, payload)) { void this.flushReplyDeliveries(); return; }
    } catch (error) {
      this.context?.logger.error("AUN 回包未能写入原请求账本", { ...trace, stage: "保存认证回包", error: safeError(errorDetails(error)) });
      throw error;
    }
    if (replyOnly) {
      this.context?.logger.info("AUN 未绑定身份只接收匹配本地账本的回包", { ...trace, stage: "未绑定消息忽略" });
      return;
    }
    if (body && Object.hasOwn(body, "task_interrupt")) {
      try {
        const request = body.task_interrupt as { requestId?: unknown } | null;
        if (!raw || !sender || !agentPlugin || !currentBinding() || !this.directThreadMessage(raw, aid, sender)
          || !await this.menu?.allowsChat(aid, sender) || body.type !== "text" || body.text !== "" || typeof body.thread_id !== "string"
          || typeof body.request_id !== "string" || !request || typeof request !== "object" || Array.isArray(request) || Object.keys(request).length !== 1
          || typeof request.requestId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(request.requestId) || !this.nativeTopics) throw new Error("中断身份、话题或原请求无效");
        const key = JSON.stringify([aid, sender, body.thread_id]);
        const active = this.activeNativeRequests.get(key);
        if (!active || active.requestId !== request.requestId) throw new Error("原请求已结束或不属于当前话题，未中断其他任务");
        const guard = async () => { if (!currentBinding()) throw new Error("原任务关联已变化"); await active.guard(); };
        const result = await this.nativeTopics.interrupt({ agentPlugin, providerAid: aid, callerAid: sender, association: association ?? "" }, request.requestId, AbortSignal.timeout(15_000), guard);
        await this.sendText(aid, sender, JSON.stringify({ requestId: request.requestId, ...result }), body.thread_id, true, undefined, undefined, undefined, "completed");
      } catch (error) {
        this.context?.logger.warn("AUN 原请求中断未确认", { aid, error: safeError(errorDetails(error)) });
        if (raw && sender && this.directThreadMessage(raw, aid, sender)) await this.sendText(aid, sender, `中断未确认：${safeError(errorDetails(error))}`, typeof body.thread_id === "string" ? body.thread_id : undefined, true, undefined, undefined, undefined, "failed");
      }
      return;
    }
    if (body && Object.hasOwn(body, "interaction_response")) {
      let consumed = false;
      try {
        const response = normalizeAunInteractionResponse(body.interaction_response);
        if (!raw || !sender || !agentPlugin || !currentBinding() || !this.directThreadMessage(raw, aid, sender)
          || !await this.menu?.allowsChat(aid, sender) || body.type !== "text" || body.text !== "" || typeof body.thread_id !== "string"
          || !response || body.request_id !== response.responseId || !this.taskInteractions) throw new Error("交互响应身份、话题或字段无效");
        const status = await this.taskInteractions.respond({ selfAid: aid, peerAid: sender, threadId: body.thread_id,
          requestId: response.requestId, association: association ?? "" }, response);
        consumed = true;
        await this.sendText(aid, sender, status === "accepted" ? "原任务确认已接收。" : "该确认已处理，未再次执行。", body.thread_id, true, undefined, undefined, undefined, "completed");
      } catch (error) {
        this.context?.logger.warn(consumed ? "AUN 确认已接收但回执未送达，未再次执行" : "AUN 结构化交互响应已拒绝", { aid, error: safeError(errorDetails(error)) });
        if (!consumed && raw && sender && this.directThreadMessage(raw, aid, sender)) await this.sendText(aid, sender, `确认未执行：${safeError(errorDetails(error))}`, typeof body.thread_id === "string" ? body.thread_id : undefined, true, undefined, undefined, undefined, "failed");
      }
      return;
    }
    if (raw && agentPlugin && this.threads && (body?.type === "topic-renamed" || body?.type === "event" && body.event === "topic.renamed")) {
      try {
        if (!sender || !this.directThreadMessage(raw, aid, sender) || !await this.menu?.allowsChat(aid, sender)) return;
        const data = body.type === "topic-renamed" ? body : body.data as Record<string, unknown> | undefined;
        const ref = body.thread_id ?? body.threadId;
        const name = body.type === "topic-renamed" ? data?.topicName : data?.name;
        const version = body.type === "topic-renamed" ? data?.nameUpdatedAt : data?.name_updated_at;
        if (typeof ref !== "string" || typeof name !== "string" || typeof version !== "number"
          || body.threadId !== undefined && body.threadId !== ref || body.type === "event" && data?.schema_version !== 1) return;
        await this.threads.inboundRename({ self: aid, peer: sender }, ref, name, version);
      } catch (error) { this.context?.logger.warn("AUN 话题改名事件未应用", { aid, code: error instanceof AunThreadError ? error.code : "INTERNAL_ERROR" }); }
      return;
    }
    if (isAunReply(raw?.payload)) {
      this.context?.logger.info("AUN 回复或通知已跳过任务路由", { traceId: inboundId, aid, stage: "回复检查" });
      return;
    }
    const control = raw?.payload && typeof raw.payload === "object" ? raw.payload as Record<string, unknown> : undefined;
    // 同话题已展示 Ability 清单时，“拒绝”归该清单；聊天申请仍可用完整 /access 指令处理。
    const abilityRejection = (raw?.payload === "拒绝" || control?.text === "拒绝") && this.abilityApprovalViews.has(
      this.abilityApprovalViewKey(aid, String(raw?.from ?? (raw?.envelope as Record<string, unknown> | undefined)?.from ?? ""),
        typeof control?.thread_id === "string" ? control.thread_id : undefined));
    if (raw && !abilityRejection && await this.menu?.acceptAccess(aid, raw)) return;
    if (typeof control?.type === "string" && control.type.startsWith("menu.")) {
      if (raw && await this.menu?.accept(aid, raw)) return;
      await this.onAgentMdMenu(payload, aid);
      return;
    }
    if (await this.onAgentMdText(raw, aid)) return;
    if (await this.onNaturalProfile(raw, aid)) return;
    if (!agentPlugin) { this.context?.logger.warn("AUN 入站消息已忽略", { ...trace, stage: "绑定检查", reason: "未绑定 Agent" }); return; }
    const inboundText = typeof raw?.payload === "string" ? raw.payload : typeof body?.text === "string" ? body.text : "";
    if (raw && await this.menu?.accept(aid, raw)) return;
    const inboundThreadId = typeof body?.thread_id === "string" ? body.thread_id : undefined;
    if (inboundText === "确认" && this.ownerProof.hasPendingConfirmation(aid)) {
      const ownerAid = this.abilityOwners[aid];
      let authenticated = false;
      try { authenticated = Boolean(parseAbilityControlMessage(payload, aid, ownerAid)); } catch { /* 无效信封不能验证 Owner 身份。 */ }
      if (!authenticated || !this.ownerProof.acceptConfirmation(aid, sender, inboundText, true)) {
        this.context?.logger.warn("AUN Owner 确认未通过验证", { traceId: inboundId, aid, sender: sender ?? "", stage: "Owner 确认校验", reason: authenticated ? "没有有效的待确认通知" : "需要配置 Owner AID 通过加密消息直接回复确认" });
        return;
      }
      if (typeof raw?.message_id === "string") this.seen.add(`ability-control:${aid}:${raw.message_id}`);
      for (const key of this.abilityApprovalViews.keys()) if (JSON.parse(key)[0] === aid) this.abilityApprovalViews.delete(key);
      try {
        await this.saveAbilityOwnerVerification(aid, ownerAid!);
      } catch (error) {
        this.context?.logger.error("AUN Owner 验证状态保存失败", { traceId: inboundId, aid, ownerAid, stage: "保存 Owner 验证", error: safeError(errorDetails(error)) });
        try { await this.sendText(aid, sender!, "Owner 控制权确认失败：验证结果无法持久保存，请检查 AUN 插件配置写入权限。", inboundThreadId, true); }
        catch (replyError) { this.context?.logger.warn("AUN Owner 验证结果回复失败", { aid, peer: sender, verified: false, stage: "发送 Owner 验证回执", error: safeError(errorDetails(replyError)) }); }
        return;
      }
      try { await this.sendText(aid, sender!, `Owner 控制权验证成功：${aid} 的 Owner 已保存。此操作不会批准任何能力调用，请发送 /ability help 查看管理命令。`, inboundThreadId, true); }
      catch (error) { this.context?.logger.warn("AUN Owner 验证结果回复失败", { aid, peer: sender, verified: true, stage: "发送 Owner 验证回执", error: safeError(errorDetails(error)) }); }
      this.context?.logger.info("AUN Owner 确认验证成功并已持久保存", { traceId: inboundId, aid, ownerAid });
      return;
    }
    const ownerCommand = typeof body?.text === "string" && /^\/ability-owner(?:\s|$)/.test(body.text) ? body.text.match(/^\/ability-owner ([0-9a-f]{64})$/) : undefined;
    if (typeof body?.text === "string" && /^\/ability-owner(?:\s|$)/.test(body.text)) {
      let verified = Boolean(ownerCommand && (envelope?.from === undefined || envelope.from === sender) && this.ownerProof.accept(aid, sender, ownerCommand[1], raw?.encrypted === true));
      if (verified) {
        for (const key of this.abilityApprovalViews.keys()) if (JSON.parse(key)[0] === aid) this.abilityApprovalViews.delete(key);
        const ownerAid = this.abilityOwners[aid];
        try { if (ownerAid === sender) await this.saveAbilityOwnerVerification(aid, ownerAid); else verified = false; }
        catch (error) { verified = false; this.context?.logger.error("AUN Owner 验证状态保存失败", { traceId: inboundId, aid, stage: "保存 Owner 验证", error: safeError(errorDetails(error)) }); }
      }
      this.context?.logger.info("AUN 宿主委托的 Owner 控制权验证已处理", { aid, verified });
      if (sender && raw?.encrypted === true && (envelope?.from === undefined || envelope.from === sender)) {
        const text = verified
          ? `Owner 控制权验证成功：${aid} 的 Owner 已保存。此操作不会批准任何能力调用，请发送 /ability help 查看管理命令。`
          : !ownerCommand
            ? "Owner 控制权验证失败：指令格式不正确。请使用已配置的 Owner AID 发送 /ability help。"
            : "Owner 控制权验证失败：验证指令已过期、已使用，或与本次 Owner 身份不匹配。请使用已配置的 Owner AID 发送 /ability help 重新验证。";
        try { await this.sendText(aid, sender, text, typeof body.thread_id === "string" ? body.thread_id : undefined, true); }
        catch (error) { this.context?.logger.warn("AUN Owner 验证结果回复失败", { aid, peer: sender, verified, stage: "发送 Owner 验证回执", error: safeError(errorDetails(error)) }); }
      }
      return;
    }
    if (await this.processAbilityControl(payload, aid)) return;
    if (isAbilityMessage(payload)) {
      if (this.revokingAbilityAids.has(aid)) { this.context?.logger.warn("AUN 身份正在撤销能力索引，能力调用已阻止", { aid, traceId: inboundId, stage: "撤销保护" }); return; }
      await this.onAbilityMessage(payload, aid); return;
    }
    const message = normalizeAunMessage(payload, aid, typeof this.config.allow_from === "string" ? this.config.allow_from : undefined);
    if (!message) { this.context?.logger.warn("AUN 入站消息已忽略", { traceId: inboundId, aid, stage: "消息校验", reason: "消息格式、白名单或系统事件不符合任务条件" }); return; }
    if (agentPlugin === "cc-tunnel") this.context?.logger.info("Claude 通道入站路由", {
      traceId: inboundId, aid, peer: message.peerId, threadId: message.threadId ?? "",
      encrypted: raw?.encrypted === true, recipientMatches: raw?.to === aid,
      direct: Boolean(raw && this.directThreadMessage(raw, aid, message.peerId)), version: manifest.version,
    });
    if (!this.seen.add(message.messageId ? `${aid}:${message.messageId}` : "")) { this.context?.logger.warn("AUN 入站消息已忽略", { traceId: inboundId, aid, messageId: message.messageId ?? "", stage: "去重", reason: "重复消息" }); return; }
    if (!currentBinding()) return;
    if (await this.onBridgeControl(raw!, message, aid)) return;
    if (agentPlugin === "manager" && !await this.bridgeDispatchAllowed(aid, message.peerId, raw)) return;
    if (agentPlugin === "manager" && /^\/abaid[ \t]+(?:create|bind)(?:\s|$)/.test(message.text.trim())
      && (await this.bindingStore().list(aid)).some(record => record.callerAid === message.peerId && record.addedPeer)) {
      await this.sendText(aid, message.peerId, "管家绑定仅允许只读身份列表，不能创建或改绑 AID。", undefined, true);
      return;
    }
    if (await this.onFsMessage(raw!, message, aid)) return;
    if (this.menu && !await this.menu.allowsChat(aid, message.peerId)) {
      this.context?.logger.info("AUN 联系人准入策略已拒绝消息", { ...trace, stage: "目标 AID 联系人准入", agentDispatched: false });
      await this.menu.requestChatAccess(aid, raw!);
      return;
    }
    if (!currentBinding()) return;
    if (control && Object.prototype.hasOwnProperty.call(control, "layout_diagnostic")) {
      // 系统诊断只进入维护待办，不交给桌面模型，也不修改发布候选。
      if (raw && this.directThreadMessage(raw, aid, message.peerId)) {
        try { await this.context?.desktopLayoutPublication?.receiveDiagnostic(control.layout_diagnostic as import("../../desktop-layouts/profile").LayoutDiagnostic); }
        catch { this.context?.logger.warn("桌面布局诊断格式无效，已忽略", { aid }); }
      }
      return;
    }
    if (raw && await this.onThreadText(raw, message, aid)) return;
    if (raw && await this.onTunnelCommand(raw, message, aid, agentPlugin)) return;
    // Codex Owner 关闭聊天加密时仍按话题精确路由；控制命令保留原有加密要求。
    const ownerPlainTopic = Boolean(raw && raw.encrypted !== true && ["codex-tunnel", "cc-tunnel"].includes(agentPlugin)
      && this.directThreadRoute(raw, aid, message.peerId) && await this.threadOwner(aid) === message.peerId);
    const directTopicMessage = Boolean(raw && (ownerPlainTopic || this.directThreadMessage(raw, aid, message.peerId)));
    const archivedTopicId = isTopicId(message.threadId) ? message.threadId : undefined;
    if (this.threads && directTopicMessage && archivedTopicId
      && (await this.threads.store.readIdentity(aid, message.peerId, archivedTopicId))?.topicStatus === "archived") {
      await this.sendText(aid, message.peerId, "话题已归档，消息未处理；请先恢复话题。", archivedTopicId, true);
      return;
    }
    if (this.threads && message.threadId && directTopicMessage) {
      const nativeTopic = await this.nativeThread(aid, message.peerId, message.threadId);
      if (!currentBinding()) return;
      if (nativeTopic !== undefined) {
        if (nativeTopic) await this.processNativeThreadMessage(raw!, message, aid, agentPlugin, inboundId, nativeTopic);
        else await this.sendText(aid, message.peerId, "原生话题已删除或绑定已变化，请刷新话题目录。", message.threadId, true);
        return;
      }
    }
    if (message.threadId?.startsWith("main:") && raw && this.directThreadMessage(raw, aid, message.peerId)) {
      try { message.threadId = wireThread(aid, message.peerId, message.threadId); }
      catch { await this.sendText(aid, message.peerId, "INVALID_THREAD_REF：主话题与当前关系不匹配", undefined, true); return; }
    }
    const sourceKey = JSON.stringify([aid, message.peerId, message.threadId ?? ""]);
    const personal = agentPlugin === "personal-assistant";
    const cancelPending = personal ? () => {
      const controller = this.queueCancellations.get(sourceKey);
      const busy = this.pendingMessages.has(sourceKey);
      controller?.abort(new Error("个人助理请求已停止"));
      if (this.queueCancellations.get(sourceKey) === controller) this.queueCancellations.delete(sourceKey);
      this.pendingMessages.delete(sourceKey);
      this.pendingThreadSessions.delete(sourceKey);
      return busy;
    } : undefined;
    if (!personal && this.pendingMessages.has(sourceKey) && !message.attachments?.length && !message.attachmentError && newSessionCommand.test(message.text.trim())) {
      try { await this.sendText(aid, message.peerId, "新建会话失败：当前会话正在执行任务，请等待完成后再新建会话", message.threadId); }
      catch (error) { this.context?.logger.warn("AUN 错误回复失败", { error: safeError(error) }); }
      return;
    }
    let topic: ThreadRecord | undefined;
    const topicAssociation = this.bindingTimes[aid] ?? "";
    let lease: import("./thread-runtime").ThreadLease | undefined;
    let beforeInput: Promise<unknown> | undefined;
    if (this.threads && directTopicMessage
      && (!message.threadId || isTopicId(message.threadId) || message.threadId.startsWith("main:"))) {
      try {
        message.threadId = wireThread(aid, message.peerId, message.threadId);
        topic = await this.threads.register({ self: aid, peer: message.peerId, threadId: message.threadId }, {
          name: message.topicName, status: message.topicStatus,
          message: { msgId: message.messageId || inboundId, dir: "in", from: message.peerId, to: aid,
            timestamp: Date.now(), time: new Date().toISOString(), msgType: message.attachments?.length ? "attachment" : "text", content: message.text },
        }, { guard: () => {
          if (!this.acceptingMessages || this.bindings[aid] !== agentPlugin) throw new AunThreadError("NOT_ALLOWED", "接收期间 AUN 身份关联已变更");
        } });
        if (topic.deleted) return;
        ({ lease, before: beforeInput } = this.beginThreadMessage(topic, message, aid, agentPlugin, sourceKey));
      } catch (error) {
        await this.sendText(aid, message.peerId, `话题接收失败：${error instanceof AunThreadError ? `${error.code}：${error.message}` : "无法保存话题"}`, message.threadId, true);
        return;
      }
    }
    if (personal && !message.attachments?.length && !message.attachmentError && /^\/(?:stop|cancel|list|switch|name|rename|current|status|history|delete|help|new)(?:[ \t]+[^\r\n]*)?$/.test(message.text.trim())) {
      if (!currentBinding()) return;
      await this.processMessage(message, aid, agentPlugin, inboundId, undefined, cancelPending, topic);
      return;
    }
    const pending = this.pendingMessages.get(sourceKey);
    if (pending) this.context?.logger.info("AUN 消息等待同会话前序任务", { ...trace, threadId: aunLogId(message.threadId), stage: "会话队列" });
    const cancellation = personal ? this.queueCancellations.get(sourceKey) ?? new AbortController() : undefined;
    if (cancellation) this.queueCancellations.set(sourceKey, cancellation);
    const executionSignal = lease ? AbortSignal.any([lease.signal, ...(cancellation ? [cancellation.signal] : [])]) : cancellation?.signal;
    const current = (beforeInput ?? Promise.resolve()).then(() => abortable((pending ?? Promise.resolve()).catch(() => undefined), executionSignal)).then(async () => {
      executionSignal?.throwIfAborted();
      if (!currentBinding()) return;
      if (pending && this.menu && !await this.menu.allowsChat(aid, message.peerId)) return;
      if (agentPlugin === "manager" && !await this.bridgeDispatchAllowed(aid, message.peerId, raw)) return;
      executionSignal?.throwIfAborted();
      if (!currentBinding()) return;
      const isPrivate = !raw?.group_id && !raw?.group_aid && raw?.chat_type !== "group" && !envelope?.group_id && !envelope?.group_aid && envelope?.chat_type !== "group" && aidPattern.test(message.peerId);
      const activeSourceKey = JSON.stringify([aid, message.peerId, topic?.sessionId ?? message.threadId ?? "", topicAssociation]);
      if (isPrivate) this.activeRuntimeSources.add(activeSourceKey);
      try {
        if (topic && executionSignal && await this.processCreatedThreadMessage(raw!, message, aid, agentPlugin, topicAssociation, topic, executionSignal, ownerPlainTopic)) return;
        return await this.processMessage(message, aid, agentPlugin, inboundId, executionSignal, cancelPending, topic);
      }
      finally { if (isPrivate) this.activeRuntimeSources.delete(activeSourceKey); }
    });
    this.pendingMessages.set(sourceKey, current);
    if (topic) this.pendingThreadSessions.set(sourceKey, topic.sessionId);
    // 排队状态走在线事件，不发送会触发对端模型回合的会话消息。
    if (pending && !beforeInput && !executionSignal?.aborted) this.notifyTaskStatus(aid, message, message.messageId || inboundId, "queued");
    try { await current; }
    catch (error) {
      if (!executionSignal?.aborted) {
        if (error instanceof AunThreadError && error.code === "CODEX_INPUT_INTERRUPT_UNCONFIRMED") await this.sendText(aid, message.peerId, error.message, message.threadId, true, undefined, topic, undefined, "failed");
        else throw error;
      }
    }
    finally {
      lease?.finish();
      if (this.pendingMessages.get(sourceKey) === current) {
        this.pendingMessages.delete(sourceKey);
        this.pendingThreadSessions.delete(sourceKey);
        if (this.queueCancellations.get(sourceKey) === cancellation) this.queueCancellations.delete(sourceKey);
      }
    }
  }

  private directThreadMessage(raw: Record<string, any>, aid: string, peer: string): boolean {
    return raw.encrypted === true && this.directThreadRoute(raw, aid, peer);
  }

  private directThreadRoute(raw: Record<string, any>, aid: string, peer: string): boolean {
    return raw.from === peer && raw.to === aid && isTopicAid(peer)
      && [raw, raw.payload, raw.envelope].every(value => !value || typeof value !== "object"
        || !value.group_id && !value.group_aid && (!value.chat_type || ["private", "direct", "p2p", "dm"].includes(value.chat_type)))
      && (!raw.envelope?.from || raw.envelope.from === peer) && (!raw.envelope?.to || raw.envelope.to === aid);
  }

  private async onBridgeControl(raw: Record<string, unknown>, message: NormalizedAunMessage, aid: string): Promise<boolean> {
    const text = message.text.trim();
    if (!/^\/bridge(?:\s|$)/.test(text)) return false;
    const body = raw.payload && typeof raw.payload === "object" ? raw.payload as Record<string, unknown> : undefined;
    if (this.bindings[aid] !== "manager" || !this.directThreadMessage(raw, aid, message.peerId) || body?.attachments !== undefined
      || raw.attachments !== undefined || message.attachments?.length || message.attachmentError || body?.type !== "text") return true;
    const args = text.split(/[ \t]+/), [, verb, ...values] = args;
    if (verb === "bind" && values[2] !== message.peerId) return true;
    try {
      if (/[\r\n]/.test(text)) throw new AunCommandError("绑定控制命令必须是单行文本");
      const store = this.bindingStore();
      const context = this.context, connection = this.clients.get(aid), association = this.bindingTimes[aid];
      const guard = () => {
        if (!this.acceptingMessages || this.context !== context || this.bridgeBindings !== store || this.clients.get(aid) !== connection
          || !connection || this.bindings[aid] !== "manager" || this.bindingTimes[aid] !== association) throw new AunCommandError("绑定期间通道生命周期或身份关联已变化", 409);
      };
      let record: BridgeBindingRecord;
      if (verb === "bind" && values.length === 3) {
        record = await this.runContact(aid, async () => {
          guard();
          let requested = await store.request({ bridgeAid: aid, callerAid: message.peerId, invitationId: values[0], token: values[1] });
          requested = await this.currentBinding(requested);
          guard();
          if (requested.preauthorized === true && requested.state === "pending") requested = await this.approveBinding(requested, guard);
          return requested;
        });
      } else if (verb === "help" && !values.length) {
        const own = (await store.list(aid)).filter(item => item.callerAid === message.peerId).at(-1);
        if (!own) throw new AunCommandError("当前调用端没有可查询的绑定申请", 404);
        record = await this.currentBinding(await store.status({ bridgeAid: aid, callerAid: message.peerId, id: own.invitationId }));
      } else if (["status", "help", "skill", "ready"].includes(verb)) {
        if (values.length !== (verb === "ready" ? 3 : 1)) throw new AunCommandError("绑定控制命令参数无效");
        record = await store.status({ bridgeAid: aid, callerAid: message.peerId, id: values[0] });
        record = await this.currentBinding(record);
        if (verb === "skill") {
          const skill = await store.skill(record.invitationId);
          await this.sendText(aid, message.peerId, JSON.stringify({ ...await this.bindingResult(record), kind: "bridge.binding.skill", skill }), undefined, true);
          return true;
        }
        if (verb === "ready") record = await store.ready({ bridgeAid: aid, callerAid: message.peerId, id: record.invitationId, skillName: values[1], templateVersion: values[2] });
      } else throw new AunCommandError("支持 /bridge bind、status、help、skill 和 ready");
      await this.sendText(aid, message.peerId, JSON.stringify(await this.bindingResult(record)), undefined, true);
    } catch (error) {
      if ((error as { code?: string }).code === "BINDING_STORE_CORRUPT") this.bridgeBindingUnavailable = true;
      const code = typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : "BINDING_DENIED";
      try { await this.sendText(aid, message.peerId, JSON.stringify({ kind: "bridge.binding.error", code, message: code === "BINDING_RATE_LIMITED" ? "请求过于频繁，请稍后再试" : "绑定请求不可用，请检查命令或联系本机管理员" }), undefined, true); }
      catch { /* 状态以账本为准，回包丢失不能重新授权。 */ }
    }
    return true;
  }

  private async bridgeDispatchAllowed(aid: string, peer: string, raw?: Record<string, unknown>): Promise<boolean> {
    try {
      const store = this.bindingStore();
      const binding = await this.friendBinding(aid);
      const access = await this.menu!.bindingAccess(aid, peer);
      if (access.blocked || !access.allowed) return false;
      const sameOwnerIdentity = peer === binding.ownerAid || await this.resolveAunOwner(peer, aid) === binding.ownerAid;
      if (!sameOwnerIdentity && (!this.friendManagement || !await this.friendManagement.allows(binding, peer))) return false;
      const managed = await store.isManagedPeer(peer);
      if (!managed && !(await store.list(aid)).some(record => record.callerAid === peer)) return true;
      if (raw && !this.directThreadMessage(raw, aid, peer)) return false;
      const records = await store.managedRecords(peer);
      let snapshot: Awaited<ReturnType<AunPlugin["bridgeSnapshot"]>>;
      try { snapshot = await this.bridgeSnapshot(aid); }
      catch {
        for (const record of records) if (record.bridgeAid === aid && record.state === "bound") await store.invalidate(record.invitationId);
        return false;
      }
      const sameOwner = peer === snapshot.ownerAid || await this.resolveAunOwner(peer, aid) === snapshot.ownerAid;
      if (sameOwner) return access.allowed && !access.blocked;
      return (await store.gate({ ...snapshot, callerAid: peer, peerAllowed: snapshot.allowedPeers.includes(peer) || sameOwner, contactAllowed: access.allowed && !access.blocked })).allowed;
    } catch (error) {
      if ((error as { code?: string }).code === "BINDING_STORE_CORRUPT") this.bridgeBindingUnavailable = true;
      this.context?.logger.warn("AUN 管家绑定检查未通过，消息未派发", { aid, peer, error: safeError(error) });
      return false;
    }
  }

  private async threadOwner(aid: string): Promise<string> {
    const client = this.clients.get(aid)?.client;
    if (!client || !this.store) return "";
    const pending = this.threadOwnerReads.get(client);
    if (pending) return pending;
    // 只合并同时进行中的实时核验，不缓存授权结果。
    const read = readAunOwnership(this.store, client, aid).then(snapshot => snapshot.ownership.status === "consensus" ? snapshot.ownership.owner_aid ?? "" : "");
    this.threadOwnerReads.set(client, read);
    try { return await read; }
    finally { if (this.threadOwnerReads.get(client) === read) this.threadOwnerReads.delete(client); }
  }

  /** 返回经签名、Ownership 共识和归属锁确认的直属 Owner。 */
  readonly resolveAunOwner = async (aid: string, viaAid?: string): Promise<string> => {
    if (!aidPattern.test(aid) || !this.acceptingMessages || !this.store) return "";
    const selectedAid = viaAid ?? this.clients.keys().next().value;
    const connection = typeof selectedAid === "string" ? this.clients.get(selectedAid) : undefined;
    if (!connection) return "";
    const store = this.store, context = this.context;
    try {
      const snapshot = await readAunOwnership(store, connection.client, aid);
      if (!this.acceptingMessages || this.store !== store || this.context !== context || this.clients.get(selectedAid!) !== connection) return "";
      return snapshot.ownership.status === "consensus" && snapshot.ownership.lock === "locked" ? snapshot.ownership.owner_aid ?? "" : "";
    } catch { return ""; }
  };

  private async nativeInputAttachments(message: NormalizedAunMessage, aid: string, agentPlugin: string, signal: AbortSignal): Promise<import("../../agent").AgentAttachment[]> {
    if (message.attachmentError) throw new Error(`附件接收失败：${message.attachmentError}`);
    if (!message.attachments?.length) return [];
    if (agentPlugin !== "cc-tunnel" && agentPlugin !== "codex-tunnel") throw new AunThreadError("NOT_SUPPORTED", "该 Agent 原生话题暂不支持附件");
    const client = this.clients.get(aid)?.client;
    if (!client?.storage) throw new Error("AUN SDK 不支持附件存储接口");
    return abortable(downloadAunAttachments({ storage: client.storage }, message.attachments), signal);
  }

  private serializeCodexStop<T>(sourceKey: string, work: () => Promise<T>): Promise<T> {
    const stopping = (this.codexInputStops.get(sourceKey) ?? Promise.resolve()).then(work);
    this.codexInputStops.set(sourceKey, stopping);
    return stopping.finally(() => { if (this.codexInputStops.get(sourceKey) === stopping) this.codexInputStops.delete(sourceKey); });
  }

  private beginThreadMessage(topic: ThreadRecord, message: NormalizedAunMessage, aid: string, agentPlugin: string, sourceKey: string): { lease: import("./thread-runtime").ThreadLease; before?: Promise<unknown> } {
    const threads = this.threads!, context = this.context!, nativeTopics = this.nativeTopics!;
    const pending = this.pendingMessages.get(sourceKey);
    const interrupt = agentPlugin === "codex-tunnel" && (pending || message.inputMode === "interrupt") && message.inputMode !== "follow_up"
      && !message.attachmentError && message.text.length <= 20_000;
    if (!interrupt) return { lease: threads.runtime.begin(topic), before: this.codexInputStops.get(sourceKey) };
    const active = this.activeNativeRequests.get(JSON.stringify([aid, message.peerId, topic.threadId]));
    active?.controlStop();
    threads.runtime.interrupt(topic);
    const lease = threads.runtime.begin(topic), association = this.bindingTimes[aid] ?? "";
    const mapping = (record: ThreadRecord) => JSON.stringify([record.nativeTask, record.nativeProjection, record.agentSessionId, record.nativeAssociation]);
    const source = mapping(topic), sessionId = topic.nativeTask?.state === "ready" ? topic.nativeTask.sessionId : topic.nativeProjection ? topic.agentSessionId : undefined;
    const startGuard = () => {
      if (this.context !== context || this.threads !== threads || this.nativeTopics !== nativeTopics || !this.acceptingMessages || this.unbindingAids.has(aid)
        || this.bindings[aid] !== agentPlugin || (this.bindingTimes[aid] ?? "") !== association || context.pluginStatus(agentPlugin) !== "ready") throw new AunThreadError("NOT_ALLOWED", "立即插入期间话题关联或插件状态已变化");
    };
    const guard = async () => {
      startGuard();
      if (topic.nativeProjection ? await this.threadOwner(aid) !== message.peerId : !await this.menu?.allowsChat(aid, message.peerId)) throw new AunThreadError("NOT_ALLOWED", "立即插入期间话题访问权限已变化");
      const current = (await threads.store.read()).records.find(r => r.self === aid && r.peer === message.peerId && r.threadId === topic.threadId && !r.deleted);
      if (!current || current.sessionId !== topic.sessionId || current.generation !== topic.generation || mapping(current) !== source) throw new AunThreadError("INVALID_STATE", "立即插入期间原生会话映射已变化");
      startGuard();
    };
    // 中断先完成再处理下一条，避免迟到的停止请求误伤刚插入的新任务。
    const before = this.serializeCodexStop(sourceKey, async () => {
      if (lease.signal.aborted) return;
      await guard();
      if (!sessionId) throw new AunThreadError("NATIVE_TASK_STATE_UNKNOWN", "原任务尚未返回可确认的原生会话，未重复创建或发送");
      await nativeTopics.sessionControl({ agentPlugin, providerAid: aid, callerAid: message.peerId, association }, sessionId, { action: "stop" },
        context.signal ? AbortSignal.any([context.signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000), guard, startGuard);
      active?.stopped();
      context.logger.info("Codex 新消息已中断原任务，将沿用当前话题", { aid, peer: message.peerId, threadId: topic.threadId, sessionId, inputMode: message.inputMode ?? "interrupt" });
    }).catch(error => { throw new AunThreadError("CODEX_INPUT_INTERRUPT_UNCONFIRMED", `立即插入未确认，消息未作为新任务发送：${safeError(errorDetails(error))}`); });
    return { lease, before };
  }

  private async processCreatedThreadMessage(raw: Record<string, unknown>, message: NormalizedAunMessage, aid: string, agentPlugin: string, association: string,
    topic: ThreadRecord, signal: AbortSignal, ownerOnly = false): Promise<boolean> {
    const threads = this.threads, context = this.context, nativeTopics = this.nativeTopics;
    const codexMain = agentPlugin === "codex-tunnel" && topic.threadId === mainTopicId(aid, message.peerId);
    if (!threads || !context || !nativeTopics || !isTopicId(topic.threadId) && !codexMain) return false;
    const current = (await threads.store.read()).records.find(r => r.self === aid && r.peer === message.peerId && r.threadId === topic.threadId);
    if (!current || current.deleted || current.sessionId !== topic.sessionId) { signal.throwIfAborted(); return true; }
    if (!current.nativeTask && !codexMain && current.firstMessageId !== (message.messageId || topic.firstMessageId)) return false;
    if (!current.nativeTask && (!context.listPluginAbilities || !context.callPluginAbility)) return false;
    const nativeContext: NativeTopicsContext = { agentPlugin, providerAid: aid, callerAid: message.peerId, association,
      requestId: message.requestId || message.messageId || topic.firstMessageId || randomUUID() };
    const requestId = aunLogId(nativeContext.requestId);
    const trace = { traceId: requestId, requestId, aid, peer: aunLogId(message.peerId), threadId: aunLogId(topic.threadId), agentPlugin };
    const connection = this.clients.get(aid);
    const notifyStatus = (status: "started" | "progress" | "completed" | "error", text?: string, error?: unknown) => {
      if (connection && this.clients.get(aid) === connection && this.bindings[aid] === agentPlugin && (this.bindingTimes[aid] ?? "") === association && !this.unbindingAids.has(aid)) this.notifyTaskStatus(aid, message, message.messageId || topic.sessionId, status, text, error);
    };
    const startGuard = () => {
      signal.throwIfAborted();
      if (this.context !== context || this.threads !== threads || this.nativeTopics !== nativeTopics || !this.acceptingMessages
        || !connection || this.clients.get(aid) !== connection || this.unbindingAids.has(aid) || this.bindings[aid] !== agentPlugin || (this.bindingTimes[aid] ?? "") !== association
        || context.pluginStatus(agentPlugin) !== "ready") throw new AunThreadError("NOT_ALLOWED", "新话题原生任务的身份关联或 Agent 状态已变化");
    };
    const guard = async () => {
      startGuard();
      if (ownerOnly && await this.threadOwner(aid) !== message.peerId) throw new AunThreadError("NOT_ALLOWED", "Codex 话题执行期间 Owner 已变化");
      const record = (await threads.store.read()).records.find(r => r.self === aid && r.peer === message.peerId && r.threadId === topic.threadId);
      if (!record || record.deleted || record.sessionId !== topic.sessionId) throw new AunThreadError("INVALID_STATE", "新话题已删除或执行代次已变化");
      startGuard();
    };
    let stage = "检查任务能力";
    try {
      await guard();
      if (current.nativeTask?.association === association && current.nativeTask.agentPlugin === agentPlugin && hasUnstartedDoubaoReceipt(current)) {
        await threads.resetUnstartedNativeTask(current, { agentPlugin, association }, guard);
        current.nativeTask = { ...current.nativeTask, state: "unstarted" };
      }
      if (!current.nativeTask) {
        const capabilities = await nativeTopics.capabilities(nativeContext, signal);
        await guard();
        if (!capabilities.create || !capabilities.switch || !capabilities.run) return false;
        await threads.bindNativeTask(topic, { agentPlugin, association, state: "unstarted" }, guard);
      }
      stage = "下载并校验附件";
      const attachments = await this.nativeInputAttachments(message, aid, agentPlugin, signal);
      const taskText = attachments.length && !message.text.trim() ? "请处理这些附件。" : message.text;
      if (taskText.length > 20_000) throw new AunThreadError("INVALID_ARGS", "原生话题正文不能超过 20,000 个字符");
      if (current.nativeTask && (current.nativeTask.agentPlugin !== agentPlugin || current.nativeTask.association !== association)) throw new AunThreadError("INVALID_STATE", "话题原生任务的身份关联已变化，请新建话题");
      const progressTimer = this.startNativeTaskStatus(notifyStatus);
      const output = this.nativeTaskOutput(aid, message, topic, signal, guard);
      if (message.taskBoundInteraction) nativeContext.onInteraction = result => this.awaitTaskInteraction(aid, message, topic, result, signal, guard, association, output);
      try {
        let result: NativeTaskResult;
        if (current.nativeTask && current.nativeTask.state !== "unstarted") {
          stage = "恢复原生任务";
          if (current.nativeTask.state !== "ready" || !current.nativeTask.sessionId) throw new AunThreadError("NATIVE_TASK_STATE_UNKNOWN", "新话题创建或首轮执行状态未知，未重复创建或发送；请在桌面核对后新建话题");
          if (agentPlugin === "codex-tunnel") await this.ensureCodexSync(current, false);
          result = await output.finish(await nativeTopics.run(nativeContext, current.nativeTask.sessionId, taskText, output.nativeSignal, guard, startGuard, output.onMessage, attachments));
        } else {
          stage = "新建原生任务及首轮执行";
          await threads.bindNativeTask(topic, { agentPlugin, association, state: "unknown" }, guard);
          let created: NativeTaskResult;
          try { created = await nativeTopics.create(nativeContext, taskText, output.nativeSignal, guard, startGuard, output.onMessage, attachments, async sessionId => {
            output.selected(sessionId);
            if (agentPlugin === "codex-tunnel") {
              const nativeTask = { agentPlugin, association, state: "ready" as const, sessionId };
              await threads.bindNativeTask(topic, nativeTask, guard);
              current.nativeTask = nativeTask;
            }
          }); }
          catch (error) {
            if (error instanceof NativeTaskNotStartedError) await threads.resetUnstartedNativeTask(topic, { agentPlugin, association }, guard);
            throw error;
          }
          result = await output.finish(created);
          stage = "保存原生会话映射";
          if (current.nativeTask?.state !== "ready" || current.nativeTask.sessionId !== result.sessionId) {
            await threads.bindNativeTask(topic, { agentPlugin, association, state: "ready", sessionId: result.sessionId }, guard);
          }
          if (agentPlugin === "codex-tunnel") await this.ensureCodexSync({ ...topic, nativeTask: { agentPlugin, association, state: "ready", sessionId: result.sessionId } }, false);
          if (agentPlugin === "codex-tunnel" && result.title) result.text = `已新建 Codex 会话：${result.title}\n\n${result.text}`;
        }
        stage = "AUN 回复投递";
        if (result.text.trim() || result.attachments?.length) await this.sendNativeThreadResult(aid, message, topic, result, signal, guard);
        await output.completed();
        notifyStatus("completed");
      } finally { clearInterval(progressTimer); await output.close(); }
    } catch (error) {
      if (signal.aborted || !this.acceptingMessages || context.signal?.aborted || context.pluginStatus("aun") !== "ready") return true;
      if (agentPlugin === "codex-tunnel" && (error as { code?: unknown })?.code === "CODEX_GOAL_ACTIVE") {
        await guard();
        await this.onTunnelCommand(raw, message, aid, agentPlugin, true);
        notifyStatus("completed");
        return true;
      }
      const text = taskFailureText(stage, error, "原生话题执行失败");
      context.logger.warn("AUN 新话题原生任务失败", { ...trace, stage, errorCode: taskErrorCode(error), error: safeError(errorDetails(error)) });
      try { await guard(); await this.sendText(aid, message.peerId, text, topic.threadId, true, undefined, topic, guard, "failed"); }
      catch (replyError) { context.logger.warn("AUN 新话题失败回执未确认", { ...trace, stage: "发送失败回包", error: safeError(errorDetails(replyError)) }); }
      notifyStatus("error", text, error);
    }
    return true;
  }

  private async awaitTaskInteraction(aid: string, message: NormalizedAunMessage, topic: ThreadRecord, result: NativeTaskResult,
    signal: AbortSignal, guard: () => Promise<void>, association: string,
    output: { finish(result: NativeTaskResult, continuing?: boolean): Promise<NativeTaskResult> }): Promise<AgentInteractionResponse> {
    if (!message.requestId || !message.threadId || !result.interaction || !this.taskInteractions) throw new Error("结构化交互缺少原请求或话题绑定");
    const service = this.taskInteractions;
    const requestId = aunLogId(message.requestId);
    const trace = { traceId: requestId, requestId, aid, peer: aunLogId(message.peerId), threadId: aunLogId(topic.threadId) };
    const startedAt = Date.now();
    let stage = "发送待确认问题";
    const pending = service.wait({ selfAid: aid, peerAid: message.peerId, threadId: message.threadId, requestId: message.requestId, association }, result.interaction, signal);
    try {
      const finished = await output.finish(result, true);
      await this.replyContext.run({ ...this.replyContext.getStore(), aid, peer: message.peerId, requestId: message.requestId, replyState: "streaming" }, async () => {
        if (finished.text.trim() || finished.attachments?.length) await this.sendNativeThreadResult(aid, message, topic, finished, signal, guard);
        await guard(); signal.throwIfAborted();
        await this.callAunWithRecovery(aid, { to: message.peerId, encrypt: true, payload: { type: "text", text: "", thread_id: message.threadId,
          interaction: result.interaction, reply_state: "streaming" } }, guard);
      });
      stage = "等待用户选择";
      this.context?.logger.info("AUN 原任务等待用户选择", { ...trace, stage });
      const response = await pending.result;
      stage = "恢复原任务";
      await guard(); signal.throwIfAborted();
      this.context?.logger.info("AUN 已收到原任务的确认响应", { ...trace, stage, durationMs: Date.now() - startedAt });
      return response;
    } catch (error) {
      this.context?.logger.warn("AUN 原任务用户交互未完成", { ...trace, stage, durationMs: Date.now() - startedAt, errorCode: taskErrorCode(error), error: safeError(errorDetails(error)) });
      throw error;
    } finally { pending.close(); }
  }

  private nativeTaskOutput(aid: string, message: NormalizedAunMessage, topic: ThreadRecord, signal: AbortSignal, guard: () => Promise<void>) {
    const requestKey = JSON.stringify([aid, message.peerId, topic.threadId]);
    const cancellation = this.bindings[aid] === "codex-tunnel" ? new AbortController() : undefined;
    let controlledStop = false;
    // 显式停止接管原生中断；话题取消只撤销回传和排队，避免两个中断竞争同一轮次。
    const abortNative = () => { if (!controlledStop) cancellation?.abort(signal.reason); };
    if (signal.aborted) abortNative();
    else if (cancellation) signal.addEventListener("abort", abortNative, { once: true });
    const active = { requestId: message.requestId ?? "", guard,
      controlStop: () => { controlledStop = true; },
      stopped: () => this.notifyTaskStatus(aid, message, message.messageId || topic.sessionId, "completed", "当前话题任务已停止") };
    this.activeNativeRequests.set(requestKey, active);
    let sessionId = topic.nativeTask?.sessionId ?? topic.agentSessionId;
    let sentText = "", pendingDelta = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false, failure: unknown;
    let delivery = Promise.resolve();
    const forwarded = new Set<string>();
    const sendTool = this.toolCallOutput(aid, message, topic, guard);
    const streaming = <T>(work: () => Promise<T>) => this.replyContext.run({ ...this.replyContext.getStore(), aid, peer: message.peerId,
      requestId: this.replyContext.getStore()?.requestId, replyState: "streaming" }, work);
    const clearTimer = () => { clearTimeout(timer); timer = undefined; };
    const flushPendingDelta = async (complete = false): Promise<void> => {
      clearTimer();
      const cut = complete ? pendingDelta.length : readyAunReplyLength(pendingDelta);
      const text = pendingDelta.slice(0, cut);
      if (text.trim()) {
        pendingDelta = pendingDelta.slice(cut);
        delivery = delivery.then(async () => {
          if (failure) return;
          signal.throwIfAborted(); await guard();
          await streaming(() => this.sendNativeThreadResult(aid, message, topic, { sessionId: sessionId ?? "", text }, signal, guard));
          sentText += text;
          this.context?.logger.info("AUN 原生任务增量已回传", { aid, peer: message.peerId, threadId: topic.threadId, sessionId, chars: text.length });
        }).catch(error => { failure = error; });
      }
      await delivery;
      if (failure) throw failure;
    };
    return {
      nativeSignal: cancellation ? this.context?.signal ? AbortSignal.any([cancellation.signal, this.context.signal]) : cancellation.signal : signal,
      selected: (id: string) => { sessionId = id; },
      onMessage: async (text: string, options?: Parameters<NonNullable<AgentRequest["onMessage"]>>[1]) => {
        signal.throwIfAborted();
        if (stopped) throw new Error("原生任务输出已结束，不能继续回传");
        if (failure) throw failure;
        if (options?.toolCall) {
          await flushPendingDelta();
          sendTool(options.toolCall);
          return;
        }
        if (!text || !options?.delta && (!text.trim() || forwarded.has(text))) return;
        if (options?.delta) {
          pendingDelta += text;
          // 各桌面共用有界批次，不能把已经到达的正文一直留到任务结束。
          if (!timer) { timer = setTimeout(() => { void flushPendingDelta().catch(() => undefined); }, 100); timer.unref(); }
          return;
        }
        await flushPendingDelta(true);
        await guard(); signal.throwIfAborted();
        await streaming(() => this.sendText(aid, message.peerId, formatAunReplyMarkdown(text), topic.threadId, true, "markdown", topic, guard));
        forwarded.add(text);
      },
      finish: async (result: NativeTaskResult, continuing = false): Promise<NativeTaskResult> => {
        stopped = true; clearTimer();
        await delivery;
        if (failure) throw failure;
        if (sentText && !result.text.startsWith(sentText)) throw new Error("流式正文已被目标改写，未重复回传完整结果");
        const text = result.text.slice(sentText.length);
        const finished = { ...result, text: forwarded.has(text) ? "" : text };
        if (continuing) { stopped = false; sentText = ""; pendingDelta = ""; forwarded.clear(); }
        return finished;
      },
      completed: async () => {
        const reply = this.replyContext.getStore();
        if (reply?.aid === aid && reply.peer === message.peerId && typeof reply.requestId === "string") {
          await guard(); signal.throwIfAborted();
          await this.sendText(aid, message.peerId, "", topic.threadId, true, undefined, undefined, guard, "completed");
        }
      },
      close: async () => {
        signal.removeEventListener("abort", abortNative);
        if (this.activeNativeRequests.get(requestKey) === active) this.activeNativeRequests.delete(requestKey);
        stopped = true; clearTimer(); await delivery;
      },
    };
  }

  private toolCallOutput(aid: string, message: NormalizedAunMessage, topic: ThreadRecord, guard: () => Promise<void>) {
    const sent = new Map<string, string>();
    let chain = Promise.resolve(), pending = 0, stopped = false;
    return (call: AgentToolCall): void => {
      if (stopped) return;
      if (!isToolCall(call)) { this.context?.logger.warn("AUN 工具卡片事件无效，已忽略"); return; }
      const previous = sent.get(call.callId);
      if (previous === call.status || previous && previous !== "running") return;
      if (pending >= 1000) { this.context?.logger.warn("AUN 工具卡片队列已满，已忽略状态"); return; }
      sent.set(call.callId, call.status);
      if (sent.size > 1000) sent.delete(sent.keys().next().value!);
      pending++;
      // 卡片独立顺序发送，确认超时不重发，也不阻塞原任务正文或事件游标。
      chain = chain.then(async () => {
        if (stopped) return;
        const signal = AbortSignal.timeout(5000);
        const check = async () => { signal.throwIfAborted(); await guard(); signal.throwIfAborted(); };
        await abortable(this.sendToolCall(aid, message, topic, call, check), signal);
      }).catch(error => {
        stopped = true;
        this.context?.logger.warn("AUN 工具卡片未确认送达，继续读取原任务", { aid, threadId: topic.threadId, error: safeError(errorDetails(error)) });
      }).finally(() => { pending--; });
      const delivery = chain;
      this.toolDeliveries.add(delivery);
      void delivery.then(() => this.toolDeliveries.delete(delivery));
    };
  }

  private async sendToolCall(aid: string, message: NormalizedAunMessage, topic: ThreadRecord, call: AgentToolCall,
    guard: () => Promise<void>): Promise<void> {
    await guard();
    const payload = toolCallPayload(call), thread = wireThread(aid, message.peerId, topic.threadId);
    if (thread) payload.thread_id = thread;
    if (message.messageId) { payload.ref_message_id = message.messageId; payload.task_id = message.messageId; }
    const receipt = await this.callAunWithRecovery(aid, { to: message.peerId, encrypt: true, payload }, guard);
    await guard();
    await this.recordThreadSend(topic, receipt, String(payload.type), String(payload.text));
  }

  private async sendNativeThreadResult(aid: string, message: NormalizedAunMessage, topic: ThreadRecord, result: NativeTaskResult,
    signal: AbortSignal, guard: () => Promise<void>): Promise<void> {
    if (this.bindings[aid] === "codex-tunnel" && /\]\([ \t]*<?(?!https?:|mailto:|#)/i.test(result.text)) {
      await guard(); signal.throwIfAborted();
      try {
        const files = await this.nativeTopics!.codexFiles({ agentPlugin: "codex-tunnel", providerAid: aid, callerAid: message.peerId,
          association: this.bindingTimes[aid] ?? "" }, result.sessionId, result.text, signal, guard);
        result = { ...result, text: files.text, attachments: [...(result.attachments ?? []), ...(files.attachments ?? [])] };
      } catch (error) {
        await guard(); signal.throwIfAborted();
        const text = result.text.replace(/!?\[([^\]\n]+)\]\([ \t]*<?(?!https?:|mailto:|#)[^\n]*?\)/gi, "$1（文件未交付）");
        result = { ...result, text: `${text}\n\n文件交付失败（CODEX_FILE_DELIVERY_FAILED）：${safeError(errorDetails(error))}。请核对文件范围及 AUN、Codex Tunnel 是否已配套更新。` };
      }
    }
    const groups = new Map<string, Array<Record<string, unknown>>>();
    for (const attachment of result.attachments ?? []) {
      const type = typeof attachment.content_type === "string" && attachment.content_type.startsWith("image/") ? "image"
        : typeof attachment.content_type === "string" && attachment.content_type.startsWith("video/") ? "video" : "file";
      groups.set(type, [...(groups.get(type) ?? []), attachment]);
    }
    const threadId = wireThread(aid, message.peerId, topic.threadId);
    for (const [type, attachments] of groups) {
      await guard(); signal.throwIfAborted();
      const receipt = await this.callAunWithRecovery(aid, { to: message.peerId, encrypt: true, payload: {
        type, attachments, ...(threadId ? { thread_id: threadId } : {}), ...(message.messageId ? { ref_message_id: message.messageId } : {}),
      } }, guard);
      await this.recordThreadSend(topic, receipt, type, attachments.map(item => String(item.filename ?? "附件")).join("、"));
    }
    await guard(); signal.throwIfAborted();
    if (result.text.trim()) for (const text of splitUtf8(aunReplyMarkdownUnits(result.text, 8_800), 8_800)) {
      await guard(); signal.throwIfAborted();
      await this.sendText(aid, message.peerId, text, topic.threadId, true, "markdown", topic, guard);
    }
    else if (!result.attachments?.length) throw new Error("桌面 Agent 未返回文字或附件");
  }

  private async nativeThread(aid: string, peer: string, threadId: string): Promise<ThreadRecord | null | undefined> {
    if (!this.threads || !isTopicId(threadId)) return;
    const records = (await this.threads.store.read()).records;
    const record = records.find(item => item.self === aid && item.peer === peer && item.threadId === threadId && item.nativeProjection);
    if (!record) return;
    const owner = await this.threadOwner(aid);
    if (this.unbindingAids.has(aid) || record.deleted || record.agentPlugin === "codex-tunnel" && !record.messages.length || owner !== peer || !this.acceptingMessages || !this.clients.has(aid)
      || !record.agentPlugin || this.bindings[aid] !== record.agentPlugin
      || (this.bindingTimes[aid] ?? "") !== record.nativeAssociation || !record.agentSessionId) return null;
    return record;
  }

  private async processNativeThreadMessage(raw: Record<string, unknown>, message: NormalizedAunMessage, aid: string, agentPlugin: string, inboundId: string, topic: ThreadRecord): Promise<void> {
    const run = () => this.processRecordedNativeThreadMessage(raw, message, aid, agentPlugin, inboundId, topic);
    return this.context?.trackCall ? this.context.trackCall({ direction: "inbound", channel: "aun", pluginId: agentPlugin,
      agentAid: aid, peerAid: message.peerId, requestId: message.requestId || message.messageId || inboundId, threadId: message.threadId,
      sessionId: topic.agentSessionId, request: message.text }, run) : run();
  }

  private async processRecordedNativeThreadMessage(raw: Record<string, unknown>, message: NormalizedAunMessage, aid: string, agentPlugin: string, inboundId: string, topic: ThreadRecord): Promise<void> {
    if (agentPlugin === "cc-tunnel" && topic.agentPlugin === "cc-tunnel" && /^\/cc(?:\s|$)/i.test(message.text.trim())) {
      await this.processCcTunnelMessage(message, aid, inboundId, topic);
      return;
    }
    if (!this.threads || !this.nativeTopics || !topic.agentPlugin || !topic.agentSessionId) return;
    if (this.context?.pluginStatus(agentPlugin) !== "ready" || topic.agentPlugin !== agentPlugin) {
      try { await this.sendText(aid, message.peerId, "原生话题关联的桌面 Agent 尚未就绪或已变化，请刷新话题目录。", message.threadId, true); }
      catch (error) { this.context?.logger.warn("AUN 原生话题状态回复失败", { aid, peer: message.peerId, error: safeError(errorDetails(error)) }); }
      return;
    }
    const sourceKey = JSON.stringify([aid, message.peerId, message.threadId ?? ""]);
    let lease: import("./thread-runtime").ThreadLease, beforeInput: Promise<unknown> | undefined;
    try { ({ lease, before: beforeInput } = this.beginThreadMessage(topic, message, aid, agentPlugin, sourceKey)); }
    catch { return; }
    const pending = this.pendingMessages.get(sourceKey);
    const executionSignal = lease.signal;
    const context = this.context, nativeTopics = this.nativeTopics;
    const nativeContext: NativeTopicsContext = { agentPlugin: topic.agentPlugin!, providerAid: aid, callerAid: message.peerId, association: topic.nativeAssociation!,
      requestId: message.requestId || message.messageId || inboundId };
    let failed = false, deliveryFailed = false;
    let stage = "等待同话题前序消息", failureText: string | undefined, failureCause: unknown;
    const connection = this.clients.get(aid);
    const notifyStatus = (status: "started" | "progress" | "completed" | "error", text?: string, error?: unknown) => {
      if (connection && this.clients.get(aid) === connection && this.bindings[aid] === agentPlugin && (this.bindingTimes[aid] ?? "") === topic.nativeAssociation && !this.unbindingAids.has(aid)) this.notifyTaskStatus(aid, message, message.messageId || topic.sessionId, status, text, error);
    };
    const guard = async () => {
      executionSignal.throwIfAborted();
      if (!context || this.context !== context || !this.acceptingMessages || this.nativeTopics !== nativeTopics
        || !connection || this.clients.get(aid) !== connection || this.unbindingAids.has(aid) || this.bindings[aid] !== topic.agentPlugin || (this.bindingTimes[aid] ?? "") !== topic.nativeAssociation
        || this.context.pluginStatus(topic.agentPlugin!) !== "ready") throw new AunThreadError("NOT_ALLOWED", "原生话题执行期间身份关联或 Agent 状态已变化");
      const current = await this.nativeThread(aid, message.peerId, topic.threadId);
      if (!current || current.sessionId !== topic.sessionId || current.agentSessionId !== topic.agentSessionId
        || current.agentPlugin !== topic.agentPlugin || current.nativeAssociation !== topic.nativeAssociation) throw new AunThreadError("INVALID_STATE", "原生话题已删除或绑定已变化，结果不会回传");
      executionSignal.throwIfAborted();
    };
    const startGuard = () => {
      executionSignal.throwIfAborted();
      if (!context || this.context !== context || !this.acceptingMessages || this.nativeTopics !== nativeTopics
        || !connection || this.clients.get(aid) !== connection || this.unbindingAids.has(aid) || this.bindings[aid] !== topic.agentPlugin || (this.bindingTimes[aid] ?? "") !== topic.nativeAssociation
        || this.context.pluginStatus(topic.agentPlugin!) !== "ready") throw Object.assign(new AunThreadError("NOT_ALLOWED", "原生话题启动前身份关联已变化"), { code: "provider_invalidated" });
      executionSignal.throwIfAborted();
    };
    const current = (beforeInput ?? Promise.resolve()).then(() => abortable((pending ?? Promise.resolve()).catch(() => undefined), executionSignal)).then(async () => {
      executionSignal.throwIfAborted();
      if (pending && this.menu && !await this.menu.allowsChat(aid, message.peerId)) return;
      await guard();
      stage = "下载并校验附件";
      const attachments = await this.nativeInputAttachments(message, aid, agentPlugin, executionSignal);
      await guard();
      const taskText = attachments.length && !message.text.trim() ? "请处理这些附件。" : message.text;
      await this.threads!.append(topic, { msgId: message.messageId || inboundId, dir: "in", from: message.peerId, to: aid,
        timestamp: Date.now(), time: new Date().toISOString(), msgType: attachments.length ? "attachment" : "text", content: message.text });
      const progressTimer = this.startNativeTaskStatus(notifyStatus);
      const output = this.nativeTaskOutput(aid, message, topic, executionSignal, guard);
      if (message.taskBoundInteraction) nativeContext.onInteraction = result => this.awaitTaskInteraction(aid, message, topic, result, executionSignal, guard, topic.nativeAssociation!, output);
      try {
        stage = "恢复及执行原生任务";
        if (agentPlugin === "codex-tunnel") await this.ensureCodexSync(topic, false);
        const result = await output.finish(await nativeTopics.run(nativeContext, topic.agentSessionId!, taskText, output.nativeSignal, guard, startGuard, output.onMessage, attachments));
        stage = "AUN 回复投递";
        await guard();
        if (result.text.trim() || result.attachments?.length) await this.sendNativeThreadResult(aid, message, topic, result, executionSignal, guard);
        await output.completed();
        notifyStatus("completed");
      } finally { clearInterval(progressTimer); await output.close(); }
    });
    this.pendingMessages.set(sourceKey, current);
    this.pendingThreadSessions.set(sourceKey, topic.sessionId);
    if (pending && !beforeInput) this.notifyTaskStatus(aid, message, message.messageId || inboundId, "queued");
    try { await current; }
    catch (error) {
      if (executionSignal.aborted || !this.acceptingMessages || context.signal?.aborted || context.pluginStatus("aun") !== "ready") return;
      if (agentPlugin === "codex-tunnel" && (error as { code?: unknown })?.code === "CODEX_GOAL_ACTIVE") {
        await guard();
        await this.onTunnelCommand(raw, message, aid, agentPlugin, true);
        notifyStatus("completed");
        return;
      }
      failed = true;
      failureCause = error;
      context?.recordCallResult?.({ status: "failed", error: safeError(errorDetails(error)) });
      this.context?.logger.warn("AUN 原生话题执行失败", { traceId: aunLogId(nativeContext.requestId), requestId: aunLogId(nativeContext.requestId), aid, peer: aunLogId(message.peerId), threadId: aunLogId(topic.threadId), stage,
        errorCode: taskErrorCode(error), error: safeError(errorDetails(error)) });
      const text = failureText = taskFailureText(stage, error, "原生话题执行失败");
      try { await guard(); await this.sendText(aid, message.peerId, text, topic.threadId, true, undefined, topic, guard, "failed"); }
      catch (replyError) { deliveryFailed = true; this.context?.logger.warn("AUN 原生话题错误回复失败", { aid, peer: message.peerId, error: safeError(errorDetails(replyError)) }); }
    } finally {
      if (failed || deliveryFailed) notifyStatus("error", failureText, failureCause);
      lease.finish();
      if (this.pendingMessages.get(sourceKey) === current) {
        this.pendingMessages.delete(sourceKey);
        this.pendingThreadSessions.delete(sourceKey);
      }
    }
  }

  private async processCcTunnelMessage(message: NormalizedAunMessage, aid: string, inboundId: string, topic: ThreadRecord): Promise<void> {
    if (message.attachments?.length || message.attachmentError) {
      try { await this.sendText(aid, message.peerId, "Claude Code 通道当前只接收文字消息，附件未转发到电脑会话。", message.threadId, true); }
      catch (error) { this.context?.logger.warn("cc-tunnel 附件拒绝回执失败", { aid, peer: message.peerId, error: safeError(errorDetails(error)) }); }
      return;
    }
    const text = message.text.trim();
    const status = /^\/cc[ \t]+status$/i.test(text);
    const history = text.match(/^\/cc[ \t]+history(?:[ \t]+(\d{1,3}))?(?:[ \t]+([A-Za-z0-9_-]{1,4096}))?$/i);
    const mirror = text.match(/^\/cc[ \t]+mirror[ \t]+(on|off|status|reset)$/i);
    const context = this.context, nativeTopics = this.nativeTopics;
    if (!context || !nativeTopics || !topic.agentPlugin || !topic.agentSessionId || !topic.nativeAssociation) return;
    const nativeContext: NativeTopicsContext = { agentPlugin: topic.agentPlugin, providerAid: aid, callerAid: message.peerId, association: topic.nativeAssociation };
    const controller = new AbortController();
    const startGuard = () => {
      controller.signal.throwIfAborted();
      if (this.context !== context || !this.acceptingMessages || this.nativeTopics !== nativeTopics
        || this.unbindingAids.has(aid) || this.bindings[aid] !== "cc-tunnel" || (this.bindingTimes[aid] ?? "") !== topic.nativeAssociation
        || this.context.pluginStatus("cc-tunnel") !== "ready") throw new AunThreadError("NOT_ALLOWED", "Claude 会话启动前身份关联或通道状态已变化");
      controller.signal.throwIfAborted();
    };
    const guard = async () => {
      controller.signal.throwIfAborted();
      if (this.context !== context || !this.acceptingMessages || this.nativeTopics !== nativeTopics
        || this.unbindingAids.has(aid) || this.bindings[aid] !== "cc-tunnel" || (this.bindingTimes[aid] ?? "") !== topic.nativeAssociation
        || this.context.pluginStatus("cc-tunnel") !== "ready") throw new AunThreadError("NOT_ALLOWED", "Claude 会话查看期间身份关联或通道状态已变化");
      const current = await this.nativeThread(aid, message.peerId, topic.threadId);
      if (!current || current.sessionId !== topic.sessionId || current.agentSessionId !== topic.agentSessionId) throw new AunThreadError("INVALID_STATE", "Claude 会话话题已删除或绑定已变化");
    };
    try {
      await guard();
      if (status) {
        await this.sendText(aid, message.peerId, [
          "Claude 会话状态",
          `原生会话：${topic.agentSessionId}`,
          `话题：${topic.name}`,
          "模式：双向会话",
          "提示：发送普通文字可继续当前电脑上的 Claude Code 会话。",
        ].join("\n"), topic.threadId, true, "markdown", topic, guard);
        return;
      }
      if (mirror) {
        await this.handleCcMirrorCommand(aid, message.peerId, topic, mirror[1].toLowerCase() as "on" | "off" | "status" | "reset", nativeTopics, nativeContext, guard);
        return;
      }
      if (history) {
        const limit = history[1] === undefined ? 20 : Number(history[1]);
        const result = await nativeTopics.read(nativeContext, topic.agentSessionId, limit, history[2], controller.signal, guard, guard);
        await guard();
        await this.sendNativeHistory(aid, message.peerId, topic, result, "Claude", guard);
        return;
      }
      await this.sendText(aid, message.peerId, "未知 Claude 通道命令。可使用 /cc status、/cc history 或 /cc mirror。", message.threadId, true, "markdown", topic, guard);
    } catch (error) {
      if (controller.signal.aborted) return;
      this.context?.logger.warn("cc-tunnel 只读查询失败", { aid, peer: message.peerId, threadId: topic.threadId, error: safeError(errorDetails(error)) });
      try { await this.sendText(aid, message.peerId, `Claude 会话查看失败：${safeError(errorDetails(error))}`, message.threadId, true, "markdown", topic, guard); }
      catch (replyError) { this.context?.logger.warn("cc-tunnel 错误回执失败", { aid, peer: message.peerId, error: safeError(errorDetails(replyError)) }); }
    }
  }

  private async handleCcMirrorCommand(aid: string, peer: string, topic: ThreadRecord, action: "on" | "off" | "status" | "reset",
    nativeTopics: AunNativeTopics, nativeContext: NativeTopicsContext, guard: () => Promise<void>): Promise<void> {
    const store = this.ccMirrorStore;
    if (!store) throw new Error("Claude 镜像账本不可用，当前未开启同步");
    const key = ccMirrorKey(aid, peer, topic.threadId);
    const current = store.get(key);
    if (action === "status") {
      const state = current?.resetRequired ? "暂停：Claude 历史链已变化，需重建"
        : current?.pauseReason === "authorization_changed" ? "暂停：Owner 或身份关联已变化"
          : current?.unknownSourceId || current?.inFlightSourceId ? "暂停：发送回执未知"
          : current?.enabled ? "已开启" : "未开启";
      await this.sendText(aid, peer, `Claude 会话镜像：${state}\n已记录源消息分片：${current?.seen.length ?? 0}\n使用 /cc mirror on|off 控制，异常恢复使用 /cc mirror reset。`, topic.threadId, true, "markdown", topic, guard);
      return;
    }
    if (action === "reset") {
      const baseline = await nativeTopics.changes(nativeContext, topic.agentSessionId!, 20, undefined, AbortSignal.timeout(30_000), guard, guard);
      await guard();
      await store.put({
        key, aid, peer, threadId: topic.threadId, sessionId: topic.agentSessionId!, association: topic.nativeAssociation!,
        enabled: false, cursor: baseline.cursor, seen: current?.seen ?? [], resetRequired: false, updatedAt: Date.now(),
      });
      await this.sendText(aid, peer, "Claude 会话镜像已重建并暂停。游标已移至当前末尾，未确认及当前未同步内容不会补发；核对后可用 /cc mirror on 重新开启。", topic.threadId, true, "markdown", topic, guard);
      return;
    }
    if (action === "on" && (current?.unknownSourceId || current?.inFlightSourceId || current?.resetRequired || current?.pauseReason === "authorization_changed")) {
      await this.sendText(aid, peer, "Claude 会话镜像仍处于暂停状态；不会自动重发或越过异常。确认后使用 /cc mirror reset 重建游标，再用 /cc mirror on 开启。", topic.threadId, true, "markdown", topic, guard);
      return;
    }
    if (action === "on") {
      const capabilities = await nativeTopics.capabilities(nativeContext, AbortSignal.timeout(30_000));
      await guard();
      if (!capabilities.changes) throw new Error("Claude 会话通道缺少 agent/session/changes 能力，无法安全开启增量镜像");
    }
    const entry: CcMirrorEntry = {
      key, aid, peer, threadId: topic.threadId, sessionId: topic.agentSessionId!, association: topic.nativeAssociation!,
      enabled: action === "on", ...(current?.cursor ? { cursor: current.cursor } : {}),
      seen: current?.seen ?? [], updatedAt: Date.now(), ...(current?.unknownSourceId ? { unknownSourceId: current.unknownSourceId, pauseReason: current.pauseReason } : {}),
      ...(current?.resetRequired ? { resetRequired: true, pauseReason: current.pauseReason } : {}),
    };
    await store.put(entry);
    await this.sendText(aid, peer, action === "on" ? "Claude 会话镜像已开启；后续已落盘文字会同步到当前话题。" : "Claude 会话镜像已关闭；历史仍可用 /cc history 主动读取。", topic.threadId, true, "markdown", topic, guard);
    if (action === "on") await this.pollCcMirrors();
  }

  private pollCcMirrors(): Promise<void> {
    if (this.ccMirrorPolling) return this.ccMirrorPoll;
    this.ccMirrorPolling = true;
    this.ccMirrorPoll = this.replyContext.exit(() => this.ccMirrorPoll.catch(() => undefined).then(async () => {
      const store = this.ccMirrorStore, context = this.context, nativeTopics = this.nativeTopics;
      if (!store || !context || !nativeTopics) return;
      for (const entry of store.list()) {
        if (entry.inFlightSourceId) {
          entry.enabled = false; entry.unknownSourceId = entry.inFlightSourceId; entry.inFlightSourceId = undefined;
          entry.pauseReason = "delivery_unknown"; entry.updatedAt = Date.now(); await store.put(entry); continue;
        }
        if (!entry.enabled || entry.unknownSourceId || entry.resetRequired) continue;
        try { await this.pollCcMirror(entry, store, context, nativeTopics); }
        catch (error) { context.logger.warn("Claude 会话镜像轮询失败", { threadId: entry.threadId, error: safeError(errorDetails(error)) }); }
      }
    }).finally(() => { this.ccMirrorPolling = false; }));
    return this.ccMirrorPoll;
  }

  private async pollCcMirror(entry: CcMirrorEntry, store: CcTunnelMirrorStore, context: PluginContext, nativeTopics: AunNativeTopics): Promise<void> {
    if (!this.clients.has(entry.aid)) return;
    const pause = async (reason: "source_changed" | "authorization_changed") => {
      entry.enabled = false; entry.resetRequired = reason === "source_changed"; entry.pauseReason = reason;
      entry.inFlightSourceId = undefined; entry.updatedAt = Date.now(); await store.put(entry);
    };
    if (this.bindings[entry.aid] !== "cc-tunnel" || (this.bindingTimes[entry.aid] ?? "") !== entry.association) {
      await pause("authorization_changed"); return;
    }
    const owner = await this.threadOwner(entry.aid);
    if (owner !== entry.peer) { await pause("authorization_changed"); return; }
    const topic = await this.nativeThread(entry.aid, entry.peer, entry.threadId);
    if (!topic || topic.agentSessionId !== entry.sessionId || topic.nativeAssociation !== entry.association) {
      await pause("authorization_changed"); return;
    }
    const signal = AbortSignal.timeout(30_000);
    const nativeContext: NativeTopicsContext = { agentPlugin: "cc-tunnel", providerAid: entry.aid, callerAid: entry.peer, association: entry.association };
    const guard = async () => {
      signal.throwIfAborted();
      if (this.context !== context || this.nativeTopics !== nativeTopics || !this.acceptingMessages
        || !this.clients.has(entry.aid) || this.bindings[entry.aid] !== "cc-tunnel" || (this.bindingTimes[entry.aid] ?? "") !== entry.association) {
        await pause("authorization_changed"); throw new AunThreadError("NOT_ALLOWED", "Claude 镜像期间身份关联或授权已变化");
      }
      if (context.pluginStatus("cc-tunnel") !== "ready") throw new AunThreadError("NOT_ALLOWED", "Claude 会话通道尚未就绪");
      if (await this.threadOwner(entry.aid) !== entry.peer) {
        await pause("authorization_changed"); throw new AunThreadError("NOT_ALLOWED", "Claude 镜像 Owner 已变化");
      }
      const current = await this.nativeThread(entry.aid, entry.peer, entry.threadId);
      if (!current || current.agentSessionId !== entry.sessionId || current.nativeAssociation !== entry.association) {
        await pause("authorization_changed"); throw new AunThreadError("NOT_ALLOWED", "Claude 镜像话题或身份关联已变化");
      }
    };
    const startGuard = () => {
      if (this.context !== context || this.nativeTopics !== nativeTopics || !this.acceptingMessages || !this.clients.has(entry.aid)
        || this.bindings[entry.aid] !== "cc-tunnel" || (this.bindingTimes[entry.aid] ?? "") !== entry.association
        || context.pluginStatus("cc-tunnel") !== "ready") throw Object.assign(new AunThreadError("NOT_ALLOWED", "Claude 镜像启动前身份关联或通道状态已变化"), { code: "provider_invalidated" });
    };
    let result: NativeChangesResult;
    try { result = await nativeTopics.changes(nativeContext, entry.sessionId, 100, entry.cursor, signal, guard, startGuard); }
    catch (error) {
      if (/游标无效|当前会话范围|游标超出/.test(safeError(errorDetails(error)))) {
        await pause("source_changed");
      }
      throw error;
    }
    if (result.resetRequired) {
      entry.enabled = false; entry.resetRequired = true; entry.pauseReason = "source_changed"; entry.updatedAt = Date.now(); await store.put(entry);
      throw new Error("Claude 会话同步锚点已失效，需要显式重建镜像");
    }
    for (const change of result.changes) {
      const parts = splitUtf8(change.text, 8_800);
      for (const [partIndex, part] of parts.entries()) {
        const sourceId = `${change.sourceId}:${change.blockIndex}:${partIndex}`;
        if (entry.seen.includes(sourceId)) continue;
        await guard();
        const label = change.role === "user" ? "电脑输入" : "Claude 回答";
        const splitLabel = parts.length > 1 ? ` · 正文分片 ${partIndex + 1}/${parts.length}` : "";
        const text = `${label} · 实时镜像${change.time ? ` · ${change.time}` : ""}${splitLabel}\n${part}`;
        // 发送前持久化 in-flight，进程在发送后退出时恢复为“结果未知”而不会自动重发。
        entry.inFlightSourceId = sourceId; entry.updatedAt = Date.now(); await store.put(entry);
        await guard();
        try { await this.sendText(entry.aid, entry.peer, text, entry.threadId, true, "markdown", topic); }
        catch (error) {
          entry.enabled = false; entry.unknownSourceId = sourceId; entry.pauseReason = "delivery_unknown"; entry.inFlightSourceId = undefined; entry.updatedAt = Date.now(); await store.put(entry); throw error;
        }
        entry.seen.push(sourceId);
        if (entry.seen.length > 10_000) entry.seen.splice(0, entry.seen.length - 10_000);
        entry.inFlightSourceId = undefined;
        entry.updatedAt = Date.now();
        await store.put(entry);
      }
    }
    entry.cursor = result.cursor;
    entry.updatedAt = Date.now();
    await store.put(entry);
  }

  private async onTunnelCommand(raw: Record<string, unknown>, message: NormalizedAunMessage, aid: string, agentPlugin: string, recoverGoal = false): Promise<boolean> {
    if (!["codex-tunnel", "cc-tunnel"].includes(agentPlugin)) return false;
    const claude = agentPlugin === "cc-tunnel", agent = claude ? "Claude" : "Codex";
    const text = recoverGoal ? "/goal" : claude ? message.text.trim().replace(/^\/cc[ \t]+(history|status|exit|cd|goal)(?=\s|$)/i, "/$1") : message.text.trim().replace(/^\/pause$/i, "/goal pause");
    if (!(claude ? /^\/[a-z][a-z0-9_:-]*(?:\s|$)/i : /^\/(?:help|hs|history|resume|status|exit|goal|stop|cancel|pause|new|s|slist|list|session|switch|current|name|rename|del|delete|compact|fork|rewind|rw|renew|repair|clear|cd|pwd)(?:\s|$)/i).test(text)) return false;
    if (claude && /^\/(?:new|cc)(?:\s|$)/i.test(text)) return false;
    const unsupported = claude ? !/^\/(?:hs|history|resume|status|exit|cd)(?:\s|$)/i.test(text)
      : !/^\/(?:help|hs|history|resume|status|exit|goal|stop|cancel)(?:\s|$)/i.test(text);
    const isStop = !claude && /^\/(?:stop|cancel)(?:\s|$)/i.test(text);
    const directory = claude && /^\/cd(?:\s|$)/i.test(text);
    const control = /^\/(status|exit)(?:[ \t]+(force))?$/i.exec(text);
    const isControl = directory || isStop || /^\/(?:status|exit)(?:\s|$)/i.test(text);
    const isGoal = /^\/goal(?:\s|$)/i.test(text);
    const isHelp = !claude && /^\/help(?:\s|$)/i.test(text);
    const label = isHelp ? "命令帮助" : isGoal ? "目标控制" : isControl ? "会话控制" : "历史读取";
    // 普通聊天的加密开关不影响命令接收，仍以 SDK 信封、共识 Owner 和当前话题验证身份，正文只加密回传。
    if (!this.directThreadRoute(raw, aid, message.peerId)) return true;
    const context = this.context, threads = this.threads, nativeTopics = this.nativeTopics;
    if (!context || !threads || !nativeTopics) return true;
    let lease: import("./thread-runtime").ThreadLease | undefined;
    let guard: (() => Promise<void>) | undefined;
    let stage = `检查 ${agent} 命令`;
    let finishGoalControl: (() => void) | undefined;
    let notifyStopped: (() => void) | undefined;
    try {
      if (message.attachments?.length || message.attachmentError) throw new AunThreadError("INVALID_ARGS", `${agent} 命令只接收文字，不接受附件`);
      if (isStop && !/^\/(?:stop|cancel)$/i.test(text)) throw new AunThreadError("INVALID_ARGS", "用法：/stop 或 /cancel；只停止当前话题");
      if (unsupported && !claude) {
        if (await this.threadOwner(aid) !== message.peerId) throw new AunThreadError("NOT_ALLOWED", "Codex 会话命令仅允许已确认 Owner 操作");
        await this.sendText(aid, message.peerId, "该会话命令尚不支持，不会发送到 Codex。新建、切换、改名和删除请使用 App 话题菜单或 /thread；停止用 /stop，状态用 /status，历史用 /hs，目标暂停用 /pause。", message.threadId, true);
        return true;
      }
      const args = isControl || isGoal || isHelp || unsupported ? [] : /^\/(?:hs|history|resume)(?:[ \t]+(\d{1,3}))?(?:[ \t]+([^\s]{1,4096}))?$/i.exec(text);
      let goalAction: "get" | "set" | "edit" | "pause" | "resume" | "complete" | "clear" = "get", objective: string | undefined;
      if (isGoal && !claude) {
        const input = text.slice(5).trim(), verb = /^(edit|pause|resume|complete|clear)(?:\s|$)/i.exec(input);
        if (verb) {
          goalAction = verb[1].toLowerCase() as "edit" | "pause" | "resume" | "complete" | "clear";
          const rest = input.slice(verb[1].length).trim();
          if (goalAction === "edit" && rest) objective = rest;
          else if (goalAction === "edit" || rest) throw new AunThreadError("INVALID_ARGS", "用法：/goal [目标正文]、/goal edit <新目标>、/goal pause、/goal resume、/goal complete、/goal clear");
        } else if (input) { goalAction = "set"; objective = input; }
        if (objective && objective.length > 4000) throw new AunThreadError("INVALID_ARGS", `${agent} 目标最多 4000 字符`);
      }
      const limit = args?.[1] === undefined ? 20 : Number(args[1]);
      if (isControl && !directory && !isStop && (!control || control[1].toLowerCase() === "status" && control[2])) throw new AunThreadError("INVALID_ARGS", "用法：/status、/exit 或 /exit force；只操作当前话题");
      if (!args || limit < 1 || limit > 100) throw new AunThreadError("INVALID_ARGS", "用法：/hs [1–100] [更早页游标]；/history、/resume 为同义命令");
      if (args[2] !== undefined && !(claude ? /^[A-Za-z0-9_-]{1,4096}$/ : /^(?:codex-recent:[a-f0-9]{64}:\d+|codex-page:[A-Za-z0-9_-]+)$/).test(args[2])) throw new AunThreadError("INVALID_ARGS", `${agent} 历史游标无效；请使用本话题 /history 返回的更早页游标`);
      if (await this.threadOwner(aid) !== message.peerId) throw new AunThreadError("NOT_ALLOWED", `${agent} 原生会话命令仅允许已确认 Owner 操作`);
      message.threadId = wireThread(aid, message.peerId, message.threadId);
      const topicId = message.threadId ?? mainTopicId(aid, message.peerId);
      let topic = (await threads.store.read()).records.find(r => r.self === aid && r.peer === message.peerId && r.threadId === topicId && !r.deleted);
      if (isHelp) {
        const sections: Record<string, string> = {
          goal: "目标命令（仅当前话题）\n/goal — 查看真实目标状态\n/goal <目标正文> — 设置目标\n/goal edit <新目标> — 修改目标\n/goal pause — 暂停\n/goal resume — 继续\n/goal complete — 标记完成\n/goal clear — 清除目标，保留历史",
          history: "历史命令\n/hs [1–100] [更早页游标] — 查看历史，默认最近 20 条\n/history、/resume — /hs 的同义命令",
          session: "会话命令\n/stop、/cancel — 停止当前话题任务并取消待发消息，保留终端和历史\n/pause — 暂停当前话题目标的后续执行\n/status — 查看运行状态、终端和工作目录\n/exit — 退出空闲终端，保留历史\n/exit force — 中断当前任务并退出终端\n新建、切换、改名和删除使用 App 话题菜单或 /thread；其它未支持命令明确拒绝。",
        };
        const section = text.slice(5).trim().toLowerCase();
        const root = "Codex 命令帮助\n/help goal — 目标命令\n/help history — 历史命令\n/help session — 会话命令\n/help all — 全部命令\n当前目标状态请用 /goal 查看。";
        const body = section === "all" ? Object.values(sections).join("\n\n") : Object.hasOwn(sections, section) ? sections[section] : root;
        const association = this.bindingTimes[aid];
        const helpGuard = async () => {
          if (this.context !== context || !this.acceptingMessages || this.unbindingAids.has(aid) || this.bindings[aid] !== agentPlugin || this.bindingTimes[aid] !== association
            || await this.threadOwner(aid) !== message.peerId) throw new AunThreadError("NOT_ALLOWED", "命令帮助期间通道关联或 Owner 已变化");
        };
        await helpGuard();
        await this.sendText(aid, message.peerId, `${body}\n\n/help .. 或 /help back — 返回上一级帮助`, message.threadId, true, "markdown", topic, helpGuard);
        return true;
      }
      const freshGoalTopic = !claude && !topic && isGoal && isTopicId(message.threadId);
      const mainGoal = !claude && !message.threadId && isGoal && goalAction === "set";
      if (freshGoalTopic || mainGoal) topic = await threads.register({ self: aid, peer: message.peerId, threadId: message.threadId }, {
        name: message.topicName, status: message.topicStatus,
        message: { msgId: message.messageId || String(raw.message_id || randomUUID()), dir: "in", from: message.peerId, to: aid,
          timestamp: Date.now(), time: new Date().toISOString(), msgType: "text", content: text },
      });
      let sessionId = topic?.nativeTask?.state === "ready" ? topic.nativeTask.sessionId : topic?.nativeProjection ? topic.agentSessionId : undefined;
      const association = this.bindingTimes[aid] ?? "";
      if (!claude && !message.threadId && !sessionId && !mainGoal && !topic?.nativeTask) {
        await this.sendText(aid, message.peerId, "主话题尚未关联 Codex 终端；发送 /goal <目标正文> 创建专属终端，或选择已关联的话题。", undefined, true);
        return true;
      }
      if (!topic || !claude && topic.nativeProjection && !topic.messages.length || claude && !isTopicId(topic.threadId)) throw new AunThreadError("NOT_FOUND", `请先选择已关联 ${agent} 原生线程的话题，再使用命令`);
      const mapping = (record: ThreadRecord) => JSON.stringify([record.nativeTask, record.nativeProjection, record.agentPlugin, record.agentSessionId, record.nativeAssociation]);
      let source = mapping(topic);
      const mayCreateSession = (freshGoalTopic || mainGoal) && !topic.nativeTask && !topic.nativeProjection;
      const validSource = mayCreateSession || Boolean(sessionId && (topic.nativeTask
        ? topic.nativeTask.agentPlugin === agentPlugin && topic.nativeTask.association === association
        : topic.agentPlugin === agentPlugin && topic.nativeAssociation === association));
      if (!sessionId && topic.nativeTask) throw new AunThreadError("NATIVE_TASK_STATE_UNKNOWN", "新 Codex 终端的创建状态未知，未重复创建；请核对话题目录后新建话题");
      if (!validSource) throw new AunThreadError("INVALID_STATE", `当前话题的 ${agent} 关联已变化，请刷新话题目录`);
      if (isStop) {
        const active = this.activeNativeRequests.get(JSON.stringify([aid, message.peerId, topic.threadId]));
        notifyStopped = active?.stopped;
        active?.controlStop();
        threads.runtime.interrupt(topic);
      }
      lease = threads.runtime.begin(topic);
      const signal = isStop ? context.signal ? AbortSignal.any([context.signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000) : lease.signal;
      const startGuard = () => {
        signal.throwIfAborted();
        if (this.context !== context || this.threads !== threads || this.nativeTopics !== nativeTopics || !this.acceptingMessages
          || this.unbindingAids.has(aid) || this.bindings[aid] !== agentPlugin || (this.bindingTimes[aid] ?? "") !== association || context.pluginStatus(agentPlugin) !== "ready") {
          throw new AunThreadError("NOT_ALLOWED", `${agent} 命令执行期间通道状态或关联已变化`);
        }
      };
      guard = async () => {
        startGuard();
        if (await this.threadOwner(aid) !== message.peerId) throw new AunThreadError("NOT_ALLOWED", `${agent} 命令执行期间 Owner 已变化`);
        const current = (await threads.store.read()).records.find(r => r.self === aid && r.peer === message.peerId && r.threadId === topic.threadId && !r.deleted);
        if (!current || current.sessionId !== topic.sessionId || current.generation !== topic.generation || mapping(current) !== source) throw new AunThreadError("INVALID_STATE", `${agent} 历史话题已删除或原生线程映射已变化`);
        startGuard();
      };
      if (unsupported || directory && text.toLowerCase() !== "/cd") {
        await guard();
        await this.sendText(aid, message.peerId, "当前 Claude Peer socket 不执行原生斜线命令；请在此话题对应的 Claude 终端操作。/status 可查看状态与目录，/hs 可读取历史。", topic.threadId, true, "markdown", topic, guard);
        return true;
      }
      if (isControl || isGoal) {
        stage = isGoal ? `${agent} 原生目标接口` : `${agent} 会话状态及退出`;
        const nativeContext: NativeTopicsContext = { agentPlugin, providerAid: aid, callerAid: message.peerId, association };
        let createdTitle: string | undefined;
        if (!sessionId) {
          if (!mayCreateSession) throw new AunThreadError("NOT_FOUND", `请先选择已关联 ${agent} 原生线程的话题，再使用命令`);
          stage = "新建 Codex 终端";
          await threads.bindNativeTask(topic, { agentPlugin, association, state: "unknown" }, guard);
          topic.nativeTask = { agentPlugin, association, state: "unknown" };
          source = mapping(topic);
          const created = await nativeTopics.createSession(nativeContext, signal, guard, startGuard);
          await guard();
          await threads.bindNativeTask(topic, { agentPlugin, association, state: "ready", sessionId: created.sessionId }, guard);
          topic.nativeTask = { agentPlugin, association, state: "ready", sessionId: created.sessionId };
          source = mapping(topic);
          sessionId = created.sessionId;
          createdTitle = created.title;
        }
        stage = isGoal ? `${agent} 原生目标接口` : `${agent} 会话状态及退出`;
        const watchGoal = isGoal && ["get", "set", "edit", "resume"].includes(goalAction);
        if (!claude && !isStop) await this.ensureCodexSync(topic, watchGoal);
        const watchKey = JSON.stringify([aid, message.peerId, topic.threadId]), watchSource = JSON.stringify([source, topic.sessionId, topic.generation]);
        let previousWatch = this.codexGoalWatches.get(watchKey);
        if (previousWatch?.source !== watchSource) { previousWatch?.controller.abort(); previousWatch = undefined; }
        if (previousWatch) {
          previousWatch.controls++; previousWatch.revision++;
          finishGoalControl = () => { previousWatch!.controls--; };
        }
        const baseline = watchGoal ? previousWatch ?? await nativeTopics.codexEvents(nativeContext, sessionId, undefined, signal, guard) : undefined;
        const executeControl = () => nativeTopics.sessionControl(nativeContext, sessionId!,
          isStop ? { action: "stop" } : isGoal ? { action: "goal", goalAction, ...(objective === undefined ? {} : { objective }) }
            : !directory && control![1].toLowerCase() === "exit" ? { action: "exit", force: Boolean(control![2]) } : { action: "status" }, signal, guard!, startGuard);
        const result = await (isStop ? this.serializeCodexStop(JSON.stringify([aid, message.peerId, message.threadId ?? ""]), executeControl) : executeControl());
        await guard();
        if (isStop) notifyStopped?.();
        const notice = recoverGoal ? "原目标仍在运行，正在恢复本话题的正文回传；本条未作为新任务提交。\n\n" : createdTitle ? `已新建 Codex 终端：${createdTitle}\n\n` : "";
        await this.sendText(aid, message.peerId, `${notice}${result}`, topic.threadId, true, "markdown", topic, guard);
        const currentWatch = this.codexGoalWatches.get(watchKey);
        if (watchGoal && currentWatch) currentWatch.goalNotice = true;
        if (baseline && (!currentWatch || currentWatch.source !== watchSource || currentWatch.controller.signal.aborted)) {
          currentWatch?.controller.abort();
          const controller = new AbortController(), heldLease = lease;
          const watch = { controller, done: Promise.resolve(), cursor: baseline.cursor, source: watchSource, controls: 0, revision: 0 };
          this.codexGoalWatches.set(watchKey, watch);
          const watchGuard = async () => { controller.signal.throwIfAborted(); await guard!(); controller.signal.throwIfAborted(); };
          watch.done = this.watchCodexGoal(aid, message, topic, nativeContext, sessionId, watch,
            AbortSignal.any([signal, controller.signal]), watchGuard).finally(() => {
              heldLease?.finish();
              if (this.codexGoalWatches.get(watchKey) === watch) this.codexGoalWatches.delete(watchKey);
            });
          lease = undefined;
        }
        return true;
      }
      stage = `读取 ${agent} 原生历史`;
      if (!sessionId) throw new AunThreadError("NOT_FOUND", `请先选择已关联 ${agent} 原生线程的话题，再使用命令`);
      const result = await nativeTopics.read({ agentPlugin, providerAid: aid, callerAid: message.peerId, association }, sessionId, limit, args![2], signal, guard, startGuard);
      stage = "AUN 历史回传";
      await this.sendNativeHistory(aid, message.peerId, topic, result, agent, guard);
    } catch (error) {
      if (lease?.signal.aborted || this.context !== context || !this.acceptingMessages) return true;
      const reason = `${error instanceof AunThreadError ? `${error.code}：` : ""}${safeError(errorDetails(error))}`;
      context.logger.warn(`${agent} ${label}失败`, { aid, peer: message.peerId, threadId: message.threadId, stage, error: reason });
      try { await guard?.(); await this.sendText(aid, message.peerId, `${agent} ${label}失败（阶段：${stage}）：${reason}`, message.threadId, true, undefined, undefined, guard); }
      catch (replyError) { context.logger.warn(`${agent} ${label}错误回执失败`, { aid, peer: message.peerId, error: safeError(errorDetails(replyError)) }); }
    } finally { finishGoalControl?.(); lease?.finish(); }
    return true;
  }

  private restoreCodexSyncs(): Promise<void> {
    if (this.codexSyncRecovery) return this.codexSyncRecovery;
    const threads = this.threads, context = this.context;
    const recovery = (async () => {
      if (!threads || !this.acceptingMessages || context?.signal?.aborted || context?.pluginStatus("aun") !== "ready") return;
      for (const topic of (await threads.store.read()).records) {
        if (!this.acceptingMessages || this.threads !== threads || this.context !== context || context.signal?.aborted || context.pluginStatus("aun") !== "ready") return;
        try { await this.ensureCodexSync(topic, false); }
        catch (error) { this.context?.logger.warn("恢复 Codex 话题同步失败", { host: hostname(), threadId: topic.threadId, sessionId: topic.nativeTask?.sessionId ?? topic.agentSessionId, error: safeError(errorDetails(error)) }); }
      }
    })().catch(error => { this.context?.logger.warn("读取 Codex 同步话题失败", { error: safeError(errorDetails(error)) }); });
    this.codexSyncRecovery = recovery;
    void recovery.finally(() => { if (this.codexSyncRecovery === recovery) this.codexSyncRecovery = undefined; });
    return recovery;
  }

  private async ensureCodexSync(topic: ThreadRecord, waitForReady = true): Promise<void> {
    const context = this.context, threads = this.threads, nativeTopics = this.nativeTopics;
    const task = topic.nativeTask, projection = topic.nativeProjection;
    const sessionId = task?.agentPlugin === "codex-tunnel" && task.state === "ready" ? task.sessionId
      : projection && topic.agentPlugin === "codex-tunnel" ? topic.agentSessionId : undefined;
    const association = task ? task.association : topic.nativeAssociation;
    if (!context || !threads || !nativeTopics || !this.acceptingMessages || context.signal?.aborted || context.pluginStatus("aun") !== "ready" || topic.deleted || topic.topicStatus === "archived" || !topic.messages.length || !sessionId
      || this.unbindingAids.has(topic.self) || !this.clients.has(topic.self) || this.bindings[topic.self] !== "codex-tunnel" || (this.bindingTimes[topic.self] ?? "") !== association
      || context.pluginStatus("codex-tunnel") !== "ready") return;
    const key = JSON.stringify([topic.self, topic.peer, topic.threadId]);
    const source = JSON.stringify([JSON.stringify([topic.nativeTask, topic.nativeProjection, topic.agentPlugin, topic.agentSessionId, topic.nativeAssociation]), topic.sessionId, topic.generation]);
    const existing = this.codexGoalWatches.get(key);
    if (existing?.source === source) return waitForReady ? existing.ready : undefined;
    if (!(await context.listPluginAbilities?.("codex-tunnel", topic.self))?.some(ability => ability.path === "agent/session/events")) return;
    const concurrent = this.codexGoalWatches.get(key);
    if (concurrent?.source === source) return waitForReady ? concurrent.ready : undefined;
    existing?.controller.abort();
    const controller = new AbortController(), signal = context.signal ? AbortSignal.any([controller.signal, context.signal]) : controller.signal;
    // 先占位，普通消息与启动恢复并发时也只建立一个消费者。
    const watch: CodexSyncWatch = { controller, done: Promise.resolve(), cursor: "", source, controls: 0, revision: 0, persistent: true };
    this.codexGoalWatches.set(key, watch);
    const verify = async () => {
      signal.throwIfAborted();
      if (context.pluginStatus("aun") !== "ready") throw new AunThreadError("CODEX_SYNC_PAUSED", "AUN 插件正在停止，不再读取会话事件");
      if (this.context !== context || this.threads !== threads || this.nativeTopics !== nativeTopics || !this.acceptingMessages
        || this.unbindingAids.has(topic.self) || !this.clients.has(topic.self) || this.bindings[topic.self] !== "codex-tunnel" || (this.bindingTimes[topic.self] ?? "") !== association) throw new AunThreadError("NOT_ALLOWED", "Codex 同步期间通道或身份关联已变化");
      if (projection ? await this.threadOwner(topic.self) !== topic.peer : !await this.menu?.allowsChat(topic.self, topic.peer, true)) throw new AunThreadError("NOT_ALLOWED", "Codex 同步期间话题访问权限已变化");
      const current = await threads.store.readIdentity(topic.self, topic.peer, topic.threadId);
      if (current?.topicStatus === "archived") controller.abort();
      signal.throwIfAborted();
      if (!current || current.deleted || current.sessionId !== topic.sessionId || current.generation !== topic.generation
        || JSON.stringify([current.nativeTask, current.nativeProjection, current.agentSessionId, current.nativeAssociation]) !== JSON.stringify([topic.nativeTask, topic.nativeProjection, topic.agentSessionId, topic.nativeAssociation])) throw new AunThreadError("INVALID_STATE", "Codex 同步话题或原生映射已变化");
      signal.throwIfAborted();
      if (context.pluginStatus("codex-tunnel") !== "ready") throw new AunThreadError("CODEX_SYNC_PAUSED", "Codex 插件暂未就绪，等待恢复会话同步");
    };
    const guard = async () => {
      for (let retryMs = 1500;; retryMs = Math.min(retryMs * 2, 60_000)) {
        try { await verify(); return; }
        catch (error) {
          const storeChanged = error instanceof AunThreadError && error.code === "THREAD_STORE_CHANGED";
          if (!storeChanged && (!(error instanceof AunFsError) || error.code !== "OWNERSHIP_UNAVAILABLE" || !["NETWORK_ERROR", "TIMEOUT", "unavailable"].includes(String(error.sdkCode)))) throw error;
          if (retryMs === 1500) context.logger.info("Codex 同步等待身份核验恢复", { aid: topic.self, threadId: topic.threadId, code: error.code });
          // 在原事件/正文发送位置等待，核验恢复前不发送，也不重建游标或重发原任务。
          await delay(retryMs, undefined, { signal });
        }
      }
    };
    const nativeContext = { agentPlugin: "codex-tunnel", providerAid: topic.self, callerAid: topic.peer, association: association! };
    watch.ready = (async () => {
      const baseline = await nativeTopics.codexEvents(nativeContext, sessionId, undefined, signal, guard);
      await guard();
      watch.cursor = baseline.cursor;
    })();
    const message = { peerId: topic.peer, threadId: topic.threadId, text: "" } as NormalizedAunMessage;
    watch.done = this.replyContext.exit(() => watch.ready!.then(() => this.watchCodexGoal(topic.self, message, topic, nativeContext, sessionId, watch, signal, guard))
      .catch(error => {
        if (!signal.aborted) context.logger.warn("建立 Codex 同步失败", { host: hostname(), threadId: topic.threadId, sessionId, error: safeError(errorDetails(error)) });
      }).finally(() => {
        // 发送结果未知时保留停止记录，防止轮询自动重发。
        if (!watch.deliveryUnknown && this.codexGoalWatches.get(key) === watch) this.codexGoalWatches.delete(key);
      }));
    if (waitForReady) await watch.ready;
  }

  private async watchCodexGoal(aid: string, message: NormalizedAunMessage, topic: ThreadRecord, nativeContext: NativeTopicsContext,
    sessionId: string, watch: Pick<CodexSyncWatch, "cursor" | "controls" | "revision" | "persistent" | "goalNotice" | "deliveryUnknown">, signal: AbortSignal, guard: () => Promise<void>): Promise<void> {
    const context = this.context;
    if (context?.signal) signal = AbortSignal.any([signal, context.signal]);
    const taskId = `codex-goal-${sessionId}`;
    const sendTool = this.toolCallOutput(aid, message, topic, guard);
    let sending = false;
    let body = "";
    let resetCursor = false;
    const flush = async () => {
      if (!body.trim()) { body = ""; return; }
      await guard(); sending = true;
      await this.sendNativeThreadResult(aid, message, topic, { sessionId, text: body }, signal, guard);
      sending = false;
      body = "";
    };
    try {
      for (;;) {
        const revision = watch.revision;
        let page;
        const rebasing = resetCursor;
        try {
          await guard();
          page = await this.nativeTopics!.codexEvents(nativeContext, sessionId, resetCursor ? undefined : watch.cursor, signal, guard);
          resetCursor = false;
        } catch (error) {
          // 只恢复尚未发送的事件读取；投递结果未知仍由外层保留停止记录，不能重发。
          const code = taskErrorCode(error);
          if (watch.persistent && !signal.aborted && context && this.context === context
            && (code === "CODEX_SYNC_PAUSED" || isCodexEventsReset(error)
              || context.pluginStatus("aun") !== "ready"
              || !(error instanceof AunThreadError) && context.pluginStatus("codex-tunnel") !== "ready")) {
            context.logger.info("Codex 会话同步等待恢复", { aid, threadId: topic.threadId, code, status: context.pluginStatus("codex-tunnel"), history: "/hs" });
            if (context.pluginStatus("aun") !== "ready") return;
            // 续订只重建失效游标；匿名正文可能是新后缀或完整快照，不能猜测拼接。
            resetCursor ||= isCodexEventsReset(error);
            await delay(1500, undefined, { signal });
            continue;
          }
          throw error;
        }
        if (rebasing) await flush();
        for (const event of page.cursor === watch.cursor ? [] : page.events) {
          if (event.type === "tool" && event.toolCall) { await flush(); sendTool(event.toolCall); continue; }
          // 后台事件跨轮询累计，在轮次结束或交互边界发送完整正文。
          if (event.type === "status") { await flush(); this.notifyTaskStatus(aid, message, taskId, "progress", event.text); continue; }
          if (event.type === "text") body += event.text;
          else {
            await flush(); await guard(); sending = true;
            await this.sendText(aid, message.peerId, event.type === "user" ? `终端输入：\n${event.text}` : event.text, topic.threadId, true, "markdown", topic, guard);
            sending = false;
          }
        }
        watch.cursor = page.cursor;
        if (!page.running) await flush();
        if ((!watch.persistent || watch.goalNotice) && !["active", "unknown"].includes(page.goalStatus) && !page.running && !watch.controls && watch.revision === revision) {
          const status = ({ none: "已清除", paused: "已暂停", blocked: "受阻", usageLimited: "达到用量限制", budgetLimited: "达到预算限制", complete: "已完成" } as Record<string, string>)[page.goalStatus];
          await guard();
          await this.sendText(aid, message.peerId, `Codex 目标${status}。`, topic.threadId, true, "markdown", topic, guard);
          if (!watch.controls && watch.revision === revision) {
            watch.goalNotice = false;
            this.notifyTaskStatus(aid, message, taskId, "completed");
            if (!watch.persistent) return;
          }
        }
        if (page.running || page.goalStatus === "active") this.notifyTaskStatus(aid, message, taskId, "progress");
        await delay(1500, undefined, { signal });
      }
    } catch (error) {
      if (!sending && watch.persistent && !signal.aborted && context && this.context === context && taskErrorCode(error) === "CODEX_SYNC_PAUSED") {
        context.logger.info("Codex 会话同步等待恢复", { aid, threadId: topic.threadId, code: "CODEX_SYNC_PAUSED", status: context.pluginStatus("codex-tunnel"), history: "/hs" });
        return;
      }
      watch.deliveryUnknown = sending;
      if (signal.aborted || !this.acceptingMessages || context?.pluginStatus("aun") !== "ready") return;
      const label = watch.persistent ? "Codex 会话同步失败" : "Codex 目标回传失败";
      const host = hostname(), occurredAt = new Date().toISOString(), code = taskErrorCode(error);
      const text = `${taskFailureText(sending ? "AUN 发送，投递结果可能未知，未自动重发" : "读取原生后台事件", error, label)}。原生任务未被停止；可用 /hs 查看正文。\n\n主机：${host}\n原生 Codex thread ID：${sessionId}\n发生时间（UTC）：${occurredAt}\n错误码：${code}`;
      this.context?.logger.warn(label, { host, aid, peer: message.peerId, threadId: topic.threadId, sessionId, occurredAt, code, error: text });
      this.notifyTaskStatus(aid, message, taskId, "error", text, new AunThreadError(code, text));
      if (!sending) try { await guard(); await this.sendText(aid, message.peerId, text, topic.threadId, true); } catch { /* 原授权失效或发送失败时只保留日志与在线状态。 */ }
    }
  }

  private async sendNativeHistory(aid: string, peer: string, topic: ThreadRecord, result: NativeReadResult, agent: "Claude" | "Codex", guard: () => Promise<void>): Promise<void> {
    if (!result.turns.length && result.complete) {
      await guard();
      await this.sendText(aid, peer, `${agent} 会话当前没有可见的用户输入或回答。`, topic.threadId, true, "markdown", topic, guard);
      return;
    }
    const entries: string[] = [];
    for (const turn of result.turns) {
      const label = turn.role === "user" ? agent === "Codex" ? "用户输入" : "电脑输入" : `${agent} 回答`;
      const time = turn.time ? ` · ${turn.time}` : "";
      const parts = splitUtf8(turn.text, 8_800);
      for (const [index, part] of parts.entries()) entries.push(`${label} · ${agent === "Codex" ? "历史记录" : "历史同步"}${time}${parts.length > 1 ? ` · 正文分片 ${index + 1}/${parts.length}` : ""}\n${part}`);
    }
    const chunks: string[] = [];
    let current = "";
    for (const entry of entries) {
      if (current && Buffer.byteLength(current, "utf8") + Buffer.byteLength(entry, "utf8") + 2 > 11_500) { chunks.push(current); current = ""; }
      current += `${current ? "\n\n" : ""}${entry}`;
    }
    if (current) chunks.push(current);
    for (const [index, chunk] of chunks.entries()) {
      await guard();
      await this.sendText(aid, peer, chunks.length > 1 ? `历史分片 ${index + 1}/${chunks.length}\n\n${chunk}` : chunk, topic.threadId, true, "markdown", topic, guard);
    }
    if (!result.complete || result.nextCursor) {
      const detail = result.nextCursor
        ? `还有更早的历史记录。读取命令：/hs 20 ${result.nextCursor}`
        : `历史读取不完整：${result.missingReasons.join("；")}`;
      await guard();
      await this.sendText(aid, peer, detail, topic.threadId, true, "markdown", topic, guard);
    }
  }

  private async callPluginAbility(pluginId: string, path: string, params: unknown, invocation: { providerAid: string; callerAid: string; requestId: string; chain?: CollaborationChain; expiresAt?: number; beforeStart?: () => void }): Promise<unknown> {
    const context = this.context;
    if (!context?.callPluginAbility) throw new Error("宿主不支持调用 Agent 能力");
    if (invocation.chain && (context.aunCollaborationVersion !== 1 || !context.issueAunExecutionContext)) throw Object.assign(new Error("当前宿主不支持协作调用链，请先升级宿主"), { code: "collaboration_unsupported" });
    const chain = parseCollaborationChain(invocation.chain, invocation.callerAid, invocation.providerAid);
    const deadline = chain ? collaborationDeadlineSignal(chain, context.signal) : undefined;
    const signal = deadline?.signal ?? context.signal ?? new AbortController().signal;
    try {
      const aunExecution = context.issueAunExecutionContext?.(pluginId, { providerAid: invocation.providerAid, callerAid: invocation.callerAid, requestId: invocation.requestId, ...(chain ? { chain } : {}) });
      const forwarded = { ...invocation, signal, ...(aunExecution ? { aunExecution } : {}) };
      const association = this.bindingTimes[invocation.providerAid] ?? "";
      const nativeTopics = this.nativeTopics;
      if (!nativeTopics) return await abortable(context.callPluginAbility(pluginId, path, params, forwarded), signal);
      const nativeContext: NativeTopicsContext = { agentPlugin: pluginId, providerAid: invocation.providerAid, callerAid: invocation.callerAid, association, ...(aunExecution ? { aunExecution } : {}) };
      const guard = () => {
        if (this.context !== context || !this.acceptingMessages || this.bindings[invocation.providerAid] !== pluginId
          || (this.bindingTimes[invocation.providerAid] ?? "") !== association || context.pluginStatus(pluginId) !== "ready") throw Object.assign(new Error("Agent 能力调用期间绑定或通道状态已变化"), { code: "provider_invalidated" });
      };
      return await nativeTopics.call(nativeContext, path, params, signal, guard, invocation.beforeStart, invocation.expiresAt, guard);
    } finally { deadline?.dispose(); }
  }
  private async onThreadText(raw: Record<string, unknown>, message: NormalizedAunMessage, aid: string): Promise<boolean> {
    if (!threadTextPrefix.test(message.text.trim())) return false;
    try {
      if (!this.threads || !this.directThreadMessage(raw, aid, message.peerId) || message.attachments?.length || message.attachmentError) throw new AunThreadError("NOT_ALLOWED", "话题命令需要直接加密文本私信");
      const owner = await this.threadOwner(aid), target = this.bindings[aid], bindingTime = this.bindingTimes[aid];
      if (owner !== message.peerId) throw new AunThreadError("NOT_ALLOWED", "当前话题管理命令需要已确认 Owner");
      const data = await this.threads.execute(threadTextArgv(message.text)!, { self: aid, peer: message.peerId, threadId: message.threadId }, false, {
        key: message.messageId ? JSON.stringify([aid, owner, target, bindingTime, "thread-text", message.messageId]) : undefined,
        guard: async () => {
          if (!this.acceptingMessages || this.bindings[aid] !== target || this.bindingTimes[aid] !== bindingTime || await this.threadOwner(aid) !== owner) throw new AunThreadError("NOT_ALLOWED", "话题命令期间身份归属或关联发生变化");
        },
      });
      await this.sendText(aid, message.peerId, JSON.stringify(data, null, 2), message.threadId, true);
    } catch (error) {
      if (this.directThreadMessage(raw, aid, message.peerId)) await this.sendText(aid, message.peerId,
        `话题命令失败：${error instanceof AunThreadError ? `${error.code}：${error.message}` : "请检查后重试"}`, message.threadId, true);
    }
    return true;
  }

  private async onFsMessage(raw: Record<string, unknown>, message: NormalizedAunMessage, aid: string): Promise<boolean> {
    if (!/^aba[ \t]+fs(?:\s|$)/.test(message.text.trim())) return false;
    const body = raw.payload && typeof raw.payload === "object" ? raw.payload as Record<string, unknown> : {};
    const envelope = raw.envelope && typeof raw.envelope === "object" ? raw.envelope as Record<string, unknown> : {};
    const privateMessage = raw.encrypted === true && raw.to === aid && raw.from === message.peerId && aidPattern.test(message.peerId)
      && [raw, body, envelope].every(value => value.group_id === undefined && value.group_aid === undefined && (value.chat_type === undefined || ["private", "direct", "p2p", "dm"].includes(String(value.chat_type))))
      && (envelope.from === undefined || envelope.from === message.peerId) && (envelope.to === undefined || envelope.to === aid) && (raw.sender_aid === undefined || raw.sender_aid === message.peerId);
    if (!privateMessage) {
      this.context?.logger.warn("AUN FS 文本兼容已拒绝", { aid, peer: message.peerId, reason: "缺少一致的加密私聊信封" });
      return true;
    }
    let text: string;
    try {
      if (message.attachments?.length || message.attachmentError || body.type !== undefined && body.type !== "text" || /[\r\n\u0000-\u0008\u000b-\u001f\u007f;&|<>`$\\]/.test(message.text)) throw new AunFsError("INVALID_REQUEST", "仅支持一条不含附件或 shell 语法的单行 aba fs 指令");
      const command = message.text.trim().replace(/^aba[ \t]+fs(?:[ \t]+|$)/, "");
      const token = /"([^\"]*)"|'([^']*)'|([^\s"']+)/g;
      if (command.replace(token, "").trim()) throw new AunFsError("INVALID_REQUEST", "FS 指令引号未闭合");
      const tokens = [...command.matchAll(token)].map(match => match[1] ?? match[2] ?? match[3]);
      let formatJson = false;
      const args: string[] = [];
      for (let index = 0; index < tokens.length; index++) {
        if (tokens[index] !== "--format") { args.push(tokens[index]); continue; }
        if (formatJson || tokens[index + 1] !== "json") throw new AunFsError("INVALID_REQUEST", "aba fs 仅支持唯一的 --format json");
        formatJson = true;
        index++;
      }
      const { request, asAid } = parseAunFsCommand(args);
      if (asAid) throw new AunFsError("ACCESS_DENIED", "远端 FS 消息不能通过 --as 选择宿主身份");
      if (request.token) throw new AunFsError("ACCESS_DENIED", "远端 FS 消息仅读取匿名公开文件，不能携带令牌");
      if (!AUN_FS_READ_COMMANDS.has(request.command)) text = "此 FS 操作需要 Owner 明确确认，请在本机管理入口执行；本次没有执行。";
      else {
        const result = fsOutput(await this.executeFs(request, aid, "public"));
        text = formatJson || typeof result.text !== "string" ? JSON.stringify(result, null, 2) : result.text;
      }
    } catch (error) { text = `FS 指令执行失败：${safeError(error)}`; }
    try { await this.sendText(aid, message.peerId, text, message.threadId, true); }
    catch (error) { this.context?.logger.warn("AUN FS 结果回复失败", { aid, peer: message.peerId, error: safeError(error) }); }
    return true;
  }

  private agentMdPort(aid: string): AgentMdMenuPort {
    const connection = this.clients.get(aid);
    const store = this.store;
    if (!connection || !store) throw new AunCommandError("目标 AID 当前未连接");
    const context = this.context;
    const binding = this.bindings[aid];
    const current = () => this.acceptingMessages && this.context === context && this.clients.get(aid) === connection && this.store === store && this.bindings[aid] === binding;
    return {
      current,
      read: async () => {
        const result = await readAunOwnership(store, connection.client, aid);
        return { content: result.agentMd.content!, etag: result.agentMd.etag ?? "", ownership: result.ownership };
      },
      parse: content => {
        if (!this.sdk?.validateAgentMdDocument) throw Object.assign(new Error("SDK 不支持名片校验"), { code: "NOT_SUPPORTED" });
        return this.sdk.validateAgentMdDocument(content, { expectedAid: aid, validateOwnership: false });
      },
      upload: async (content, sourceGuard) => {
        if (!store.uploadAgentMd) throw Object.assign(new Error("SDK 不支持名片上传"), { code: "NOT_SUPPORTED" });
        const result = await store.uploadAgentMd(aid, content, { sourceGuard });
        if (!result.ok) throw Object.assign(new Error("SDK 名片上传未完成"), { code: result.error?.code === "conflict" ? "REMOTE_VERSION_CONFLICT" : "PUBLISH_NOT_CONFIRMED" });
      },
    };
  }

  private async onAgentMdMenu(value: unknown, aid: string): Promise<void> {
    const port = this.agentMdPort(aid);
    const response = await this.agentMdMenu.handle(value, aid, port);
    if (!response || !port.current()) return;
    const event = value as Record<string, unknown>;
    const envelope = event.envelope && typeof event.envelope === "object" ? event.envelope as Record<string, unknown> : undefined;
    const peer = typeof event.from === "string" ? event.from : envelope?.from;
    if (typeof peer !== "string" || !aidPattern.test(peer) || event.encrypted !== true || (envelope?.from !== undefined && envelope.from !== peer)) return;
    try {
      await this.callAunWithRecovery(aid, { to: peer, encrypt: true, payload: response, ...(typeof event.sender_device_id === "string" ? { to_device_id: event.sender_device_id } : {}) });
    } catch (error) { this.context?.logger.warn("AUN 名片 Menu 响应未确认，请刷新远端状态", { aid, peer, error: safeError(error) }); }
  }

  private async onNaturalProfile(event: Record<string, unknown> | undefined, receiverAid: string): Promise<boolean> {
    if (!event || this.bindings[receiverAid] !== "personal-assistant") return false;
    const body = event.payload && typeof event.payload === "object" && !Array.isArray(event.payload) ? event.payload as Record<string, unknown> : undefined;
    if (body?.type !== undefined && body.type !== "text") return false;
    const text = typeof event.payload === "string" ? event.payload : typeof body?.text === "string" ? body.text : "";
    const command = parseNaturalProfileCommand(text);
    if (!command) return false;
    const envelope = event.envelope && typeof event.envelope === "object" ? event.envelope as Record<string, unknown> : undefined;
    const peer = typeof event.from === "string" ? event.from : envelope?.from;
    if (typeof peer !== "string" || !aidPattern.test(peer) || event.encrypted !== true || (envelope?.from !== undefined && envelope.from !== peer) || (event.to !== undefined && event.to !== receiverAid) || (envelope?.to !== undefined && envelope.to !== receiverAid) || event.group_id || envelope?.group_id || event.group_aid || envelope?.group_aid || event.chat_type === "group" || envelope?.chat_type === "group") return true;
    let response: string;
    try {
      if (body?.attachments !== undefined || Buffer.byteLength(text) > 16 * 1024) throw new Error("名片设置请使用不带附件的简短文字");
      // 先核验当前用户对个人助理的权限，不使用消息正文自报身份。
      const receiver = this.agentMdPort(receiverAid);
      await this.agentMdMenu.text(event, receiverAid, "get", [], receiver);
      const matches = command.target.includes(".") ? [...this.clients.keys()].filter(aid => aid === command.target) : [...this.clients.keys()].filter(aid => aid.split(".")[0] === command.target);
      if (matches.length !== 1) throw new Error(matches.length ? "目标名称有歧义，请提供完整 AID" : "目标未连接，请提供本机已连接 Agent 的准确 AID");
      const target = matches[0];
      const port = this.agentMdPort(target);
      const data = await this.agentMdMenu.text(event, target, command.verb, command.values, { ...port, current: () => receiver.current() && port.current() }, receiverAid) as { content: string; etag: string };
      response = command.verb === "get" ? `${target} 当前名片：\n${data.content}` : `已更新 ${target} 的${command.values[0] === "description" ? "描述" : command.values[0] === "name" ? "名称" : "能力介绍"}，并通过远端验签读回确认。\n\n${command.values[1]}\n\n请在 App 刷新该 Agent 的资料页查看。`;
    } catch (error) { response = `名片设置未完成：${safeError(error)}。没有确认成功前，请先查看目标名片，不要重复提交。`; }
    try { await this.sendText(receiverAid, peer, response, typeof body?.thread_id === "string" ? body.thread_id : undefined, true); }
    catch (error) { this.context?.logger.warn("个人助理名片设置回复未确认", { receiverAid, peer, error: safeError(error) }); }
    return true;
  }

  private async onAgentMdText(event: Record<string, unknown> | undefined, aid: string): Promise<boolean> {
    if (!event) return false;
    const body = event.payload && typeof event.payload === "object" && !Array.isArray(event.payload) ? event.payload as Record<string, unknown> : undefined;
    if (body?.type !== undefined && body.type !== "text") return false;
    const text = typeof event.payload === "string" ? event.payload : typeof body?.text === "string" ? body.text : "";
    if (!/^aba[ \t]+aun[ \t]+agentmd(?:[ \t]+|$)/.test(text)) return false;
    const envelope = event.envelope && typeof event.envelope === "object" ? event.envelope as Record<string, unknown> : undefined;
    const peer = typeof event.from === "string" ? event.from : envelope?.from;
    if (typeof peer !== "string" || !aidPattern.test(peer) || event.encrypted !== true || (envelope?.from !== undefined && envelope.from !== peer) || event.group_id || envelope?.group_id || event.chat_type === "group" || envelope?.chat_type === "group") return true;
    let response: string;
    try {
      if (Buffer.byteLength(text) > 16 * 1024 || body?.attachments !== undefined) throw new Error("名片命令不接受附件，且不能超过 16 KiB");
      const command = parseAgentMdCommand(text)!;
      if (command.aid !== aid) throw new Error("名片命令只能操作当前聊天的 Agent AID");
      const data = await this.agentMdMenu.text(event, aid, command.verb, command.values, this.agentMdPort(aid));
      response = command.json ? JSON.stringify({ ok: true, data }, null, 2) : command.verb === "get" ? String((data as { content: string }).content) : "能力介绍与名片已发布，并通过远端读回确认。App 刷新资料后可查看。";
    } catch (error) { response = `名片命令未完成：${safeError(error)}。请先读取当前名片核对状态。`; }
    try { await this.sendText(aid, peer, response, typeof body?.thread_id === "string" ? body.thread_id : undefined, true); }
    catch (error) { this.context?.logger.warn("AUN 名片文本命令回复未确认，请核对远端状态", { aid, peer, error: safeError(error) }); }
    return true;
  }

  private async onAbilityMessage(value: unknown, aid: string): Promise<void> {
    const receivedAt = Date.now();
    const call = parseAbilityEnvelope(value);
    if (!call) {
      this.context?.logger.warn("AUN Ability 入站消息校验失败，未进入聊天或执行", { aid, stage: "认证与协议校验" });
      return;
    }
    const { payload, callerAid } = call;
    const rules = String(this.config.allow_from ?? "").split(",").map(value => value.trim()).filter(Boolean);
    let result: Record<string, unknown>;
    let ownerNotice: AbilityOperationEntry | undefined;
    let collaboration: CollaborationChain | undefined;
    let collaborationFailure: { code: string; message: string } | undefined;
    if (Object.hasOwn(payload, "agent_bridge_collaboration")) {
      if (this.context?.aunCollaborationVersion !== 1) collaborationFailure = { code: "collaboration_unsupported", message: "当前宿主不支持协作调用链，请先升级宿主" };
      else try {
        if (payload.agent_bridge_collaboration === undefined) throw Object.assign(new Error("协作调用链格式无效"), { code: "COLLABORATION_CHAIN_INVALID" });
        collaboration = parseCollaborationChain(payload.agent_bridge_collaboration, callerAid, aid, receivedAt, { allowExpired: true });
      } catch (error) { collaborationFailure = { code: (error as { code: string }).code, message: (error as Error).message }; }
    }
    if (rules.length && !rules.includes("*") && !rules.includes(callerAid)) result = abilityFailureResult(payload, "permission_denied", "调用来源不在 AUN 允许名单中");
    else if (collaborationFailure) result = abilityFailureResult(payload, collaborationFailure.code, collaborationFailure.message);
    else if (payload.ability_path === "protocol/discover") {
      const params = payload.params as Record<string, unknown> | undefined;
      const window = params?.window_seconds;
      if (params?.spec_version !== "aid-ability/2" || !Number.isInteger(window) || Number(window) < 1 || Number(window) > 30 || payload.ttl !== window || payload.definition_id !== undefined) result = abilityFailureResult(payload, "invalid_params", "Discover 窗口必须为 1–30 秒，ttl 必须与窗口一致且不携带 definition_id");
      else {
        const definitions = await this.abilityDefinitions(aid);
        const capabilities = this.abilityOwners[aid] && this.abilityOperations && !this.abilityAuditUnavailable && this.context?.callPluginAbility
          ? definitions.filter(definition => (this.abilitySelections[aid] ?? []).includes(definition.path) && this.abilityLedgers[aid]?.[definition.path]?.definition_id === abilityDefinitionId({ ...definition })).map(({ contract_revision: _revision, ...definition }) => {
            const published = this.abilityLedgers[aid][definition.path];
            return { ...definition, definition_id: published.definition_id, release_id: published.release_id, plugin_version: published.plugin_version, detail_ref: `${aid}:/ability/definitions/${published.definition_id}/${definition.path}.json` };
          }) : [];
        result = { type: "ability", role: "result", call_id: payload.call_id, operation_id: payload.operation_id, ability_path: "protocol/discover", ok: true, execution_state: "completed", result: { protocol: { spec_version: "aid-ability/2", ...(this.context?.aunCollaborationVersion === 1 ? { agent_bridge_collaboration: { versions: [1] } } : {}) }, spec_version: "aid-ability/2", capabilities } };
      }
    } else {
      try {
        const store = this.abilityOperations;
        if (this.abilityAuditUnavailable || !store) throw Object.assign(new Error("持久操作账本不可用"), { code: "audit_unavailable" });
        const key = abilityOperationKey({ providerAid: aid, authenticatedCaller: callerAid, operationId: String(payload.operation_id) });
        const existing = await store?.get(key);
        if (existing) {
          const expected = { path: existing.path, definitionId: existing.definitionId, params: existing.params, async: existing.async ?? false, ...(existing.collaboration === undefined ? {} : { collaboration: existing.collaboration }) };
          const incoming = { path: payload.ability_path, definitionId: payload.definition_id, params: payload.params ?? {}, async: payload.async ?? false, ...(collaboration === undefined ? {} : { collaboration }) };
          result = abilityDefinitionId(expected) === abilityDefinitionId(incoming) ? this.abilityOperationResponse((await store!.replay(key, String(payload.call_id)))!) : abilityFailureResult(payload, "idempotency_conflict", "相同 operation_id 的请求内容已改变");
        } else {
          parseCollaborationChain(collaboration, callerAid, aid);
          const path = String(payload.ability_path);
          const params = payload.params as Record<string, unknown> ?? {};
          const revision = this.abilityRevisions.get(aid) ?? 0;
          const pluginId = this.bindings[aid];
          const pluginVersion = this.context?.pluginVersion?.(pluginId) ?? "";
          const ownerAid = this.abilityOwners[aid];
          const failure = await this.abilityInvocationFailure(aid, callerAid, path, String(payload.definition_id), params);
          if (failure) result = abilityFailureResult(payload, failure.code, failure.message);
          else if (!ownerAid || !this.context?.callPluginAbility) result = abilityFailureResult(payload, "confirmation_unavailable", "缺少宿主委托的 Owner 控制权证明配置或确认通道，本次能力没有执行");
          else {
            const sentAt = payload.sent_at;
            const ttl = payload.ttl;
            const messageExpiresAt = (sentAt === undefined ? receivedAt : Math.min(receivedAt, Number(sentAt))) + Number(ttl) * 1000;
            const expiresAt = collaboration ? Math.min(messageExpiresAt, collaboration.deadlineAt) : messageExpiresAt;
            if ((sentAt !== undefined && (!Number.isSafeInteger(sentAt) || Number(sentAt) < 0)) || !Number.isSafeInteger(ttl) || Number(ttl) < 1 || Number(ttl) > 3600 || !Number.isSafeInteger(expiresAt) || (payload.async !== undefined && typeof payload.async !== "boolean")) result = abilityFailureResult(payload, "invalid_params", "调用需有效的 1–3600 秒 ttl；sent_at 和布尔 async 可省略");
            else if (expiresAt <= Date.now()) result = abilityFailureResult(payload, "message_expired", "调用已超过最晚启动时间");
            else {
              const definition = (await this.abilityDefinitions(aid)).find(item => item.path === path);
              if ((this.abilityRevisions.get(aid) ?? 0) !== revision || !this.acceptingMessages || this.abilityAuditUnavailable || this.revokingAbilityAids.has(aid) || this.abilityOperations !== store || this.bindings[aid] !== pluginId || this.abilityOwners[aid] !== ownerAid || (this.context?.pluginVersion?.(pluginId) ?? "") !== pluginVersion || this.context?.pluginStatus(pluginId) !== "ready" || !this.abilitySelections[aid]?.includes(path) || this.abilityLedgers[aid]?.[path]?.definition_id !== payload.definition_id) result = abilityFailureResult(payload, "provider_invalidated", "Provider 发布或 Owner policy 已改变，本次调用不会执行");
              else if (!definition || abilityDefinitionId({ ...definition }) !== payload.definition_id) result = abilityFailureResult(payload, "contract_changed", "能力契约已变更，请重新发现后确认");
              else {
                const draft = await store.draft({ providerAid: aid, authenticatedCaller: callerAid, operationId: String(payload.operation_id), callId: String(payload.call_id), path, definitionId: String(payload.definition_id), params, effects: definition.effects, dedupeRetentionSeconds: definition.dedupe_retention_seconds, executionTarget: { pluginId, pluginVersion, ownerAid }, expiresAt, ...(collaboration ? { collaboration } : {}), ...(payload.async === undefined ? {} : { async: payload.async as boolean }) });
                result = this.abilityOperationResponse(draft.entry);
                if (draft.created) {
                  const grant = await store.activeGrant(draft.entry);
                  if (grant) {
                    const context = this.context;
                    const authorized = () => this.context === context && this.abilityOperations === store && this.acceptingMessages
                      && !this.revokingAbilityAids.has(aid) && this.clients.has(aid) && this.bindings[aid] === pluginId
                      && this.abilityOwners[aid] === ownerAid && this.isAbilityOwnerVerified(aid, ownerAid);
                    const decision = await this.decideAbilityOperation(draft.entry.key, draft.entry.confirmationFingerprint, true, authorized, aid, { grantId: grant.id, deliver: false });
                    result = (decision.result as Record<string, unknown> | undefined) ?? result;
                    this.context?.logger.info("AUN Ability 使用已存在的持续授权", { aid, callerAid, path, operationId: payload.operation_id, grantId: grant.id, stage: "持续授权准入" });
                  } else if (await this.isInternalCollaborationContact(draft.entry)) {
                    const context = this.context;
                    const authorized = () => this.context === context && this.abilityOperations === store && this.acceptingMessages
                      && !this.revokingAbilityAids.has(aid) && this.clients.has(aid) && this.bindings[aid] === pluginId
                      && this.abilityOwners[aid] === ownerAid && this.isAbilityOwnerVerified(aid, ownerAid);
                    const decision = await this.decideAbilityOperation(draft.entry.key, draft.entry.confirmationFingerprint, true, authorized, aid, {
                      deliver: false,
                      beforeStart: async entry => {
                        if (!await this.isInternalCollaborationContact(entry)) throw Object.assign(new Error("同 Owner 联系人准入已变化，本次协作调用不会执行"), { code: "permission_denied" });
                      },
                    });
                    result = (decision.result as Record<string, unknown> | undefined) ?? result;
                    this.context?.logger.info("AUN Ability 同 Owner 联系人协作调用已自动逐次确认", { aid, callerAid, path, operationId: payload.operation_id, stage: "内部协作准入" });
                  } else ownerNotice = draft.entry;
                }
              }
            }
          }
        }
      } catch (error) {
        const code = typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : "audit_unavailable";
        this.context?.logger.warn("AUN Ability 操作账本拒绝请求", { aid, callerAid, code, error: safeError(error) });
        result = abilityFailureResult(payload, code, code === "idempotency_conflict" ? "相同 operation_id 的请求内容已改变" : "操作账本校验或持久化失败，本次能力没有执行");
      }
    }
    await this.sendAbilityResponse(aid, callerAid, result);
    if (ownerNotice) await this.notifyAbilityOwner(ownerNotice);
  }

  private async notifyAbilityOwner(entry: AbilityOperationEntry): Promise<void> {
    const ownerAid = String(entry.executionTarget.ownerAid ?? "");
    const viewKey = this.abilityApprovalViewKey(entry.providerAid, ownerAid);
    const existingView = this.abilityApprovalViews.get(viewKey);
    const view = existingView?.explicit ? existingView : {};
    if (!view.explicit) this.abilityApprovalViews.set(viewKey, view);
    const pending = (await this.abilityOperations?.pending() ?? []).filter(item => item.providerAid === entry.providerAid);
    if (pending.length !== 1 && !view.explicit) view.entries = undefined;
    const text = `有新的远程 Ability 调用申请\n${this.abilityEntrySummary(entry)}\n\n审批窗口最长 12 小时，不会延长调用最晚启动时间或协议 TTL。\n只有本话题中唯一、已完整投递的申请可直接回复“确认”或“拒绝”；也可回复“允许12小时”或“永久允许”明确授权该 Peer 对此能力的所有合法参数。多项、已处理或不确定时先发送 /ability pending 查看固定清单，再回复编号（如 1,2,4）处理选中项。`;
    try {
      const approve = `/ability approve ${entry.key} ${entry.confirmationFingerprint}`;
      const sent = await this.callAunWithRecovery(entry.providerAid, { to: ownerAid, encrypt: true, payload: {
        type: "action_card", title: "远程能力调用授权申请", text, attention: "required", terminal: false,
        expiresAt: entry.confirmationExpiresAt, initiator: ownerAid,
        metadata: { requestId: entry.key, expiresAt: entry.confirmationExpiresAt },
        actions: [
          { label: "仅本次允许", value: approve, behavior: "reply", style: "default" },
          { label: "允许12小时", value: `${approve} 12h`, behavior: "reply", style: "default" },
          { label: "永久允许", value: `${approve} permanent`, behavior: "reply", style: "default" },
          { label: "拒绝", value: `/ability reject ${entry.key} ${entry.confirmationFingerprint}`, behavior: "reply", style: "danger" },
        ],
      } }) as { status?: unknown } | undefined;
      if (typeof sent?.status !== "string" || !successfulSendStatuses.has(sent.status)) throw new Error(`AUN 审批卡片投递状态未确认：${String(sent?.status ?? "未返回状态")}`);
      const current = (await this.abilityOperations?.pending() ?? []).filter(item => item.providerAid === entry.providerAid);
      if (!view.explicit && this.abilityApprovalViews.get(viewKey) === view) view.entries = current.length === 1 && current[0].key === entry.key && this.abilityOwners[entry.providerAid] === ownerAid && this.acceptingMessages
        ? [{ key: entry.key, confirmationFingerprint: entry.confirmationFingerprint }] : undefined;
      this.context?.logger.info("AUN Ability Owner 申请通知已投递", { aid: entry.providerAid, ownerAid, callerAid: entry.authenticatedCaller, path: entry.path, operationId: entry.operationId, stage: "Owner 申请通知" });
    } catch (error) {
      this.context?.logger.warn("AUN Ability Owner 申请通知发送失败，请用 /ability pending 读取保留的待确认请求", { aid: entry.providerAid, ownerAid, callerAid: entry.authenticatedCaller, path: entry.path, operationId: entry.operationId, stage: "Owner 申请通知", error: safeError(errorDetails(error)) });
    }
  }

  private async isInternalCollaborationContact(entry: AbilityOperationEntry): Promise<boolean> {
    const ownerAid = this.abilityOwners[entry.providerAid];
    if (!entry.collaboration || !ownerAid || !this.isAbilityOwnerVerified(entry.providerAid, ownerAid) || !this.menu) return false;
    try {
      if (await this.resolveAunOwner(entry.authenticatedCaller, entry.providerAid) !== ownerAid) return false;
      const access = await this.menu.bindingAccess(entry.providerAid, entry.authenticatedCaller);
      return access.ownerAid === ownerAid && access.allowed && !access.blocked;
    } catch { return false; }
  }

  private async abilityInvocationFailure(aid: string, callerAid: string, path: string, definitionId: string, params: Record<string, unknown>): Promise<{ code: string; message: string } | undefined> {
    if (this.abilityAuditUnavailable) return { code: "audit_unavailable", message: "持久操作账本不可用，本次能力没有执行" };
    const rules = String(this.config.allow_from ?? "").split(",").map(value => value.trim()).filter(Boolean);
    if (rules.length && !rules.includes("*") && !rules.includes(callerAid)) return { code: "permission_denied", message: "调用来源不在 AUN 允许名单中" };
    const pluginId = this.bindings[aid];
    const published = this.abilityLedgers[aid]?.[path];
    const ownerAid = this.abilityOwners[aid];
    const revision = this.abilityRevisions.get(aid) ?? 0;
    const pluginVersion = this.context?.pluginVersion?.(pluginId);
    const store = this.abilityOperations;
    if (!this.acceptingMessages || this.revokingAbilityAids.has(aid) || !this.clients.has(aid) || this.context?.pluginStatus(pluginId) !== "ready") return { code: "provider_unavailable", message: "绑定的 Agent 插件或通道尚未就绪，本次能力没有执行" };
    if (!(this.abilitySelections[aid] ?? []).includes(path) || !published) return { code: "ability_not_published", message: "当前 AID 没有发布指定能力" };
    const definition = (await this.abilityDefinitions(aid)).find(item => item.path === path);
    if (this.abilityAuditUnavailable) return { code: "audit_unavailable", message: "持久操作账本不可用，本次能力没有执行" };
    const currentRules = String(this.config.allow_from ?? "").split(",").map(value => value.trim()).filter(Boolean);
    if (currentRules.length && !currentRules.includes("*") && !currentRules.includes(callerAid)) return { code: "permission_denied", message: "调用来源不在 AUN 允许名单中" };
    if ((this.abilityRevisions.get(aid) ?? 0) !== revision || this.bindings[aid] !== pluginId || this.abilityOwners[aid] !== ownerAid || this.abilityLedgers[aid]?.[path] !== published || !this.abilitySelections[aid]?.includes(path) || (this.context?.pluginVersion?.(pluginId)) !== pluginVersion || this.abilityOperations !== store) return { code: "provider_invalidated", message: "Provider 发布或 Owner policy 已改变，本次调用不会执行" };
    if (!this.acceptingMessages || this.revokingAbilityAids.has(aid) || !this.clients.has(aid) || this.context?.pluginStatus(pluginId) !== "ready") return { code: "provider_unavailable", message: "绑定的 Agent 插件或通道尚未就绪，本次能力没有执行" };
    if (!definition) return { code: "ability_not_found", message: "绑定的 Agent 不再声明指定能力" };
    if (published.definition_id !== definitionId || definitionId !== abilityDefinitionId({ ...definition })) return { code: "contract_changed", message: "能力契约已变更，请重新发现后确认" };
    if (path === "agent/task/run" && typeof params.task === "string" && !params.task.trim()) return { code: "invalid_params", message: "任务参数 task 不能只包含空白" };
    const ajv = new Ajv2020({ allErrors: true, strict: false });
    const validate = ajv.compile(definition.params_schema);
    if (!validate(params)) return { code: "invalid_params", message: `能力参数不符合契约：${ajv.errorsText(validate.errors)}` };
  }

  private abilityOperationResponse(entry: AbilityOperationEntry): Record<string, unknown> {
    return entry.result ?? { type: "ability", role: "ack", call_id: entry.callId, operation_id: entry.operationId, ability_path: entry.path, definition_id: entry.definitionId, execution_state: entry.state === "executing" ? "executing" : "pending" };
  }

  private async sendAbilityResponse(aid: string, callerAid: string, payload: Record<string, unknown>): Promise<boolean> {
    try {
      const sent = await this.callAunWithRecovery(aid, { to: callerAid, payload, encrypt: true }) as { status?: unknown } | undefined;
      if (typeof sent?.status !== "string" || !successfulSendStatuses.has(sent.status)) throw new Error("AUN 协议响应投递状态未确认");
      this.context?.logger.info("AUN Ability 协议响应已发送", { aid, callerAid, path: payload.ability_path, callId: payload.call_id, stage: "Ability 响应" });
      return true;
    } catch (error) {
      this.context?.logger.error("AUN Ability 协议响应发送失败，结果可从账本重投", { aid, callerAid, path: payload.ability_path, error: safeError(error) });
      return false;
    }
  }

  private async processMessage(message: NormalizedAunMessage, aid: string, agentPlugin: string, inboundId: string, signal?: AbortSignal, cancelPending?: () => boolean, topic?: ThreadRecord): Promise<void> {
    const run = () => this.processRecordedMessage(message, aid, agentPlugin, inboundId, signal, cancelPending, topic);
    return this.context?.trackCall ? this.context.trackCall({ direction: "inbound", channel: "aun", pluginId: agentPlugin,
      agentAid: aid, peerAid: message.peerId, requestId: message.requestId || message.messageId || inboundId, threadId: message.threadId, request: message.text }, run) : run();
  }

  private async processRecordedMessage(message: NormalizedAunMessage, aid: string, agentPlugin: string, inboundId: string, signal?: AbortSignal, cancelPending?: () => boolean, topic?: ThreadRecord): Promise<void> {
    if (signal?.aborted) return;
    const startedAt = Date.now();
    let deliveryFailed = false;
    let failureText: string | undefined;
    let failureCause: unknown;
    const requestId = aunLogId(message.requestId);
    const traceId = requestId ?? aunLogId(message.messageId) ?? aunLogId(inboundId) ?? randomUUID();
    const trace = { traceId, requestId, aid, peer: aunLogId(message.peerId), threadId: aunLogId(message.threadId), messageId: aunLogId(message.messageId), agentPlugin };
    this.context?.logger.info("AUN 收到任务", { ...trace, stage: "接收消息", attachments: message.attachments?.length ?? 0 });
    const client = this.clients.get(aid)?.client, association = this.bindingTimes[aid];
    const currentBinding = () => Boolean(client && this.clients.get(aid)?.client === client && this.bindings[aid] === agentPlugin && this.bindingTimes[aid] === association && !this.unbindingAids.has(aid));
    const guard = async () => { if (!currentBinding()) throw new AunCommandError("AUN 身份关联已变化，旧消息不再转发或回传", 409); };
    if (!currentBinding()) return;
    const completeReply = typeof this.replyContext.getStore()?.requestId === "string" || agentPlugin === "manager" && /^\/abcall\s/.test(message.text);
    let attachments = [] as import("../../agent").AgentAttachment[];
    let modelText = agentPlugin === "cc-tunnel" && message.attachments?.length && !message.text.trim() ? "请处理这些附件。" : message.text;
    let uploadedItems: readonly import("../../agent").AgentAttachment[] | undefined;
    let uploadedRefs: Array<Record<string, unknown>> | undefined;
    if (this.context?.pluginStatus(agentPlugin) !== "ready") {
      this.context?.logger.warn("AUN 关联 Agent 尚未就绪，消息未转发", { aid, agentPlugin, status: this.context?.pluginStatus(agentPlugin) });
      try { await this.sendText(aid, message.peerId, `绑定的 Agent 插件 ${agentPlugin} 尚未就绪，消息未转发；AID 关联保持不变。`, message.threadId, false, undefined, topic, guard, completeReply ? "failed" : undefined); }
      catch (error) { this.context?.logger.warn("AUN Agent 未就绪提示发送失败", { aid, agentPlugin, error: safeError(error) }); }
      return;
    }
    try {
      if (message.attachmentError) throw new Error(message.attachmentError);
      if (message.attachments?.length) {
        if (!client?.storage) throw new Error("AUN SDK 不支持附件存储接口");
        attachments = await abortable(downloadAunAttachments({ storage: client.storage }, message.attachments), signal);
        if (agentPlugin !== "manager" && agentPlugin !== "cc-tunnel" && agentPlugin !== "codex-tunnel") {
          const source = createHash("sha256").update(JSON.stringify([aid, message.peerId, topic?.sessionId ?? message.threadId ?? ""])).digest("hex");
          const prepared = await prepareAunModelInput(modelText, attachments, join(this.context!.dataDir, "received-images", source), signal);
          modelText = prepared.text;
          attachments = prepared.attachments;
        }
      }
    } catch (error) {
      if (signal?.aborted) return;
      this.context?.logger.warn("AUN 附件接收失败", { ...trace, stage: "下载并保存入站附件", error: safeError(errorDetails(error)), ...(error instanceof AunDownloadUrlError ? { downloadUrl: error.diagnostic } : {}) });
      try { await this.sendText(aid, message.peerId, `附件接收失败：下载或保存入站附件失败：${safeError(errorDetails(error))}`, message.threadId, false, undefined, topic, guard, completeReply ? "failed" : undefined); } catch { /* 尽力反馈 */ }
      return;
    }
    const messageSignal = signal;
    // 来源代次来自已持久化的话题记录，首轮失败后重试仍能定位同一个新终端。
    const ccRoute = agentPlugin === "cc-tunnel" && topic
      ? `\u001ecc-tunnel-route:${Buffer.from(JSON.stringify([aid, message.peerId, message.threadId ?? "", this.bindingTimes[aid] ?? "", topic.sessionId])).toString("base64url")}\n`
      : "";
    const taskText = agentPlugin === "cc-tunnel" ? `\u001ecc-tunnel-peer:${message.peerId}\n${ccRoute}${modelText}`
      : agentPlugin === "manager" && modelText.trim() === "/abhelp --json" ? "/abhelp" : modelText;
    // WorkBuddy 无本地独立话题绑定时逐次分配执行来源，不能续接该对端上次的默认桌面任务。
    const isolatedWorkbuddyRequest = agentPlugin === "workbuddy" && (!topic || !isTopicId(topic.threadId))
      && (attachments.length > 0 || !newSessionCommand.test(message.text.trim()));
    let pendingReplyText = "", replied = false, failed = false;
    const pendingAttachments: Array<{ items: import("../../agent").AgentAttachment[]; text?: string }> = [];
    let finalizingReply = false, lastAttachmentReply = false;
    const sendReply = async (text: string, signal?: AbortSignal, state?: "completed" | "failed") => {
      await guard();
      messageSignal?.throwIfAborted();
      signal?.throwIfAborted();
      if (!text.trim()) return;
      try {
        const body = agentPlugin === "manager" ? bridgeHelpReply(message.text, text) : text;
        await this.sendText(aid, message.peerId, formatAunReplyMarkdown(body), message.threadId, agentPlugin === "cc-tunnel", "markdown", topic, guard, state);
        replied = true;
        this.context?.logger.info("AUN 文本已发送", { ...trace, stage: "发送文本消息" });
      } catch (error) {
        deliveryFailed = true;
        const failure = new AgentOperationError("AUN_TEXT_SEND_FAILED", "发送 AUN 文本消息（结果未确认，不自动重发）", error);
        failureText = `回复回传失败：${safeError(errorDetails(failure))}`;
        throw failure;
      }
    };
    const channelMessage: ChannelMessage = {
      channel: "aun", recipientId: aid, peerId: message.peerId, messageId: message.messageId, traceId, text: taskText,
      threadId: isolatedWorkbuddyRequest ? `aun-workbuddy-request-${randomUUID()}` : topic?.runtimeThreadId ?? message.threadId,
      ...(attachments.length ? { attachments } : {}),
      agentPlugin, signal, cancelPending,
      reply: async (text, signal) => {
        await guard();
        messageSignal?.throwIfAborted();
        signal?.throwIfAborted();
        // 委托结果在完整正文就绪后一次回传，避免对端把首个增量当作完成或被后续增量打断。
        if (completeReply || agentPlugin === "codex-tunnel") {
          if (completeReply && agentPlugin === "manager") {
            let result: Record<string, unknown> | undefined;
            try { result = JSON.parse(text); } catch { /* 普通桌面正文不按 JSON 解释。 */ }
            if (result && typeof result.error === "string" && Array.isArray(result.instructions) && Array.isArray(result.commands)
              && result.commands.some(command => command && typeof command === "object" && command.command === "/abcall")) {
              failed = true;
              failureText = result.error;
            }
          }
          if (completeReply && Buffer.byteLength(JSON.stringify(pendingReplyText + text)) > 96 * 1024) throw new AgentOperationError("AUN_REPLY_TOO_LARGE", "汇总 AUN 任务结果", new Error("完整回复的 JSON 正文超过 96 KiB，请通过附件交付长正文"));
          pendingReplyText += text; return;
        }
        pendingReplyText += text;
        const cut = readyAunReplyLength(pendingReplyText);
        const ready = pendingReplyText.slice(0, cut);
        if (ready.trim()) {
          pendingReplyText = pendingReplyText.slice(cut);
          await sendReply(ready, signal);
        }
      },
      replyAttachments: async (items, text, signal) => {
        await guard();
        messageSignal?.throwIfAborted();
        signal = messageSignal ? AbortSignal.any([messageSignal, ...(signal ? [signal] : [])]) : signal;
        signal?.throwIfAborted();
        if (!items.length) return;
        if (completeReply && !finalizingReply) { pendingAttachments.push({ items, text }); return; }
        let sent = 0;
        let groupsCount = 0;
        let sending = false;
        let fallbackText: string | undefined;
        let fallbackLinks: string[] = [];
        try {
          if (!client?.storage) throw new Error("AUN SDK 不支持附件存储接口");
          const refs = uploadedRefs && uploadedItems === items ? uploadedRefs : await uploadAunAttachments({ storage: client.storage }, aid, message.peerId, items);
          signal?.throwIfAborted();
          this.context?.logger.info("AUN FS 标准附件上传完成", { ...trace, stage: "上传附件", files: items.map(item => ({ filename: item.filename, sizeBytes: item.data.byteLength })) });
          if (!uploadedRefs || uploadedItems !== items) { uploadedItems = items; uploadedRefs = refs; }
          const groups = new Map<string, typeof refs>();
          for (const [index, item] of items.entries()) {
            const kind = item.kind === "file" && item.contentType.toLowerCase().startsWith("video/") ? "video" : item.kind;
            const group = groups.get(kind) ?? [];
            group.push(refs[index]);
            groups.set(kind, group);
          }
          groupsCount = groups.size;
          const captionKind = (groupsCount === 1 ? groups.keys().next().value : undefined) ?? "attachment";
          const caption = pendingReplyText + (text || "") || (captionKind === "image" ? "图片已生成。" : captionKind === "video" ? "视频已生成。" : captionKind === "file" ? "文件已生成。" : "附件已生成。");
          const payloadText = formatAunReplyMarkdown(withAttachmentDownloadLinks(caption, captionKind, refs) ?? caption);
          fallbackLinks = attachmentDownloadLinks(refs);
          if (completeReply && Buffer.byteLength(JSON.stringify(payloadText)) > 112 * 1024) {
            fallbackText = "附件已上传，完整正文超过回包预算。";
            throw new AgentOperationError("AUN_REPLY_TOO_LARGE", "汇总 AUN 附件正文", new Error("完整附件正文超过回包预算，请通过附件交付长正文"));
          }
          fallbackText = payloadText;
          for (const [kind, group] of groups) {
            signal?.throwIfAborted();
            // AUN 网页可能隐藏附件卡片的正文；所有附件发完后只另发一次完整正文。
            const payload: Record<string, unknown> = { type: kind, attachments: group };
            if (message.threadId) payload.thread_id = message.threadId;
            if (message.messageId) payload.ref_message_id = message.messageId;
            sending = true;
            // message.send 失败时可能已送达，不自动重试或降级明文，避免重复发送和泄露引用。
            const sendResult = await this.callAunWithRecovery(aid, { to: message.peerId, payload, encrypt: true }, guard) as { status?: unknown } | undefined;
            if (typeof sendResult?.status !== "string" || !successfulSendStatuses.has(sendResult.status)) throw new Error(`AUN 附件发送状态未确认：${sendResult?.status === undefined ? "未返回状态" : String(sendResult.status)}`);
            if (topic) await this.recordThreadSend(topic, sendResult, kind, items.filter(item => item.kind === kind).map(item => item.filename).join("、"));
            this.context?.logger.info("AUN 附件消息已发送", { ...trace, stage: "发送附件消息", kind, count: group.length });
            sending = false;
            sent++;
            if (sent === groupsCount && payloadText) {
              try {
                signal?.throwIfAborted();
                const { attachments: _attachments, ...caption } = payload;
                const result = await this.callAunWithRecovery(aid, { to: message.peerId, payload: { ...caption, type: "text", text: payloadText, format: "markdown", ...(completeReply ? { reply_state: lastAttachmentReply ? failed ? "failed" : "completed" : "streaming" } : {}) }, encrypt: true }, guard) as { status?: unknown } | undefined;
                if (typeof result?.status !== "string" || !successfulSendStatuses.has(result.status)) throw new Error(`AUN 附件正文发送状态未确认：${result?.status === undefined ? "未返回状态" : String(result.status)}`);
                if (topic) await this.recordThreadSend(topic, result, "text", payloadText);
                replied = true;
                pendingReplyText = "";
                this.context?.logger.info("AUN 附件正文已发送", { ...trace, stage: "发送附件正文" });
              } catch (error) {
                throw new AgentOperationError("AUN_ATTACHMENT_CAPTION_SEND_FAILED", "附件已发送，发送 AUN 附件正文（结果未确认，不自动重发）", error);
              }
            }
          }
        } catch (error) {
          signal?.throwIfAborted();
          deliveryFailed = true;
          const failure = sending ? new AgentOperationError("AUN_ATTACHMENT_SEND_FAILED", "发送 AUN 附件消息（FS 上传已完成）", error) : error;
          const progress = sending ? `（已确认发送 ${sent}/${groupsCount} 组，当前组结果未确认，请勿重复发送）` : "";
          failureText = `附件回传失败${progress}：${safeError(errorDetails(failure))}`;
          const fallback = fallbackText && fallbackLinks.length ? `\n${withFailureDownloadLinks(fallbackText, fallbackLinks.map((url) => ({ url })) )}` : "";
          const errorReply = formatAunReplyMarkdown(`附件回传失败${progress}：${safeError(errorDetails(failure))}${fallback}`);
          try { await this.sendText(aid, message.peerId, errorReply, message.threadId, true, "markdown", topic, guard, completeReply ? "failed" : undefined); } catch { /* 尽力反馈 */ }
          throw failure;
        }
      },
    };
    const taskId = message.messageId || inboundId;
    const notifyStatus = (status: "started" | "progress" | "completed" | "error", text?: string) => {
      if (!currentBinding() || messageSignal?.aborted && topic) return;
      this.notifyTaskStatus(aid, message, taskId, status, text, failureCause);
    };
    notifyStatus("started");
    const progressTimer = setInterval(() => notifyStatus("progress"), 15_000);
    progressTimer.unref();
    try {
      const agentStartedAt = Date.now();
      this.context?.logger.info("AUN 开始调用 Agent", { ...trace, agentStatus: this.context?.pluginStatus(agentPlugin), stage: "Agent 调用开始" });
      if (agentPlugin === "manager" && !await this.bridgeDispatchAllowed(aid, message.peerId)) return;
      await guard();
      await abortable(this.ingress!.publish(channelMessage), signal);
      this.context?.logger.info("AUN 目标 Agent 调用返回", { ...trace, stage: "Agent 调用返回", durationMs: Date.now() - agentStartedAt });
      finalizingReply = true;
      for (const [index, result] of pendingAttachments.entries()) {
        lastAttachmentReply = index === pendingAttachments.length - 1;
        await channelMessage.replyAttachments!(result.items, result.text, signal);
      }
      if (pendingReplyText.trim()) await sendReply(pendingReplyText, signal, completeReply ? failed ? "failed" : "completed" : undefined);
      else if (completeReply && !replied) throw new Error("桌面 Agent 未返回文字或附件");
      this.context?.logger.info("AUN 任务处理完成", { ...trace, stage: "本机任务结束", replySubmittedToSdk: replied, durationMs: Date.now() - startedAt });
    }
    catch (error) {
      failureCause = error;
      this.context?.recordCallResult?.({ status: "failed", error: safeError(errorDetails(error)) });
      if (!currentBinding()) return;
      if (signal?.aborted) {
        failed = true; failureText = taskFailureText("取消 Agent 任务", error, "请求已停止");
        this.context?.logger.warn("AUN Agent 调用已取消", { ...trace, stage: "取消任务", durationMs: Date.now() - startedAt, errorCode: taskErrorCode(error), error: safeError(errorDetails(error)) });
        return;
      }
      failed = true;
      this.context?.logger.warn("AUN 消息处理失败", { ...trace, stage: deliveryFailed ? "回传回复" : "执行 Agent 任务", durationMs: Date.now() - startedAt,
        errorCode: taskErrorCode(error), error: safeError(errorDetails(error)) });
      const action = deliveryFailed ? "回复回传失败" : message.attachments?.length ? "附件处理失败" : newSessionCommand.test(message.text.trim()) ? "新建会话失败" : "消息处理失败";
      failureText ??= taskFailureText(deliveryFailed ? "回传回复" : "执行 Agent 任务", error, action);
      if (!deliveryFailed) {
        try { await sendReply(pendingReplyText ? `${pendingReplyText}\n\n${failureText}` : failureText, signal, completeReply ? "failed" : undefined); }
        catch (replyError) { this.context?.logger.warn("AUN 错误回复失败", { ...trace, stage: "发送最终错误消息", error: safeError(errorDetails(replyError)) }); }
      }
    } finally {
      clearInterval(progressTimer);
      notifyStatus(failed || deliveryFailed ? "error" : "completed", failureText);
    }
  }

  private notifyTaskStatus(aid: string, message: NormalizedAunMessage, taskId: string, status: "queued" | "started" | "progress" | "completed" | "error", text?: string, error?: unknown): void {
    const client = this.clients.get(aid)?.client;
    if (!client?.notify) return;
    const params = {
      type: "task.status", status, task_id: taskId, session_id: taskId,
      severity: status === "error" ? "error" : "info", initiator: message.peerId,
      ...(text ? { text } : {}),
      ...(status === "error" ? { error_code: taskErrorCode(error), error_message: safeError(errorDetails(error ?? text ?? "未收到具体错误原因")),
        text: text || taskFailureText("执行 Agent 任务", error ?? "未收到具体错误原因") } : {}),
      ...(message.threadId ? { thread_id: message.threadId } : {}),
      ...(message.messageId ? { ref_message_id: message.messageId } : {}),
    };
    const warn = (error: unknown) => this.context?.logger.warn("AUN 任务状态通知失败", { aid, peer: message.peerId, taskId, status, error: safeError(error) });
    // 在线状态和正常心跳独立于聊天消息；失败或阻塞不影响执行和最终回传。
    try { void client.notify("event/app.task.status", params, { to: message.peerId, ttlMs: 60_000 }).catch(warn); }
    catch (error) { warn(error); }
  }

  /** 原生话题没有普通 ingress 的 onMessage，只提供在线状态，避免用多条正文伪造流式输出。 */
  private startNativeTaskStatus(notify: (status: "started" | "progress") => void): NodeJS.Timeout {
    notify("started");
    const timer = setInterval(() => notify("progress"), 15_000);
    timer.unref();
    return timer;
  }

  private async recordThreadSend(topic: ThreadRecord, receipt: unknown, type: string, content: string): Promise<void> {
    const result = receipt as { status?: string; message_id?: string } | undefined;
    if (!result?.status || !successfulSendStatuses.has(result.status)) throw new AunThreadError("SEND_FAILED", "话题回复投递状态未确认");
    await this.threads?.append(topic, { msgId: result.message_id || `local-${randomUUID()}`, dir: "out", from: topic.self, to: topic.peer,
      timestamp: Date.now(), time: new Date().toISOString(), msgType: type, content });
  }

  private async sendText(aid: string, peerId: string, text: string, threadId?: string, encryptedOnly = false, format?: "markdown", topic?: ThreadRecord, guard?: () => Promise<void>, replyState?: "completed" | "failed"): Promise<void> {
    const payload: Record<string, unknown> = { type: "text", text, ...(format ? { format } : {}), ...(replyState ? { reply_state: replyState } : {}) };
    const wire = threadId?.startsWith("main:") ? wireThread(aid, peerId, threadId) : threadId;
    if (wire) payload.thread_id = wire;
    const params = { to: peerId, payload, encrypt: true };
    let result: unknown;
    try { result = await this.callAunWithRecovery(aid, params, guard); }
    catch (error) {
      if (encryptedOnly || !this.isE2eeError(error)) throw error;
      result = await this.callAunWithRecovery(aid, { ...params, encrypt: false }, guard);
    }
    if (!result || typeof result !== "object" || typeof (result as { status?: unknown }).status !== "string" || !successfulSendStatuses.has((result as { status: string }).status)) {
      throw new AunThreadError("SEND_FAILED", "文本回复投递状态未确认");
    }
    if (topic) await this.recordThreadSend(topic, result, "text", text);
  }

  private async callAunWithRecovery(aid: string, params: Record<string, unknown>, guard?: () => Promise<void>): Promise<unknown> {
    const body = params.payload as Record<string, unknown> | undefined;
    if (body && ["text", "image", "video", "file"].includes(String(body.type))) {
      // 主动派活走独立请求端口；此入口的聊天内容均为回执或同步，不能反向触发任务。
      const reply = this.replyContext.getStore();
      const matchingReply = reply?.aid === aid && reply.peer === params.to ? reply : undefined;
      const requestId = typeof matchingReply?.requestId === "string" ? matchingReply.requestId : undefined;
      params = { ...params, payload: { ...body, role: "reply", ...(requestId ? { request_id: requestId, ...(body.type === "text" && body.chunk_id === undefined ? { chunk_id: randomUUID() } : {}) } : {}),
        ...(body.ref_message_id === undefined && matchingReply?.messageId ? { ref_message_id: matchingReply.messageId } : {}),
        ...(body.task_id === undefined && matchingReply?.taskId ? { task_id: matchingReply.taskId } : {}),
        ...(body.reply_state === undefined && matchingReply?.replyState ? { reply_state: matchingReply.replyState } : {}) } };
    }
    const sentBody = params.payload as Record<string, unknown> | undefined;
    const requestId = aunLogId(sentBody?.request_id) ?? aunLogId(sentBody?.call_id);
    const traceId = requestId ?? aunLogId(sentBody?.ref_message_id);
    const fields = { ...(traceId ? { traceId } : {}), ...(requestId ? { requestId } : {}), aid, peer: typeof params.to === "string" ? params.to : "",
      payloadType: aunLogId(sentBody?.type), role: aunLogId(sentBody?.role), replyState: aunLogId(sentBody?.reply_state), stage: "AUN message.send" };
    const connection = this.clients.get(aid);
    if (!connection) {
      this.context?.logger.error("AUN message.send 未调用，身份连接不存在", { ...fields, stage: "查找 AUN 身份连接" });
      throw new AgentOperationError("AUN_CONNECTION_MISSING", "查找 AUN 身份连接", new Error(`AID ${aid} 当前没有已连接的客户端`));
    }
    try { await guard?.(); }
    catch (error) {
      this.context?.logger.warn("AUN message.send 被发送前关联校验阻止", { ...fields, error: safeError(errorDetails(error)) });
      throw error;
    }
    const sendAttempt = async (attempt: number): Promise<unknown> => {
      const startedAt = Date.now();
      this.context?.logger.info("AUN message.send 开始", { ...fields, attempt, connectionState: connection.client.state ?? "unknown" });
      try {
        const receipt = await connection.client.call("message.send", params);
        const result = receipt && typeof receipt === "object" ? receipt as { status?: unknown; message_id?: unknown; messageId?: unknown } : undefined;
        this.context?.logger.info("AUN message.send 已返回 SDK 状态", { ...fields, attempt, sdkStatus: aunLogId(result?.status) ?? "missing",
          sdkMessageId: aunLogId(result?.message_id) ?? aunLogId(result?.messageId),
          connectionState: connection.client.state ?? "unknown", elapsedMs: Date.now() - startedAt });
        return receipt;
      } catch (error) {
        this.context?.logger.warn("AUN message.send 调用失败", { ...fields, attempt, errorCode: taskErrorCode(error), error: safeError(errorDetails(error)),
          connectionState: connection.client.state ?? "unknown", elapsedMs: Date.now() - startedAt });
        throw error;
      }
    };
    try { return await sendAttempt(1); }
    catch (error) {
      if (!isAunWriteNotStarted(error)) throw error;
      this.context?.logger.warn("AUN 发送前连接已断开，正在恢复 AUN 到 Peer 的连接并重试一次", { ...fields, stage: "恢复 AUN 连接", error: safeError(errorDetails(error)) });
      try {
        await this.reconnect(aid, connection);
      } catch (cause) {
        throw new AgentOperationError("AUN_RECONNECT_FAILED", "恢复 AUN 到 Peer 的连接（消息确认未写出）", cause);
      }
      await guard?.();
      try { return await sendAttempt(2); }
      catch (cause) { throw new AgentOperationError("AUN_SEND_FAILED", "AUN 重连后发送消息（仅重试一次）", cause); }
    }
  }

  private isE2eeError(error: unknown): boolean {
    const sdk = this.sdk!;
    return [sdk.E2EEError, sdk.E2EEDecryptFailedError, sdk.E2EEDegradedError].some((type) => !!type && error instanceof type)
      || (error instanceof Error && /^(E2EE|E2EE[A-Za-z]+Error)/.test(error.name));
  }

  private json(response: import("node:http").ServerResponse, status: number, value: Record<string, unknown>): void {
    response.statusCode = status;
    response.setHeader("content-type", "application/json; charset=utf-8");
    response.end(JSON.stringify(value));
  }
}

function isTransientAunConnectionFailure(error: unknown): boolean {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : typeof error === "string" ? error : "";
  if (/LoginSecurityError|PermissionError|invalid.credentials|pending_approval|forbidden/i.test(message)) return false;
  // SDK 将网关服务尚未就绪包装为不可重试 AuthError；只补偿临时服务或网络错误。
  return /Service plane unavailable.*\bnot_ready\b|\b(?:ConnectionError|TimeoutError)\b/i.test(message);
}

export default AunPlugin;

function safeError(error: unknown): string {
  return redact(error instanceof Error ? error.message : String(error));
}

function taskErrorCode(error: unknown): string {
  const seen = new Set<unknown>();
  for (let current = error; current && !seen.has(current) && seen.size < 5;) {
    seen.add(current);
    const value = current as { code?: unknown; cause?: unknown };
    if (typeof value.code === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(value.code)) return value.code;
    current = value.cause;
  }
  return "AUN_TASK_FAILED";
}

function isCodexEventsReset(error: unknown): boolean {
  const seen = new Set<unknown>();
  for (let current = error; current instanceof Error && !seen.has(current) && seen.size < 5; current = current.cause) {
    seen.add(current);
    // 兼容旧 Codex 插件仅在错误正文中提供代码的返回格式。
    if ((current as { code?: unknown }).code === "CODEX_EVENTS_RESET" || /^CODEX_EVENTS_RESET[：:]/.test(current.message)) return true;
  }
  return false;
}

function taskFailureText(stage: string, error: unknown, label = "任务执行失败"): string {
  return `${label}（阶段：${stage}，错误码：${taskErrorCode(error)}）：${safeError(errorDetails(error))}`;
}

function isLoopback(address: string | undefined): boolean {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

function splitUtf8(value: Iterable<string>, maxBytes: number): string[] {
  const chunks: string[] = [];
  let current = "", currentBytes = 0;
  for (const unit of value) {
    const bytes = Buffer.byteLength(unit);
    if (current && currentBytes + bytes > maxBytes) { chunks.push(current); current = ""; currentBytes = 0; }
    current += unit;
    currentBytes += bytes;
  }
  if (current || !chunks.length) chunks.push(current);
  return chunks;
}

function fsOutput(result: AunFsResult, management = false): AunFsResult {
  return JSON.parse(JSON.stringify(result, (key, value: unknown) => /previewBase64|private[_-]?key/i.test(key) || !management && /token|share_id/i.test(key) ? "[已隐藏]" : !management && typeof value === "string" && key !== "text" ? redact(value) : value)) as AunFsResult;
}

function isAunWriteNotStarted(error: unknown): boolean {
  for (let current = error; current && typeof current === "object"; current = (current as { cause?: unknown }).cause) {
    const value = current as { name?: unknown; message?: unknown };
    if (value.name === "ConnectionError" && typeof value.message === "string" && /^(?:client is not connected|transport not connected|send cancelled before write:|transport closed$)/i.test(value.message)) return true;
  }
  return false;
}

async function readResponse(response: Response, limit: number): Promise<string> {
  if (!response.body) {
    const raw = await response.text();
    if (Buffer.byteLength(raw) > limit) throw new AunCommandError("响应内容过大", 502);
    return raw;
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) { await reader.cancel(); throw new AunCommandError("响应内容过大", 502); }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks).toString("utf8");
}

function redact(message: string): string {
  return message.replace(/https?:\/\/[^\s"'<>]+/gi, (value) => value.includes("?") ? `${value.slice(0, value.indexOf("?"))}?[已隐藏]` : value)
    .replace(/(private[_ -]?key|seed|token|share_id|certificate)["']?\s*[:=]\s*["']?[^\s,;"'}]+/gi, "$1=[已隐藏]");
}
