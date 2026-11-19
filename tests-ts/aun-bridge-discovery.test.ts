import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import test from "node:test";
import { BridgeDirectoryError, OWNER_CONTACTS_PATH, updateOwnerBridgeRoute } from "../src-ts/plugins/aun/owner-directory";
import { parseBridgeCommand, resolveBridgeDirectory } from "../src-ts/plugins/aun/bridge-discovery";
import { AunPlugin } from "../src-ts/plugins/aun";

const owner = "owner.agentid.cn";
const self = "calleragent.agentid.cn", bridge = "bridge246.agentid.cn";

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
}

function digest(directory: Record<string, unknown>): string {
  const payload = { owner: directory.owner, entries: directory.entries, groups: directory.groups, blocked_aids: directory.blocked_aids };
  return createHash("sha256").update(canonical(payload)).digest("hex");
}

function directory(entries: Record<string, unknown>[]): Record<string, any> {
  const value: Record<string, any> = {
    schema_version: 3, scope: "contacts", source_revision: "r1", source_observed_at_ms: 1, updated_at_ms: 1,
    owner: { aid: owner, name: "Owner" }, entries, total: entries.length, groups: [], group_total: 0, blocked_aids: [],
  };
  value.content_digest = digest(value);
  return value;
}

function bridgeEntry(aid = bridge, aliases = ["246"]): Record<string, any> {
  return { aid, name: aid, owner_aid: owner, type: "agent", exttype: "desktop-bridge", allow_pa_use: true, bridge_route: { host_aliases: aliases } };
}

function commandFixture(entries: Record<string, unknown>[] = [bridgeEntry()]) {
  const value = directory(entries), calls: Array<{ action: string; aid?: string }> = [];
  let authenticated = true, targetOwner = owner, purpose = "desktop-bridge", readFailure = false;
  let afterTargetRead: (() => void) | undefined;
  let version = 1, conflicts = 0, writeTimeout = false;
  const storage = {
    async stat(_path: string, options: Record<string, unknown>) { calls.push({ action: "stat", aid: String(options.owner) }); return { version }; },
    async readBytes(_path: string, options: Record<string, unknown>) { calls.push({ action: "read", aid: String(options.owner) }); return Buffer.from(JSON.stringify(value)); },
    async writeBytes(_path: string, bytes: Uint8Array, options: Record<string, unknown>) {
      calls.push({ action: "write", aid: String(options.owner) });
      assert.equal(options.expectedVersion, version);
      if (conflicts-- > 0) {
        value.entries.push({ aid: "concurrent.agentid.cn", name: "并发联系人", owner_aid: owner, type: "agent", allow_pa_use: true });
        value.total++; value.content_digest = digest(value); version++;
        throw Object.assign(new Error("Storage 版本冲突"), { code: 409 });
      }
      Object.assign(value, JSON.parse(Buffer.from(bytes).toString("utf8"))); version++;
      if (writeTimeout) throw new Error("写入回包超时");
      return { version };
    },
    lowlevel: { async call(_method: string, options: Record<string, unknown>) {
      calls.push({ action: "directory" });
      if (readFailure) throw new Error("Storage 暂不可读");
      const bytes = Buffer.from(JSON.stringify(value));
      return { ...options, version, size_bytes: bytes.length, content: bytes.toString("base64"), sha256: createHash("sha256").update(bytes).digest("hex") };
    } },
  };
  const client = { storage, async checkOwnershipConsensus() { throw new Error("由 SDK resolve fixture 返回共识"); }, async call() { calls.push({ action: "message" }); throw new Error("发现期间不能发消息"); } };
  const plugin = new AunPlugin(), internal = plugin as any;
  internal.acceptingMessages = true;
  internal.context = { managementActor: () => authenticated ? "local" : undefined };
  internal.clients.set(self, { client });
  internal.ownerClients.set(owner, { client });
  internal.store = {
    async resolve(aid: string) {
      calls.push({ action: "resolve", aid });
      if (aid === bridge) afterTargetRead?.();
      const currentOwner = aid === self ? owner : targetOwner;
      return { ok: true, data: {
        agent_md: { aid, verification: { status: "verified" }, content: `---\naid: ${aid}\ntype: agent\nexttype: ${aid === self ? "caller" : purpose}\nowner: ${currentOwner}\nownership:\n  statement:\n    owner_aid: ${currentOwner}\n    sub_aid: ${aid}\n---\n` },
        ownership: { status: "consensus", sub_aid: aid, owner_aid: currentOwner, cached: false },
      } };
    },
  };
  return {
    value, calls,
    change(change: (value: Record<string, any>) => void) { change(value); value.content_digest = digest(value); },
    ownership(next: string) { targetOwner = next; },
    purpose(next: string) { purpose = next; },
    afterTargetRead(hook: () => void) { afterTargetRead = hook; },
    deny() { authenticated = false; },
    unreadable() { readFailure = true; },
    conflict() { conflicts = 1; },
    timeout() { writeTimeout = true; },
    async run(args = ["resolve", "--host", "246", "--self", self]) {
      const request = Object.assign((async function* () { yield Buffer.from(JSON.stringify({ protocolVersion: 1, argv: ["bridge", ...args] })); })(), { socket: { remoteAddress: "127.0.0.1" } });
      const response = Object.assign(new EventEmitter(), { statusCode: 0, writableEnded: false, body: undefined as any, setHeader() {}, end(content: string) { this.writableEnded = true; this.body = JSON.parse(content); } });
      await internal.runCommand(request, response);
      return response;
    },
  };
}

