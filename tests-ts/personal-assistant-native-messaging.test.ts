import assert from "node:assert/strict";
import { test } from "node:test";
import { RemoteAbilityClient } from "../src-ts/plugins/personal-assistant/remote-ability";
import type { AunPeerMessagingPort, AunPeerMessageRecord, AunPeerMessageRequest } from "../src-ts/plugins/aun/peer-messaging";

const entry = { path: "status/read", definition_id: "status-v1", detail_ref: "ability/status.json", params_schema: { type: "object", additionalProperties: false }, result_schema: { type: "object", required: ["online"], properties: { online: { type: "boolean" } }, additionalProperties: false }, effects: ["read"], auth_required: false, require_confirm: false };
function fixture(options: { devices?: string[]; pending?: boolean; queryOverride?: Partial<AunPeerMessageRecord> } = {}) {
  const sends: AunPeerMessageRequest[] = [];
  const records = new Map<string, AunPeerMessageRecord>();
  const peerMessaging: AunPeerMessagingPort = {
    async send(input) {
      sends.push(input);
      const payload = input.payload;
      const record: AunPeerMessageRecord = { requestId: String(payload.call_id), selfAid: input.selfAid, peerAid: input.peerAid, payload, targetDeviceId: input.targetDeviceId, createdAt: Date.now(), expiresAt: Date.now() + 5000, status: "completed" };
      if (payload.ability_path === "protocol/discover") {
        record.replies = (options.devices ?? ["device-one"]).map(senderDeviceId => ({ senderDeviceId, receivedAt: Date.now(), payload: { type: "ability", role: "result", call_id: payload.call_id, operation_id: payload.operation_id, ability_path: "protocol/discover", ok: true, execution_state: "succeeded", result: { protocol: { spec_version: "aid-ability/2" }, capabilities: [entry] } } }));
      } else {
        record.status = options.pending ? "pending" : "completed";
        record.response = { type: "ability", role: "result", call_id: payload.call_id, operation_id: payload.operation_id, ability_path: entry.path, definition_id: entry.definition_id, ok: true, execution_state: "succeeded", result: { online: true } };
      }
      records.set(record.requestId, record); return record;
    },
    async query(input) {
      const record = records.get(input.requestId);
      if (!record || record.peerAid !== input.peerAid) throw new Error("请求不属于该对端");
      return { ...record, status: "completed", ...options.queryOverride };
    },
  };
  const readAunFile = async (_aid: string, path: string) => JSON.stringify(path.endsWith("index.json") ? { schema: "aun.ability.index.v1", publisher: "provider.agentid.cn", capabilities: [entry] } : entry);
  const makeClient = () => new RemoteAbilityClient({ selfAid: "self.agentid.cn", ecPath: "/不存在/ec", readAunFile, ...{ peerMessaging } });
  return { client: makeClient(), makeClient, peerMessaging, records, sends };
}

test("原生 Ability 先聚合 Discover 再定向唯一 device，兼容 succeeded 结果", async () => {
  const f = fixture();
  const result = await f.client.call("provider.agentid.cn", entry.path, {});
  assert.equal(result.status, "completed");
  assert.deepEqual(result.result, { online: true });
  assert.equal(f.sends.length, 2);
  assert.equal(f.sends[0].payload.ability_path, "protocol/discover");
  assert.deepEqual(f.sends[0].payload.params, { spec_version: "aid-ability/2", window_seconds: 5 });
  assert.equal(f.sends[0].targetDeviceId, undefined);
  assert.equal(f.sends[1].targetDeviceId, "device-one");
  assert.ok(Number.isSafeInteger(f.sends[1].payload.sent_at));
});

test("多设备同契约不广播业务调用，无设备同样拒绝", async () => {
  for (const devices of [[], ["device-one", "device-two"]]) {
    const f = fixture({ devices });
    await assert.rejects(f.client.call("provider.agentid.cn", entry.path, {}), /设备|有效回复/);
    assert.equal(f.sends.length, 1);
  }
});

test("pending 只查询本地原请求，重建客户端仍按持久请求及现行契约校验", async () => {
  const f = fixture({ pending: true });
  const pending = await f.client.call("provider.agentid.cn", entry.path, {});
  assert.equal(pending.status, "pending");
  const completed = await f.makeClient().getRequest("provider.agentid.cn", pending.requestId!);
  assert.equal(completed.status, "completed");
  assert.equal(f.sends.length, 2);
  await assert.rejects(f.client.getRequest("other.agentid.cn", pending.requestId!), /对端/);
});

test("错误关联字段或schema不会被声明完成", async () => {
  for (const override of [{ definition_id: "status-v2" }, { operation_id: "op-other" }, { ability_path: "status/other" }, { call_id: "c-other" }, { result: { online: "yes" } }]) {
    const f = fixture({ pending: true });
    const pending = await f.client.call("provider.agentid.cn", entry.path, {});
    const record = f.records.get(pending.requestId!)!;
    record.response = { ...record.response, ...override };
    await assert.rejects(f.client.getRequest("provider.agentid.cn", pending.requestId!), /关联|schema/);
  }
});

test("每次最终发现后重新查询在线设备，不永久复用旧设备或无响应窗口", async () => {
  const options = { devices: ["device-one"] };
  const f = fixture(options);
  await f.client.call("provider.agentid.cn", entry.path, {});
  options.devices = ["device-two"];
  await f.client.call("provider.agentid.cn", entry.path, {});
  assert.equal(f.sends.length, 4);
  assert.equal(f.sends[3].targetDeviceId, "device-two");

  const g = fixture();
  const original = g.peerMessaging.send;
  let first = true;
  g.peerMessaging.send = async input => {
    const record = await original(input);
    if (first && input.payload.ability_path === "protocol/discover") { first = false; record.status = "unknown"; record.replies = []; }
    return record;
  };
  const missing = await g.client.call("provider.agentid.cn", entry.path, {});
  assert.equal(missing.status, "unknown");
  assert.equal(missing.phase, "discover");
  assert.equal((await g.client.call("provider.agentid.cn", entry.path, {})).status, "completed");
  assert.equal(g.sends.length, 3);
});
