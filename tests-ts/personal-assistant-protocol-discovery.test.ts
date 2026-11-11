import assert from "node:assert/strict";
import { test } from "node:test";
import { RemoteAbilityClient } from "../src-ts/plugins/personal-assistant/remote-ability";
import { executeTool } from "../src-ts/plugins/personal-assistant/tools";
import { PersonalAssistantPlugin } from "../src-ts/plugins/personal-assistant";
import { PersonalAssistantModelClient } from "../src-ts/plugins/personal-assistant/model-client";
import type { AunPeerMessageRecord, AunPeerMessageRequest } from "../src-ts/plugins/aun/peer-messaging";

const providerAid = "remote.agentid.cn";
const contract = {
  path: "agent/status/readiness", definition_id: "ready-v1",
  params_schema: { type: "object", additionalProperties: false },
  result_schema: { type: "object", required: ["status"], properties: { status: { const: "ready" } }, additionalProperties: false },
  effects: ["state.read"], auth_required: true, require_confirm: true, allowed_modes: ["explicit"],
};

function fixture(options: { missingFiles?: boolean; denyDiscovery?: boolean; fsFailure?: string; capabilities?: unknown[]; devices?: string[] } = {}) {
  const sends: AunPeerMessageRequest[] = [];
  const records = new Map<string, AunPeerMessageRecord>();
  const peerMessaging = {
    async send(input: AunPeerMessageRequest): Promise<AunPeerMessageRecord> {
      sends.push(input);
      const payload = input.payload;
      const record: AunPeerMessageRecord = {
        selfAid: input.selfAid, peerAid: input.peerAid, requestId: String(payload.call_id),
        payload, createdAt: Date.now(), expiresAt: Date.now() + 300_000, status: "completed",
      };
      if (payload.ability_path === "protocol/discover") {
        record.replies = (options.devices ?? ["remote-device"]).map(senderDeviceId => ({
          senderDeviceId, receivedAt: Date.now(),
          payload: {
            type: "ability", role: "result", call_id: payload.call_id, operation_id: payload.operation_id,
            ability_path: "protocol/discover", ok: !options.denyDiscovery,
            execution_state: options.denyDiscovery ? "not_executed" : "completed",
            ...(options.denyDiscovery ? { error: { code: "permission_denied", message: "调用来源不在允许名单中" } }
              : { result: { spec_version: "aid-ability/2", capabilities: options.capabilities ?? [contract] } }),
          },
        }));
      } else {
        record.status = "pending";
        record.response = {
          type: "ability", role: "result", call_id: payload.call_id, operation_id: payload.operation_id,
          ability_path: payload.ability_path, definition_id: payload.definition_id,
          ok: true, execution_state: "pending_confirmation",
        };
      }
      records.set(record.requestId, record);
      return record;
    },
    async query(input: { requestId: string }): Promise<AunPeerMessageRecord> {
      const record = records.get(input.requestId);
      assert.ok(record);
      return record;
    },
  };
  const readAunFile = async (_aid: string, path: string) => {
    if (options.fsFailure) throw Object.assign(new Error("读取失败"), { code: options.fsFailure });
    if (options.missingFiles && path.endsWith("index.json")) throw Object.assign(new Error("文件不存在"), { code: "FS_NOT_FOUND" });
    return JSON.stringify(path.endsWith("index.json")
      ? { schema: "aun.ability.index.v1", publisher: providerAid, capabilities: [{ ...contract, detail_ref: "ability/readiness.json" }] }
      : contract);
  };
  const client = new RemoteAbilityClient({ selfAid: "pa.agentid.cn", readAunFile, peerMessaging });
  return { client, peerMessaging, records, sends };
}

test("Provider 名单留空时可发现远端能力，显式名单继续限制", async () => {
  const f = fixture();
  const management = {} as never;
  const runtime = { selfAid: "pa.agentid.cn", remoteAbility: f.client, allowedProviders: [] };
  const found = await executeTool("ability_discover", { providerAid }, management, [], runtime) as unknown[];
  assert.equal(found.length, 1);
  await assert.rejects(executeTool("ability_discover", { providerAid }, management, [], { ...runtime, allowedProviders: ["other.agentid.cn"] }), /白名单/);
});