test("Bridge 解析只按用途和完整别名精确匹配，不因名称相似命中", () => {
  const value = directory([
    { aid: "bridge246.agentid.cn", name: "办公桥 246", owner_aid: owner, type: "agent", exttype: "desktop-bridge", allow_pa_use: true, bridge_route: { host_aliases: ["246", "办公电脑246"] } },
    { aid: "bridge-other.agentid.cn", name: "办公桥 246 备用", owner_aid: owner, type: "agent", exttype: "desktop-bridge", allow_pa_use: true, bridge_route: { host_aliases: ["246-备用"] } },
    { aid: "worker246.agentid.cn", name: "代码助手 246", owner_aid: owner, type: "agent", allow_pa_use: true, bridge_route: { host_aliases: ["246"] } },
  ]);
  assert.equal(resolveBridgeDirectory(value, owner, " ２４６ ").aid, "bridge246.agentid.cn");
  assert.throws(() => resolveBridgeDirectory(value, owner, "246-备"), (error: unknown) => error instanceof BridgeDirectoryError && error.code === "BRIDGE_NOT_REGISTERED");
  value.blocked_aids = [{ target_type: "aid", target_id: "bridge246.agentid.cn" }];
  value.content_digest = digest(value);
  assert.throws(() => resolveBridgeDirectory(value, owner, "246"), (error: unknown) => error instanceof BridgeDirectoryError && error.code === "BRIDGE_PURPOSE_MISMATCH");
});

test("Bridge 别名冲突拒绝覆盖其他路由，并支持条件版本撤销", async () => {
  let value = directory([
    { aid: "bridge246.agentid.cn", name: "桥", remark: "保留", owner_aid: owner, type: "agent", exttype: "desktop-bridge", allow_pa_use: true },
    { aid: "bridge225.agentid.cn", name: "另一座桥", owner_aid: owner, type: "agent", exttype: "desktop-bridge", allow_pa_use: true, bridge_route: { host_aliases: ["225"] } },
  ]);
  let version = 4;
  const storage = {
    async stat(path: string) { assert.equal(path, OWNER_CONTACTS_PATH); return { version }; },
    async readBytes() { return Buffer.from(JSON.stringify(value)); },
    async writeBytes(_path: string, bytes: Uint8Array, options: Record<string, unknown>) { assert.equal(options.expectedVersion, version); value = JSON.parse(Buffer.from(bytes).toString("utf8")); version++; return { version }; },
  };
  await assert.rejects(updateOwnerBridgeRoute(storage, "bridge246.agentid.cn", owner, ["225"]), (error: unknown) => error instanceof BridgeDirectoryError && error.code === "BRIDGE_ALIAS_CONFLICT");
  const registered = await updateOwnerBridgeRoute(storage, "bridge246.agentid.cn", owner, ["246", "办公电脑246"]);
  assert.equal(registered.changed, true);
  assert.equal(value.entries[0].remark, "保留");
  assert.deepEqual(value.entries[0].bridge_route.host_aliases, ["246", "办公电脑246"]);
  await updateOwnerBridgeRoute(storage, "bridge246.agentid.cn", owner, undefined);
  assert.equal("bridge_route" in value.entries[0], false);
});

