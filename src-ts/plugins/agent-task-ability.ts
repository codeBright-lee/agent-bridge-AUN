import { randomUUID } from "node:crypto";
import { abortable, type AgentRequest, type AgentResponse } from "../agent";
import type { PluginAbility } from "../plugin";
import { asAttachments, validateAttachments } from "../attachments";

export function createTaskAbility(handle: (request: AgentRequest) => Promise<AgentResponse>): PluginAbility {
  return {
    definition: {
      path: "agent/task/run",
      name: "执行大模型任务",
      summary: "在独立新会话中执行自然语言任务，返回文字和目标 Agent 实际生成的图片、视频、文档等附件的 AUN FS 引用；可能使用工具、读写文件及访问网络，须逐次确认。附件上传失败则调用失败。",
      contract_revision: "2",
      params_schema: { type: "object", required: ["task"], properties: { task: { type: "string", minLength: 1, maxLength: 20_000, pattern: "\\S" } }, additionalProperties: false },
      result_schema: { type: "object", required: ["text"], properties: { text: { type: "string", minLength: 1, maxLength: 60_000 }, attachments: { type: "array", minItems: 1, maxItems: 8, items: { type: "object", required: ["owner_aid", "object_key", "filename", "content_type", "size_bytes", "sha256"], properties: { owner_aid: { type: "string", minLength: 1 }, object_key: { type: "string", minLength: 1 }, filename: { type: "string", minLength: 1 }, content_type: { type: "string", minLength: 1 }, size_bytes: { type: "integer", minimum: 1 }, sha256: { type: "string", pattern: "^[a-f0-9]{64}$" } }, additionalProperties: false } } }, additionalProperties: false },
      effects: ["state.read", "state.write", "data.egress", "data.local_write", "credential.access", "code.execute", "system.interact"],
      auth_required: true, require_confirm: true, idempotency: "keyed",
      allowed_modes: ["explicit"], aggregation: "none", dedupe_retention_seconds: 3600,
    },
    handler: async (params, { signal, uploadAttachments, onMessage }) => {
      signal.throwIfAborted();
      const task = (params as { task?: unknown } | null)?.task;
      if (!params || typeof params !== "object" || Array.isArray(params) || Object.keys(params).length !== 1 || typeof task !== "string" || !task.trim() || task.length > 20_000) throw new Error("任务参数必须仅包含 1 至 20,000 字符的非空 task");
      const response = await abortable(handle({ task, sessionId: randomUUID(), newSession: true, signal, attachmentOutput: true, ...(onMessage ? { onMessage } : {}) }), signal);
      const items = response.attachments?.length ? response.attachments : asAttachments(response.images);
      validateAttachments(items);
      let text = response.text?.trim() ? (onMessage ? response.text : response.text.trim()) : "";
      if (!text && !items.length) throw new Error("任务未返回文字或附件，不能确认执行结果");
      if (text.length > 60_000) throw new Error("任务返回文字超过 60,000 字符，未截断或宣称交付完成");
      if (!items.length) return { text };
      if (!uploadAttachments) throw new Error("宿主未提供认证附件上传入口，附件未交付");
      const attachments = await abortable(uploadAttachments(items), signal);
      signal.throwIfAborted();
      if (!Array.isArray(attachments) || attachments.length !== items.length) throw new Error("AUN FS 附件上传结果不完整，不能确认交付");
      return { text: text || "附件已通过 AUN FS 交付。", attachments };
    },
  };
}

/** 具体入口复用原任务执行、审批及会话隔离，只声明已有传输能交付的类型。 */
export function createTaskAliases(task: PluginAbility, outputs: readonly ("image" | "video" | "document")[] = []): PluginAbility[] {
  return [
    { path: "agent/chat/run", name: "桌面 AI 聊天", summary: "向目标桌面 Agent 提交自然语言聊天任务。" },
    ...outputs.map(kind => ({ path: `agent/${kind}/generate`, name: { image: "生成图片", video: "生成视频", document: "生成文档" }[kind], summary: { image: "请求目标桌面 Agent 生成图片，回传其实际生成的图片附件。", video: "请求目标桌面 Agent 生成视频，回传其实际生成的视频附件。", document: "请求目标桌面 Agent 生成文档，回传其本轮明确交付的文件。" }[kind] })),
  ].map(({ path, name, summary }) => ({ definition: { ...task.definition, path, name, summary: `${summary}复用 agent/task/run 的执行范围和限制；是否生成成功以实际结果为准，附件通过 AUN FS 引用交付，上传失败则调用失败。逐次 Owner 确认。` }, handler: task.handler }));
}
