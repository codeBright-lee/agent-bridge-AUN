import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import test from "node:test";
import { OwnedProfileSync } from "../src-ts/plugins/aun/owned-profiles";
import { addOwnerContact } from "../src-ts/plugins/aun/owner-directory";
import { AunPlugin, type AunSdk } from "../src-ts/plugins/aun";

const owner = "owner.agentid.cn", aid = "worker.agentid.cn";
const event = { aid, etag: '"v1"', event_id: "event-1" };

function directoryStorage() {
  let bytes: Uint8Array | undefined, version = 0, writes = 0;
  let fail = false, conflicts = 0;
  return {
    storage: {
      async stat() { if (!bytes) throw Object.assign(new Error("不存在"), { code: "ENOENT" }); return { version, size: bytes.length }; },
      async mkdir() {},
      async readBytes() { return bytes!; },
      async writeBytes(_path: string, next: Uint8Array, options: any) {
        assert.equal(options.expectedVersion, version);
        if (fail) throw new Error("写入失败");
        if (conflicts-- > 0) { version++; throw Object.assign(new Error("版本冲突"), { code: 409 }); }
        bytes = next; version++; writes++; return { version };
      },
    },
    snapshot: () => JSON.parse(Buffer.from(bytes!).toString("utf8")),
    change(change: (value: any) => void) {
      const value = JSON.parse(Buffer.from(bytes!).toString("utf8"));
      change(value);
      const canonical = (v: any): string => Array.isArray(v) ? `[${v.map(canonical).join(",")}]` : v && typeof v === "object" ? `{${Object.keys(v).sort().map(key => `${JSON.stringify(key)}:${canonical(v[key])}`).join(",")}}` : JSON.stringify(v);
      const { owner, entries, groups, blocked_aids } = value;
      value.content_digest = createHash("sha256").update(canonical({ owner, entries, groups, blocked_aids })).digest("hex");
      bytes = Buffer.from(JSON.stringify(value)); version++;
    },
    writes: () => writes,
    fail: (value: boolean) => { fail = value; },
    conflict: () => { conflicts = 1; },
  };
}

test("名片资料刷新同步用途字段，缺失用途时清理旧投影", async () => {
  const f = directoryStorage();
  await addOwnerContact(f.storage, aid, owner);
  const profile = { name: "工作助手", type: "agent", signedAt: 1793894400, etag: '"v1"', description: "代码阅读", exttype: "desktop-bridge", tags: ["代码", "246"] };
  await addOwnerContact(f.storage, aid, owner, Date.now(), profile);
  assert.equal(f.snapshot().entries[0].description, profile.description);
  assert.equal(f.snapshot().entries[0].exttype, profile.exttype);
  assert.deepEqual(f.snapshot().entries[0].tags, profile.tags);
  await addOwnerContact(f.storage, aid, owner, Date.now(), { name: profile.name, type: profile.type, signedAt: 1793894401, etag: '"v2"' });
  assert.equal("description" in f.snapshot().entries[0], false);
  assert.equal("exttype" in f.snapshot().entries[0], false);
  assert.equal("tags" in f.snapshot().entries[0], false);
});

test("名片资料刷新保留名称、备注及权限，重复 ETag 不写入", async () => {
  const f = directoryStorage();
  await addOwnerContact(f.storage, aid, owner);
  const profile = { name: "工作助手", type: "agent", signedAt: 1793894400, etag: '"v1"' };
  await addOwnerContact(f.storage, aid, owner, Date.now(), profile);
  assert.equal(f.snapshot().entries[0].name, "工作助手");
  assert.equal(f.snapshot().entries[0].agent_md_signed_at, profile.signedAt);
  assert.equal(f.snapshot().entries[0].agent_md_etag, profile.etag);
  const before = f.writes();
  await addOwnerContact(f.storage, aid, owner, Date.now(), profile);
  assert.equal(f.writes(), before);
  f.conflict();
  await addOwnerContact(f.storage, aid, owner, Date.now(), { ...profile, etag: '"v2"' });
  assert.equal(f.snapshot().entries[0].agent_md_etag, '"v2"');
});

