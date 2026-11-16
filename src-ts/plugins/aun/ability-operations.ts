import { AID_PATTERN } from "../../aid-pattern";

const aidPattern = AID_PATTERN;

export interface AbilityCallEnvelope {
  callerAid: string;
  encrypted: true;
  payload: Record<string, unknown>;
}

export function isAbilityMessage(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const body = (value as Record<string, unknown>).payload;
  return !!body && typeof body === "object" && !Array.isArray(body) && (body as Record<string, unknown>).type === "ability";
}

export function parseAbilityEnvelope(value: unknown): AbilityCallEnvelope | undefined {
  if (!isAbilityMessage(value)) return undefined;
  const event = value as Record<string, unknown>;
  const envelope = event.envelope && typeof event.envelope === "object" ? event.envelope as Record<string, unknown> : undefined;
  // fastaun 解密事件的顶层 from 来自认证信封，不能读取业务 payload 自报身份。
  const callerAid = typeof event.from === "string" ? event.from : typeof envelope?.from === "string" ? envelope.from : "";
  if (envelope?.from !== undefined && envelope.from !== callerAid) return undefined;
  const payload = event.payload as Record<string, unknown>;
  if (!aidPattern.test(callerAid) || event.encrypted !== true || payload.role !== "call") return undefined;
  if (typeof payload.call_id !== "string" || !payload.call_id || typeof payload.operation_id !== "string" || !payload.operation_id || typeof payload.ability_path !== "string") return undefined;
  if (payload.ability_path !== "protocol/discover" && typeof payload.definition_id !== "string") return undefined;
  if (payload.params !== undefined && (!payload.params || typeof payload.params !== "object" || Array.isArray(payload.params))) return undefined;
  return { callerAid, encrypted: true, payload };
}

export function abilityFailureResult(payload: Record<string, unknown>, code: string, message: string): Record<string, unknown> {
  return {
    type: "ability", role: "result",
    call_id: payload.call_id,
    operation_id: payload.operation_id,
    ...(typeof payload.ability_path === "string" ? { ability_path: payload.ability_path } : {}),
    ...(typeof payload.definition_id === "string" ? { definition_id: payload.definition_id } : {}),
    ok: false, execution_state: "not_executed", error: { code, message },
  };
}
