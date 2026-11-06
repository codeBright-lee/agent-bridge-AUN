import { randomUUID } from "node:crypto";
import { abortable, type AgentRequest, type AgentResponse } from "../agent";
import type { PluginAbility } from "../plugin";

export function createTaskAbility(handle: (request: AgentRequest) => Promise<AgentResponse>): PluginAbility {
  return {
    definition: {
      path: "agent/task/run",
      name: "执行大模型任务",
      summary: "在独立新会话中执行自然语言任务并返回文字；可能使用目标 Agent 的工具、读写文件及访问网络，须逐次确认。图片和文件不通过此接口交付。",
      contract_revision: "1",
      params_schema: { type: "object", required: ["task"], properties: { task: { type: "string", minLength: 1, maxLength: 20_000, pattern: "\\S" } }, additionalProperties: false },
      result_schema: { type: "object", required: ["text"], properties: { text: { type: "string", minLength: 1, maxLength: 60_000 }, attachments_omitted: { type: "integer", minimum: 1 } }, additionalProperties: false },
      effects: ["state.read", "state.write", "data.egress", "data.local_write", "credential.access", "code.execute", "system.interact"],
      auth_required: true, require_confirm: true, idempotency: "keyed",
      allowed_modes: ["explicit"], aggregation: "none", dedupe_retention_seconds: 3600,
    },
    handler: async (params, { signal }) => {
      signal.throwIfAborted();
      const task = (params as { task?: unknown } | null)?.task;
      if (!params || typeof params !== "object" || Array.isArray(params) || Object.keys(params).length !== 1 || typeof task !== "string" || !task.trim() || task.length > 20_000) throw new Error("任务参数必须仅包含 1 至 20,000 字符的非空 task");
      const response = await abortable(handle({ task, sessionId: randomUUID(), newSession: true, signal, attachmentOutput: false }), signal);
      const omitted = response.attachments?.length || response.images?.length || 0;
      let text = response.text?.trim() ?? "";
      if (omitted) text += `${text ? "\n\n" : ""}附件尚未通过本次 Ability 交付（${omitted} 个）；请使用现有聊天附件入口获取。`;
      if (!text) throw new Error("任务未返回文字或附件，不能确认执行结果");
      if (text.length > 60_000) throw new Error("任务返回文字超过 60,000 字符，未截断或宣称交付完成");
      return { text, ...(omitted ? { attachments_omitted: omitted } : {}) };
    },
  };
}
