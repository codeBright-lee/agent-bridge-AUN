import { aidPattern, Api } from "./common";

export function validateFriendsInput(operation: string, input: unknown): Record<string, any> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("好友操作输入必须是 JSON 对象。");
  const value = input as Record<string, any>;
  const fields = operation === "friends-status" ? [] : operation === "friends-decide" ? ["aid", "requestId", "decision"] : undefined;
  if (!fields || Object.keys(value).some(key => !fields.includes(key))) throw new Error("好友操作包含不支持的参数。");
  if (operation === "friends-decide" && (typeof value.aid !== "string" || value.aid.length > 254 || !aidPattern.test(value.aid)
    || typeof value.requestId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(value.requestId) || !["approve", "reject"].includes(value.decision))) throw new Error("好友审批需要有效的 Agent AID、原申请 ID 和明确决定。");
  return value;
}

/** 桌面只提交原申请，由 AUN 复核真实 Owner 并写入单个 Agent 的名单。 */
export class DesktopFriends {
  constructor(readonly api: Api) {}
  async run(operation: string, raw: unknown): Promise<any> {
    const input = validateFriendsInput(operation, raw);
    if (operation === "friends-decide") await this.api.command(["friends", input.decision, input.requestId, "--self", input.aid]);
    const result = await this.api.command<any>(["friends", "list"]);
    if (!result.data || !Array.isArray(result.data.agents)) throw new Error("好友列表返回无效，未把查询失败视为空名单。");
    return result.data;
  }
}
