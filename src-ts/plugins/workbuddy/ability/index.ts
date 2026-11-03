import type { PluginAbility, PluginAbilityDefinition } from "../../../plugin";
import { createGeneratedAbilities } from "./generated";

const definition: PluginAbilityDefinition = {
  path: "agent/status/readiness",
  name: "Agent 就绪状态",
  summary: "读取 Agent 当前是否就绪。",
  contract_revision: "1",
  params_schema: { type: "object", properties: {}, additionalProperties: false },
  result_schema: { type: "object", required: ["status"], properties: { status: { type: "string", enum: ["ready", "degraded", "failed"] } }, additionalProperties: false },
  effects: ["state.read"], auth_required: true, require_confirm: true, idempotency: "keyed",
  allowed_modes: ["explicit"], aggregation: "none", dedupe_retention_seconds: 3600,
};

export function createReadinessAbility(health: () => Promise<{ status: string }>): PluginAbility {
  return { definition, handler: async (params: unknown) => {
    if (!params || typeof params !== "object" || Array.isArray(params) || Object.keys(params).length) throw new Error("readiness 参数必须为空对象");
    const status = (await health()).status;
    return { status: status === "ready" || status === "failed" ? status : "degraded" };
  } };
}

export function createWorkbuddyAbilities(health: () => Promise<{ status: string }>): PluginAbility[] {
  return [createReadinessAbility(health), ...createGeneratedAbilities()];
}

export { definition as readinessDefinition };
