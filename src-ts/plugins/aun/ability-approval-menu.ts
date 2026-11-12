import type { AbilityOperationStore } from "./ability-operation-store";

export class AbilityApprovalMenuError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

interface ApprovalPort {
  store: AbilityOperationStore;
  authorized(): boolean;
  verifyOwner(): Promise<void>;
  decide(key: string, fingerprint: string, approved: boolean, grantDurationMs?: number | null): Promise<unknown>;
}

/** 仅由已验证 Owner 且持有设备菜单 token 的控制面调用。 */
export async function abilityApprovalMenu(req: Record<string, any>, aid: string, ownerAid: string, port: ApprovalPort): Promise<unknown> {
  const args = req.args ?? {};
  const fail = (code: string, message: string): never => { throw new AbilityApprovalMenuError(code, message); };
  if (args.self !== aid) fail("INVALID_ARGUMENT", "Ability 审批菜单需要当前 self AID");
  if (!port.authorized()) fail("NOT_ALLOWED", "菜单授权或 Provider 状态已变化");
  const belongs = (value: { providerAid: string; executionTarget: Record<string, unknown> }) =>
    value.providerAid === aid && value.executionTarget.ownerAid === ownerAid;
  const check = () => { if (!port.authorized()) fail("NOT_ALLOWED", "读取期间菜单授权或 Provider 状态已变化"); };
  if (req.type === "menu.query") {
    if (args.view === "pending") {
      const operations = (await port.store.pending()).filter(belongs);
      check();
      return { schemaVersion: 1, self: aid, view: "pending", operations };
    }
    if (args.view === "operation" && typeof args.key === "string" && args.key) {
      const operation = await port.store.get(args.key);
      check();
      if (!operation || !belongs(operation)) fail("NOT_FOUND", "当前 Provider 的审批记录不存在");
      return { schemaVersion: 1, self: aid, view: "operation", operation };
    }
    if (args.view === "grants") {
      const grants = (await port.store.listGrants(aid)).filter(belongs);
      check();
      return { schemaVersion: 1, self: aid, view: "grants", grants };
    }
    fail("INVALID_ARGUMENT", "审批查询需要 pending、operation 或 grants 视图");
  }
  if (req.type !== "menu.action") fail("NOT_SUPPORTED", "Ability 审批只支持 query 和 action");
  if (req.action === "decide") {
    if (typeof args.key !== "string" || !args.key || typeof args.confirmationFingerprint !== "string"
      || !args.confirmationFingerprint || typeof args.approved !== "boolean") fail("INVALID_ARGUMENT", "需要操作键、完整确认指纹和明确的批准或拒绝决定");
    if (args.grantDurationMs !== undefined && (args.approved !== true || args.grantDurationMs !== null && args.grantDurationMs !== 43_200_000)) {
      fail("INVALID_ARGUMENT", "持续授权只支持批准12小时或永久");
    }
    await port.verifyOwner();
    check();
    const decision = await port.decide(args.key, args.confirmationFingerprint, args.approved, args.grantDurationMs);
    return { schemaVersion: 1, self: aid, ...decision as Record<string, unknown> };
  }
  if (req.action === "revoke-grant") {
    if (typeof args.grantId !== "string" || !args.grantId) fail("INVALID_ARGUMENT", "撤销持续授权需要 grantId");
    const grant = (await port.store.listGrants(aid)).find(value => value.id === args.grantId && belongs(value));
    if (!grant) fail("NOT_FOUND", "当前 Provider 的持续授权不存在");
    await port.verifyOwner();
    check();
    const revoked = await port.store.revokeGrant(aid, args.grantId, port.authorized);
    return { schemaVersion: 1, self: aid, ok: true, grant: revoked };
  }
  fail("NOT_SUPPORTED", "不支持此 Ability 审批操作");
}
