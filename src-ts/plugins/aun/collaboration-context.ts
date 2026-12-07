import { createHash } from "node:crypto";
import { AID_PATTERN } from "../../aid-pattern";

export interface CollaborationChain {
  version: 1;
  rootRequestId: string;
  parentRequestId: string;
  ancestors: string[];
  deadlineAt: number;
  maxDepth: number;
}
export interface CollaborationParent { requestId: string; chain: CollaborationChain; }
export interface NativeSessionEvidence { pluginId: string; nativeSessionId: string; toolCallId: string; }
export interface CollaborationBindingSnapshot {
  pluginId: string;
  instance: object;
  selfAid: string;
  managerAid: string;
  bindingVersion: string;
}
export interface CollaborationSessionSnapshot {
  scopeId: string;
  pluginId: string;
  nativeSessionId: string;
  selfAid: string;
  managerAid: string;
  bindingVersion: string;
  parent?: CollaborationParent;
  /** 无协作扩展的认证入站请求仍按请求隔离，不据此生成父链。 */
  requestId?: string;
}
declare const sessionHandle: unique symbol;
export type CollaborationSessionHandle = Readonly<{ [sessionHandle]: true }>;

export const COLLABORATION_MAX_DEPTH = 3;
export const COLLABORATION_MAX_DURATION_MS = 600_000;
const chainFields = new Set(["version", "rootRequestId", "parentRequestId", "ancestors", "deadlineAt", "maxDepth"]);
const validAid = (value: unknown): value is string => typeof value === "string" && value.length <= 255 && AID_PATTERN.test(value);
const validId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(value);
const validText = (value: unknown): value is string => typeof value === "string" && value.length <= 512 && value.trim().length > 0;

export class CollaborationContextError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = "CollaborationContextError"; }
}
function invalidChain(): never { throw new CollaborationContextError("COLLABORATION_CHAIN_INVALID", "协作调用链格式无效"); }
function expired(): CollaborationContextError { return new CollaborationContextError("COLLABORATION_EXPIRED", "协作调用链已超过总时限，请查询原请求结果"); }

export function parseCollaborationChain(value: unknown, callerAid: string, providerAid: string, now = Date.now(), options: { allowExpired?: boolean } = {}): CollaborationChain | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) invalidChain();
  const fields = Object.keys(value);
  if (fields.length !== chainFields.size || fields.some(field => !chainFields.has(field))) invalidChain();
  const chain = value as Record<string, unknown>;
  if (chain.version !== 1 || !validId(chain.rootRequestId) || !validId(chain.parentRequestId)
    || !Array.isArray(chain.ancestors) || !chain.ancestors.length || chain.ancestors.length > COLLABORATION_MAX_DEPTH
    || !chain.ancestors.every(validAid) || new Set(chain.ancestors).size !== chain.ancestors.length
    || !Number.isSafeInteger(chain.maxDepth) || Number(chain.maxDepth) < 1 || Number(chain.maxDepth) > COLLABORATION_MAX_DEPTH
    || chain.ancestors.length > Number(chain.maxDepth) || !Number.isSafeInteger(chain.deadlineAt)
    || Number(chain.deadlineAt) < 1 || !Number.isSafeInteger(now) || Number(chain.deadlineAt) - now > COLLABORATION_MAX_DURATION_MS
    || !validAid(callerAid) || !validAid(providerAid) || chain.ancestors.at(-1) !== callerAid) invalidChain();
  if (chain.ancestors.includes(providerAid)) throw new CollaborationContextError("COLLABORATION_CYCLE", "协作调用不能再次等待自身或祖先 AID");
  if (!options.allowExpired && Number(chain.deadlineAt) <= now) throw expired();
  return { version: 1, rootRequestId: chain.rootRequestId, parentRequestId: chain.parentRequestId,
    ancestors: [...chain.ancestors], deadlineAt: Number(chain.deadlineAt), maxDepth: Number(chain.maxDepth) };
}

export function deriveCollaborationChain(options: { selfAid: string; targetAid: string; requestId: string; parent?: CollaborationParent; now?: number }): CollaborationChain {
  const { selfAid, targetAid, requestId, parent } = options, now = options.now ?? Date.now();
  if (!validAid(selfAid) || !validAid(targetAid) || !validId(requestId) || !Number.isSafeInteger(now)) invalidChain();
  if (selfAid === targetAid) throw new CollaborationContextError("COLLABORATION_CYCLE", "协作调用不能请求自身 AID");
  if (!parent) return { version: 1, rootRequestId: requestId, parentRequestId: requestId, ancestors: [selfAid], deadlineAt: now + COLLABORATION_MAX_DURATION_MS, maxDepth: COLLABORATION_MAX_DEPTH };
  if (!validId(parent.requestId)) invalidChain();
  const previous = parseCollaborationChain(parent.chain, parent.chain?.ancestors?.at(-1) ?? "", selfAid, now);
  if (!previous) invalidChain();
  if (previous.ancestors.includes(targetAid)) throw new CollaborationContextError("COLLABORATION_CYCLE", "协作调用不能再次等待祖先 AID");
  if (previous.ancestors.length >= previous.maxDepth) throw new CollaborationContextError("COLLABORATION_DEPTH_EXCEEDED", "协作调用已达到整链深度上限");
  return { ...previous, parentRequestId: parent.requestId, ancestors: [...previous.ancestors, selfAid] };
}

