export interface AgentInteraction {
  interactionId: string;
  revision: string;
  sessionId: string;
  prompt: string;
  options: Array<{ optionId: string; label: string; kind?: "allow_once" | "reject_once"; input?: true }>;
}
export interface AgentInteractionResponse {
  requestId: string;
  interactionId: string;
  revision: string;
  sessionId: string;
  optionId: string;
  responseId: string;
  input?: string;
}
const id = { type: "string", minLength: 1, maxLength: 512 };
export const interactionSchema = { type: "object", required: ["interactionId", "revision", "sessionId", "prompt", "options"], properties: {
  interactionId: id, revision: id, sessionId: id, prompt: { type: "string", maxLength: 6000 },
  options: { type: "array", minItems: 1, maxItems: 32, items: { type: "object", required: ["optionId", "label"], properties: { optionId: id, label: { type: "string", minLength: 1, maxLength: 1000 }, kind: { enum: ["allow_once", "reject_once"] }, input: { const: true } }, additionalProperties: false } },
}, additionalProperties: false };
export const interactionResponseSchema = { type: "object", required: ["requestId", "interactionId", "revision", "sessionId", "optionId", "responseId"], properties: {
  requestId: id, interactionId: id, revision: id, sessionId: id, optionId: id, responseId: id, input: { type: "string", minLength: 1, maxLength: 6000 },
}, additionalProperties: false };
export function isInteraction(value: unknown): value is AgentInteraction {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return Object.keys(item).every(key => ["interactionId", "revision", "sessionId", "prompt", "options"].includes(key))
    && [item.interactionId, item.revision, item.sessionId].every(id => typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/.test(id))
    && typeof item.prompt === "string" && item.prompt.length <= 6000 && Array.isArray(item.options) && item.options.length > 0 && item.options.length <= 32
    && item.options.every(option => option && typeof option === "object" && !Array.isArray(option)
      && Object.keys(option).every(key => ["optionId", "label", "kind", "input"].includes(key)) && typeof option.optionId === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/.test(option.optionId)
      && typeof option.label === "string" && option.label.length > 0 && option.label.length <= 1000 && (option.kind === undefined || ["allow_once", "reject_once"].includes(option.kind)) && (option.input === undefined || option.input === true))
    && new Set(item.options.map(option => option.optionId)).size === item.options.length;
}
export function isInteractionResponse(value: unknown): value is AgentInteractionResponse {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && (Object.keys(value).length === 6 || Object.keys(value).length === 7 && Object.hasOwn(value, "input"))
    && Object.keys(value).every(key => ["requestId", "interactionId", "revision", "sessionId", "optionId", "responseId", "input"].includes(key))
    && ["requestId", "interactionId", "revision", "sessionId", "optionId", "responseId"].every(key => {
      const id = (value as Record<string, unknown>)[key];
      return typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/.test(id);
    })
    && ((value as Record<string, unknown>).input === undefined || typeof (value as Record<string, unknown>).input === "string"
      && ((value as Record<string, unknown>).input as string).length > 0 && ((value as Record<string, unknown>).input as string).length <= 6000 && !((value as Record<string, unknown>).input as string).includes("\0"));
}
export function matchesInteractionResponse(interaction: AgentInteraction, response: AgentInteractionResponse): boolean {
  if (!isInteraction(interaction) || !isInteractionResponse(response) || response.interactionId !== interaction.interactionId
    || response.revision !== interaction.revision || response.sessionId !== interaction.sessionId) return false;
  const option = interaction.options.find(item => item.optionId === response.optionId);
  return Boolean(option) && (option!.input ? typeof response.input === "string" && Boolean(response.input.trim()) : response.input === undefined);
}