test("名片更新不覆盖手工备注和拒绝权限，不复活屏蔽联系人", async () => {
  const f = directoryStorage();
  await addOwnerContact(f.storage, aid, owner);
  f.change(value => Object.assign(value.entries[0], { name: "我的助手", remark: "手工备注", allow_pa_use: false, extra: "保留", bridge_route: { host_aliases: ["246"], custom_route_note: "保留" } }));
  const profile = { name: "公开名片名称", type: "agent", signedAt: 1793894400, etag: '"v1"' };
  await addOwnerContact(f.storage, aid, owner, Date.now(), profile);
  assert.equal(f.snapshot().entries[0].name, "我的助手");
  assert.equal(f.snapshot().entries[0].remark, "手工备注");
  assert.equal(f.snapshot().entries[0].allow_pa_use, false);
  assert.equal(f.snapshot().entries[0].extra, "保留");
  assert.deepEqual(f.snapshot().entries[0].bridge_route, { host_aliases: ["246"], custom_route_note: "保留" });
  f.change(value => { value.entries = []; value.total = 0; value.blocked_aids = [{ target_type: "aid", target_id: aid }]; });
  const before = f.writes();
  await addOwnerContact(f.storage, aid, owner, Date.now(), profile);
  assert.equal(f.writes(), before);
  assert.deepEqual(f.snapshot().entries, []);
});

test("资料事件先持久入队，失败重开后可重试，重复事件不再执行", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-owned-")), file = join(root, "events.json");
  try {
    const first = await OwnedProfileSync.open(file, async () => {
      assert.equal(JSON.parse(await readFile(file, "utf8")).entries[0].pending, true);
      throw new Error("Storage 暂不可用");
    });
    await assert.rejects(first.handle(owner, event), /Storage/);
    assert.equal(first.pending, 1);
    await first.close();
    let count = 0;
    const second = await OwnedProfileSync.open(file, async () => { count++; });
    await second.retry();
    await second.handle(owner, event);
    assert.equal(count, 1);
    assert.equal(second.pending, 0);
    await second.close();
    const third = await OwnedProfileSync.open(file, async () => { count++; });
    await third.handle(owner, event);
    assert.equal(count, 1);
    await third.close();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("资料账本损坏时拒绝覆盖", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-owned-")), file = join(root, "events.json");
  try {
    await writeFile(file, '{"version":1,"entries":[{}]}');
    await assert.rejects(OwnedProfileSync.open(file, async () => {}), /账本/);
    assert.equal(await readFile(file, "utf8"), '{"version":1,"entries":[{}]}');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("首次入队写盘失败保留内存待办，恢复后先持久化再重试", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-owned-disk-")), file = join(root, "events.json");
  let calls = 0;
  const sync = await OwnedProfileSync.open(file, async () => {
    assert.equal(JSON.parse(await readFile(file, "utf8")).entries[0].pending, true);
    calls++;
  });
  try {
    await mkdir(file);
    await assert.rejects(sync.handle(owner, event));
    assert.equal(calls, 0, "尚未持久化时不能写远端名录");
    assert.equal(sync.pending, 1);
    await rm(file, { recursive: true });
    await sync.retry();
    assert.equal(calls, 1);
    assert.equal(sync.pending, 0);
  } finally { await sync.close(); await rm(root, { recursive: true, force: true }); }
});

test("Owner 专用连接在 connect 前订阅且不接管聊天，关闭清理订阅", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-owned-plugin-"));
  const handlers = new Map<string, (value: any) => any>();
  const connections: string[] = [], unsubscribed: string[] = [];
  const f = directoryStorage();
  let currentOwner = owner;
  let invalidDescription = false;
  const sdk = {
    AIDStore: class {
      list() { return { ok: true, data: { identities: [{ aid: owner }] } }; }
      load(target: string) { return { ok: target === owner, data: { aid: target } }; }
      async resolve(target: string) { return { ok: true, data: {
        agent_md: { aid: target, content: `---\naid: ${target}\ntype: agent\nname: 新名称\ndescription: ${invalidDescription ? 42 : "桌面任务桥接"}\nexttype: desktop-bridge\ntags: [桌面, "246"]\nowner: ${currentOwner}\nownership:\n  statement:\n    owner_aid: ${currentOwner}\n    sub_aid: ${target}\n---\n`, etag: event.etag, signature: { timestamp: 1793894400 }, verification: { status: "verified" } },
        ownership: { status: "consensus", sub_aid: target, owner_aid: currentOwner, cached: false },
      } }; }
      close() {}
    },
    AUNClient: class {
      storage = f.storage;
      constructor(readonly identity: string) {}
      on(name: string, handler: (value: any) => any) { handlers.set(name, handler); return { unsubscribe() { unsubscribed.push(name); } }; }
      async connect() { assert.ok(handlers.has("owned_agentmd.changed")); connections.push(this.identity); }
      async checkOwnershipConsensus() { return {}; }
      async close() {}
      async call() {}
    },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { async publish() { assert.fail("资料通知不能路由到聊天"); } } });
  try {
    await plugin.activate({ dataDir: root, config: { owner_watch_aids: [owner] }, logger: { info() {}, warn() {}, error() {} }, pluginStatus: () => "ready", callPlugin: async () => ({ text: "" }), http: { register() {}, unregister() {} } });
    assert.deepEqual(connections, [owner]);
    assert.equal(handlers.has("message.received"), false);
    await handlers.get("owned_agentmd.changed")!(event);
    assert.equal(f.snapshot().entries[0].agent_md_etag, event.etag);
    assert.equal(f.snapshot().entries[0].description, "桌面任务桥接");
    assert.equal(f.snapshot().entries[0].exttype, "desktop-bridge");
    assert.deepEqual(f.snapshot().entries[0].tags, ["桌面", "246"]);
    assert.deepEqual((await plugin.health()).details?.aids, []);
    assert.deepEqual((await plugin.health()).details?.ownerWatchAids, [owner]);
    const before = f.writes();
    invalidDescription = true;
    await assert.rejects(handlers.get("owned_agentmd.changed")!({ ...event, event_id: "invalid-description" }), /description 类型无效/);
    assert.equal(f.writes(), before, "非法名片字段不能清理或覆盖原用途");
    assert.equal(f.snapshot().entries[0].exttype, "desktop-bridge");
    invalidDescription = false;
    currentOwner = "newowner.agentid.cn";
    await handlers.get("owned_agentmd.changed")!({ ...event, event_id: "after-transfer" });
    assert.equal(f.writes(), before, "归属转移后不能继续写旧 Owner 名录");
  } finally { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); }
  assert.ok(unsubscribed.includes("owned_agentmd.changed"));
});

