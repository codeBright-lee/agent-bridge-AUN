import assert from "node:assert/strict";
import { test } from "node:test";
import type { RequestManagement } from "../src-ts/plugin";
import { executeTool, toolDefinitions } from "../src-ts/plugins/personal-assistant/tools";

const management = {
  listAgents: async () => [{ id: "worker", displayName: "工作 Agent", status: "ready", available: true, reason: "", capabilities: ["chat"], aids: ["worker.agentid.cn"], callable: true }],
  callAgent: async () => ({ text: "" }), listAunIdentities: async () => ({}), createAunIdentity: async () => ({}), bindAunIdentity: async () => ({}),
  runSessionCommand: async () => "", summarizeToday: async () => ({ supported: false, text: "", sources: [], complete: false }),
} satisfies RequestManagement;

test("扩展工具只向配置的 Provider 访问远程 Ability", async () => {
  let calls = 0;
  const remoteAbility = { discover: async () => { calls++; return []; }, call: async () => { calls++; return { status: "completed" }; }, getRequest: async () => { calls++; return { status: "pending" }; } };
  await assert.rejects(executeTool("ability_discover", { providerAid: "other.agentid.cn" }, management, [], { allowedProviders: ["provider.agentid.cn"], remoteAbility: remoteAbility as never }));
  assert.deepEqual(await executeTool("ability_discover", { providerAid: "provider.agentid.cn" }, management, [], { allowedProviders: ["provider.agentid.cn"], remoteAbility: remoteAbility as never }), []);
  assert.equal(calls, 1);
});

test("协调派活要求核心可用状态、Agent 白名单和绑定 AID 同时匹配", async () => {
  const args = { agentId: "worker", aid: "worker.agentid.cn", task: "执行工作" };
  await assert.rejects(executeTool("coordination_dispatch", args, management, ["other"], { selfAid: "assistant.agentid.cn" }), /白名单/);
  await assert.rejects(executeTool("coordination_dispatch", { ...args, aid: "other.agentid.cn" }, management, ["worker"], { selfAid: "assistant.agentid.cn" }), /不可派活/);
  assert.deepEqual(toolDefinitions().map((tool) => tool.function.name).slice(-6), ["ability_discover", "ability_call", "ability_request_get", "coordination_dispatch", "coordination_status", "owner_context_read"]);
});

test("thread 状态查询只允许当前插件进程已派发的 thread", async () => {
  await assert.rejects(executeTool("coordination_status", { aid: "worker.agentid.cn", threadId: "thread-1" }, management, [], { selfAid: "assistant.agentid.cn", threads: new Map() }), /不属于/);
});

test("Agent 名单留空允许列举和调用，填写名单后限制目标", async () => {
  const agents = await executeTool("agents_list", {}, management, []) as Array<{ callable: boolean }>;
  assert.equal(agents[0].callable, true);
  assert.deepEqual(await executeTool("agents_call", { id: "worker", task: "测试" }, management, []), { text: "" });
  await assert.rejects(executeTool("agents_call", { id: "worker", task: "测试" }, management, ["other"]), /白名单/);
});
