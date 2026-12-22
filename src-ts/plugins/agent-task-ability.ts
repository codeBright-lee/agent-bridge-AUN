import { interactionSchema, isInteraction } from "../agent-interaction";
import { randomUUID } from "node:crypto";
import { abortable, type AgentRequest, type AgentResponse } from "../agent";
import type { PluginAbility } from "../plugin";
import { asAttachments, MAX_ATTACHMENTS, MAX_ATTACHMENT_BYTES, MAX_TOTAL_ATTACHMENT_BYTES, validateAttachments } from "../attachments";

const imageSchema = { type: "array", maxItems: MAX_ATTACHMENTS, items: { type: "object", required: ["kind", "filename", "contentType", "data"], properties: {
  kind: { const: "image" }, filename: { type: "string", minLength: 1, maxLength: 256 }, contentType: { enum: ["image/png", "image/jpeg", "image/webp"] },
  data: { type: "string", minLength: 4, maxLength: 4 * Math.ceil(MAX_ATTACHMENT_BYTES / 3) },
}, additionalProperties: false } };

function inputImages(value: unknown): NonNullable<AgentRequest["attachments"]> {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_ATTACHMENTS) throw new Error("图片附件列表无效");
  let total = 0;
  const items = value.map(item => {
    if (!item || typeof item !== "object" || Array.isArray(item) || Object.keys(item).some(key => !["kind", "filename", "contentType", "data"].includes(key))
      || item.kind !== "image" || typeof item.filename !== "string" || !item.filename.length || item.filename.length > 256
      || !["image/png", "image/jpeg", "image/webp"].includes(item.contentType) || typeof item.data !== "string" || !item.data.length
      || item.data.length > 4 * Math.ceil(MAX_ATTACHMENT_BYTES / 3) || item.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(item.data)) throw new Error("图片附件参数无效，仅支持 PNG、JPEG、WebP");
    total += item.data.length / 4 * 3 - (item.data.endsWith("==") ? 2 : item.data.endsWith("=") ? 1 : 0);
    if (total > MAX_TOTAL_ATTACHMENT_BYTES) throw new Error("单条消息附件总大小不能超过 64 MiB");
    return { kind: "image" as const, filename: item.filename, contentType: item.contentType, data: new Uint8Array(Buffer.from(item.data, "base64")) };
  });
  validateAttachments(items);
  return items;
}

export function createTaskAbility(handle: (request: AgentRequest) => Promise<AgentResponse>, acceptsImages = false, acceptsInteractions = false): PluginAbility {
  return {
    definition: {
      path: "agent/task/run",
      name: "执行大模型任务",
      summary: "在独立新会话中执行自然语言任务，返回文字和目标 Agent 实际生成的图片、视频、文档等附件的 AUN FS 引用；可能使用工具、读写文件及访问网络，须逐次确认。附件上传失败则调用失败。",
      contract_revision: acceptsInteractions ? "4" : acceptsImages ? "3" : "2",
      params_schema: { type: "object", required: ["task"], properties: { task: { type: "string", minLength: 1, maxLength: 20_000, pattern: "\\S" }, ...(acceptsImages ? { attachments: imageSchema } : {}), ...(acceptsInteractions ? { interactionMode: { enum: ["task-bound"] } } : {}) }, additionalProperties: false },
      result_schema: { type: "object", required: ["text"], properties: { text: { type: "string", minLength: acceptsInteractions ? 0 : 1, maxLength: 60_000 }, ...(acceptsInteractions ? { interaction: interactionSchema } : {}), attachments: { type: "array", minItems: 1, maxItems: 8, items: { type: "object", required: ["owner_aid", "object_key", "filename", "content_type", "size_bytes", "sha256"], properties: { owner_aid: { type: "string", minLength: 1 }, object_key: { type: "string", minLength: 1 }, filename: { type: "string", minLength: 1 }, content_type: { type: "string", minLength: 1 }, size_bytes: { type: "integer", minimum: 1 }, sha256: { type: "string", pattern: "^[a-f0-9]{64}$" } }, additionalProperties: false } } }, additionalProperties: false },
      effects: ["state.read", "state.write", "data.egress", "data.local_write", "credential.access", "code.execute", "system.interact"],
      auth_required: true, require_confirm: true, idempotency: "keyed",
      allowed_modes: ["explicit"], aggregation: "none", dedupe_retention_seconds: 3600,
    },
    handler: async (params, { signal, uploadAttachments, onMessage, aunExecution, onResult }) => {
      signal.throwIfAborted();
      const task = (params as { task?: unknown } | null)?.task;
      if (!params || typeof params !== "object" || Array.isArray(params) || Object.keys(params).some(key => !["task", ...(acceptsImages ? ["attachments"] : []), ...(acceptsInteractions ? ["interactionMode"] : [])].includes(key)) || typeof task !== "string" || !task.trim() || task.length > 20_000) throw new Error("任务参数必须包含 1 至 20,000 字符的非空 task，且不能包含未声明字段");
      const interactionMode = (params as { interactionMode?: unknown }).interactionMode;
      if (interactionMode !== undefined && (!acceptsInteractions || interactionMode !== "task-bound")) throw new Error("任务交互模式无效");
      const images = acceptsImages ? inputImages((params as { attachments?: unknown }).attachments) : [];
      const response = await abortable(handle({ task, ...(interactionMode === "task-bound" ? { interactionMode } : {}), sessionId: randomUUID(), newSession: true, signal, attachmentOutput: true, ...(aunExecution ? { aunExecution } : {}), ...(images.length ? { attachments: images } : {}), ...(onMessage ? { onMessage } : {}) }), signal);
      onResult?.(response);
      const items = response.attachments?.length ? response.attachments : asAttachments(response.images);
      validateAttachments(items);
      let text = response.text?.trim() ? (onMessage ? response.text : response.text.trim()) : "";
      if (acceptsInteractions && response.interaction !== undefined && !isInteraction(response.interaction)) throw new Error("任务待确认交互结构无效");
      if (!text && !items.length && !(acceptsInteractions && response.interaction)) throw new Error("任务未返回文字或附件，也没有可用的待确认交互，不能确认执行结果");
      if (text.length > 60_000) throw new Error("任务返回文字超过 60,000 字符，未截断或宣称交付完成");
      if (!items.length) return { text, ...(acceptsInteractions && response.interaction ? { interaction: response.interaction } : {}) };
      if (!uploadAttachments) throw new Error("宿主未提供认证附件上传入口，附件未交付");
      const attachments = await abortable(uploadAttachments(items), signal);
      signal.throwIfAborted();
      if (!Array.isArray(attachments) || attachments.length !== items.length) throw new Error("AUN FS 附件上传结果不完整，不能确认交付");
      return { text: text || "附件已通过 AUN FS 交付。", attachments, ...(acceptsInteractions && response.interaction ? { interaction: response.interaction } : {}) };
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
