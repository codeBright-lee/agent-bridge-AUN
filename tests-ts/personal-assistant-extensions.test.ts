import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { RequestManagement } from "../src-ts/plugin";
import { executeTool, toolDefinitions } from "../src-ts/plugins/personal-assistant/tools";

const management = {
  getCaller: async () => ({ channel: "aun" as const, peerId: "devproj.agentid.cn" }),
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
  const remote = await executeTool("coordination_dispatch", { ...args, aid: "other.agentid.cn" }, management, ["worker"], { selfAid: "assistant.agentid.cn" }) as { status: string };
  assert.equal(remote.status, "not_dispatched");
  const names = toolDefinitions().map((tool) => tool.function.name);
  assert.deepEqual(names.slice(names.indexOf("ability_discover"), names.indexOf("owner_context_read") + 1), ["ability_discover", "ability_call", "ability_request_get", "coordination_dispatch", "coordination_status", "owner_context_read"]);
});

test("thread 状态查询缺少宿主消息端口时拒绝，不回退 ec", async () => {
  await assert.rejects(executeTool("coordination_status", { aid: "worker.agentid.cn", threadId: "thread-1" }, management, [], { selfAid: "assistant.agentid.cn" }), /AUN 消息端口未配置/);
});

test("派活和只读查询不计入技能执行验证", async () => {
  // 成功执行依据仅限 agents_call 真实调用白名单 Agent；只读查询与派活（异步发起，返回 pending 不代表完成）均不计入。
  const executionVerified = { value: false };
  const remoteAbility = { discover: async () => [], call: async () => ({ status: "completed" }), getRequest: async () => ({ status: "pending" }) };
  await executeTool("ability_call", { providerAid: "provider.agentid.cn", path: "query", params: {} }, management, [], { allowedProviders: ["provider.agentid.cn"], remoteAbility: remoteAbility as never, abilityCatalog: remoteAbility as never, executionVerified });
  assert.equal(executionVerified.value, false);
  const names = toolDefinitions().map((tool) => tool.function.name);
  assert.ok(names.includes("coordination_dispatch" as never));
  // coordination_dispatch 依赖 EvolCore CLI 且为异步派活，验证策略不在该工具内标记执行成功。
  const source = await readFile("src-ts/plugins/personal-assistant/tools.ts", "utf8");
  const dispatchCase = source.slice(source.indexOf('case "coordination_dispatch"'), source.indexOf('case "coordination_status"'));
  assert.ok(!dispatchCase.includes("executionVerified.value = true"), "coordination_dispatch 不应设置执行验证标记");
});

test("Agent 名单留空允许列举和调用，填写名单后限制目标", async () => {
  const agents = await executeTool("agents_list", {}, management, []) as Array<{ callable: boolean }>;
  assert.equal(agents[0].callable, true);
  assert.deepEqual(await executeTool("agents_call", { id: "worker", task: "测试" }, management, []), { text: "" });
  await assert.rejects(executeTool("agents_call", { id: "worker", task: "测试" }, management, ["other"]), /白名单/);
});
