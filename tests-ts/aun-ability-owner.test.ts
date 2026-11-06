import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { OwnerProof } from "../src-ts/plugins/aun/ability-owner";

const now = Date.parse("2026-11-02T12:00:00.000Z");
const provider = "local.agentid.cn";
const owner = "owner.agentid.cn";
const session = { id: "management-session-1", expiresAt: now + 60 * 60_000 };

test("挑战记录仅保留 nonce 的 SHA256，不保存原始 nonce", () => {
  const proofs = new OwnerProof({ now: () => now });
  const challenge = proofs.start(session, provider, owner);
  const records = [...(Reflect.get(proofs, "entries") as Map<string, Record<string, unknown>>).values()];
  assert.equal(JSON.stringify(records).includes(challenge.nonce), false);
  assert.equal(records[0].nonceHash, createHash("sha256").update(challenge.nonce).digest("hex"));
  assert.equal(proofs.accept(provider, owner, challenge.nonce, true), true);
  assert.equal(records[0].nonceHash, undefined);
});

test("随机挑战经 Owner 认证加密回投后只验证对应管理会话，nonce 仅接受一次", () => {
  const proofs = new OwnerProof({ now: () => now });
  const first = proofs.start(session, provider, owner);
  const second = proofs.start({ ...session, id: "management-session-2" }, provider, owner);
  assert.match(first.nonce, /^[0-9a-f]{64}$/);
  assert.notEqual(first.nonce, second.nonce);
  assert.equal(first.expiresAt, session.expiresAt);
  assert.equal(proofs.verified(session, provider, owner), false);
  assert.equal(proofs.accept(provider, owner, first.nonce, true), true);
  assert.equal(proofs.accept(provider, owner, first.nonce, true), false);
  assert.equal(proofs.verified(session, provider, owner), true);
});

test("未认证、未加密或 Provider 与 Owner 不符的回投不消费挑战", () => {
  const proofs = new OwnerProof({ now: () => now });
  const challenge = proofs.start(session, provider, owner);
  assert.equal(proofs.accept(provider, undefined, challenge.nonce, true), false);
  assert.equal(proofs.accept(provider, "", challenge.nonce, true), false);
  assert.equal(proofs.accept(provider, owner, challenge.nonce, false), false);
  assert.equal(proofs.accept(provider, "other.agentid.cn", challenge.nonce, true), false);
  assert.equal(proofs.accept("other.agentid.cn", owner, challenge.nonce, true), false);
  assert.equal(proofs.verified(session, provider, owner), false);
  assert.equal(proofs.accept(provider, owner, challenge.nonce, true), true);
});

test("证明不可供其他管理会话、Provider 或 Owner 共用", () => {
  const proofs = new OwnerProof({ now: () => now });
  const challenge = proofs.start(session, provider, owner);
  assert.equal(proofs.accept(provider, owner, challenge.nonce, true), true);
  assert.equal(proofs.verified({ ...session, id: "management-session-2" }, provider, owner), false);
  assert.equal(proofs.verified(session, "other.agentid.cn", owner), false);
  assert.equal(proofs.verified(session, provider, "other.agentid.cn"), false);
});

test("Owner 确认通知最多等待 12 小时，截止前可确认、边界时失效", () => {
  let clock = now;
  const proofs = new OwnerProof({ now: () => clock });
  const longSession = { ...session, expiresAt: now + 24 * 60 * 60_000 };
  const challenge = proofs.start(longSession, provider, owner);
  assert.equal(challenge.expiresAt, now + 12 * 60 * 60_000);
  clock = challenge.expiresAt - 1;
  assert.equal(proofs.acceptConfirmation(provider, owner, "确认", true), true);
  clock = now;
  const next = proofs.start(longSession, provider, owner);
  clock = next.expiresAt;
  assert.equal(proofs.acceptConfirmation(provider, owner, "确认", true), false);
  assert.equal(proofs.accept(provider, owner, next.nonce, true), false);
  assert.equal(proofs.verified(longSession, provider, owner), false);
});

test("Owner 证明从成功回投起十分钟有效且不会被查询续期", () => {
  let clock = now;
  const proofs = new OwnerProof({ now: () => clock });
  const challenge = proofs.start(session, provider, owner);
  clock += 9 * 60_000;
  assert.equal(proofs.accept(provider, owner, challenge.nonce, true), true);
  clock += 5 * 60_000;
  assert.equal(proofs.verified(session, provider, owner), true);
  clock += 5 * 60_000;
  assert.equal(proofs.verified(session, provider, owner), false);
  assert.equal(proofs.accept(provider, owner, challenge.nonce, true), false);
});

test("待确认 Owner 通知只接受加密的严格确认回复并且只能消费一次", () => {
  const proofs = new OwnerProof({ now: () => now });
  proofs.start(session, provider, owner);
  proofs.start({ ...session, id: "management-session-2" }, provider, owner);
  assert.equal(proofs.acceptConfirmation(provider, owner, "确认", true), true);
  assert.equal(proofs.acceptConfirmation(provider, owner, "确认", true), false);
  assert.equal(proofs.acceptConfirmation(provider, owner, "确认 ", true), false);
});

