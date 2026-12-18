import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AunPeerMessagingStore } from "../src-ts/plugins/aun/peer-messaging";

const call = { type: "ability", role: "call", call_id: "c-one", operation_id: "op-one", ability_path: "status/read", definition_id: "status-v1", params: {}, sent_at: 1000, ttl: 30, async: false };
const input = { selfAid: "self.agentid.cn", peerAid: "worker.agentid.cn", payload: call, targetDeviceId: "device-one" };
const result = { ...call, role: "result", ok: true, execution_state: "completed", result: { online: true } };
const event = (payload: Record<string, unknown> = result, extra = {}) => ({ from: input.peerAid, to: input.selfAid, sender_device_id: "device-one", encrypted: true, payload, ...extra });

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "aun-peer-"));
  let now = 1000;
  const file = join(dir, "requests.json");
  const store = await AunPeerMessagingStore.open(file, { now: () => now });
  return { store, file, now: (value: number) => { now = value; }, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

for (const status of ["completed", "failed"] as const) test(`晚到的 ${status} Reply 保留发送前的原生会话与待交付记录，重载后不串会话`, async () => {
  const f = await fixture();
  try {
    const origin = { agentPlugin: "workbuddy", nativeSessionId: "native-original", bindingTime: "binding-one" };
    const request = { selfAid: input.selfAid, peerAid: input.peerAid, requestId: "task-late", payload: { type: "text", text: "读取状态", thread_id: "topic-one", request_id: "task-late" }, origin };
    await f.store.send(request as any, async params => {
      assert.deepEqual((await f.store.query(request) as any).origin, origin, "发出前必须持久保存原始会话");
      assert.equal(JSON.stringify(params).includes("native-original"), false, "本机来源不泄露给对端");
      return { status: "delivered" };
    });
    const restored = await AunPeerMessagingStore.open(f.file, { now: () => 102000 });
    const reply = event({ type: "text", role: "reply", reply_state: status, text: "真实执行结果", request_id: request.requestId, thread_id: "topic-one" });
    assert.equal(await restored.accept(input.selfAid, reply), true);
    const ready = await (restored as any).pendingReplyDeliveries();
    assert.equal(ready.length, 1); assert.deepEqual(ready[0].origin, origin); assert.equal(ready[0].status, status);
    await (restored as any).setReplyDelivery(request, "delivered");
    assert.equal(await restored.accept(input.selfAid, reply), false);
    assert.equal((await (restored as any).pendingReplyDeliveries()).length, 0);
    const again = await AunPeerMessagingStore.open(f.file);
    assert.equal((await again.query(request) as any).replyDelivery.status, "delivered");
    await assert.rejects(again.send({ ...request, origin: { ...origin, nativeSessionId: "native-other" } } as any, async () => ({ status: "sent" })), /幂等/);
  } finally { await f.cleanup(); }
});

test("发送落账后才发加密SDK消息，传输成功仅pending，重复operation不重发", async () => {
  const f = await fixture();
  try {
    const sent: unknown[] = [];
    const send = async (params: unknown) => { sent.push(params); assert.equal((await f.store.query({ ...input, requestId: "c-one" })).status, "pending"); return { status: "sent" }; };
    const first = await f.store.send(input, send);
    assert.equal(first.status, "pending");
    await f.store.send(input, send);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0], { to: input.peerAid, payload: call, encrypt: true, device_id: "device-one" });
    await assert.rejects(f.store.send({ ...input, payload: { ...call, params: { changed: true } } }, send), /幂等/);
  } finally { await f.cleanup(); }
});

