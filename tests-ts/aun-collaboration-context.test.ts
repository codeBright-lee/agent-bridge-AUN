import assert from "node:assert/strict";
import test from "node:test";
import { getEventListeners } from "node:events";
import { CollaborationContextStore, collaborationDeadlineSignal, deriveCollaborationChain, parseCollaborationChain,
  type CollaborationBindingSnapshot, type CollaborationChain, type CollaborationSessionHandle } from "../src-ts/plugins/aun/collaboration-context";

const a = "alpha.agentid.cn", b = "bravo.agentid.cn", c = "charlie.agentid.cn", d = "delta.agentid.cn";
const now = 1_800_000_000_000;

test("A→B→C 共用根请求、逐跳父请求和剩余时限，独立反向任务不受影响", () => {
  const first = deriveCollaborationChain({ selfAid: a, targetAid: b, requestId: "root-1", now });
  assert.deepEqual(first, { version: 1, rootRequestId: "root-1", parentRequestId: "root-1", ancestors: [a], maxDepth: 3, deadlineAt: now + 600_000 });
  const second = deriveCollaborationChain({ selfAid: b, targetAid: c, requestId: "child-1", parent: { requestId: "root-1", chain: first }, now: now + 1_000 });
  assert.deepEqual(second, { ...first, parentRequestId: "root-1", ancestors: [a, b] });
  const third = deriveCollaborationChain({ selfAid: c, targetAid: d, requestId: "child-2", parent: { requestId: "child-1", chain: second }, now: now + 2_000 });
  assert.equal(third.parentRequestId, "child-1");
  assert.equal(third.deadlineAt, first.deadlineAt);
  assert.deepEqual(parseCollaborationChain(third, c, d, now + 2_000), third);
  assert.equal(parseCollaborationChain(undefined, a, b, now), undefined);
  assert.deepEqual(deriveCollaborationChain({ selfAid: b, targetAid: a, requestId: "other-root", now }).ancestors, [b]);
});

test("解析拒绝过期、重复祖先、来源不符、自调及深度超限", () => {
  const chain = deriveCollaborationChain({ selfAid: a, targetAid: b, requestId: "root", now });
  for (const [value, caller, provider] of [
    [{ ...chain, deadlineAt: now }, a, b],
    [{ ...chain, deadlineAt: now + 600_001 }, a, b],
    [{ ...chain, ancestors: [a, a] }, a, b],
    [{ ...chain, ancestors: [a, b, c, d] }, d, "echo.agentid.cn"],
    [{ ...chain, maxDepth: 4 }, a, b],
    [{ ...chain, version: 2 }, a, b],
    [{ ...chain, ancestors: [] }, a, b],
    [{ ...chain, ancestors: ["无效身份"] }, a, b],
    [{ ...chain, rootRequestId: "" }, a, b],
    [{ ...chain, deadlineAt: Infinity }, a, b],
    [chain, b, c], [chain, a, a], [[], a, b], [null, a, b],
  ] as [unknown, string, string][]) assert.throws(() => parseCollaborationChain(value, caller, provider, now));
  assert.deepEqual(parseCollaborationChain({ ...chain, deadlineAt: now }, a, b, now, { allowExpired: true }), { ...chain, deadlineAt: now });
  assert.throws(() => deriveCollaborationChain({ selfAid: a, targetAid: a, requestId: "self", now }));
  assert.throws(() => deriveCollaborationChain({ selfAid: b, targetAid: a, requestId: "cycle", parent: { requestId: "root", chain }, now }));
  const second = deriveCollaborationChain({ selfAid: b, targetAid: c, requestId: "two", parent: { requestId: "root", chain }, now });
  const third = deriveCollaborationChain({ selfAid: c, targetAid: d, requestId: "three", parent: { requestId: "two", chain: second }, now });
  assert.throws(() => deriveCollaborationChain({ selfAid: d, targetAid: "echo.agentid.cn", requestId: "four", parent: { requestId: "three", chain: third }, now }));
});

test("链快照不保留输入数组，较小深度和较短时限不能被下一跳延长", () => {
  const original: CollaborationChain = { version: 1, rootRequestId: "root", parentRequestId: "root", ancestors: [a], maxDepth: 2, deadlineAt: now + 500 };
  const parsed = parseCollaborationChain(original, a, b, now)!;
  original.ancestors.push(c);
  assert.deepEqual(parsed.ancestors, [a]);
  const next = deriveCollaborationChain({ selfAid: b, targetAid: c, requestId: "next", parent: { requestId: "root", chain: parsed }, now: now + 100 });
  assert.equal(next.maxDepth, 2);
  assert.equal(next.deadlineAt, now + 500);
  assert.throws(() => deriveCollaborationChain({ selfAid: c, targetAid: d, requestId: "more", parent: { requestId: "next", chain: next }, now: now + 200 }));
});