test("资料恢复或 Owner 关闭失败不影响普通聊天启停及 HTTP 清理", async t => {
  for (const failure of ["retry", "client", "store"]) {
    await t.test(failure, async t => {
      const root = await mkdtemp(join(tmpdir(), "aun-owned-cleanup-"));
      const closed: string[] = [];
      let disposed = 0, unregistered = false;
      if (failure === "retry") t.mock.method(OwnedProfileSync.prototype, "retry", async () => { throw new Error("完成账本写盘失败"); });
      const sdk = {
        AIDStore: class {
          list() { return { ok: true, data: { identities: [{ aid }, { aid: owner }] } }; }
          constructor(readonly options: { slotId?: string }) {}
          load(target: string) { return { ok: true, data: { aid: target } }; }
          async close() {
            closed.push(this.options.slotId ?? "normal-store");
            if (failure === "store" && this.options.slotId) throw new Error("Owner Store 关闭失败");
          }
        },
        AUNClient: class {
          constructor(readonly identity: string) {}
          on() { return { unsubscribe() {} }; }
          async connect() {}
          async close() {
            closed.push(this.identity);
            if (failure === "client" && this.identity === owner) throw new Error("Owner 连接关闭失败");
          }
        },
      } as unknown as AunSdk;
      const plugin = new AunPlugin({ sdk, ingress: { async publish() {} } });
      try {
        await plugin.activate({ dataDir: root, config: { created_aids: [aid], owner_watch_aids: [owner], bindings: { [aid]: "workbuddy" } }, logger: { info() {}, warn() {}, error() {} }, pluginStatus: () => "ready", callPlugin: async () => ({ text: "" }),
          http: { register() { return () => { disposed++; }; }, unregister() { unregistered = true; } } });
        assert.deepEqual((await plugin.health()).details?.aids, [aid]);
        await plugin.deactivate("stop");
        assert.ok(closed.includes(aid), "普通聊天连接仍须关闭");
        assert.ok(closed.includes("normal-store"), "普通 Store 仍须关闭");
        assert.ok(closed.includes("mab-owned-profiles"), "Owner Store 仍须关闭");
        assert.ok(disposed > 0);
        assert.equal(unregistered, true);
      } finally { t.mock.restoreAll(); await rm(root, { recursive: true, force: true }); }
    });
  }
});

test("Owner 连接失败后的关闭错误不掩盖原始连接原因", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-owned-connect-"));
  const warnings: string[] = [];
  const sdk = {
    AIDStore: class { list() { return { ok: true, data: { identities: [{ aid: owner }] } }; } load(target: string) { return { ok: true, data: { aid: target } }; } close() {} },
    AUNClient: class {
      on() { return { unsubscribe() {} }; }
      async connect() { throw new Error("连接被服务器拒绝"); }
      async close() { throw new Error("连接关闭失败"); }
    },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { async publish() {} } });
  try {
    await plugin.activate({ dataDir: root, config: { owner_watch_aids: [owner] }, logger: { info() {}, warn(message, fields) { warnings.push(`${message} ${JSON.stringify(fields)}`); }, error() {} }, pluginStatus: () => "ready", callPlugin: async () => ({ text: "" }), http: { register() {}, unregister() {} } });
    assert.ok(warnings.some(message => message.includes("Owner 资料监听连接失败") && message.includes("连接被服务器拒绝")));
    assert.ok(warnings.some(message => message.includes("连接关闭失败")));
  } finally { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); }
});