test("Bridge 命令解析要求显式 self 和完整别名", () => {
  assert.deepEqual(parseBridgeCommand(["register", "bridge246.agentid.cn", "--alias", "246", "--self", owner, "--json"]), { action: "register", aid: "bridge246.agentid.cn", aliases: ["246"], selfAid: owner });
  assert.deepEqual(parseBridgeCommand(["resolve", "--host", "２４６", "--self", owner]), { action: "resolve", hostAlias: "246", selfAid: owner });
  assert.throws(() => parseBridgeCommand(["register", "bridge246.agentid.cn", "--alias", "246"]), /需要 --self/);
  assert.throws(() => parseBridgeCommand(["resolve", "--host", "246", "--self", owner, "--json", "--format", "json"]), /参数无效/);
});

test("Bridge CLI 读取完整跨页名录，只核验唯一目标且不发送聊天", async () => {
  const f = commandFixture([...Array.from({ length: 45 }, (_, i) => ({ aid: `normal${i}.agentid.cn`, name: "普通助手 246", owner_aid: owner, allow_pa_use: true, type: "agent" })), bridgeEntry()]);
  const result = await f.run();
  assert.equal(result.body.ok, true, result.body.message);
  assert.equal(result.body.data.aid, bridge);
  assert.equal(result.body.data.ownerAid, owner);
  assert.equal(result.body.data.source.contentDigest, f.value.content_digest);
  assert.deepEqual(f.calls.filter(call => call.action === "resolve").map(call => call.aid), [self, bridge]);
  assert.equal(f.calls.filter(call => call.action === "message").length, 0);
});

test("Bridge 路由已改指其他 AID 时，即使名录声明摘要未变也不返回旧目标", async () => {
  const f = commandFixture();
  f.afterTargetRead(() => { f.value.entries[0] = bridgeEntry("bridge-other.agentid.cn"); });
  const result = await f.run();
  assert.equal(result.body.ok, false);
  assert.equal(result.body.data.code, "DIRECTORY_CHANGED");
  assert.equal(f.calls.filter(call => call.action === "message").length, 0);
});

test("Bridge CLI 多候选、屏蔽、范围和用途变化时不猜测目标", async t => {
  for (const [label, change, code] of [
    ["多候选", (f: ReturnType<typeof commandFixture>) => f.change(value => { value.entries.push(bridgeEntry("bridge-other.agentid.cn")); value.total++; }), "BRIDGE_AMBIGUOUS"],
    ["屏蔽", (f: ReturnType<typeof commandFixture>) => f.change(value => { value.entries = []; value.total = 0; value.blocked_aids = [{ target_type: "aid", target_id: bridge }]; }), "BRIDGE_NOT_REGISTERED"],
    ["范围", (f: ReturnType<typeof commandFixture>) => f.change(value => { value.entries[0].allow_pa_use = false; }), "BRIDGE_NOT_REGISTERED"],
    ["用途未同步", (f: ReturnType<typeof commandFixture>) => f.change(value => { delete value.entries[0].exttype; }), "BRIDGE_PURPOSE_MISMATCH"],
  ] as const) await t.test(label, async () => {
    const f = commandFixture(); change(f);
    const result = await f.run();
    assert.equal(result.body.ok, false);
    assert.equal(result.body.data.code, code);
    assert.deepEqual(f.calls.filter(call => call.action === "resolve").map(call => call.aid), [self]);
    assert.equal(f.calls.filter(call => call.action === "message").length, 0);
  });
});

test("Bridge CLI 当前名片归属或用途变化时拒绝返回缓存路由", async t => {
  for (const [label, change, code] of [
    ["归属变化", (f: ReturnType<typeof commandFixture>) => f.ownership("newowner.agentid.cn"), "BRIDGE_OWNERSHIP_UNCONFIRMED"],
    ["用途变化", (f: ReturnType<typeof commandFixture>) => f.purpose("general-agent"), "BRIDGE_PURPOSE_MISMATCH"],
  ] as const) await t.test(label, async () => {
    const f = commandFixture(); change(f);
    const result = await f.run();
    assert.equal(result.body.ok, false);
    assert.equal(result.body.data.code, code);
  });
});