export function collaborationDeadlineSignal(chain: CollaborationChain, signal?: AbortSignal, now = Date.now()): { signal: AbortSignal; dispose(): void } {
  const remaining = chain.deadlineAt - now;
  if (!Number.isSafeInteger(chain.deadlineAt) || !Number.isSafeInteger(now) || remaining > COLLABORATION_MAX_DURATION_MS) invalidChain();
  if (signal?.aborted) return { signal, dispose() {} };
  if (remaining <= 0) return { signal: AbortSignal.abort(expired()), dispose() {} };
  const controller = new AbortController();
  const dispose = () => { clearTimeout(timer); signal?.removeEventListener("abort", cancel); };
  const cancel = () => { dispose(); controller.abort(signal!.reason); };
  const timer = setTimeout(() => { dispose(); controller.abort(expired()); }, remaining);
  timer.unref();
  signal?.addEventListener("abort", cancel, { once: true });
  return { signal: controller.signal, dispose };
}

interface IssuedSession { binding: CollaborationBindingSnapshot; snapshot: CollaborationSessionSnapshot; generation: number; }

export class CollaborationContextStore {
  private readonly handles = new WeakMap<CollaborationSessionHandle, IssuedSession>();
  private readonly generations = new Map<string, number>();

  /** 仅由宿主持有；回调只能返回已连接且归属核验有效的当前绑定。 */
  constructor(private readonly readBindings: (pluginId: string) => readonly CollaborationBindingSnapshot[]) {}

  /** instance、原生证据、明确 AID 和父请求均由宿主核验，不能从模型工具参数直接传入。 */
  issue(instance: object, evidence: NativeSessionEvidence, options: { selfAid?: string; parent?: CollaborationParent; requestId?: string } = {}): CollaborationSessionHandle {
    if (!instance || typeof instance !== "object" || !evidence || !validText(evidence.pluginId) || !validText(evidence.nativeSessionId) || !validText(evidence.toolCallId)
      || options.selfAid !== undefined && !validAid(options.selfAid) || options.requestId !== undefined && !validId(options.requestId)) throw new CollaborationContextError("COLLABORATION_SESSION_UNVERIFIED", "协作需要经宿主核验的原生会话与工具调用证据");
    const candidates = this.readBindings(evidence.pluginId).filter(binding => binding.pluginId === evidence.pluginId && binding.instance === instance
      && (options.selfAid === undefined || binding.selfAid === options.selfAid));
    if (!candidates.length) throw new CollaborationContextError("COLLABORATION_BINDING_UNAVAILABLE", "原生会话尚未关联有效的 AUN 身份");
    if (candidates.length !== 1) throw new CollaborationContextError("COLLABORATION_IDENTITY_AMBIGUOUS", "原生会话存在多个 AUN 身份，请先由宿主核验明确关联");
    const binding = { ...candidates[0] };
    if (!validAid(binding.selfAid) || !validAid(binding.managerAid) || !validText(binding.bindingVersion)) throw new CollaborationContextError("COLLABORATION_BINDING_UNAVAILABLE", "原生会话的 AUN 绑定快照无效");
    let parent: CollaborationParent | undefined;
    if (options.parent) {
      if (!validId(options.parent.requestId)) invalidChain();
      // 恢复原生会话后仍可查询过期父请求，新的派发会重新检查期限。
      const chain = parseCollaborationChain(options.parent.chain, options.parent.chain?.ancestors?.at(-1) ?? "", binding.selfAid, Date.now(), { allowExpired: true });
      if (!chain) invalidChain();
      parent = { requestId: options.parent.requestId, chain };
    }
    const scopeId = createHash("sha256").update(JSON.stringify([binding.pluginId, evidence.nativeSessionId, binding.selfAid, binding.managerAid, binding.bindingVersion, parent?.requestId ?? options.requestId ?? null])).digest("hex");
    const snapshot: CollaborationSessionSnapshot = { scopeId, pluginId: binding.pluginId, nativeSessionId: evidence.nativeSessionId,
      selfAid: binding.selfAid, managerAid: binding.managerAid, bindingVersion: binding.bindingVersion, ...(parent ? { parent } : {}), ...(options.requestId ? { requestId: options.requestId } : {}) };
    const handle = Object.freeze({}) as CollaborationSessionHandle;
    this.handles.set(handle, { binding, snapshot, generation: this.generations.get(binding.pluginId) ?? 0 });
    return handle;
  }

  read(handle: CollaborationSessionHandle): Readonly<CollaborationSessionSnapshot> {
    const issued = this.handles.get(handle), binding = issued?.binding;
    if (!issued || !binding || issued.generation !== (this.generations.get(binding.pluginId) ?? 0)
      || !this.readBindings(binding.pluginId).some(current => current.pluginId === binding.pluginId && current.instance === binding.instance
        && current.selfAid === binding.selfAid && current.managerAid === binding.managerAid && current.bindingVersion === binding.bindingVersion)) {
      this.handles.delete(handle);
      throw new CollaborationContextError("COLLABORATION_CONTEXT_EXPIRED", "协作会话上下文已失效，请重新核验原生会话后查询原请求");
    }
    return structuredClone(issued.snapshot);
  }

  revoke(handle: CollaborationSessionHandle): void { this.handles.delete(handle); }
  revokePlugin(pluginId: string): void { this.generations.set(pluginId, (this.generations.get(pluginId) ?? 0) + 1); }
}
