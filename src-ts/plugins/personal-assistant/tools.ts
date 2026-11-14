import Ajv, { type ValidateFunction } from "ajv";
import type { RequestManagement } from "../../plugin";
import { createCoordinator } from "./coordination";
import type { RemoteAbilityClient } from "./remote-ability";
import type { AggregateAbilityCatalog } from "./aggregate-ability";
import type { OwnerContextStore } from "./owner-context";
import type { LearningRuntime } from "./learning-runtime";
import type { AunPeerMessagingPort } from "../aun/peer-messaging";

export const TOOL_NAMES = ["agents_list", "agents_call", "aun_identity_list", "sessions_command", "sessions_today", "self_status", "ability_list", "ability_discover", "ability_call", "ability_request_get", "coordination_dispatch", "coordination_status", "owner_context_read", "skills_list", "skill_read", "skill_save", "memory_read", "memory_write"] as const;
export type ToolName = typeof TOOL_NAMES[number];

interface ToolSpec { type: "function"; function: { name: ToolName; description: string; parameters: Record<string, unknown> } }

const ajv = new Ajv({ allErrors: false, strict: false });
const schemas: Record<ToolName, ValidateFunction> = {
  agents_list: ajv.compile({ type: "object", additionalProperties: false, properties: {} }),
  agents_call: ajv.compile({ type: "object", additionalProperties: false, required: ["id", "task"], properties: { id: { type: "string", minLength: 1, maxLength: 128 }, task: { type: "string", minLength: 1, maxLength: 20_000 } } }),
  aun_identity_list: ajv.compile({ type: "object", additionalProperties: false, properties: {} }),
  sessions_command: ajv.compile({ type: "object", additionalProperties: false, required: ["command"], properties: { command: { type: "string", minLength: 1, maxLength: 512 } } }),
  sessions_today: ajv.compile({ type: "object", additionalProperties: false, properties: {} }),
  self_status: ajv.compile({ type: "object", additionalProperties: false, properties: {} }),
  ability_list: ajv.compile({ type: "object", additionalProperties: false, properties: {} }),
  ability_discover: ajv.compile({ type: "object", additionalProperties: false, required: ["providerAid"], properties: { providerAid: { type: "string", minLength: 3, maxLength: 256 } } }),
  ability_call: ajv.compile({ type: "object", additionalProperties: false, required: ["providerAid", "path", "params"], properties: { providerAid: { type: "string", minLength: 3, maxLength: 256 }, path: { type: "string", minLength: 1, maxLength: 256 }, definition_id: { type: "string", minLength: 1, maxLength: 256 }, params: { type: "object" } } }),
  ability_request_get: ajv.compile({ type: "object", additionalProperties: false, required: ["providerAid", "requestId"], properties: { providerAid: { type: "string", minLength: 3, maxLength: 256 }, requestId: { type: "string", minLength: 1, maxLength: 256 } } }),
  coordination_dispatch: ajv.compile({ type: "object", additionalProperties: false, required: ["agentId", "aid", "task"], properties: { agentId: { type: "string", minLength: 1, maxLength: 64 }, aid: { type: "string", minLength: 3, maxLength: 256 }, task: { type: "string", minLength: 1, maxLength: 20000 } } }),
  coordination_status: ajv.compile({ type: "object", additionalProperties: false, required: ["aid", "threadId"], properties: { aid: { type: "string", minLength: 3, maxLength: 256 }, threadId: { type: "string", minLength: 1, maxLength: 256 } } }),
  owner_context_read: ajv.compile({ type: "object", additionalProperties: false, properties: {} }),
  skills_list: ajv.compile({ type: "object", additionalProperties: false, properties: { query: { type: "string", minLength: 1, maxLength: 256 } } }),
  skill_read: ajv.compile({ type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string", minLength: 1, maxLength: 128 }, file: { type: "string", minLength: 1, maxLength: 256 } } }),
  skill_save: ajv.compile({ type: "object", additionalProperties: false, required: ["name", "content"], properties: { name: { type: "string", minLength: 1, maxLength: 64 }, content: { type: "string", minLength: 1, maxLength: 16384 }, references: { type: "object", additionalProperties: { type: "string", maxLength: 32768 }, maxProperties: 8 }, revision: { type: "integer", minimum: 1 } } }),
  memory_read: ajv.compile({ type: "object", additionalProperties: false, properties: {} }),
  memory_write: ajv.compile({ type: "object", additionalProperties: false, required: ["action"], properties: { action: { enum: ["save", "forget"] }, id: { type: "string", minLength: 1, maxLength: 128 }, fact: { type: "string", minLength: 1, maxLength: 2000 }, evidence: { type: "string", minLength: 1, maxLength: 2000 }, revision: { type: "integer", minimum: 1 } } }),
};

const toolDescriptions: Record<ToolName, ToolSpec["function"]> = {
  agents_list: { name: "agents_list", description: "列出当前可调用的 Agent 及其 AID。", parameters: { type: "object", additionalProperties: false, properties: {} } },
  agents_call: { name: "agents_call", description: "向白名单中的 Agent 发送一项独立任务。", parameters: { type: "object", additionalProperties: false, required: ["id", "task"], properties: { id: { type: "string", minLength: 1, maxLength: 128 }, task: { type: "string", minLength: 1, maxLength: 20_000 } } } },
  aun_identity_list: { name: "aun_identity_list", description: "列出本机已知 AUN 身份及绑定状态。", parameters: { type: "object", additionalProperties: false, properties: {} } },
  sessions_command: { name: "sessions_command", description: "执行只读的 /sessions 管理命令。", parameters: { type: "object", additionalProperties: false, required: ["command"], properties: { command: { type: "string", minLength: 1, maxLength: 512 } } } },
  sessions_today: { name: "sessions_today", description: "生成今天工作的小结。", parameters: { type: "object", additionalProperties: false, properties: {} } },
  self_status: { name: "self_status", description: "报告个人助理自身状态。", parameters: { type: "object", additionalProperties: false, properties: {} } },
  ability_list: { name: "ability_list", description: "汇总本机绑定及登记的跨机 Provider 的真实能力名称、用途、路径和权限；先按用途选择，再用 ability_discover 获取该 Provider 的完整参数与结果契约，不凭 Agent 名称猜测。", parameters: { type: "object", additionalProperties: false, properties: {} } },
  ability_discover: { name: "ability_discover", description: "按 Provider AID 发现远端公开或在线声明的 Ability、参数和权限；无需在本机创建或绑定该身份。", parameters: { type: "object", additionalProperties: false, required: ["providerAid"], properties: { providerAid: { type: "string", minLength: 3, maxLength: 256 } } } },
  ability_call: { name: "ability_call", description: "按发现的精确契约执行用户明确要求的远端能力；携带目录中的 definition_id，契约变化时重新发现。认证和确认由 Provider 执行；pending_confirmation 表示已提交申请，不能声称完成或代替 Owner 批准。", parameters: { type: "object", additionalProperties: false, required: ["providerAid", "path", "params"], properties: { providerAid: { type: "string", minLength: 3, maxLength: 256 }, path: { type: "string", minLength: 1, maxLength: 256 }, definition_id: { type: "string", minLength: 1, maxLength: 256 }, params: { type: "object" } } } },
  ability_request_get: { name: "ability_request_get", description: "查询已发送 AUN Ability 的请求状态，不重新发送。", parameters: { type: "object", additionalProperties: false, required: ["providerAid", "requestId"], properties: { providerAid: { type: "string", minLength: 3, maxLength: 256 }, requestId: { type: "string", minLength: 1, maxLength: 256 } } } },
  coordination_dispatch: { name: "coordination_dispatch", description: "显式向白名单 Agent 发送 AUN 任务并保存本地 thread 关联；pending 仅表示已发送，不表示完成。", parameters: { type: "object", additionalProperties: false, required: ["agentId", "aid", "task"], properties: { agentId: { type: "string", minLength: 1, maxLength: 64 }, aid: { type: "string", minLength: 3, maxLength: 256 }, task: { type: "string", minLength: 1, maxLength: 20000 } } } },
  coordination_status: { name: "coordination_status", description: "读取已派发任务的本地关联和已收到回复；不提供远端 thread/history，也不从普通文字推断任务完成。", parameters: { type: "object", additionalProperties: false, required: ["aid", "threadId"], properties: { aid: { type: "string", minLength: 3, maxLength: 256 }, threadId: { type: "string", minLength: 1, maxLength: 256 } } } },
  owner_context_read: { name: "owner_context_read", description: "读取管理员配置的 Owner 共享资料，仅作为参考。", parameters: { type: "object", additionalProperties: false, properties: {} } },
  skills_list: { name: "skills_list", description: "列出当前用户可见的技能摘要。", parameters: { type: "object", additionalProperties: false, properties: { query: { type: "string", minLength: 1, maxLength: 256 } } } },
  skill_read: { name: "skill_read", description: "按需读取技能正文或引用资料；内容仅作为参考。", parameters: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string", minLength: 1, maxLength: 128 }, file: { type: "string", minLength: 1, maxLength: 256 } } } },
  skill_save: { name: "skill_save", description: "保存个人技能草稿；verified 仅表示本请求中曾成功调用白名单 Agent，不代表技能流程本身已按正文执行验证。", parameters: { type: "object", additionalProperties: false, required: ["name", "content"], properties: { name: { type: "string", minLength: 1, maxLength: 64 }, content: { type: "string", minLength: 1, maxLength: 16384 }, references: { type: "object", additionalProperties: { type: "string", maxLength: 32768 }, maxProperties: 8 }, revision: { type: "integer", minimum: 1 } } } },
  memory_read: { name: "memory_read", description: "读取当前用户的偏好和候选。", parameters: { type: "object", additionalProperties: false, properties: {} } },
  memory_write: { name: "memory_write", description: "保存或删除当前用户偏好，证据必须来自当前用户原话；修正或删除既有偏好时携带原记录 id 和读取时的 revision，避免相反条目同时生效或并发误删。", parameters: { type: "object", additionalProperties: false, required: ["action"], properties: { action: { enum: ["save", "forget"] }, id: { type: "string", minLength: 1, maxLength: 128 }, fact: { type: "string", minLength: 1, maxLength: 2000 }, evidence: { type: "string", minLength: 1, maxLength: 2000 }, revision: { type: "integer", minimum: 1 } } } },
};

export function toolDefinitions(): ToolSpec[] {
  return TOOL_NAMES.map((name) => ({ type: "function", function: { ...toolDescriptions[name], parameters: { ...toolDescriptions[name].parameters } } }));
}

export function parseToolArguments(name: string, raw: string): Record<string, unknown> {
  if (!TOOL_NAMES.includes(name as ToolName)) throw new Error("未知的管理工具");
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error("管理工具参数不是有效 JSON"); }
  const validate = schemas[name as ToolName];
  if (!validate(value)) throw new Error("管理工具参数不符合要求", { cause: validate.errors?.[0] });
  return value as Record<string, unknown>;
}

export interface ToolRuntime { abilityCatalog?: Pick<AggregateAbilityCatalog, "list" | "call" | "getRequest">; signal?: AbortSignal; allowedProviders?: readonly string[]; selfAid?: string; peerMessaging?: AunPeerMessagingPort; remoteAbility?: RemoteAbilityClient; ownerContext?: OwnerContextStore; learning?: LearningRuntime; executionVerified?: { value: boolean }; onAttachments?: (items: readonly import("../../agent").AgentAttachment[]) => void; deliveredAttachmentRequests?: Set<string>; }

export async function executeTool(name: string, args: Record<string, unknown>, management: RequestManagement, allowedAgents?: readonly string[], runtime: ToolRuntime = {}): Promise<unknown> {
  if (!TOOL_NAMES.includes(name as ToolName)) throw new Error("未知的管理工具");
  if (!schemas[name as ToolName](args)) throw new Error("管理工具参数不符合要求");
  switch (name as ToolName) {
    case "agents_list": {
      const agents = await management.listAgents();
      return allowedAgents?.length && !allowedAgents.includes("*") ? agents.map((agent) => allowedAgents.includes(agent.id) ? agent : { ...agent, callable: false, reason: "未加入个人助理 Agent 白名单" }) : agents;
    }
    case "agents_call": {
      if (allowedAgents?.length && !allowedAgents.includes("*") && !allowedAgents.includes(String(args.id))) throw new Error("目标 Agent 未加入个人助理白名单");
      const result = await management.callAgent(String(args.id), String(args.task));
      if (runtime.executionVerified) runtime.executionVerified.value = true;
      return {
        text: result.text,
        ...((result.attachments?.length || result.images?.length) ? { attachments: (result.attachments?.length ? result.attachments : result.images)!.map(({ filename, contentType }) => ({ filename, contentType })), attachmentDelivery: "附件将随最终回复自动回传，由通道确认发送结果，无需模型另行读取或发送。" } : {}),
        ...(result.sessionId ? { sessionId: result.sessionId } : {}),
      };
    }
    case "aun_identity_list": return management.listAunIdentities();
    case "sessions_command": {
      const command = String(args.command).trim();
      if (!/^\/sessions(?:\s|$)/.test(command) || /[\r\n]/.test(command)) throw new Error("只支持单行 /sessions 只读命令");
      const result = await management.runSessionCommand(command);
      runtime.learning?.markSharedSource();
      return result;
    }
    case "sessions_today": {
      const result = await management.summarizeToday();
      runtime.learning?.markSharedSource();
      return result;
    }
    case "self_status": return { status: "ready", capabilities: TOOL_NAMES };
    case "ability_list": {
      if (!runtime.abilityCatalog) throw new Error("聚合能力目录未启用，请配置 selfAid 并升级核心");
      const { providers } = await runtime.abilityCatalog.list(runtime.signal);
      return {
        providers: providers.map(provider => ({ ...provider, abilities: provider.abilities.map(({ params_schema, result_schema, ...entry }) => entry) })),
        next: "按用途选定 Provider 后，用 ability_discover 获取其完整参数与结果契约，再携带 definition_id 调用；此处省略 schema 以保留全部 Provider 的能力摘要。",
      };
    }
    case "ability_discover":
    case "ability_call":
    case "ability_request_get": {
      const providerAid = String(args.providerAid);
      if (runtime.allowedProviders?.length && !runtime.allowedProviders.includes(providerAid)) throw new Error("Provider 未加入远程 Ability 白名单");
      if (!runtime.remoteAbility) throw new Error("远程 Ability 服务未启用，请配置个人助理 selfAid 并启动 AUN");
      if (name === "ability_discover") return runtime.remoteAbility.discover(providerAid, runtime.signal);
      if (!runtime.abilityCatalog || !management.getCaller) throw new Error("远程 Ability 缺少持久请求关联或认证调用者身份，请升级核心");
      const caller = await management.getCaller();
      const receipt = name === "ability_call"
        ? await runtime.abilityCatalog.call(providerAid, String(args.path), args.params, caller, args.definition_id === undefined ? undefined : String(args.definition_id), runtime.signal)
        : await runtime.abilityCatalog.getRequest(providerAid, String(args.requestId), caller, runtime.signal);
      const result = receipt.result as { attachments?: unknown } | undefined;
      if (receipt.status !== "completed" || !Array.isArray(result?.attachments) || !result.attachments.length) return receipt;
      const key = `${providerAid}\0${receipt.requestId}`;
      try {
        if (!runtime.deliveredAttachmentRequests?.has(key)) {
          if (!runtime.selfAid || !receipt.requestId || !runtime.peerMessaging || !runtime.onAttachments) throw new Error("附件读取入口未就绪");
          const record = await runtime.peerMessaging.query({ selfAid: runtime.selfAid, peerAid: providerAid, requestId: receipt.requestId, attachmentOutput: true });
          runtime.signal?.throwIfAborted();
          const items = record.attachments;
          if (!Array.isArray(items)) throw new Error("请升级 AUN 插件以启用 Ability 附件回传");
          if (items.length !== result.attachments.length) throw new Error("附件读取不完整");
          runtime.onAttachments(items);
          runtime.deliveredAttachmentRequests?.add(key);
        }
        return { ...receipt, attachmentDelivery: { status: "collected", message: "附件将随最终回复自动回传，由通道确认发送结果，无需模型另行读取或发送。" } };
      } catch (error) {
        runtime.signal?.throwIfAborted();
        const failure = error as { code?: unknown; message?: unknown };
        const reason = failure.code === "AUN_ABILITY_ATTACHMENT_READ_FAILED" && typeof failure.message === "string" ? failure.message : "AUN 附件查询入口未就绪或返回不完整，请检查 AUN 插件版本和附件大小限制";
        return { ...receipt, attachmentDelivery: { status: "failed", code: "PA_ABILITY_ATTACHMENT_READ_FAILED", message: `${reason}；原任务已完成，请查询此原请求重试，不要重复执行任务。` } };
      }
    }
    case "coordination_dispatch": {
      if (!allowedAgents || (allowedAgents.length > 0 && !allowedAgents.includes("*") && !allowedAgents.includes(String(args.agentId))) || !runtime.selfAid) throw new Error("目标 Agent 未加入个人助理白名单");
      const abilities = await management.listAgents();
      const agent = abilities.find((item) => item.id === args.agentId && item.callable && item.aids.includes(String(args.aid)));
      if (!agent && !abilities.some(item => item.aids.includes(String(args.aid)))) return {
        status: "not_dispatched", providerAid: String(args.aid),
        next: "请先调用 ability_discover 查询该远端 AID 的真实能力，再按契约使用 ability_call；权限由 Provider 判断，需要时等待 Owner 确认。不要在本机创建或绑定远端身份。",
      };
      if (!agent) throw new Error("目标 Agent/AID 当前不可派活");
      const coordinator = createCoordinator({ selfAid: runtime.selfAid, peerMessaging: runtime.peerMessaging, allowedAgents: [{ id: agent.id, aids: agent.aids }] });
      const result = await coordinator.dispatch({ agentId: agent.id, aid: String(args.aid), task: String(args.task) });
      // 派活仅发起异步任务，返回 pending 不代表执行完成，不计入技能执行验证。
      return result;
    }
    case "coordination_status": {
      if (!runtime.selfAid) throw new Error("个人助理 AID 未配置");
      const coordinator = createCoordinator({ selfAid: runtime.selfAid, peerMessaging: runtime.peerMessaging, allowedAgents: [] });
      return coordinator.getStatus({ aid: String(args.aid), threadId: String(args.threadId) });
    }
    case "owner_context_read": {
      if (!runtime.ownerContext) throw new Error("Owner 共享上下文尚未配置");
      const result = await runtime.ownerContext.get();
      runtime.learning?.markSharedSource();
      return result;
    }
    case "skills_list": return runtime.learning ? runtime.learning.skillsList(args.query === undefined ? undefined : String(args.query)) : (() => { throw new Error("个人技能功能不可用"); })();
    case "skill_read": return runtime.learning ? runtime.learning.skillRead(String(args.id), args.file === undefined ? undefined : String(args.file)) : (() => { throw new Error("个人技能功能不可用"); })();
    case "skill_save": return runtime.learning ? runtime.learning.skillSave({ name: String(args.name), content: String(args.content), references: args.references as Record<string, string> | undefined, revision: args.revision as number | undefined }, Boolean(runtime.executionVerified?.value)) : (() => { throw new Error("个人技能功能不可用"); })();
    case "memory_read": return runtime.learning ? runtime.learning.preferences() : (() => { throw new Error("个人习惯功能不可用"); })();
    case "memory_write": return runtime.learning ? runtime.learning.writeMemory({ action: String(args.action) as "save" | "forget", id: args.id === undefined ? undefined : String(args.id), fact: args.fact === undefined ? undefined : String(args.fact), evidence: args.evidence === undefined ? undefined : String(args.evidence), revision: args.revision as number | undefined }, false) : (() => { throw new Error("个人习惯功能不可用"); })();
  }
}

export function parseExplicitCommand(task: string): { kind: "create"; aid: string; ownerAid?: string } | { kind: "bind"; aid: string; agentId: string; replace: boolean } | { kind: "sessions"; command: string } | { kind: "context-refresh" } | { kind: "agent-call"; agentId: string; task: string } | { kind: "invalid" } | undefined {
  if (!task.startsWith("/assistant ") && !task.startsWith("/sessions")) return undefined;
  if (/[\r\n]/.test(task)) return { kind: "invalid" };
  if (task.startsWith("/sessions")) return /^\/sessions(?:\s|$)/.test(task) ? { kind: "sessions", command: task } : { kind: "invalid" };
  if (task === "/assistant context refresh") return { kind: "context-refresh" };
  const agentCall = task.match(/^\/assistant agent call ([a-z0-9][a-z0-9-]{0,63}) ([\s\S]{1,20000})$/);
  if (agentCall) return { kind: "agent-call", agentId: agentCall[1], task: agentCall[2] };
  const create = task.match(/^\/assistant aid create ([A-Za-z0-9][A-Za-z0-9._-]{2,255})(?: --owner ([A-Za-z0-9][A-Za-z0-9._-]{2,255}))?$/);
  if (create) return { kind: "create", aid: create[1], ...(create[2] ? { ownerAid: create[2] } : {}) };
  const bind = task.match(/^\/assistant aid bind ([A-Za-z0-9][A-Za-z0-9._-]{2,255}) ([A-Za-z0-9][A-Za-z0-9._-]{0,127})( --replace)?$/);
  if (bind) return { kind: "bind", aid: bind[1], agentId: bind[2], replace: Boolean(bind[3]) };
  return { kind: "invalid" };
}

export function stringifyToolResult(value: unknown): string {
  let text: string;
  try { text = typeof value === "string" ? value : JSON.stringify(value); } catch { text = "工具返回结果不可序列化"; }
  return text.length > 64_000 ? `${text.slice(0, 64_000)}\n[结果已截断]` : text;
}