test("Owner 通知确认拒绝未加密消息、错误 Owner 和没有待确认的消息", () => {
  const proofs = new OwnerProof({ now: () => now });
  proofs.start(session, provider, owner);
  assert.equal(proofs.acceptConfirmation(provider, owner, "确认", false), false);
  assert.equal(proofs.acceptConfirmation(provider, "other.agentid.cn", "确认", true), false);
  assert.equal(proofs.acceptConfirmation(provider, owner, "好的", true), false);
  assert.equal(proofs.acceptConfirmation("other.agentid.cn", owner, "确认", true), false);
});

test("可判断 Provider 是否存在待确认的 Owner 通知", () => {
  const proofs = new OwnerProof({ now: () => now });
  const hasPending = (proofs as any).hasPendingConfirmation.bind(proofs);
  assert.equal(hasPending(provider), false);
  proofs.start(session, provider, owner);
  assert.equal(hasPending(provider), true);
  assert.equal(hasPending("other.agentid.cn"), false);
  assert.equal(proofs.acceptConfirmation(provider, owner, "确认", true), true);
  assert.equal(hasPending(provider), false);
});

test("挑战与证明都不超过原管理会话的过期时间", () => {
  let clock = now;
  const proofs = new OwnerProof({ now: () => clock });
  const shortSession = { id: session.id, expiresAt: now + 60_000 };
  const challenge = proofs.start(shortSession, provider, owner);
  assert.equal(challenge.expiresAt, shortSession.expiresAt);
  clock += 30_000;
  assert.equal(proofs.accept(provider, owner, challenge.nonce, true), true);
  assert.equal(proofs.verified(shortSession, provider, owner), true);
  clock = shortSession.expiresAt;
  assert.equal(proofs.verified({ ...shortSession, expiresAt: session.expiresAt }, provider, owner), false);
});

test("已失效的管理会话不能继续使用或发起 Owner 证明", () => {
  const proofs = new OwnerProof({ now: () => now });
  const challenge = proofs.start(session, provider, owner);
  assert.equal(proofs.accept(provider, owner, challenge.nonce, true), true);
  assert.equal(proofs.verified({ ...session, expiresAt: now }, provider, owner), false);
  assert.throws(() => proofs.start({ ...session, expiresAt: now }, provider, owner), /会话/);
  assert.throws(() => proofs.start({ ...session, expiresAt: Number.NaN }, provider, owner), /会话/);
  assert.throws(() => proofs.start({ ...session, id: "" }, provider, owner), /会话/);
  assert.throws(() => proofs.start(session, "", owner), /AID/);
  assert.throws(() => proofs.start(session, provider, ""), /AID/);
});

test("重新发起同一会话的挑战替换旧挑战并撤销旧证明", () => {
  const proofs = new OwnerProof({ now: () => now });
  const first = proofs.start(session, provider, owner);
  const second = proofs.start(session, provider, owner);
  assert.equal(proofs.accept(provider, owner, first.nonce, true), false);
  assert.equal(proofs.accept(provider, owner, second.nonce, true), true);
  const third = proofs.start(session, provider, owner);
  assert.equal(proofs.verified(session, provider, owner), false);
  assert.equal(proofs.accept(provider, owner, third.nonce, true), true);
});

test("policy 改变可以按 Provider 清除挑战与证明，重载可以全部清除", () => {
  const proofs = new OwnerProof({ now: () => now });
  const first = proofs.start(session, provider, owner);
  const pending = proofs.start({ ...session, id: "management-session-2" }, provider, owner);
  const other = proofs.start(session, "other.agentid.cn", owner);
  assert.equal(proofs.accept(provider, owner, first.nonce, true), true);
  assert.equal(proofs.accept("other.agentid.cn", owner, other.nonce, true), true);
  proofs.clear(provider);
  assert.equal(proofs.verified(session, provider, owner), false);
  assert.equal(proofs.accept(provider, owner, pending.nonce, true), false);
  assert.equal(proofs.verified(session, "other.agentid.cn", owner), true);
  proofs.clear();
  assert.equal(proofs.verified(session, "other.agentid.cn", owner), false);
});

test("挑战与证明共享数量上限，过期后释放容量", () => {
  let clock = now;
  const proofs = new OwnerProof({ now: () => clock });
  for (let index = 0; index < 1024; index++) {
    const challenge = proofs.start({ ...session, id: `management-session-${index}` }, provider, owner);
    if (index % 2 === 0) assert.equal(proofs.accept(provider, owner, challenge.nonce, true), true);
  }
  assert.throws(() => proofs.start({ ...session, id: "overflow-session" }, provider, owner), /上限/);
  assert.doesNotThrow(() => proofs.start({ ...session, id: "management-session-1" }, provider, owner));
  clock += 10 * 60_000;
  assert.doesNotThrow(() => proofs.start({ ...session, id: "overflow-session" }, provider, owner));
});
