import Ajv, { type ValidateFunction } from "ajv";
import type { RequestManagement } from "../../plugin";

export const TOOL_NAMES = ["agents_list", "agents_call", "aun_identity_list", "sessions_command", "sessions_today", "self_status"] as const;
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
};

const toolDescriptions: Record<ToolName, ToolSpec["function"]> = {
  agents_list: { name: "agents_list", description: "列出当前可调用的 Agent 及其 AID。", parameters: { type: "object", additionalProperties: false, properties: {} } },
  agents_call: { name: "agents_call", description: "向白名单中的 Agent 发送一项独立任务。", parameters: { type: "object", additionalProperties: false, required: ["id", "task"], properties: { id: { type: "string", minLength: 1, maxLength: 128 }, task: { type: "string", minLength: 1, maxLength: 20_000 } } } },
  aun_identity_list: { name: "aun_identity_list", description: "列出本机已知 AUN 身份及绑定状态。", parameters: { type: "object", additionalProperties: false, properties: {} } },
  sessions_command: { name: "sessions_command", description: "执行只读的 /sessions 管理命令。", parameters: { type: "object", additionalProperties: false, required: ["command"], properties: { command: { type: "string", minLength: 1, maxLength: 512 } } } },
  sessions_today: { name: "sessions_today", description: "生成今天工作的小结。", parameters: { type: "object", additionalProperties: false, properties: {} } },
  self_status: { name: "self_status", description: "报告个人助理自身状态。", parameters: { type: "object", additionalProperties: false, properties: {} } },
};

export function toolDefinitions(): ToolSpec[] {
  return TOOL_NAMES.map((name) => ({ type: "function", function: { ...toolDescriptions[name], parameters: { ...toolDescriptions[name].parameters } } }));
}

export function parseToolArguments(name: string, raw: string): Record<string, unknown> {
  if (!TOOL_NAMES.includes(name as ToolName)) throw new Error("未知的管理工具");
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error("管理工具参数不是有效 JSON"); }
  const validate = schemas[name as ToolName];
  if (!validate(value)) throw new Error("管理工具参数不符合要求");
  return value as Record<string, unknown>;
}

export async function executeTool(name: string, args: Record<string, unknown>, management: RequestManagement, allowedAgents?: readonly string[]): Promise<unknown> {
  if (!TOOL_NAMES.includes(name as ToolName)) throw new Error("未知的管理工具");
  if (!schemas[name as ToolName](args)) throw new Error("管理工具参数不符合要求");
  switch (name as ToolName) {
    case "agents_list": {
      const agents = await management.listAgents();
      return allowedAgents ? agents.map((agent) => allowedAgents.includes(agent.id) ? agent : { ...agent, callable: false, reason: "未加入个人助理 Agent 白名单" }) : agents;
    }
    case "agents_call": {
      if (allowedAgents && !allowedAgents.includes(String(args.id))) throw new Error("目标 Agent 未加入个人助理白名单");
      const result = await management.callAgent(String(args.id), String(args.task));
      return {
        text: result.text,
        ...(result.sessionId ? { sessionId: result.sessionId } : {}),
      };
    }
    case "aun_identity_list": return management.listAunIdentities();
    case "sessions_command": {
      const command = String(args.command).trim();
      if (!/^\/sessions(?:\s|$)/.test(command) || /[\r\n]/.test(command)) throw new Error("只支持单行 /sessions 只读命令");
      return management.runSessionCommand(command);
    }
    case "sessions_today": return management.summarizeToday();
    case "self_status": return { status: "ready", capabilities: TOOL_NAMES };
  }
}

export function parseExplicitCommand(task: string): { kind: "create"; aid: string; ownerAid?: string } | { kind: "bind"; aid: string; agentId: string; replace: boolean } | { kind: "sessions"; command: string } | { kind: "invalid" } | undefined {
  if (!task.startsWith("/assistant ") && !task.startsWith("/sessions")) return undefined;
  if (/[\r\n]/.test(task)) return { kind: "invalid" };
  if (task.startsWith("/sessions")) return /^\/sessions(?:\s|$)/.test(task) ? { kind: "sessions", command: task } : { kind: "invalid" };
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
