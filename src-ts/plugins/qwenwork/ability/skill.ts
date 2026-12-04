import type { PluginAbility } from "../../../plugin";
import { matchQwenSkillRoute, type QwenSkillOpenResult, type QwenSkillRoute } from "../skill-routes";

export function createQwenSkillOpenAbility(open: (route: QwenSkillRoute, signal: AbortSignal) => Promise<QwenSkillOpenResult>): PluginAbility {
  return {
    definition: {
      path: "agent/skill/open", name: "按语义打开已保存技能", summary: "本地匹配股票或短剧技能并通过已保存 CDP 链路打开新对话，不向模型发送导航任务。",
      contract_revision: "1",
      params_schema: { type: "object", required: ["intent"], properties: { intent: { type: "string", minLength: 1, maxLength: 2000, pattern: "\\S" } }, additionalProperties: false },
      result_schema: { type: "object", required: ["status", "routeId", "skillId", "skillName", "path", "modelInvoked"], properties: {
        status: { enum: ["opened", "already-open"] }, routeId: { type: "string" }, skillId: { type: "string" }, skillName: { type: "string" }, path: { type: "array", items: { type: "string" } }, modelInvoked: { const: false },
      }, additionalProperties: false },
      effects: ["state.write"], auth_required: true, require_confirm: true, idempotency: "keyed", allowed_modes: ["explicit"], aggregation: "none", dedupe_retention_seconds: 3600,
    },
    handler: async (params, context) => {
      if (!params || typeof params !== "object" || Array.isArray(params) || Object.keys(params).length !== 1 || !Object.hasOwn(params, "intent")) throw new Error("技能导航参数只允许 intent 语义字段");
      const intent = (params as { intent?: unknown }).intent;
      if (typeof intent !== "string" || !intent.trim() || intent.length > 2000) throw new Error("intent 语义必须为 1 至 2000 字符的非空文本");
      context.signal.throwIfAborted();
      return open(matchQwenSkillRoute(intent), context.signal);
    },
  };
}
