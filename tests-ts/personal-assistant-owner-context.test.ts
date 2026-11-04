import assert from "node:assert/strict";
import { test } from "node:test";
import { createOwnerContextStore } from "../src-ts/plugins/personal-assistant/owner-context";

async function fixture(responses: (args: string[], calls: number) => unknown) {
  const calls: Array<{ aid: string; path: string; options?: unknown }> = [];
  return {
    ecPath: "/不存在/ec",
    readAunFile: async (aid: string, path: string, options?: unknown) => {
      const count = calls.length;
      calls.push({ aid, path, options });
      const value = responses(["fs", "cat", `${aid}:${path}`, "--format", "json"], count) as { text: string };
      return value.text;
    },
    args: async () => calls,
    cleanup: async () => {},
  };
}

test("固定 Owner AID 和规范路径经 reader 读取，ec 不存在仍将内容标记为参考资料", async () => {
  const fake = await fixture(() => ({ command: "cat", binary: false, text: "仅供参考" }));
  try {
    const store = createOwnerContextStore({ ownerAid: "owner.agentid.cn", path: "/profile/context.md", ttlMs: 1000, ...fake, ...{ sourceAid: "self.agentid.cn" } });
    const result = await store.get();
    assert.equal(result.content, "仅供参考");
    assert.equal(result.status, "fresh");
    assert.equal(result.trust, "reference_only");
    assert.deepEqual(await fake.args(), [{ aid: "owner.agentid.cn", path: "/profile/context.md", options: { maxBytes: 256 * 1024, timeoutMs: 15_000, sourceAid: "self.agentid.cn" } }]);
  } finally { await fake.cleanup(); }
});

test("TTL 内复用缓存，refresh 强制读取新值", async () => {
  let now = 10_000;
  const fake = await fixture((_args, calls) => ({ command: "cat", binary: false, text: `版本${calls + 1}` }));
  try {
    const store = createOwnerContextStore({ ownerAid: "owner.agentid.cn", path: "/profile/context.md", ttlMs: 1000, ...fake, now: () => now });
    assert.equal((await store.get()).content, "版本1");
    now += 500;
    const cached = await store.get();
    assert.equal(cached.content, "版本1");
    assert.equal(cached.status, "cached");
    assert.equal(cached.ageMs, 500);
    assert.equal((await store.refresh()).content, "版本2");
    assert.equal((await fake.args()).length, 2);
  } finally { await fake.cleanup(); }
});

test("刷新失败保留上次成功值并标记 stale", async () => {
  let now = 10_000;
  const fake = await fixture((_args, calls) => {
    if (calls === 0) return { command: "cat", binary: false, text: "最后一次有效资料" };
    throw new Error("读取失败");
  });
  try {
    const store = createOwnerContextStore({ ownerAid: "owner.agentid.cn", path: "/profile/context.md", ttlMs: 1000, ...fake, now: () => now });
    const first = await store.get();
    now += 1500;
    const stale = await store.get();
    assert.equal(first.content, stale.content);
    assert.equal(stale.status, "stale");
    assert.equal(stale.ageMs, 1500);
    assert.equal((await fake.args()).length, 2);
  } finally { await fake.cleanup(); }
});

test("拒绝无效 AID、非绝对或非规范路径及无效 TTL", async () => {
  const fake = await fixture(() => ({ command: "cat", binary: false, text: "unused" }));
  try {
    for (const options of [
      { ownerAid: "bad aid", path: "/profile/context.md", ttlMs: 1000 },
      { ownerAid: "owner.agentid.cn", path: "profile/context.md", ttlMs: 1000 },
      { ownerAid: "owner.agentid.cn", path: "/profile/../secret.md", ttlMs: 1000 },
      { ownerAid: "owner.agentid.cn", path: "/profile/context.md", ttlMs: 0 },
    ]) {
      assert.throws(() => createOwnerContextStore({ ...options, ...fake } as never));
    }
  } finally { await fake.cleanup(); }
});

test("拒绝超限文本，且不缓存无效读取", async () => {
  let now = 10_000;
  const fake = await fixture((_args, calls) => ({ command: "cat", binary: false, text: calls === 0 ? "ok" : "过长" }));
  try {
    const store = createOwnerContextStore({ ownerAid: "owner.agentid.cn", path: "/profile/context.md", ttlMs: 1000, maxBytes: 3, ...fake, now: () => now });
    assert.equal((await store.get()).content, "ok");
    now += 2000;
    assert.equal((await store.get()).content, "ok");
    assert.equal((await fake.args()).length, 2);
  } finally { await fake.cleanup(); }
});