test("结果必须关联加密来源、device与全部契约字段，重启仍可查", async () => {
  const f = await fixture();
  try {
    await f.store.send(input, async () => ({ status: "sent" }));
    for (const value of [event(result, { encrypted: false }), event(result, { from: "other.agentid.cn" }), event(result, { sender_device_id: "device-other" }), event({ ...result, operation_id: "op-other" }), event({ ...result, definition_id: "other" }), event({ ...result, ability_path: "status/other" })]) {
      assert.equal(await f.store.accept(input.selfAid, value), false);
      assert.equal((await f.store.query({ ...input, requestId: "c-one" })).status, "pending");
    }
    assert.equal(await f.store.accept(input.selfAid, event(result, { to: "other.agentid.cn" })), false);
    assert.equal(await f.store.accept(input.selfAid, event(result, { group_id: "group-one" })), false);
    assert.equal(await f.store.accept(input.selfAid, event(result, { envelope: { from: input.peerAid, to: "other.agentid.cn" } })), false);
    assert.equal(await f.store.accept(input.selfAid, event()), true);
    const restored = await AunPeerMessagingStore.open(f.file, { now: () => 1001 });
    assert.equal((await restored.query({ ...input, requestId: "c-one" })).status, "completed");
    await assert.rejects(restored.query({ ...input, peerAid: "other.agentid.cn", requestId: "c-one" }), /不存在/);
  } finally { await f.cleanup(); }
});

test("TTL超时与发送不确定不重试，最晚启动时间之后仍接收精确关联的执行结果", async () => {
  const f = await fixture();
  try {
    let sends = 0;
    await assert.rejects(f.store.send(input, async () => { sends++; throw Object.assign(new Error("连接中断"), { code: "ECONNRESET" }); }), (error: any) => error.code === "ECONNRESET" && error.requestId === input.payload.call_id && error.selfAid === input.selfAid && error.peerAid === input.peerAid && error.status === "unknown" && /AUN 消息发送失败.*ECONNRESET/.test(error.message));
    assert.equal((await f.store.query({ ...input, requestId: "c-one" })).status, "unknown");
    await f.store.send(input, async () => { sends++; });
    assert.equal(sends, 1);
    f.now(31_001);
    assert.equal(await f.store.accept(input.selfAid, event()), true);
    assert.equal((await f.store.query({ ...input, requestId: "c-one" })).status, "completed");
  } finally { await f.cleanup(); }
});

test("结构化确认发送状态未知时用同一 responseId 幂等重试，重复回包不重复消费", async () => {
  const f = await fixture();
  try {
    const response = { requestId: "task-one", interactionId: "interaction-one", revision: "revision-one", sessionId: "native-one", optionId: "option-one", responseId: "response-one" };
    const confirm = { selfAid: input.selfAid, peerAid: input.peerAid, requestId: response.responseId, ttlSeconds: 3600,
      payload: { type: "text", text: "", thread_id: "thread-one", request_id: response.responseId, interaction_response: response } };
    let attempts = 0;
    await assert.rejects(f.store.send(confirm, async () => { attempts++; throw new Error("连接中断"); }), /状态未知/);
    assert.equal((await f.store.query({ selfAid: input.selfAid, peerAid: input.peerAid, requestId: response.responseId })).status, "unknown");
    const retried = await f.store.send(confirm, async () => { attempts++; return { status: "sent" }; });
    assert.equal(retried.status, "pending");
    assert.equal(attempts, 2);
    const restored = await AunPeerMessagingStore.open(f.file, { now: () => 1001 });
    await restored.send(confirm, async () => { attempts++; return { status: "sent" }; });
    assert.equal(attempts, 3, "重启可恢复仅落账或丢失回执的同一响应");
    const event = { from: input.peerAid, to: input.selfAid, encrypted: true, payload: { type: "text", text: "该确认已处理。", thread_id: "thread-one", request_id: response.responseId, role: "reply", reply_state: "completed" } };
    assert.equal(await restored.accept(input.selfAid, event), true);
    assert.equal(await restored.accept(input.selfAid, event), false);
    const completed = await restored.query({ selfAid: input.selfAid, peerAid: input.peerAid, requestId: response.responseId });
    assert.equal(completed.status, "completed"); assert.equal(completed.replies?.length, 1);
    await restored.send(confirm, async () => { attempts++; return { status: "sent" }; });
    await assert.rejects(restored.send({ ...confirm, payload: { ...confirm.payload, interaction_response: { ...response, optionId: "other-option" } } }, async () => { attempts++; return { status: "sent" }; }), /幂等/);
    assert.equal(attempts, 3);
  } finally { await f.cleanup(); }
});

