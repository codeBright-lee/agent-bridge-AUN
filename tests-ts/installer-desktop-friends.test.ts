import assert from "node:assert/strict";
import test from "node:test";
import { DesktopFriends, validateFriendsInput } from "../installer/node/desktop-friends";
import { validateDesktopInput } from "../installer/node/desktop";

test("桌面好友接口只接受单一目标和原申请，不能提交任意白名单或 Owner", () => {
  assert.deepEqual(validateDesktopInput("friends-status", {}), {});
  const input = { aid: "qwen.agentid.cn", requestId: "friend-request-123", decision: "approve" };
  assert.deepEqual(validateDesktopInput("friends-decide", input), input);
  for (const invalid of [{}, { ...input, aid: "*" }, { ...input, decision: "all" }, { ...input, requestId: "--self" }, { ...input, ownerAid: "other.agentid.cn" }, { ...input, allowedAids: ["other.agentid.cn"] }])
    assert.throws(() => validateFriendsInput("friends-decide", invalid));
  assert.throws(() => validateFriendsInput("friends-status", { aid: input.aid }));
});

test("桌面批准只交给 AUN 原请求处理，再回读实际各 Agent 名单", async () => {
  const calls: string[][] = [], agents = [{ aid: "qwen.agentid.cn", allowedAids: ["friend.agentid.cn"] }, { aid: "doubao.agentid.cn", allowedAids: [] }];
  const api: any = { command: async (args: string[]) => { calls.push(args); return { data: { agents } }; } };
  const service = new DesktopFriends(api);
  assert.deepEqual(await service.run("friends-decide", { aid: "qwen.agentid.cn", requestId: "friend-request-123", decision: "approve" }), { agents });
  assert.deepEqual(calls, [["friends", "approve", "friend-request-123", "--self", "qwen.agentid.cn"], ["friends", "list"]]);
});

test("拒绝与归属变更失败不伪装成空白名单或已成功", async () => {
  const calls: string[][] = [], service = new DesktopFriends({ command: async (args: string[]) => { calls.push(args); throw new Error("Owner 归属已变化"); } } as any);
  await assert.rejects(service.run("friends-decide", { aid: "qwen.agentid.cn", requestId: "friend-request-123", decision: "reject" }), /Owner 归属已变化/);
  assert.deepEqual(calls, [["friends", "reject", "friend-request-123", "--self", "qwen.agentid.cn"]]);
  const invalid = new DesktopFriends({ command: async () => ({ data: {} }) } as any);
  await assert.rejects(invalid.run("friends-status", {}), /列表/);
});