test("截止信号在整链剩余期限实际取消，也保留上游取消", async () => {
  const chain: CollaborationChain = { version: 1, rootRequestId: "root", parentRequestId: "root", ancestors: [a], maxDepth: 3, deadlineAt: Date.now() + 25 };
  const deadline = collaborationDeadlineSignal(chain), signal = deadline.signal;
  assert.equal(signal.aborted, false);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(signal.aborted, true);
  assert.equal(signal.reason.code, "COLLABORATION_EXPIRED");
  assert.equal(collaborationDeadlineSignal(chain).signal.aborted, true);
  const upstream = new AbortController(), reason = new Error("用户取消");
  const cancelled = collaborationDeadlineSignal({ ...chain, deadlineAt: Date.now() + 60_000 }, upstream.signal).signal;
  upstream.abort(reason);
  assert.equal(cancelled.aborted, true);
  assert.equal(cancelled.reason, reason);
});

function fixture() {
  const instance = {}, bindings: CollaborationBindingSnapshot[] = [{ pluginId: "workbuddy", instance, selfAid: a, managerAid: "manager.agentid.cn", bindingVersion: "binding-1" }];
  const store = new CollaborationContextStore((pluginId: string) => bindings.filter(binding => binding.pluginId === pluginId));
  const evidence = { pluginId: "workbuddy", nativeSessionId: "session-1", toolCallId: "tool-1" };
  return { instance, bindings, store, evidence };
}

test("会话句柄固定当前绑定，同 AID 的不同会话有独立请求范围", () => {
  const f = fixture();
  const first = f.store.issue(f.instance, f.evidence), snapshot = f.store.read(first);
  assert.equal(snapshot.selfAid, a);
  assert.equal(snapshot.managerAid, "manager.agentid.cn");
  assert.equal(snapshot.nativeSessionId, "session-1");
  assert.equal(snapshot.bindingVersion, "binding-1");
  assert.match(snapshot.scopeId, /^[a-f0-9]{64}$/);
  const again = f.store.issue(f.instance, { ...f.evidence, toolCallId: "tool-2" });
  assert.equal(f.store.read(again).scopeId, snapshot.scopeId);
  const other = f.store.issue(f.instance, { ...f.evidence, nativeSessionId: "session-2" });
  assert.notEqual(f.store.read(other).scopeId, snapshot.scopeId);
  assert.throws(() => f.store.read({} as CollaborationSessionHandle), { code: "COLLABORATION_CONTEXT_EXPIRED" });
  const otherStore = new CollaborationContextStore(() => f.bindings);
  assert.throws(() => otherStore.read(first), { code: "COLLABORATION_CONTEXT_EXPIRED" });
  assert.equal(otherStore.read(otherStore.issue(f.instance, f.evidence)).scopeId, snapshot.scopeId);
  f.store.revoke(first);
  assert.throws(() => f.store.read(first), { code: "COLLABORATION_CONTEXT_EXPIRED" });
  assert.equal(f.store.read(other).selfAid, a);
});

test("多身份必须有宿主核验的明确关联，未关联和无原生证据时拒绝", () => {
  const f = fixture();
  f.bindings.push({ ...f.bindings[0], selfAid: b });
  assert.throws(() => f.store.issue(f.instance, f.evidence), { code: "COLLABORATION_IDENTITY_AMBIGUOUS" });
  assert.equal(f.store.read(f.store.issue(f.instance, f.evidence, { selfAid: b })).selfAid, b);
  assert.throws(() => f.store.issue(f.instance, f.evidence, { selfAid: c }));
  assert.throws(() => f.store.issue({}, f.evidence));
  assert.throws(() => f.store.issue(f.instance, { ...f.evidence, nativeSessionId: "" }));
  assert.throws(() => f.store.issue(f.instance, { ...f.evidence, toolCallId: "" }));
  f.bindings.length = 0;
  assert.throws(() => f.store.issue(f.instance, f.evidence));
});