test("SDK返回非成功投递状态时立即报告状态码并保留unknown请求", async () => {
  const f = await fixture();
  try {
    await assert.rejects(f.store.send(input, async () => ({ status: "forbidden", code: "PEER_NOT_ALLOWED" })),
      (error: any) => error.code === "PEER_NOT_ALLOWED" && /AUN 消息发送失败.*PEER_NOT_ALLOWED/.test(error.message));
    assert.equal((await f.store.query({ ...input, requestId: "c-one" })).status, "unknown");
  } finally { await f.cleanup(); }
});

test("Discover广播聚合整个窗口，派活回复仅记本地历史不冒充完成", async () => {
  const f = await fixture();
  try {
    const discover = { ...call, call_id: "discover-one", operation_id: "discover-op", ability_path: "protocol/discover", definition_id: undefined, ttl: 5, params: { spec_version: "aid-ability/2", window_seconds: 5 } };
    await f.store.send({ ...input, targetDeviceId: undefined, payload: discover }, async () => ({ status: "sent" }));
    const discoveryResult = { ...discover, role: "result", ok: true, execution_state: "succeeded", result: { protocol: { spec_version: "aid-ability/2" }, capabilities: [] } };
    assert.equal(await f.store.accept(input.selfAid, event(discoveryResult)), true);
    assert.equal((await f.store.query({ ...input, requestId: "discover-one" })).status, "pending");
    f.now(6000);
    assert.equal((await f.store.query({ ...input, requestId: "discover-one" })).status, "completed");
    const task = await f.store.send({ ...input, targetDeviceId: undefined, payload: { type: "text", text: "检查工作状态", thread_id: "task-one" }, requestId: "task-one", ttlSeconds: 60 }, async () => ({ status: "sent" }));
    assert.equal(await f.store.accept(input.selfAid, event({ type: "text", text: "正在检查", thread_id: "task-one" } as never)), true);
    const status = await f.store.query({ ...input, requestId: task.requestId });
    assert.equal(status.status, "pending");
    assert.equal(status.replies?.length, 1);
  } finally { await f.cleanup(); }
});

test("device/status action=read 按规范聚合多个认证设备，窗口结束才完成", async () => {
  const f = await fixture();
  try {
    const statusCall = { ...call, call_id: "status-all", operation_id: "status-op", ability_path: "device/status", definition_id: "device-status-v1", ttl: 5, params: { action: "read" } };
    await f.store.send({ ...input, targetDeviceId: undefined, payload: statusCall }, async () => ({ status: "sent" }));
    const response = (device: string, online: boolean) => ({
      type: "ability", role: "result", call_id: statusCall.call_id, operation_id: statusCall.operation_id,
      ability_path: statusCall.ability_path, definition_id: statusCall.definition_id, ok: true,
      execution_state: "completed", result: { device, online },
    });
    assert.equal(await f.store.accept(input.selfAid, event(response("desktop-one", true), { sender_device_id: "desktop-one" })), true);
    assert.equal((await f.store.query({ ...input, requestId: statusCall.call_id })).status, "pending");
    assert.equal(await f.store.accept(input.selfAid, event(response("desktop-two", false), { sender_device_id: "desktop-two" })), true);
    const pending = await f.store.query({ ...input, requestId: statusCall.call_id });
    assert.equal(pending.status, "pending");
    assert.equal(pending.replies?.length, 2);
    f.now(6000);
    const completed = await f.store.query({ ...input, requestId: statusCall.call_id });
    assert.equal(completed.status, "completed");
    assert.equal(completed.replies?.length, 2);
    assert.equal(await f.store.accept(input.selfAid, event(response("desktop-three", true), { sender_device_id: "desktop-three" })), false);
  } finally { await f.cleanup(); }
});

test("AID 级状态收集必须使用认证设备来源且禁止定向设备参数", async () => {
  const f = await fixture();
  try {
    const statusCall = { ...call, call_id: "status-auth", operation_id: "status-auth-op", ability_path: "device/status", definition_id: "device-status-v1", ttl: 5, params: { action: "read" } };
    await assert.rejects(f.store.send({ ...input, payload: statusCall }, async () => ({ status: "sent" })), /请求标识、TTL 或设备无效/);
    await f.store.send({ ...input, targetDeviceId: undefined, payload: statusCall }, async () => ({ status: "sent" }));
    const response = { type: "ability", role: "result", call_id: statusCall.call_id, operation_id: statusCall.operation_id,
      ability_path: statusCall.ability_path, definition_id: statusCall.definition_id, ok: true, execution_state: "completed", result: { online: true } };
    assert.equal(await f.store.accept(input.selfAid, event(response, { sender_device_id: undefined })), false);
    assert.equal((await f.store.query({ ...input, requestId: statusCall.call_id })).replies, undefined);
    f.now(6000);
    assert.equal((await f.store.query({ ...input, requestId: statusCall.call_id })).status, "unknown");
  } finally { await f.cleanup(); }
});