test("无效 Provider 配置不能被当作空名单放行", async () => {
  for (const abilityProviders of ["remote.agentid.cn", ["bad aid"], null]) {
    const plugin = new PersonalAssistantPlugin();
    await plugin.activate({ config: { allowedPeers: [], allowedAgents: [], abilityProviders } } as never);
    assert.equal((await plugin.health()).status, "degraded");
    await plugin.deactivate("stop");
  }
});

test("远端认证与确认契约提交给 Provider，待确认不能冒充完成", async () => {
  const f = fixture();
  const result = await f.client.call(providerAid, contract.path, {});
  assert.equal(result.status, "pending");
  assert.equal(result.response?.execution_state, "pending_confirmation");
  assert.equal(result.result, undefined);
  assert.equal(f.sends.length, 2);
  assert.equal(f.sends[1].targetDeviceId, "remote-device");
  assert.equal(f.sends[1].payload.definition_id, contract.definition_id);
  assert.equal(f.sends[1].payload.ttl, 3600, "需要人工确认的请求保留一小时最晚启动窗口");
  const pending = await f.client.getRequest(providerAid, result.requestId!);
  assert.equal(pending.response?.execution_state, "pending_confirmation");
  assert.equal(f.sends.length, 2);
  const record = f.records.get(result.requestId!)!;
  record.status = "completed";
  record.response = { ...record.response!, execution_state: "succeeded", result: { status: "ready" } };
  assert.deepEqual((await f.client.getRequest(providerAid, result.requestId!)).result, { status: "ready" });
});

test("Provider 明确拒绝权限时返回其失败状态，不重新发送业务请求", async () => {
  const f = fixture();
  const submitted = await f.client.call(providerAid, contract.path, {});
  const record = f.records.get(submitted.requestId!)!;
  record.status = "failed";
  record.response = { ...record.response!, ok: false, execution_state: "not_executed", error: { code: "permission_denied", message: "需要 Owner 授权" } };
  const result = await f.client.getRequest(providerAid, submitted.requestId!);
  assert.equal(result.status, "failed");
  assert.deepEqual(result.error, { code: "permission_denied", message: "需要 Owner 授权" });
  assert.equal(f.sends.length, 2);
});

test("远端没有公开 FS 目录时通过 protocol/discover 取得真实完整契约", async () => {
  const f = fixture({ missingFiles: true });
  const found = await f.client.discover(providerAid);
  assert.equal(found.length, 1);
  assert.equal(found[0].definition_id, contract.definition_id);
  assert.deepEqual(found[0].effects, ["state.read"]);
  assert.equal(found[0].auth_required, true);
  assert.equal(found[0].require_confirm, true);
  assert.equal(found[0].detail_ref, undefined, "在线契约不伪造 FS 引用");
  assert.ok(f.sends.every(input => input.payload.ability_path === "protocol/discover"));
});

test("在线发现的权限拒绝不能报告成没有能力", async () => {
  const f = fixture({ missingFiles: true, denyDiscovery: true });
  await assert.rejects(f.client.discover(providerAid), /权限|许可|授权/);
});

test("EvolCore 在线摘要按 detail_ref 读取 L3 后才能调用", async () => {
  const { params_schema, result_schema, ...summary } = contract;
  const f = fixture({ missingFiles: true, capabilities: [{ ...summary, detail_ref: `${providerAid}:/ability/readiness.json` }] });
  const found = await f.client.discover(providerAid);
  assert.equal(found.length, 1);
  assert.deepEqual(found[0].params_schema, params_schema);
  assert.deepEqual(found[0].result_schema, result_schema);
  const submitted = await f.client.call(providerAid, contract.path, {});
  assert.equal(submitted.status, "pending");
  assert.equal(f.sends.at(-1)?.targetDeviceId, "remote-device");
});

test("在线摘要与已读契约的权限不一致时不发送业务调用", async () => {
  const f = fixture({ capabilities: [{ ...contract, require_confirm: false }] });
  await assert.rejects(f.client.call(providerAid, contract.path, {}), /精确匹配/);
  assert.ok(f.sends.every(input => input.payload.ability_path === "protocol/discover"));
});

test("公开目录网络错误不回退在线发现", async () => {
  const f = fixture({ fsFailure: "NETWORK_UNAVAILABLE" });
  await assert.rejects(f.client.discover(providerAid), /读取失败/);
  assert.equal(f.sends.length, 0);
});

