import { aidPattern, Api, BridgeApiError } from "./common";

const contactOperations = ["friends-remove", "friends-block", "friends-unblock"];
const contactFields = ["aid", "peerAid", "ownerAid", "relationVersion", "association", "expectedAccessRevision"];
const opaqueString = (value: unknown, limit: number): value is string => typeof value === "string" && !!value.trim() && value.length <= limit && !value.includes("\0");

export function validateFriendsInput(operation: string, input: unknown): Record<string, any> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("好友操作输入必须是 JSON 对象。");
  const value = input as Record<string, any>;
  const isContactOperation = contactOperations.includes(operation);
  const fields = isContactOperation ? contactFields : operation === "friends-status" ? [] : operation === "friends-invite" ? ["aid", "peerAid", "introduction"] : operation === "friends-mobile-decide" ? ["aid", "requestId", "decision", "ownerAid", "peerAid", "revision"] : operation === "friends-decide" ? ["aid", "requestId", "decision"] : undefined;
  if (!fields || Object.keys(value).some(key => !fields.includes(key))) throw new Error("好友操作包含不支持的参数。");
  if (isContactOperation && (contactFields.some(key => !Object.hasOwn(value, key))
    || ![value.aid, value.peerAid, value.ownerAid].every(aid => typeof aid === "string" && aid.length <= 254 && aidPattern.test(aid))
    || value.aid === value.peerAid || !Number.isSafeInteger(value.relationVersion) || value.relationVersion <= 0
    || !opaqueString(value.association, 4096) || !opaqueString(value.expectedAccessRevision, 256))) throw new Error("联系人操作需要完整的双方 AID、原 Owner、正整数关系版本、原关联和访问策略版本。");
  if (operation === "friends-invite" && (![value.aid, value.peerAid].every(aid => typeof aid === "string" && aid.length <= 254 && aidPattern.test(aid))
    || value.aid === value.peerAid || value.introduction !== undefined && (typeof value.introduction !== "string" || !value.introduction.trim() || value.introduction.length > 1000 || value.introduction.includes("\0")))) throw new Error("好友邀请需要有效的自身和目标 AID，说明最多 1000 字。");
  if (["friends-decide", "friends-mobile-decide"].includes(operation) && (typeof value.aid !== "string" || value.aid.length > 254 || !aidPattern.test(value.aid)
    || typeof value.requestId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(value.requestId) || !["approve", "reject"].includes(value.decision))) throw new Error("好友审批需要有效的 Agent AID、原申请 ID 和明确决定。");
  if (operation === "friends-mobile-decide" && (![value.ownerAid, value.peerAid].every(aid => typeof aid === "string" && aidPattern.test(aid))
    || typeof value.revision !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(value.revision))) throw new Error("手机好友决定缺少原申请归属或版本。");
  return value;
}

/** 桌面邀请复用 AUN 持久投递；审批由 AUN 复核真实 Owner。 */
export class DesktopFriends {
  constructor(readonly api: Api) {}
  async run(operation: string, raw: unknown): Promise<any> {
    const input = validateFriendsInput(operation, raw);
    if (contactOperations.includes(operation)) {
      const action = operation.slice("friends-".length), state = action === "remove" ? "removed" : action === "block" ? "blocked" : "unblocked";
      const result = await this.api.command<any>(["friends", action, input.peerAid, "--self", input.aid, "--owner", input.ownerAid, "--relation-version", String(input.relationVersion), "--association", input.association, "--revision", input.expectedAccessRevision]);
      const data = result?.data;
      if (result?.ok === false || result?.error || !data || typeof data !== "object" || Array.isArray(data) || data.error
        || data.aid !== input.aid || data.peerAid !== input.peerAid || data.state !== state || !opaqueString(data.accessRevision, 256)
        || !Number.isSafeInteger(data.contactGeneration) || data.contactGeneration < 0 || !["revoked", "retained", "none", "not_applicable"].includes(data.managementState))
        throw new BridgeApiError("联系人操作尚未核验，请刷新原操作与实际关系，不要重复提交。", data);
      return data;
    }
    if (operation === "friends-invite") {
      const args = ["friends", "invite", input.peerAid, "--self", input.aid];
      if (input.introduction !== undefined) args.push("--note", input.introduction);
      const result = await this.api.command<any>(args);
      if (!result.data || typeof result.data.inviteId !== "string" || !result.data.inviteId || result.data.peer !== input.peerAid
        || !["queued", "pending", "accepted", "rejected", "temporary", "expired", "invalidated"].includes(result.data.state)) throw new Error("未取得有效的好友邀请回执，请刷新核对，不要重复发送。");
      return result.data;
    }
    if (operation === "friends-mobile-decide") {
      const listing = await this.api.command<any>(["friends", "list"]);
      const agent = listing.data?.agents?.find((agent: any) => agent.aid === input.aid);
      const request = agent?.requests?.find((request: any) => request.id === input.requestId);
      if (!agent || agent.error || !agent.canApprove || agent.ownerAid !== input.ownerAid || !request || request.peer !== input.peerAid) throw new Error("好友申请、审批权限或 Owner 已变化，未处理旧通知。");
      const desired = input.decision === "approve" ? "approved" : "rejected";
      if (request.state === desired) return { state: desired };
      if (request.state !== "processing" && (request.revision ?? "legacy") !== input.revision || !["pending", "processing"].includes(request.state)
        || request.state === "pending" && request.expiresAt <= Date.now()) throw new Error("好友申请版本已变化或不再有效，未处理旧通知。");
      const result = await this.api.command<any>(["friends", input.decision, input.requestId, "--self", input.aid, "--owner", input.ownerAid, "--revision", input.revision]);
      if (!["approved", "rejected", "processing"].includes(result.data?.state)) throw new Error("好友决定尚未核验，请刷新原申请。");
      return { state: result.data.state };
    }
    if (operation === "friends-decide") await this.api.command(["friends", input.decision, input.requestId, "--self", input.aid]);
    const result = await this.api.command<any>(["friends", "list", "--desktop"]);
    if (!result.data || !Array.isArray(result.data.agents)) throw new Error("好友列表返回无效，未把查询失败视为空名单。");
    return result.data;
  }
}
