import { aidPattern, Api } from "./common";

export function validateFriendsInput(operation: string, input: unknown): Record<string, any> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("好友操作输入必须是 JSON 对象。");
  const value = input as Record<string, any>;
  const fields = operation === "friends-status" ? [] : operation === "friends-mobile-decide" ? ["aid", "requestId", "decision", "ownerAid", "peerAid", "revision"] : operation === "friends-decide" ? ["aid", "requestId", "decision"] : undefined;
  if (!fields || Object.keys(value).some(key => !fields.includes(key))) throw new Error("好友操作包含不支持的参数。");
  if (["friends-decide", "friends-mobile-decide"].includes(operation) && (typeof value.aid !== "string" || value.aid.length > 254 || !aidPattern.test(value.aid)
    || typeof value.requestId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(value.requestId) || !["approve", "reject"].includes(value.decision))) throw new Error("好友审批需要有效的 Agent AID、原申请 ID 和明确决定。");
  if (operation === "friends-mobile-decide" && (![value.ownerAid, value.peerAid].every(aid => typeof aid === "string" && aidPattern.test(aid))
    || typeof value.revision !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(value.revision))) throw new Error("手机好友决定缺少原申请归属或版本。");
  return value;
}

/** 桌面只提交原申请，由 AUN 复核真实 Owner 并写入单个 Agent 的名单。 */
export class DesktopFriends {
  constructor(readonly api: Api) {}
  async run(operation: string, raw: unknown): Promise<any> {
    const input = validateFriendsInput(operation, raw);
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
    const result = await this.api.command<any>(["friends", "list"]);
    if (!result.data || !Array.isArray(result.data.agents)) throw new Error("好友列表返回无效，未把查询失败视为空名单。");
    return result.data;
  }
}
