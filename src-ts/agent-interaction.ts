export interface AgentInteraction {
  interactionId: string;
  revision: string;
  sessionId: string;
  prompt: string;
  options: Array<{ optionId: string; label: string; kind?: "allow_once" | "reject_once" }>;
}
export interface AgentInteractionResponse {
  requestId: string;
  interactionId: string;
  revision: string;
  sessionId: string;
  optionId: string;
  responseId: string;
}
const id = { type: "string", minLength: 1, maxLength: 512 };
export const interactionSchema = { type: "object", required: ["interactionId", "revision", "sessionId", "prompt", "options"], properties: {
  interactionId: id, revision: id, sessionId: id, prompt: { type: "string", maxLength: 6000 },
  options: { type: "array", minItems: 1, maxItems: 32, items: { type: "object", required: ["optionId", "label"], properties: { optionId: id, label: { type: "string", minLength: 1, maxLength: 1000 }, kind: { enum: ["allow_once", "reject_once"] } }, additionalProperties: false } },
}, additionalProperties: false };
export const interactionResponseSchema = { type: "object", required: ["requestId", "interactionId", "revision", "sessionId", "optionId", "responseId"], properties: {
  requestId: id, interactionId: id, revision: id, sessionId: id, optionId: id, responseId: id,
}, additionalProperties: false };
export function isInteraction(value: unknown): value is AgentInteraction {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return Object.keys(item).every(key => ["interactionId", "revision", "sessionId", "prompt", "options"].includes(key))
    && [item.interactionId, item.revision, item.sessionId].every(id => typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/.test(id))
    && typeof item.prompt === "string" && item.prompt.length <= 6000 && Array.isArray(item.options) && item.options.length > 0 && item.options.length <= 32
    && item.options.every(option => option && typeof option === "object" && !Array.isArray(option)
      && Object.keys(option).every(key => ["optionId", "label", "kind"].includes(key)) && typeof option.optionId === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/.test(option.optionId)
      && typeof option.label === "string" && option.label.length > 0 && option.label.length <= 1000 && (option.kind === undefined || ["allow_once", "reject_once"].includes(option.kind)))
    && new Set(item.options.map(option => option.optionId)).size === item.options.length;
}
export function isInteractionResponse(value: unknown): value is AgentInteractionResponse {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 6
    && ["requestId", "interactionId", "revision", "sessionId", "optionId", "responseId"].every(key => {
      const id = (value as Record<string, unknown>)[key];
      return typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/.test(id);
    });
}