test("重开账本恢复过期收集时保留已有认证回包并完成收集，无回包仍未知", async () => {
  const f = await fixture();
  try {
    const statusCall = { ...call, call_id: "status-restore", operation_id: "status-restore-op", ability_path: "device/status", definition_id: "device-status-v1", ttl: 5, params: { action: "read" } };
    await f.store.send({ ...input, targetDeviceId: undefined, payload: statusCall }, async () => ({ status: "sent" }));
    await f.store.send({ ...input, targetDeviceId: undefined, payload: { ...statusCall, call_id: "status-empty", operation_id: "status-empty-op" } }, async () => ({ status: "sent" }));
    assert.equal(await f.store.accept(input.selfAid, event({ ...statusCall, role: "result", ok: true, execution_state: "completed", result: { online: true } })), true);
    const restored = await AunPeerMessagingStore.open(f.file, { now: () => 6000 });
    const completed = await restored.query({ ...input, requestId: statusCall.call_id });
    assert.equal(completed.status, "completed");
    assert.equal(completed.replies?.length, 1);
    assert.equal((await restored.query({ ...input, requestId: "status-empty" })).status, "unknown");
  } finally { await f.cleanup(); }
});

test("短等待返回真实业务回包，SDK同步回执的completed不能冒充执行结果", async () => {
  const f = await fixture();
  try {
    const value = await f.store.send({ ...input, waitMs: 50 }, async () => {
      await f.store.accept(input.selfAid, event());
      return { status: "sent" };
    });
    assert.equal(value.status, "completed");
    assert.deepEqual(value.response?.result, { online: true });
  } finally { await f.cleanup(); }
});

test("Ability ack 落账为待处理，最终 result 才能完成请求", async () => {
  const f = await fixture();
  try {
    await f.store.send(input, async () => ({ status: "sent" }));
    const ack = { type: "ability", role: "ack", call_id: call.call_id, operation_id: call.operation_id, ability_path: call.ability_path, definition_id: call.definition_id, execution_state: "pending" };
    assert.equal(await f.store.accept(input.selfAid, event(ack)), true);
    const pending = await f.store.query({ ...input, requestId: call.call_id });
    assert.equal(pending.status, "pending");
    assert.equal(pending.response?.role, "ack");
    assert.equal(await f.store.accept(input.selfAid, event({ ...ack, execution_state: "succeeded" })), false);
    assert.equal(await f.store.accept(input.selfAid, event()), true);
    assert.equal((await f.store.query({ ...input, requestId: call.call_id })).status, "completed");
  } finally { await f.cleanup(); }
});

test("pending ack 到达后立即返回，不再耗尽同步等待窗口", async () => {
  const f = await fixture();
  try {
    const ack = { type: "ability", role: "ack", call_id: call.call_id, operation_id: call.operation_id, ability_path: call.ability_path, definition_id: call.definition_id, execution_state: "pending_confirmation" };
    const started = Date.now();
    const pending = f.store.send({ ...input, waitMs: 200 }, async () => {
      setTimeout(() => { void f.store.accept(input.selfAid, event(ack)); }, 5);
      return { status: "sent" };
    });
    const result = await pending;
    assert.ok(Date.now() - started < 100, "有效 pending ack 不应等待完整 waitMs");
    assert.equal(result.status, "pending");
    assert.equal(result.response?.execution_state, "pending_confirmation");
  } finally { await f.cleanup(); }
});