test("Bridge CLI 读取失败与零匹配分开报告，并保留管理鉴权", async () => {
  const unreadable = commandFixture(); unreadable.unreadable();
  const failed = await unreadable.run();
  assert.equal(failed.body.data.code, "DIRECTORY_READ_FAILED");
  const missing = await commandFixture([]).run();
  assert.equal(missing.body.data.code, "BRIDGE_NOT_REGISTERED");
  const unauthenticated = commandFixture(); unauthenticated.deny();
  const denied = await unauthenticated.run();
  assert.equal(denied.statusCode, 403);
  assert.equal(denied.body.data.code, "MANAGEMENT_AUTH_REQUIRED");
  assert.deepEqual(unauthenticated.calls, []);
});

test("Bridge 首次登记同时写入已验签用途及别名，CAS 重试保留并发联系人且重复登记幂等", async () => {
  const f = commandFixture();
  f.change(value => { delete value.entries[0].bridge_route; delete value.entries[0].exttype; value.entries[0].remark = "手工备注"; value.entries[0].unknown_field = "保留"; });
  f.conflict();
  const command = ["register", bridge, "--alias", "２４６", "--alias", "办公电脑246", "--self", owner];
  const result = await f.run(command);
  assert.equal(result.body.ok, true, result.body.message);
  assert.equal(result.body.data.changed, true);
  assert.equal(f.value.entries[0].remark, "手工备注");
  assert.equal(f.value.entries[0].unknown_field, "保留");
  assert.equal(f.value.entries[0].exttype, "desktop-bridge");
  assert.equal(f.value.entries[1].aid, "concurrent.agentid.cn");
  assert.deepEqual(f.value.entries[0].bridge_route.host_aliases, ["246", "办公电脑246"]);
  assert.ok(f.calls.filter(call => call.action === "write").every(call => call.aid === owner));
  const writes = f.calls.filter(call => call.action === "write").length;
  assert.equal(writes, 2);
  assert.equal((await f.run()).body.data.aid, bridge);
  const again = await f.run(command);
  assert.equal(again.body.data.changed, false);
  assert.equal(f.calls.filter(call => call.action === "write").length, writes);
  f.change(value => { value.entries[0].allow_pa_use = false; });
  const revoked = await f.run(["unregister", bridge, "--self", owner]);
  assert.equal(revoked.body.ok, true, revoked.body.message);
  assert.equal(f.value.entries.length, 2);
  assert.equal("bridge_route" in f.value.entries[0], false);
});

test("Bridge 写入超时后仅在完整回读确认相同路由时报告成功", async () => {
  const f = commandFixture(); f.timeout();
  const result = await f.run(["register", bridge, "--alias", "办公电脑246", "--self", owner]);
  assert.equal(result.body.ok, true, result.body.message);
  assert.equal(result.body.data.confirmedByReadback, true);
  assert.deepEqual(f.value.entries[0].bridge_route.host_aliases, ["办公电脑246"]);
  assert.equal(f.calls.filter(call => call.action === "write").length, 1);
});

test("Bridge 登记不借用普通本端身份、不开放范围且不复活屏蔽项", async t => {
  for (const [label, commandSelf, change, code] of [
    ["普通本端", self, (_f: ReturnType<typeof commandFixture>) => {}, "BRIDGE_OWNERSHIP_UNCONFIRMED"],
    ["关闭范围", owner, (f: ReturnType<typeof commandFixture>) => f.change(value => { value.entries[0].allow_pa_use = false; }), "BRIDGE_OUT_OF_SCOPE"],
    ["名片用途不符", owner, (f: ReturnType<typeof commandFixture>) => f.purpose("general-agent"), "BRIDGE_PURPOSE_MISMATCH"],
    ["屏蔽", owner, (f: ReturnType<typeof commandFixture>) => f.change(value => { value.entries = []; value.total = 0; value.blocked_aids = [{ target_type: "aid", target_id: bridge }]; }), "BRIDGE_BLOCKED"],
  ] as const) await t.test(label, async () => {
    const f = commandFixture(); change(f);
    const result = await f.run(["register", bridge, "--alias", "246", "--self", commandSelf]);
    assert.equal(result.body.ok, false);
    assert.equal(result.body.data.code, code);
    assert.equal(f.calls.filter(call => call.action === "write").length, 0);
  });
});
