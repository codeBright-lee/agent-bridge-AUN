import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { deriveCollaborationChain, type CollaborationParent } from "../src-ts/plugins/aun/collaboration-context";
import { AunRemoteAbilityService, parseRemoteAbilityCommand } from "../src-ts/plugins/aun/remote-ability-cli";
import { AunPeerMessagingStore, type AunPeerMessageRecord, type AunPeerMessageRequest, type AunPeerMessagingPort } from "../src-ts/plugins/aun/peer-messaging";

type ObjectValue = Record<string, any>;
const provider = "provider.agentid.cn";
const selfAid = "self.agentid.cn";
const abilityPath = "status/read";
const definitionId = "status-v1";
const canonical = (value: any): string => Array.isArray(value) ? `[${value.map(canonical).join(",")}]`
  : value && typeof value === "object" ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}` : JSON.stringify(value);

function definition(overrides: ObjectValue = {}): ObjectValue {
  return { path: abilityPath, definition_id: definitionId, name: "状态读取", summary: "读取工作状态", effects: ["state.read"],
    auth_required: true, require_confirm: true, idempotency: "keyed", allowed_modes: ["explicit"], aggregation: "none", dedupe_retention_seconds: 3600,
    params_schema: { type: "object", properties: { action: { const: "read", type: "string" } }, required: ["action"], additionalProperties: false },
    result_schema: { type: "object", properties: { online: { type: "boolean" } }, required: ["online"], additionalProperties: false }, ...overrides };
}
function capability(overrides: ObjectValue = {}): ObjectValue {
  return { ...definition(), detail_ref: `${provider}:/ability/status.json`, release_id: "a".repeat(64), ...overrides };
}
function index(rows = [capability()]): ObjectValue { return { schema: "aun.ability.index.v2", publisher: provider, capabilities: rows }; }
function result(input: AunPeerMessageRequest, overrides: ObjectValue = {}): ObjectValue {
  return { type: "ability", role: "result", call_id: input.payload.call_id, operation_id: input.payload.operation_id,
    ability_path: input.payload.ability_path, definition_id: input.payload.definition_id,
    ok: true, execution_state: "completed", result: { online: true }, ...overrides };
}
async function fixture(options: { collaboration?: { parent?: CollaborationParent }; rows?: ObjectValue[]; files?: Record<string, unknown>; onSend?: (input: AunPeerMessageRequest, record: AunPeerMessageRecord) => void; onQuery?: (record: AunPeerMessageRecord) => void } = {}) {
  assert.ok(process.env.TMPDIR, "专项测试须设置当前会话 TMPDIR");
  const dataDir = await mkdtemp(join(process.env.TMPDIR, "aun-remote-ability-"));
  let now = 1_800_000_000_000;
  const reads: string[] = [], sends: AunPeerMessageRequest[] = [], queries: string[] = [];
  const records = new Map<string, AunPeerMessageRecord>();
  const files: Record<string, unknown> = { "/.well-known/ability/index.json": index(options.rows), "/ability/status.json": definition(), ...options.files };
  const port: AunPeerMessagingPort = {
    async send(input) {
      sends.push(input);
      const record: AunPeerMessageRecord = { selfAid: input.selfAid, peerAid: input.peerAid, requestId: input.requestId!, payload: input.payload,
        targetDeviceId: input.targetDeviceId, createdAt: now, expiresAt: now + (input.ttlSeconds ?? 60) * 1000, status: "completed" };
      if (input.payload.ability_path === "protocol/discover") {
        record.replies = [{ senderDeviceId: "desktop-one", receivedAt: now, payload: result(input, {
          result: { protocol: { spec_version: "aid-ability/2" }, capabilities: options.rows ?? [capability()] },
        }) }];
      } else {
        record.response = result(input);
        record.replies = [{ senderDeviceId: input.targetDeviceId, receivedAt: now, payload: record.response }];
      }
      options.onSend?.(input, record);
      records.set(record.requestId, record);
      return structuredClone(record);
    },
    async query(input) {
      queries.push(input.requestId);
      const record = records.get(input.requestId);
      if (!record || record.selfAid !== input.selfAid || record.peerAid !== input.peerAid) throw new Error("请求不存在");
      options.onQuery?.(record);
      return structuredClone(record);
    },
  };
  const create = (aid = selfAid, collaboration = options.collaboration) => new AunRemoteAbilityService({ selfAid: aid, dataDir, peerMessaging: port, now: () => now, ...(collaboration ? { collaboration } : {}),
    readAunFile: async (aid, path, readOptions) => {
      assert.equal(aid, provider);
      assert.equal(readOptions?.sourceAid, aid === provider ? selfAid : "");
      assert.equal(readOptions?.maxBytes, 128 * 1024);
      reads.push(path);
      const value = files[path];
      if (value instanceof Error) throw value;
      if (value === undefined) throw Object.assign(new Error("文件不存在"), { code: "NOT_FOUND" });
      return typeof value === "string" ? value : JSON.stringify(value);
    } });
  return { service: create(), create, files, reads, sends, queries, records, advance: (ms: number) => { now += ms; }, cleanup: () => rm(dataDir, { recursive: true, force: true }) };
}
const command = (...args: string[]) => parseRemoteAbilityCommand(["remote", ...args]);

test("Ability CLI 严格区分命令选项与路径，不接受重复设备或非法时限", () => {
  assert.equal(command("list", provider, abilityPath, "--limit", "10").abilityPath, abilityPath);
  assert.throws(() => command("list", provider, abilityPath, "--path", abilityPath), /路径|重复/);
  assert.throws(() => command("call", provider, abilityPath, "--device-id", "one", "--device-id", "two"), /重复/);
  assert.throws(() => command("discover", provider, "--window", "31s"), /时限/);
  assert.throws(() => command("result", "call-one", "--wait", "61s"), /时限/);
  assert.throws(() => command("call", provider, "protocol/discover"), /discover/);
  assert.equal(command("list", "provider.cn", "--self", "caller.cn", "--json").providerAid, "provider.cn");
  assert.throws(() => command("list", "Provider.cn"), /Provider AID/);
});

test("list 只读取 L1，按关键词过滤后分页并将目录版本与 wire 分开", async () => {
  const f = await fixture({ rows: [capability(), capability({ path: "status/detail", name: "详细状态" }), capability({ path: "image/create", name: "图像", summary: "创建图像" })] });
  try {
    const reply = await f.service.execute(command("list", provider, "--search", "状态", "--page", "2", "--limit", "1"));
    assert.equal(reply.ok, true);
    assert.equal(reply.data.total, 2);
    assert.equal((reply.data.capabilities as ObjectValue[])[0].path, "status/detail");
    assert.deepEqual(f.reads, ["/.well-known/ability/index.json"]);
    assert.equal(f.sends.length, 0);
    assert.equal("params_schema" in (reply.data.capabilities as ObjectValue[])[0], false);
    assert.equal(reply.data.directory_schema, "aun.ability.index.v2");
  } finally { await f.cleanup(); }
});

test("well-known 仅文件缺失时回退，不把权限失败当作旧版目录", async () => {
  const f = await fixture({ files: { "/.well-known/ability/index.json": Object.assign(new Error("拒绝访问"), { code: "PERMISSION_DENIED" }), "/ability/index.json": index() } });
  try {
    assert.equal((await f.service.execute(command("list", provider))).ok, false);
    assert.deepEqual(f.reads, ["/.well-known/ability/index.json"]);
    f.files["/.well-known/ability/index.json"] = Object.assign(new Error("不存在"), { code: "NOT_FOUND" });
    assert.equal((await f.service.execute(command("list", provider))).ok, true);
    assert.equal(f.reads.at(-1), "/ability/index.json");
  } finally { await f.cleanup(); }
});

test("info 只读取所选 L3，并优先返回已校验 release 的内嵌 usage", async () => {
  const d = definition();
  const usage = { schema: "aun.ability.usage.v1", path: abilityPath, definition_id: definitionId, examples: [{ params: { action: "read" } }], result_processing: ["说明在线状态"] };
  const releaseId = createHash("sha256").update(canonical({ plugin_version: "1.2.3", definition: d, usage })).digest("hex");
  const f = await fixture({ rows: [capability({ release_id: releaseId, plugin_version: "1.2.3", usage_ref: `${provider}:/ability/unused.json` }), capability({ path: "image/create", detail_ref: `${provider}:/ability/image.json` })],
    files: { "/ability/status.json": { schema: "aun.ability.release.v1", plugin_version: "1.2.3", release_id: releaseId, definition: d, usage } } });
  try {
    const reply = await f.service.execute(command("info", provider, abilityPath, "--usage"));
    assert.equal(reply.ok, true);
    assert.equal((reply.data.usage as ObjectValue).untrusted, true);
    assert.deepEqual((reply.data.usage as ObjectValue).content, usage);
    assert.deepEqual(f.reads, ["/.well-known/ability/index.json", "/ability/status.json"]);
  } finally { await f.cleanup(); }
});

test("无设备证据的 call 不隐式 discover，也不发送业务", async () => {
  const f = await fixture();
  try {
    const reply = await f.service.execute(command("call", provider, abilityPath, "--params", '{"action":"read"}'));
    assert.equal(reply.ok, false);
    assert.equal(reply.data.code, "DEVICE_EVIDENCE_REQUIRED");
    assert.equal(reply.data.sent, false);
    assert.equal(f.sends.length, 0);
  } finally { await f.cleanup(); }
});

test("多设备必须显式选择，不取目录第一条设备", async () => {
  const f = await fixture({ rows: [capability({ devices: ["one", "two"] })] });
  try {
    const reply = await f.service.execute(command("call", provider, abilityPath, "--params", '{"action":"read"}'));
    assert.equal(reply.data.code, "DEVICE_SELECTION_REQUIRED");
    assert.equal(f.sends.length, 0);
  } finally { await f.cleanup(); }
});

test("参数按实际 L3 校验，失败时 sent=false", async () => {
  const f = await fixture({ rows: [capability({ devices: ["one"] })] });
  try {
    const reply = await f.service.execute(command("call", provider, abilityPath, "--params", '{"action":"write"}'));
    assert.equal(reply.data.code, "PARAMS_INVALID");
    assert.equal(reply.data.sent, false);
    assert.equal(f.sends.length, 0);
  } finally { await f.cleanup(); }
});

test("显式 discover 不指定设备和 definition，devices 复用认证来源证据且不再发送", async () => {
  const f = await fixture({ rows: [capability({ devices: ["declared-only-device"] })] });
  try {
    const found = await f.service.execute(command("discover", provider, abilityPath, "--window", "1s"));
    assert.equal(found.ok, true);
    assert.equal(f.sends[0].targetDeviceId, undefined);
    assert.equal(f.sends[0].payload.definition_id, undefined);
    const devices = await f.service.execute(command("devices", provider, abilityPath, "--discovery", String(found.data.discovery_id)));
    assert.equal(devices.ok, true);
    assert.deepEqual((devices.data.devices as ObjectValue[]).map(row => row.device_id), ["desktop-one"]);
    assert.equal(f.sends.length, 1);
    f.advance(61_000);
    assert.equal((await f.service.execute(command("devices", provider, abilityPath, "--discovery", String(found.data.discovery_id)))).data.code, "DISCOVERY_EXPIRED");
  } finally { await f.cleanup(); }
});

test("call 复用发现的唯一设备并经专用端口定向，成功结果须通过 schema", async () => {
  const f = await fixture();
  try {
    const found = await f.service.execute(command("discover", provider));
    const reply = await f.service.execute(command("call", provider, abilityPath, "--params", '{"action":"read"}'));
    assert.equal(reply.ok, true);
    assert.equal(reply.data.business_ok, true);
    assert.equal(reply.data.result_validated, true);
    assert.equal(f.sends[1].targetDeviceId, "desktop-one");
    assert.equal(f.sends[1].payload.device_id, undefined);
    assert.deepEqual(reply.data.result, { online: true });
  } finally { await f.cleanup(); }
});

test("公开索引尚未发布时仍可显式在线发现，随后 info 复用有效在线证据", async () => {
  const f = await fixture({ files: { "/.well-known/ability/index.json": Object.assign(new Error("尚未发布"), { code: "FS_NOT_FOUND" }) } });
  try {
    const found = await f.service.execute(command("discover", provider, abilityPath));
    assert.equal(found.ok, true);
    assert.equal(found.data.directory_schema, undefined);
    const info = await f.service.execute(command("info", provider, abilityPath));
    assert.equal(info.ok, true);
    assert.deepEqual((info.data.devices as ObjectValue[]).map(row => row.device_id), ["desktop-one"]);
    assert.equal(info.data.discovery_id, found.data.discovery_id);
    assert.equal(f.sends.length, 1);
  } finally { await f.cleanup(); }
});

test("在线新路径可读取契约，已发布同路径的不同版本仍要求刷新", async () => {
  const f = await fixture({ onSend(input, record) {
    if (input.payload.ability_path === "protocol/discover") record.replies = [{ senderDeviceId: "one", receivedAt: record.createdAt,
      payload: result(input, { result: { spec_version: "aid-ability/2", capabilities: [capability({ path: "status/detail" })] } }) }];
  }, files: { "/ability/status.json": definition({ path: "status/detail" }) } });
  try {
    assert.equal((await f.service.execute(command("discover", provider))).ok, true);
    const info = await f.service.execute(command("info", provider, "status/detail"));
    assert.equal(info.ok, true);
    assert.equal((info.data.definition as ObjectValue).path, "status/detail");
    f.files["/.well-known/ability/index.json"] = index([capability({ path: "status/detail", definition_id: "older-v1" })]);
    assert.equal((await f.service.execute(command("discover", provider))).ok, true);
    const changed = await f.service.execute(command("info", provider, "status/detail"));
    assert.equal(changed.data.code, "CONTRACT_CHANGED");
  } finally { await f.cleanup(); }
});

test("ACK 待确认不能当成业务完成，result 重建客户端后只查询原请求", async () => {
  const f = await fixture({ rows: [capability({ devices: ["one"] })], onSend(input, record) {
    record.status = "pending";
    record.response = result(input, { role: "ack", ok: undefined, result: undefined, execution_state: "pending_confirmation" });
    record.replies = [{ senderDeviceId: "one", receivedAt: record.createdAt, payload: record.response }];
  } });
  try {
    const called = await f.service.execute(command("call", provider, abilityPath, "--params", '{"action":"read"}'));
    assert.equal(called.ok, false);
    assert.equal(called.data.business_ok, null);
    assert.equal(called.data.execution_state, "pending_confirmation");
    const requestId = String(called.data.request_id);
    const record = f.records.get(requestId)!;
    record.status = "completed";
    record.response = result(f.sends[0]);
    record.replies!.push({ senderDeviceId: "one", receivedAt: record.createdAt + 1, payload: record.response });
    const reads = f.reads.length;
    const completed = await f.create().execute(command("result", requestId));
    assert.equal(completed.ok, true);
    assert.equal(completed.data.result_validated, true);
    assert.equal(f.sends.length, 1);
    assert.equal(f.reads.length, reads);
    assert.deepEqual(f.queries, [requestId]);
  } finally { await f.cleanup(); }
});

test("响应契约或认证设备不匹配时拒绝结果，保留未知执行状态", async () => {
  const f = await fixture({ rows: [capability({ devices: ["one"] })], onSend(input, record) {
    record.response = result(input, { definition_id: "other-v1" });
    record.replies = [{ senderDeviceId: "other-device", receivedAt: record.createdAt, payload: record.response }];
  } });
  try {
    const reply = await f.service.execute(command("call", provider, abilityPath, "--params", '{"action":"read"}'));
    assert.equal(reply.ok, false);
    assert.equal(reply.data.code, "RESULT_INVALID");
    assert.equal(reply.data.business_ok, null);
    assert.equal(reply.data.may_have_executed, true);
  } finally { await f.cleanup(); }
});

test("Provider 拒绝保留错误和阶段，不作为可自动重发的失败", async () => {
  const f = await fixture({ rows: [capability({ devices: ["one"] })], onSend(input, record) {
    record.status = "failed";
    record.response = result(input, { ok: false, result: undefined, execution_state: "not_executed", error: { code: "permission_denied", message: "设备端拒绝" } });
    record.replies = [{ senderDeviceId: "one", receivedAt: record.createdAt, payload: record.response }];
  } });
  try {
    const reply = await f.service.execute(command("call", provider, abilityPath, "--params", '{"action":"read"}'));
    assert.equal(reply.ok, false);
    assert.equal(reply.data.code, "permission_denied");
    assert.equal(reply.data.business_ok, false);
    assert.equal((reply.data.next_action as ObjectValue).resend_allowed, false);
  } finally { await f.cleanup(); }
});

test("dry-run 保存有界计划，执行计划及重复 operation-id 均不重复调用", async () => {
  const f = await fixture({ rows: [capability({ devices: ["one"] })] });
  try {
    const preview = await f.service.execute(command("call", provider, abilityPath, "--params", '{"action":"read"}', "--dry-run", "--operation-id", "op-once"));
    assert.equal(preview.ok, true);
    assert.equal(f.sends.length, 0);
    const done = await f.create().execute(command("call", "--plan", String(preview.data.plan_id)));
    assert.equal(done.ok, true);
    const again = await f.service.execute(command("call", provider, abilityPath, "--params", '{"action":"read"}', "--operation-id", "op-once"));
    assert.equal(again.ok, true);
    assert.equal(f.sends.length, 1);
  } finally { await f.cleanup(); }
});

test("不同 Caller 不能读取别人的调用记录", async () => {
  const f = await fixture({ rows: [capability({ devices: ["one"] })] });
  try {
    const reply = await f.service.execute(command("call", provider, abilityPath, "--params", '{"action":"read"}'));
    const missing = await f.create("other.agentid.cn").execute(command("result", String(reply.data.request_id)));
    assert.equal(missing.data.code, "REQUEST_NOT_FOUND");
    assert.equal(f.queries.length, 0);
  } finally { await f.cleanup(); }
});

test("device/status read 通过 AID 收集，每个认证来源分别校验且不以首个设备代替全部", async () => {
  const status = definition({ path: "device/status" });
  const f = await fixture({ rows: [capability({ path: "device/status" })], files: { "/ability/status.json": status }, onSend(input, record) {
    assert.equal(input.targetDeviceId, undefined);
    record.replies = ["one", "two"].map((senderDeviceId, i) => ({ senderDeviceId, receivedAt: record.createdAt + i,
      payload: result(input, { result: { online: i === 0 } }) }));
    record.response = record.replies[1].payload;
  } });
  try {
    const reply = await f.service.execute(command("call", provider, "device/status", "--params", '{"action":"read"}'));
    assert.equal(reply.ok, true);
    assert.equal((reply.data.results as unknown[]).length, 2);
    assert.equal(reply.data.collection_state, "window_closed");
    assert.equal(reply.data.coverage, "responding_devices_only");
    assert.equal(f.sends.length, 1);
  } finally { await f.cleanup(); }
});

test("零设备发现不等于离线，查询发现原请求不重发且不延长证据有效期", async () => {
  const f = await fixture({ onSend(_input, record) { record.status = "unknown"; record.replies = []; } });
  try {
    const found = await f.service.execute(command("discover", provider, "--window", "1s"));
    assert.equal(found.ok, false);
    assert.equal(found.data.code, "NO_DISCOVERY_RESPONSE");
    assert.equal(found.data.coverage, "responding_devices_only");
    assert.equal("offline" in found.data, false);
    const result = await f.create().execute(command("result", String(found.data.request_id)));
    assert.equal(result.data.code, "NO_DISCOVERY_RESPONSE");
    assert.equal(f.sends.length, 1);
  } finally { await f.cleanup(); }
});

test("不匹配的 publisher、契约和成功结果 schema 均显式失败", async () => {
  const f = await fixture({ rows: [capability({ devices: ["one"] })], onSend(input, record) {
    record.response = result(input, { result: { online: "不是布尔值" } });
    record.replies = [{ senderDeviceId: "one", receivedAt: record.createdAt, payload: record.response }];
  } });
  try {
    const reply = await f.service.execute(command("call", provider, abilityPath, "--params", '{"action":"read"}'));
    assert.equal(reply.data.code, "RESULT_INVALID");
    f.files["/.well-known/ability/index.json"] = { ...index(), publisher: "other.agentid.cn" };
    const wrongPublisher = await f.service.execute(command("list", provider, "--refresh"));
    assert.equal(wrongPublisher.data.code, "CONTRACT_INVALID");
    f.files["/.well-known/ability/index.json"] = index();
    f.files["/ability/status.json"] = definition({ definition_id: "status-v2" });
    const wrongContract = await f.service.execute(command("info", provider, abilityPath, "--refresh"));
    assert.equal(wrongContract.data.code, "CONTRACT_CHANGED");
    assert.equal(f.sends.length, 1);
  } finally { await f.cleanup(); }
});

test("取消原请求等待时仍保留 sent 状态，不把已发送请求报告成未发送", async () => {
  const f = await fixture({ rows: [capability({ devices: ["one"] })] });
  try {
    const called = await f.service.execute(command("call", provider, abilityPath, "--params", '{"action":"read"}'));
    const controller = new AbortController(); controller.abort();
    const stopped = await f.create().execute(command("result", String(called.data.request_id), "--wait", "1s"), controller.signal);
    assert.equal(stopped.ok, false);
    assert.equal(stopped.data.code, "WAIT_ABORTED");
    assert.equal(stopped.data.sent, true);
    assert.equal((stopped.data.next_action as ObjectValue).resend_allowed, false);
    assert.equal(f.sends.length, 1);
  } finally { await f.cleanup(); }
});

test("独立 Ability CLI 与真实消息账本结合完成加密定向和窗口收集", async () => {
  assert.ok(process.env.TMPDIR);
  const dataDir = await mkdtemp(join(process.env.TMPDIR, "aun-ability-store-"));
  let now = 1_800_000_000_000;
  try {
    const store = await AunPeerMessagingStore.open(join(dataDir, "messages.json"), { now: () => now });
    const sent: ObjectValue[] = [];
    const port: AunPeerMessagingPort = {
      send: input => store.send(input, async sdkParams => {
        sent.push(sdkParams);
        assert.equal(sdkParams.encrypt, true);
        const devices = input.payload.ability_path === "device/status" ? ["one", "two"] : ["one"];
        for (const sender_device_id of devices) {
          assert.equal(await store.accept(selfAid, { encrypted: true, from: provider, to: selfAid, sender_device_id, payload: result(input) }), true);
        }
        now += (input.ttlSeconds ?? 60) * 1000;
        return { status: "sent" };
      }), query: input => store.query(input),
    };
    const rows = [capability({ devices: ["one"] }), capability({ path: "device/status" })];
    const service = new AunRemoteAbilityService({ selfAid, dataDir, peerMessaging: port, now: () => now,
      readAunFile: async (_provider, path) => JSON.stringify(path.endsWith("index.json") ? index(rows) : definition({ path: path.endsWith("device.json") ? "device/status" : abilityPath })) });
    rows[1].detail_ref = `${provider}:/ability/device.json`;
    const direct = await service.execute(command("call", provider, abilityPath, "--params", '{"action":"read"}'));
    assert.equal(direct.ok, true);
    assert.equal(sent[0].device_id, "one");
    const collected = await service.execute(command("call", provider, "device/status", "--params", '{"action":"read"}', "--timeout", "1s"));
    assert.equal(collected.ok, true);
    assert.equal(sent[1].device_id, undefined);
    assert.deepEqual((collected.data.results as ObjectValue[]).map(row => row.device_id), ["one", "two"]);
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});


test("可信协作仅使用所选认证设备的在线 v1 证据，扩展位于加密业务负载", async () => {
  const parentChain = deriveCollaborationChain({ selfAid: "ancestor.agentid.cn", targetAid: selfAid, requestId: "parent-root", now: 1_800_000_000_000 });
  const f = await fixture({ collaboration: { parent: { requestId: "parent-call", chain: parentChain } }, onSend(input, record) {
    if (input.payload.ability_path === "protocol/discover") {
      const payload = record.replies![0].payload;
      (payload.result as ObjectValue).protocol.agent_bridge_collaboration = { versions: [1] };
    }
  } });
  try {
    const found = await f.service.execute(command("discover", provider));
    const devices = await f.create().execute(command("devices", provider, abilityPath, "--discovery", String(found.data.discovery_id)));
    assert.deepEqual((devices.data.devices as ObjectValue[])[0].agent_bridge_collaboration, { versions: [1] });
    f.advance(500_000);
    const expired = await f.service.execute(command("call", provider, abilityPath, "--discovery", String(found.data.discovery_id), "--params", '{"action":"read"}'));
    assert.equal(expired.ok, false);
    const refreshed = await f.service.execute(command("discover", provider));
    const called = await f.service.execute(command("call", provider, abilityPath, "--discovery", String(refreshed.data.discovery_id), "--params", '{"action":"read"}', "--timeout", "200s"));
    assert.equal(called.ok, true);
    const sent = f.sends.at(-1)!;
    assert.deepEqual(sent.payload.agent_bridge_collaboration, { ...parentChain, parentRequestId: "parent-call", ancestors: ["ancestor.agentid.cn", selfAid] });
    assert.deepEqual(sent.payload.params, { action: "read" });
    assert.equal(sent.ttlSeconds, 100);
    assert.equal(f.sends[0].payload.agent_bridge_collaboration, undefined);
  } finally { await f.cleanup(); }
});

test("旧 CLI 保持旧负载和摘要，协作不接受公开目录或其他设备的支持声明", async () => {
  const plain = await fixture({ rows: [capability({ devices: ["one"], agent_bridge_collaboration: { versions: [1] } })] });
  try {
    const called = await plain.service.execute(command("call", provider, abilityPath, "--params", '{"action":"read"}', "--operation-id", "op-legacy"));
    assert.equal(called.ok, true);
    assert.equal(Object.hasOwn(plain.sends[0].payload, "agent_bridge_collaboration"), false);
    const duplicate = await plain.create().execute(command("call", provider, abilityPath, "--params", '{"action":"read"}', "--operation-id", "op-legacy"));
    assert.equal(duplicate.data.request_id, called.data.request_id);
    assert.equal(plain.sends.length, 1);
  } finally { await plain.cleanup(); }
  const f = await fixture({ collaboration: {}, rows: [capability({ devices: ["published"], agent_bridge_collaboration: { versions: [1] } })], onSend(input, record) {
    if (input.payload.ability_path === "protocol/discover") {
      const reply = record.replies![0];
      (reply.payload.result as ObjectValue).protocol.agent_bridge_collaboration = { versions: [1] };
      record.replies!.push({ senderDeviceId: "older-device", receivedAt: record.createdAt, payload: result(input, { result: { protocol: { spec_version: "aid-ability/2" }, capabilities: [capability({ devices: ["published"], agent_bridge_collaboration: { versions: [1] } })] } }) });
    }
  } });
  try {
    const published = await f.service.execute(command("call", provider, abilityPath, "--params", '{"action":"read"}'));
    assert.equal(published.data.code, "COLLABORATION_UNSUPPORTED");
    assert.equal(f.sends.length, 0);
    const found = await f.service.execute(command("discover", provider));
    const selected = await f.create().execute(command("call", provider, abilityPath, "--discovery", String(found.data.discovery_id), "--device-id", "older-device", "--params", '{"action":"read"}'));
    assert.equal(selected.data.code, "COLLABORATION_UNSUPPORTED");
    assert.equal(f.sends.length, 1);
  } finally { await f.cleanup(); }
});


test("协作执行不能复用普通调用计划来绕过在线设备支持证据", async () => {
  const f = await fixture({ rows: [capability({ devices: ["published"] })] });
  try {
    const planned = await f.service.execute(command("call", provider, abilityPath, "--params", '{"action":"read"}', "--dry-run"));
    assert.equal(planned.ok, true);
    const called = await f.create(selfAid, {}).execute(command("call", "--plan", String(planned.data.plan_id)));
    assert.equal(called.data.code, "COLLABORATION_CONTEXT_MISMATCH");
    assert.equal(f.sends.length, 0);
  } finally { await f.cleanup(); }
});


for (const sendFails of [false, true]) test(`协作派发${sendFails ? "发送失败" : "正常完成"}后释放整链计时器`, async t => {
  const f = await fixture({ collaboration: {}, onSend(input, record) {
    if (input.payload.ability_path === "protocol/discover") {
      (record.replies![0].payload.result as ObjectValue).protocol.agent_bridge_collaboration = { versions: [1] };
    } else if (sendFails) throw new Error("测试发送失败");
  } });
  const originalSet = globalThis.setTimeout, originalClear = globalThis.clearTimeout;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  t.mock.method(globalThis, "setTimeout", ((callback: (...args: any[]) => void, ms?: number, ...args: any[]) => {
    const timer = originalSet(callback, ms, ...args); if (ms === 600_000) timers.add(timer); return timer;
  }) as typeof setTimeout);
  t.mock.method(globalThis, "clearTimeout", ((timer: ReturnType<typeof setTimeout>) => { timers.delete(timer); originalClear(timer); }) as typeof clearTimeout);
  try {
    const discovered = await f.service.execute(command("discover", provider));
    const reply = await f.service.execute(command("call", provider, abilityPath, "--discovery", String(discovered.data.discovery_id), "--device-id", "desktop-one", "--params", '{"action":"read"}'));
    assert.equal(reply.ok, !sendFails);
    assert.equal(timers.size, 0, "派发返回后不能保留十分钟计时器");
  } finally { for (const timer of timers) originalClear(timer); await f.cleanup(); }
});


test("可信协作首次调用最多等待五秒，pending直接返回原请求并通过result继续查询", async () => {
  const f = await fixture({ collaboration: {}, onSend(input, record) {
    if (input.payload.ability_path === "protocol/discover") {
      (record.replies![0].payload.result as ObjectValue).protocol.agent_bridge_collaboration = { versions: [1] };
      return;
    }
    assert.ok(input.waitMs! <= 5_000, "首次协作调用必须在原生工具窗口内返回");
    assert.equal(input.ttlSeconds, 60);
    assert.equal(input.payload.ttl, 60);
    assert.equal((input.payload.agent_bridge_collaboration as ObjectValue).deadlineAt, record.createdAt + 600_000);
    record.status = "pending"; record.response = undefined; record.replies = [];
  }, onQuery(record) {
    record.status = "completed";
    record.response = result({ selfAid: record.selfAid, peerAid: record.peerAid, payload: record.payload });
    record.replies = [{ senderDeviceId: record.targetDeviceId, receivedAt: record.createdAt, payload: record.response }];
  } });
  try {
    const discovered = await f.service.execute(command("discover", provider));
    const called = await f.service.execute(command("call", provider, abilityPath, "--discovery", String(discovered.data.discovery_id), "--params", '{"action":"read"}'));
    assert.equal(called.ok, false); assert.equal(called.data.code, "RESULT_PENDING");
    assert.equal(called.data.sent, true); assert.equal(called.data.request_id, f.sends[1].requestId);
    assert.equal((called.data.next_action as ObjectValue).resend_allowed, false);
    assert.equal(f.queries.length, 0, "首次返回pending后不能继续轮询业务结果");
    const queried = await f.create().execute(command("result", String(called.data.request_id), "--wait", "1s"));
    assert.equal(queried.ok, true); assert.equal(queried.data.request_id, called.data.request_id);
    assert.deepEqual(queried.data.result, { online: true }); assert.equal(f.sends.length, 2);
  } finally { await f.cleanup(); }
});

test("普通CLI首次调用保留三十秒发送等待及后续结果查询", async () => {
  const f = await fixture({ rows: [capability({ devices: ["desktop-one"] })], onSend(input, record) {
    assert.equal(input.waitMs, 30_000);
    record.status = "pending"; record.response = undefined; record.replies = [];
  }, onQuery(record) {
    record.status = "completed";
    record.response = result({ selfAid: record.selfAid, peerAid: record.peerAid, payload: record.payload });
    record.replies = [{ senderDeviceId: record.targetDeviceId, receivedAt: record.createdAt, payload: record.response }];
  } });
  try {
    const called = await f.service.execute(command("call", provider, abilityPath, "--params", '{"action":"read"}'));
    assert.equal(called.ok, true); assert.equal(f.queries.length, 1); assert.equal(f.sends.length, 1);
  } finally { await f.cleanup(); }
});