test("账本总字节预算超限时拒绝新发送并保留已有记录", async () => {
  const f = await fixture();
  try {
    const store = await AunPeerMessagingStore.open(f.file, { now: () => 1000, ...{ maxBytes: 2048 } });
    let sends = 0;
    const send = async () => { sends++; return { status: "sent" }; };
    const first = { ...input, payload: { type: "text", text: "工".repeat(300), thread_id: "task-one" }, requestId: "task-one" };
    await store.send(first, send);
    await assert.rejects(store.send({ ...first, requestId: "task-two", payload: { ...first.payload, thread_id: "task-two" } }, send), /账本.*超过/);
    assert.equal(sends, 1);
    assert.equal((await store.query({ ...input, requestId: "task-one" })).status, "pending");
  } finally { await f.cleanup(); }
});

test("AUN 文字流中间回包保持 pending，明确结束后才完成且保留全部正文", async () => {
  const f = await fixture();
  const thread = "thread-stream-one", request = "stream-one";
  try {
    await f.store.send({ selfAid: input.selfAid, peerAid: input.peerAid, requestId: request, payload: { type: "text", text: "任务", thread_id: thread }, ttlSeconds: 60 }, async () => ({ status: "sent" }));
    const reply = (text: string, reply_state: string) => event({ type: "text", role: "reply", text, thread_id: thread, request_id: request, reply_state });
    assert.equal(await f.store.accept(input.selfAid, reply("开始处理", "streaming")), true);
    assert.equal((await f.store.query({ selfAid: input.selfAid, peerAid: input.peerAid, requestId: request })).status, "pending");
    assert.equal(await f.store.accept(input.selfAid, reply("", "completed")), true);
    const result = await f.store.query({ selfAid: input.selfAid, peerAid: input.peerAid, requestId: request });
    assert.equal(result.status, "completed");
    assert.equal(result.replies?.length, 2);
    assert.equal(result.replies?.[0].payload.text, "开始处理");
  } finally { await f.cleanup(); }
});

test("AUN 长文字任务超过六十四段后仍保留正文及完成回执", async () => {
  const f = await fixture();
  try {
    const requestId = "long-stream", thread_id = "long-topic";
    await f.store.send({ selfAid: input.selfAid, peerAid: input.peerAid, requestId, payload: { type: "text", text: "长任务", thread_id }, ttlSeconds: 600 }, async () => ({ status: "sent" }));
    for (let i = 0; i < 70; i++) assert.equal(await f.store.accept(input.selfAid, event({ type: "text", role: "reply", text: "第" + i + "段", thread_id, request_id: requestId, reply_state: "streaming" })), true);
    assert.equal(await f.store.accept(input.selfAid, event({ type: "text", role: "reply", text: "", thread_id, request_id: requestId, reply_state: "completed" })), true);
    const record = await f.store.query({ selfAid: input.selfAid, peerAid: input.peerAid, requestId });
    assert.equal(record.status, "completed"); assert.equal(record.replies?.length, 71);
  } finally { await f.cleanup(); }
});

for (const type of ["file", "image", "video"]) test(`普通消息账本持久保存 ${type} 回包并等待文本终态`, async () => {
  const f = await fixture();
  try {
    const sent = await f.store.send({ selfAid: input.selfAid, peerAid: input.peerAid,
      payload: { type: "text", text: "回传结果", thread_id: "attachment-topic" } }, async () => ({ status: "sent" }));
    const reply = { type, role: "reply", request_id: sent.requestId, thread_id: "attachment-topic", reply_state: "completed",
      attachments: [{ owner_aid: input.peerAid, object_key: "shared/result.txt", filename: "结果.txt" }] };
    assert.equal(await f.store.accept(input.selfAid, event(reply)), true);
    assert.equal(await f.store.accept(input.selfAid, event(reply)), true);
    const query = { selfAid: input.selfAid, peerAid: input.peerAid, requestId: sent.requestId };
    const restored = await AunPeerMessagingStore.open(f.file, { now: () => 1001 });
    const pending = await restored.query(query);
    assert.equal(pending.status, "pending"); assert.deepEqual(pending.replies?.map(value => value.payload), [reply]);
    assert.equal(await restored.accept(input.selfAid, event({ type: "text", text: "结果已交付。", role: "reply",
      request_id: sent.requestId, thread_id: "attachment-topic", reply_state: "completed" })), true);
    assert.equal((await restored.query(query)).status, "completed");
  } finally { await f.cleanup(); }
});