test("无扩展入站请求按原请求隔离，不生成父链且保持普通会话范围", () => {
  const f = fixture();
  const local = f.store.read(f.store.issue(f.instance, f.evidence));
  const first = f.store.read(f.store.issue(f.instance, f.evidence, { requestId: "incoming-one" }));
  const second = f.store.read(f.store.issue(f.instance, f.evidence, { requestId: "incoming-two" }));
  assert.equal(first.parent, undefined);
  assert.equal(first.requestId, "incoming-one");
  assert.notEqual(first.scopeId, local.scopeId);
  assert.notEqual(first.scopeId, second.scopeId);
  assert.equal(f.store.read(f.store.issue(f.instance, f.evidence)).scopeId, local.scopeId);
});

test("断开、绑定代次、管理员和实例变化后旧句柄失效，重核原会话可恢复原请求范围", () => {
  const f = fixture();
  const first = f.store.issue(f.instance, f.evidence), original = f.store.read(first);
  f.bindings[0].instance = {};
  assert.throws(() => f.store.read(first), { code: "COLLABORATION_CONTEXT_EXPIRED" });
  const restored = f.store.issue(f.bindings[0].instance, f.evidence);
  assert.equal(f.store.read(restored).scopeId, original.scopeId);
  f.bindings[0].bindingVersion = "binding-2";
  assert.throws(() => f.store.read(restored), { code: "COLLABORATION_CONTEXT_EXPIRED" });
  const rebound = f.store.issue(f.bindings[0].instance, f.evidence);
  assert.notEqual(f.store.read(rebound).scopeId, original.scopeId);
  f.bindings[0].managerAid = "other-manager.agentid.cn";
  assert.throws(() => f.store.read(rebound), { code: "COLLABORATION_CONTEXT_EXPIRED" });
  const current = f.store.issue(f.bindings[0].instance, f.evidence);
  f.store.revokePlugin("workbuddy");
  assert.throws(() => f.store.read(current), { code: "COLLABORATION_CONTEXT_EXPIRED" });
  const disconnected = f.store.issue(f.bindings[0].instance, f.evidence);
  f.bindings.length = 0;
  assert.throws(() => f.store.read(disconnected), { code: "COLLABORATION_CONTEXT_EXPIRED" });
});

test("入站父请求按原生执行会话隔离，读取和结果查询不产生新调用链", () => {
  const f = fixture();
  f.bindings[0].selfAid = b;
  const chain = deriveCollaborationChain({ selfAid: a, targetAid: b, requestId: "incoming", now: Date.now() });
  const parent = { requestId: "incoming", chain };
  const first = f.store.issue(f.instance, f.evidence, { parent });
  const snapshot = f.store.read(first);
  assert.deepEqual(snapshot.parent, parent);
  assert.equal(f.store.read(first).scopeId, snapshot.scopeId);
  assert.deepEqual(f.store.read(first).parent, parent);
  parent.chain.ancestors.push(c);
  assert.deepEqual(f.store.read(first).parent!.chain.ancestors, [a]);
  const other = f.store.issue(f.instance, f.evidence, { parent: { requestId: "incoming-other", chain: snapshot.parent!.chain } });
  assert.notEqual(f.store.read(other).scopeId, snapshot.scopeId);
});


test("截止控制正常释放会清理计时器和上游监听，不触发业务取消", async t => {
  const upstream = new AbortController();
  const originalSet = globalThis.setTimeout, originalClear = globalThis.clearTimeout;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  t.mock.method(globalThis, "setTimeout", ((callback: (...args: any[]) => void, ms?: number, ...args: any[]) => {
    const timer = originalSet(callback, ms, ...args); timers.add(timer); return timer;
  }) as typeof setTimeout);
  t.mock.method(globalThis, "clearTimeout", ((timer: ReturnType<typeof setTimeout>) => { timers.delete(timer); originalClear(timer); }) as typeof clearTimeout);
  try {
    const chain = deriveCollaborationChain({ selfAid: a, targetAid: b, requestId: "cleanup", now: Date.now() });
    const deadline = collaborationDeadlineSignal(chain, upstream.signal);
    assert.equal(typeof deadline.dispose, "function");
    assert.equal(timers.size, 1);
    assert.equal(getEventListeners(upstream.signal, "abort").length, 1);
    deadline.dispose(); deadline.dispose();
    assert.equal(timers.size, 0);
    assert.equal(getEventListeners(upstream.signal, "abort").length, 0);
    assert.equal(deadline.signal.aborted, false);
    upstream.abort(new Error("已完成后的上游取消"));
    assert.equal(deadline.signal.aborted, false);
  } finally { for (const timer of timers) originalClear(timer); }
});