test("无法确认 FS 后端时仍可在线发现并提交真实能力", async () => {
  const f = fixture({ fsFailure: "UNKNOWN_BACKEND" });
  const found = await f.client.discover(providerAid);
  assert.equal(found[0].definition_id, contract.definition_id);
  const submitted = await f.client.call(providerAid, contract.path, {});
  assert.equal(submitted.status, "pending");
  assert.equal(f.sends.at(-1)?.targetDeviceId, "remote-device");
});

test("FS 权限拒绝不回退在线发现", async () => {
  const f = fixture({ fsFailure: "PERMISSION_DENIED" });
  await assert.rejects(f.client.discover(providerAid), /能力资料读取未获授权/);
  assert.equal(f.sends.length, 0);
});

test("模型收到具体的能力资料权限错误，且不泄露底层错误内容", async () => {
  const f = fixture({ fsFailure: "EACCES" });
  let round = 0;
  const client = new PersonalAssistantModelClient({
    timeoutMs: 1000, allowedAgents: [],
    toolRuntime: { remoteAbility: f.client },
    fetch: async (_input, init) => {
      const payload = JSON.parse(String(init?.body));
      if (++round === 1) return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", tool_calls: [{ id: "discover", type: "function", function: { name: "ability_discover", arguments: JSON.stringify({ providerAid }) } }] } }] }));
      assert.match(payload.messages.at(-1).content, /能力资料读取未获授权.*能力发现未完成/);
      assert.doesNotMatch(payload.messages.at(-1).content, /读取失败/);
      return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "已说明具体原因" } }] }));
    },
  });
  assert.equal(await client.complete("发现远端能力", {} as never), "已说明具体原因");
  assert.equal(f.sends.length, 0);
});

test("在线目录为空与没有有效回包分别处理", async () => {
  assert.deepEqual(await fixture({ missingFiles: true, capabilities: [] }).client.discover(providerAid), []);
  await assert.rejects(fixture({ missingFiles: true, devices: [] }).client.discover(providerAid), /有效回复/);
});

test("在线契约可提交写入能力，仍只选唯一匹配设备", async () => {
  const f = fixture({ missingFiles: true, capabilities: [{ ...contract, effects: ["file.write"] }] });
  const result = await f.client.call(providerAid, contract.path, {});
  assert.equal(result.status, "pending");
  assert.equal(f.sends.length, 2);
  assert.equal(f.sends[1].targetDeviceId, "remote-device");
  const ambiguous = fixture({ missingFiles: true, devices: ["device-a", "device-b"] });
  await assert.rejects(ambiguous.client.call(providerAid, contract.path, {}), /多个匹配设备/);
  assert.ok(ambiguous.sends.every(input => input.payload.ability_path === "protocol/discover"));
});

test("Provider 的真实 ack 保留待处理状态，ack 不能作为完成结果", async () => {
  const f = fixture();
  const submitted = await f.client.call(providerAid, contract.path, {});
  const record = f.records.get(submitted.requestId!)!;
  record.response = { ...record.response!, role: "ack", execution_state: "pending" };
  delete record.response.ok;
  const pending = await f.client.getRequest(providerAid, submitted.requestId!);
  assert.equal(pending.status, "pending");
  assert.equal(pending.response?.role, "ack");
  assert.equal(pending.result, undefined);
  record.response.execution_state = "succeeded";
  record.status = "completed";
  await assert.rejects(f.client.getRequest(providerAid, submitted.requestId!), /关联|ack|确认回执/);
});

test("远端协调目标引导 Ability 发现，不建议在本机创建或绑定", async () => {
  const management = { listAgents: async () => [{ id: "dsh", callable: true, aids: ["local.agentid.cn"] }] } as never;
  const result = await executeTool("coordination_dispatch", { agentId: "dsh", aid: providerAid, task: "查看任务" }, management, [], { selfAid: "pa.agentid.cn" }) as Record<string, unknown>;
  assert.equal(result.status, "not_dispatched");
  assert.equal(result.providerAid, providerAid);
  assert.match(String(result.next), /ability_discover/);
  assert.equal(result.threadId, undefined);
});
