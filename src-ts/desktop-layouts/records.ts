import { isValidAid } from "../aid-pattern";
import { parseLayoutIdentity, type LayoutDiagnostic, type LayoutRetry, type LayoutVerification } from "./profile";

function fields(value: unknown, keys: string[], label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label}必须是对象`);
  if (Object.keys(value).some(key => !keys.includes(key))) throw new Error(`${label}包含未知字段`);
  return value as Record<string, unknown>;
}
const time = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const code = (value: unknown): value is string => typeof value === "string" && /^[A-Z0-9_]{1,64}$/.test(value);

/** 诊断仅保存版本和控件摘要，拒绝未声明字段进入持久账本。 */
export function parseLayoutDiagnostic(value: unknown, pluginId?: string): LayoutDiagnostic {
  const input = fields(value, ["identity", "kind", "latestVerifiedVersion", "profileHashes", "missingControls", "errorCode"], "桌面布局诊断");
  const identity = parseLayoutIdentity(input.identity);
  if (pluginId !== undefined && identity.pluginId !== pluginId) throw new Error("桌面布局诊断只能报告自身插件");
  if (!["compatible-new-version", "adaptation-needed", "known-version-regression", "version-unknown"].includes(input.kind as string)) throw new Error("桌面布局诊断类型无效");
  if (input.latestVerifiedVersion !== undefined && (typeof input.latestVerifiedVersion !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/.test(input.latestVerifiedVersion))) throw new Error("桌面布局已验证版本无效");
  if (!Array.isArray(input.profileHashes) || input.profileHashes.length > 3 || input.profileHashes.some(hash => typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash))) throw new Error("桌面布局诊断哈希无效");
  if (!Array.isArray(input.missingControls) || input.missingControls.length > 32 || input.missingControls.some(name => typeof name !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(name))) throw new Error("桌面布局缺失控件无效");
  if (!code(input.errorCode)) throw new Error("桌面布局错误码无效");
  return structuredClone(value as LayoutDiagnostic);
}

export function parseLayoutVerification(value: unknown, now = Date.now()): LayoutVerification {
  const item = fields(value, ["candidateHash", "identity", "operations", "sourceCommit", "peerAid", "peerRequestId", "resultReceivedAt"], "布局验收证据");
  parseLayoutIdentity(item.identity);
  if (typeof item.candidateHash !== "string" || !/^[a-f0-9]{64}$/.test(item.candidateHash)
    || typeof item.sourceCommit !== "string" || !/^[a-f0-9]{40}$/.test(item.sourceCommit) || !isValidAid(item.peerAid)
    || typeof item.peerRequestId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(item.peerRequestId)
    || !time(item.resultReceivedAt) || item.resultReceivedAt === 0 || item.resultReceivedAt > now
    || !Array.isArray(item.operations) || !item.operations.length || new Set(item.operations).size !== item.operations.length
    || item.operations.some(op => !["chat", "new-session", "resume-session", "attachment", "interaction", "history"].includes(op))) throw new Error("布局验收证据格式无效");
  return structuredClone(value as LayoutVerification);
}

export function parseLayoutRetry(value: unknown): LayoutRetry {
  const item = fields(value, ["firstFailureAt", "deadlineAt", "nextAttemptAt", "attempts", "lastCode"], "布局重试记录");
  if (!time(item.firstFailureAt) || !time(item.deadlineAt) || item.deadlineAt !== item.firstFailureAt + 3_600_000
    || !time(item.nextAttemptAt) || item.nextAttemptAt < item.firstFailureAt || item.nextAttemptAt > item.deadlineAt
    || !Number.isSafeInteger(item.attempts) || (item.attempts as number) < 0 || !code(item.lastCode)) throw new Error("布局重试记录无效");
  return structuredClone(value as LayoutRetry);
}
