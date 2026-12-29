import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import test from "node:test";
import { addOwnerBridgeRemark, BridgeDirectoryError } from "../src-ts/plugins/aun/owner-directory";
import { parseBridgeCommand, resolveBridgeDirectory } from "../src-ts/plugins/aun/bridge-discovery";
import { AunPlugin } from "../src-ts/plugins/aun";

const owner = "owner.agentid.cn";
const self = "calleragent.agentid.cn", bridge = "bridge246.agentid.cn";
const description = "246 主机的桌面桥接，支持 /abhelp、/ablist --json 和 /abcall workbuddy。";

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  const record = value as Record<string, unknown>;
  return "{" + Object.keys(record).sort().map(key => JSON.stringify(key) + ":" + canonical(record[key])).join(",") + "}";
}

function directory(entries: Record<string, unknown>[]): Record<string, any> {
  const value: Record<string, any> = {
    schema_version: 3, scope: "contacts", source_revision: "r1", source_observed_at_ms: 1, updated_at_ms: 1,
    owner: { aid: owner, name: "Owner" }, entries, total: entries.length, groups: [], group_total: 0, blocked_aids: [],
  };
  value.content_digest = createHash("sha256").update(canonical(entries)).digest("hex");
  return value;
}

function bridgeEntry(aid = bridge, text = description): Record<string, any> {
  return { aid, name: "bridge246", remark: "246桌面桥接", description: text, owner_aid: owner, type: "agent", ownership_status: "owned" };
}

function commandFixture(entries: Record<string, unknown>[] = [bridgeEntry()]) {
  const value = directory(entries), calls: Array<{ action: string; aid?: string }> = [];
  let authenticated = true, targetOwner = owner, signedDescription = description, signedName = "bridge246 桌面桥接", readFailure = false, signature = "verified";
  let afterTargetRead: (() => void) | undefined;
  let writable = false, version = 1;
  const online: Record<string, boolean> = {};
  const storage = {
    async stat() { return { version }; },
    async readBytes() { return Buffer.from(JSON.stringify(value)); },
    async writeBytes(_path: string, bytes: Uint8Array, options: { expectedVersion: number }) {
      calls.push({ action: "write" });
      if (!writable) throw new Error("发现期间不能写联系人");
      if (options.expectedVersion !== version) throw Object.assign(new Error("版本冲突"), { code: 409 });
      Object.assign(value, JSON.parse(Buffer.from(bytes).toString("utf8")));
      return { version: ++version };
    },
    lowlevel: { async call(_method: string, options: Record<string, unknown> = {}) {
      calls.push({ action: "directory" });
      if (readFailure) throw new Error("Storage 暂不可读");
      const bytes = Buffer.from(JSON.stringify(value));
      return { ...options, version, size_bytes: bytes.length, content: bytes.toString("base64"), sha256: createHash("sha256").update(bytes).digest("hex") };
    } },
  };
  const client = {
    storage,
    async checkOwnershipConsensus() { throw new Error("由 SDK resolve fixture 返回共识"); },
    async call(method: string) {
      if (method === "message.query_online") return { online };
      if (method === "storage.check_access") return { allowed: writable };
      calls.push({ action: "message" });
      throw new Error("发现期间不能发消息");
    },
  };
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
      const content = ["---", "aid: " + aid, "type: agent", "name: " + JSON.stringify(signedName), "description: " + JSON.stringify(signedDescription),
        "owner: " + currentOwner, "ownership:", "  statement:", "    owner_aid: " + currentOwner, "    sub_aid: " + aid, "---", ""].join("\n");
      return { ok: true, data: {
        agent_md: { aid, verification: { status: aid === self ? "verified" : signature }, content },
        ownership: { status: "consensus", sub_aid: aid, owner_aid: currentOwner, cached: false, lock: "locked" },
      } };
    },
  };
  return {
    value, calls, online,
    bind(aid: string) { internal.bindings[aid] = "manager"; },
    changeVersion() { version++; },
    change(change: (value: Record<string, any>) => void) { change(value); value.content_digest = createHash("sha256").update(canonical(value.entries)).digest("hex"); },
    ownership(next: string) { targetOwner = next; },
    description(next: string) { signedDescription = next; },
    name(next: string) { signedName = next; },
    unverified() { signature = "invalid"; },
    afterTargetRead(hook: () => void) { afterTargetRead = hook; },
    deny() { authenticated = false; },
    unreadable() { readFailure = true; },
    allowRemarkWrite() { writable = true; },
    async run(args = ["resolve", "--host", "246", "--self", self]) {
      const request = Object.assign((async function* () { yield Buffer.from(JSON.stringify({ protocolVersion: 1, argv: ["bridge", ...args] })); })(), { socket: { remoteAddress: "127.0.0.1" } });
      const response = Object.assign(new EventEmitter(), { statusCode: 0, writableEnded: false, body: undefined as any, setHeader() {}, end(content: string) { this.writableEnded = true; this.body = JSON.parse(content); } });
      await internal.runCommand(request, response);
      return response;
    },
  };
}

test("Bridge 从标准 Owner 备注定位，签名用途使用标准 description", () => {
  const value = directory([
    bridgeEntry(),
    { ...bridgeEntry("bridge2460.agentid.cn", "2460 主机的桌面桥接"), name: "2460 桌面桥接", remark: "2460桌面桥接" },
    { aid: "worker246.agentid.cn", name: "代码助手 246", description: "246 主机的代码助手", owner_aid: owner, type: "agent", ownership_status: "owned" },
  ]);
  assert.equal(resolveBridgeDirectory(value, owner, " ２４６ ").aid, bridge);
  assert.throws(() => resolveBridgeDirectory(value, owner, "246-备用"), (error: unknown) => error instanceof BridgeDirectoryError && error.code === "BRIDGE_NOT_REGISTERED");
  assert.equal("exttype" in value.entries[0], false);
  assert.equal("bridge_route" in value.entries[0], false);
});

test("标准名称或 Owner 备注提供路由，签名 description 提供用途", () => {
  const entry = bridgeEntry();
  const value = directory([entry]);
  assert.equal(resolveBridgeDirectory(value, owner, "246").aid, bridge);
  entry.remark = "";
  entry.name = "bridge246 桌面桥接";
  assert.equal(resolveBridgeDirectory(value, owner, "246").aid, bridge);
  entry.remark = "246桌面桥接";
  entry.description = "代码助手";
  assert.throws(() => resolveBridgeDirectory(value, owner, "246"), (error: unknown) => error instanceof BridgeDirectoryError && error.code === "BRIDGE_PURPOSE_MISMATCH");
  entry.remark = "";
  entry.name = "通用桌面桥接";
  assert.throws(() => resolveBridgeDirectory(value, owner, "246"), (error: unknown) => error instanceof BridgeDirectoryError && error.code === "BRIDGE_NOT_REGISTERED");
});

test("名称中的数字主机别名不误匹配更长编号，名称相同的多个桥接返回歧义", () => {
  const value = directory([bridgeEntry(), { ...bridgeEntry("bridge1246.agentid.cn"), name: "bridge1246 桌面桥接", remark: "" }, { ...bridgeEntry("bridge2460.agentid.cn"), name: "bridge2460 桌面桥接", remark: "" }]);
  value.entries[0].remark = "";
  assert.equal(resolveBridgeDirectory(value, owner, "246").aid, bridge);
  value.entries.push({ ...bridgeEntry("another.agentid.cn"), name: "246 桌面桥接", remark: "" });
  assert.throws(() => resolveBridgeDirectory(value, owner, "246"), (error: unknown) => error instanceof BridgeDirectoryError && error.code === "BRIDGE_AMBIGUOUS");
});

test("没有 Owner 备注时按标准名称发现，最新签名名称不一致时等待名录同步", async () => {
  const f = commandFixture([{ ...bridgeEntry(), name: "bridge246 桌面桥接", remark: "" }]);
  assert.equal((await f.run()).body.data.aid, bridge);
  f.name("bridge225 桌面桥接");
  const changed = await f.run();
  assert.equal(changed.body.data.code, "BRIDGE_PURPOSE_MISMATCH");
  assert.equal(f.calls.filter(call => ["message", "write"].includes(call.action)).length, 0);
});

test("Bridge CLI 只读完整跨页名录，只核验唯一目标且不发送聊天", async () => {
  const f = commandFixture([...Array.from({ length: 45 }, (_, index) => ({ aid: "normal" + index + ".agentid.cn", name: "普通助手 246", owner_aid: owner, type: "agent", ownership_status: "owned" })), bridgeEntry()]);
  const before = JSON.stringify(f.value);
  const result = await f.run();
  assert.equal(result.body.ok, true, result.body.message);
  assert.equal(result.body.data.aid, bridge);
  assert.equal(result.body.data.ownerAid, owner);
  assert.equal(result.body.data.source.contentDigest, f.value.content_digest);
  assert.equal(result.body.data.verification.purpose, "signed-description");
  assert.deepEqual(f.calls.filter(call => call.action === "resolve").map(call => call.aid), [self, bridge]);
  assert.equal(f.calls.filter(call => ["message", "write"].includes(call.action)).length, 0);
  assert.equal(JSON.stringify(f.value), before);
});

test("Bridge 命令解析备注登记与只读定位，不再支持撤销自定义路由", async () => {
  assert.deepEqual(parseBridgeCommand(["resolve", "--host", "２４６", "--self", owner]), { action: "resolve", hostAlias: "246", selfAid: owner });
  assert.throws(() => parseBridgeCommand(["resolve", "--host", "246"]), /需要 --self/);
  assert.throws(() => parseBridgeCommand(["resolve", "--host", "246", "--self", owner, "--json", "--format", "json"]), /参数无效/);
  assert.deepEqual(parseBridgeCommand(["register", bridge, "--alias", "246桌面桥接", "--self", owner]), { action: "register", aid: bridge, alias: "246桌面桥接", selfAid: owner });
  assert.throws(() => parseBridgeCommand(["unregister", bridge, "--self", owner]), /aba aun bridge/);
});

test("Bridge 多候选、屏蔽、内部范围和缺少用途时不猜测目标", async t => {
  for (const [label, change, code] of [
    ["多候选", (f: ReturnType<typeof commandFixture>) => f.change(value => { value.entries.push(bridgeEntry("bridge-other.agentid.cn")); value.total++; }), "BRIDGE_AMBIGUOUS"],
    ["屏蔽", (f: ReturnType<typeof commandFixture>) => f.change(value => { value.entries = []; value.total = 0; value.blocked_aids = [{ target_type: "aid", target_id: bridge }]; }), "BRIDGE_NOT_REGISTERED"],
    ["未核实内部归属", (f: ReturnType<typeof commandFixture>) => f.change(value => { value.entries[0].ownership_status = "unknown"; }), "BRIDGE_NOT_REGISTERED"],
    ["其他 Owner", (f: ReturnType<typeof commandFixture>) => f.change(value => { value.entries[0].owner_aid = "otherowner.agentid.cn"; }), "BRIDGE_NOT_REGISTERED"],
    ["缺少用途", (f: ReturnType<typeof commandFixture>) => f.change(value => { value.entries[0].description = "246 主机的代码助手"; }), "BRIDGE_PURPOSE_MISMATCH"],
  ] as const) await t.test(label, async () => {
    const f = commandFixture(); change(f);
    const result = await f.run();
    assert.equal(result.body.ok, false);
    assert.equal(result.body.data.code, code);
    assert.deepEqual(f.calls.filter(call => call.action === "resolve").map(call => call.aid), [self]);
    assert.equal(f.calls.filter(call => ["message", "write"].includes(call.action)).length, 0);
  });
});

test("Owner 内部归属不依赖 allow_pa_use，也不改变联系人权限", async () => {
  const f = commandFixture();
  f.change(value => { value.entries[0].allow_pa_use = false; });
  const result = await f.run();
  assert.equal(result.body.ok, true, result.body.message);
  assert.equal(f.value.entries[0].allow_pa_use, false);
});

test("当前名片归属、签名或描述变化时拒绝返回旧资料", async t => {
  for (const [label, change, code] of [
    ["归属变化", (f: ReturnType<typeof commandFixture>) => f.ownership("newowner.agentid.cn"), "BRIDGE_OWNERSHIP_UNCONFIRMED"],
    ["用途变化", (f: ReturnType<typeof commandFixture>) => f.description("246 主机的代码助手"), "BRIDGE_PURPOSE_MISMATCH"],
    ["描述尚未同步", (f: ReturnType<typeof commandFixture>) => f.description("246 主机的新桌面桥接"), "BRIDGE_PURPOSE_MISMATCH"],
    ["签名无效", (f: ReturnType<typeof commandFixture>) => f.unverified(), "BRIDGE_OWNERSHIP_UNCONFIRMED"],
  ] as const) await t.test(label, async () => {
    const f = commandFixture(); change(f);
    const result = await f.run();
    assert.equal(result.body.ok, false);
    assert.equal(result.body.data.code, code);
  });
});

test("核验期间 contacts 改变时不返回旧目标，即使声明摘要未变", async () => {
  const f = commandFixture();
  f.afterTargetRead(() => { f.value.entries[0] = bridgeEntry("bridge-other.agentid.cn"); });
  const result = await f.run();
  assert.equal(result.body.ok, false);
  assert.equal(result.body.data.code, "DIRECTORY_CHANGED");
  assert.equal(f.calls.filter(call => ["message", "write"].includes(call.action)).length, 0);
});

test("读取失败、无匹配和管理鉴权拒绝分别报告", async () => {
  const unreadable = commandFixture(); unreadable.unreadable();
  assert.equal((await unreadable.run()).body.data.code, "DIRECTORY_READ_FAILED");
  assert.equal((await commandFixture([]).run()).body.data.code, "BRIDGE_NOT_REGISTERED");
  const unauthenticated = commandFixture(); unauthenticated.deny();
  const denied = await unauthenticated.run();
  assert.equal(denied.statusCode, 403);
  assert.equal(denied.body.data.code, "MANAGEMENT_AUTH_REQUIRED");
  assert.deepEqual(unauthenticated.calls, []);
});

test("Owner 备注登记只追加标准 remark，条件版本重试保留并发联系人", async () => {
  let value = directory([{ ...bridgeEntry(), remark: "原有备注", allow_pa_use: false, extra: "保留" }]);
  let version = 3, writes = 0;
  const storage = {
    async stat() { return { version }; },
    async readBytes() { return Buffer.from(JSON.stringify(value)); },
    async writeBytes(_path: string, bytes: Uint8Array, options: Record<string, unknown>) {
      assert.equal(options.expectedVersion, version);
      writes++;
      if (writes === 1) {
        value.entries.push({ aid: "concurrent.agentid.cn", name: "并发联系人" });
        value.total++; version++;
        throw Object.assign(new Error("版本冲突"), { code: 409 });
      }
      value = JSON.parse(Buffer.from(bytes).toString("utf8")); version++;
      return { version };
    },
    lowlevel: { async call(_method: string, options: Record<string, unknown> = {}) {
      const bytes = Buffer.from(JSON.stringify(value));
      return { ...options, version, size_bytes: bytes.length, content: bytes.toString("base64"), sha256: createHash("sha256").update(bytes).digest("hex") };
    } },
  };
  const before = JSON.parse(JSON.stringify(value.entries[0]));
  const verify = async (entry: Record<string, any>) => { assert.equal(entry.description, description); return description; };
  const result = await addOwnerBridgeRemark(storage, bridge, owner, "246桌面桥接", verify);
  assert.equal(result.changed, true);
  assert.equal(result.confirmedByReadback, true);
  assert.equal(writes, 2);
  assert.deepEqual(value.entries[0], { ...before, remark: "原有备注, 246桌面桥接" });
  assert.equal(value.entries[1].aid, "concurrent.agentid.cn");
  assert.equal("exttype" in value.entries[0], false);
  assert.equal("bridge_route" in value.entries[0], false);
  const again = await addOwnerBridgeRemark(storage, bridge, owner, "246桌面桥接", verify);
  assert.equal(again.changed, false);
  assert.equal(writes, 2);
  assert.equal(resolveBridgeDirectory(value, owner, "246").aid, bridge);
});

test("备注登记的签名用途核验失败时不写 Owner Storage", async () => {
  const value = directory([{ ...bridgeEntry(), remark: "原有备注" }]);
  let writes = 0;
  const storage = {
    async stat() { return { version: 1 }; },
    async readBytes() { return Buffer.from(JSON.stringify(value)); },
    async writeBytes() { writes++; return {}; },
    lowlevel: { async call(_method: string, options: Record<string, unknown> = {}) {
      const bytes = Buffer.from(JSON.stringify(value));
      return { ...options, version: 1, size_bytes: bytes.length, content: bytes.toString("base64"), sha256: createHash("sha256").update(bytes).digest("hex") };
    } },
  };
  await assert.rejects(addOwnerBridgeRemark(storage, bridge, owner, "246桌面桥接", async () => { throw new BridgeDirectoryError("BRIDGE_PURPOSE_MISMATCH", "签名用途不匹配"); }), /签名用途不匹配/);
  assert.equal(writes, 0);
  assert.equal(value.entries[0].remark, "原有备注");
});

test("登记 CLI 仅允许已认证 Owner 追加标准备注，普通 Caller 不能写", async () => {
  const args = ["register", bridge, "--alias", "246桌面桥接", "--self", owner];
  const f = commandFixture([{ ...bridgeEntry(), remark: "原备注" }]);
  f.allowRemarkWrite();
  const response = await f.run(args);
  assert.equal(response.body.ok, true, response.body.message);
  assert.equal(f.value.entries[0].remark, "原备注, 246桌面桥接");
  assert.equal(f.calls.filter(call => call.action === "write").length, 1);
  assert.equal(f.calls.filter(call => call.action === "message").length, 0);
  const caller = commandFixture();
  const denied = await caller.run(["register", bridge, "--alias", "246桌面桥接", "--self", self]);
  assert.equal(denied.body.data.code, "BRIDGE_OWNERSHIP_UNCONFIRMED");
  assert.equal(caller.calls.filter(call => call.action === "write").length, 0);
});

test("既有长备注不阻止追加，连续版本冲突返回明确错误", async () => {
  const f = commandFixture([{ ...bridgeEntry(), remark: "原".repeat(300) }]);
  f.allowRemarkWrite();
  const result = await f.run(["register", bridge, "--alias", "246桌面桥接", "--self", owner]);
  assert.equal(result.body.ok, true, result.body.message);
  assert.equal(f.value.entries[0].remark, `${"原".repeat(300)}, 246桌面桥接`);
  let writes = 0;
  const value = directory([{ ...bridgeEntry(), remark: "原备注" }]);
  const storage = {
    async stat() { return { version: 1 }; },
    async readBytes() { return Buffer.from(JSON.stringify(value)); },
    async writeBytes(): Promise<Record<string, unknown>> { writes++; throw Object.assign(new Error("版本冲突"), { code: 409 }); },
  };
  await assert.rejects(addOwnerBridgeRemark(storage, bridge, owner, "246桌面桥接", async () => description), (error: unknown) => error instanceof BridgeDirectoryError && error.code === "DIRECTORY_CONFLICT");
  assert.equal(writes, 3);
});

test("Owner 登记同步签名用途，保留原权限且不重复追加已有备注", async () => {
  const entry = { ...bridgeEntry(), description: "旧资料", remark: "246桌面桥接", allow_pa_use: false };
  const f = commandFixture([entry]);
  f.allowRemarkWrite();
  const response = await f.run(["register", bridge, "--alias", "246桌面桥接", "--self", owner]);
  assert.equal(response.body.ok, true, response.body.message);
  assert.deepEqual(f.value.entries[0], { ...entry, description });
  const again = await f.run(["register", bridge, "--alias", "246桌面桥接", "--self", owner]);
  assert.equal(again.body.data.changed, false);
  assert.equal(f.calls.filter(call => call.action === "write").length, 1);
});

test("清理只预览当前 Owner 的桥接，拒绝无权限、在线、已绑定或状态未知的整批移除", async () => {
  const other = "bridge-other.agentid.cn";
  const f = commandFixture([bridgeEntry(), bridgeEntry(other), { ...bridgeEntry("bridge-foreign.agentid.cn"), owner_aid: self }]);
  const args = ["cleanup", "--self", self];
  f.online[bridge] = false;
  const preview = await f.run(args);
  assert.deepEqual(preview.body.data.eligible, [bridge]);
  assert.equal(preview.body.data.bridges.length, 2);
  assert.equal((await f.run([...args, "--remove", bridge])).statusCode, 403);
  f.allowRemarkWrite();
  const batch = [...args, "--remove", bridge, "--remove", other];
  assert.equal((await f.run(batch)).statusCode, 409);
  f.online[other] = true;
  assert.equal((await f.run(batch)).statusCode, 409);
  f.online[other] = false;
  f.bind(other);
  assert.equal((await f.run(batch)).statusCode, 409);
  assert.equal((await f.run([...args, "--remove", bridge, "--remove", bridge])).statusCode, 400);
  assert.equal(f.calls.filter(call => call.action === "write").length, 0);
});

test("清理重新校验归属、在线状态及名录版本，成功后回读并保留其他联系人", async () => {
  const kept = bridgeEntry("bridge-live.agentid.cn");
  const f = commandFixture([bridgeEntry(), kept]);
  const args = ["cleanup", "--self", self, "--remove", bridge];
  f.allowRemarkWrite();
  f.online[bridge] = false;
  f.online[kept.aid] = true;
  f.ownership("another.agentid.cn");
  assert.equal((await f.run(args)).statusCode, 409);
  f.ownership(owner);
  f.afterTargetRead(() => { f.online[bridge] = true; });
  assert.equal((await f.run(args)).statusCode, 409);
  assert.equal(f.calls.filter(call => call.action === "write").length, 0);
  f.online[bridge] = false;
  f.afterTargetRead(() => f.changeVersion());
  assert.equal((await f.run(args)).body.data.code, "DIRECTORY_CONFLICT");
  f.afterTargetRead(() => {});
  const result = await f.run(args);
  assert.equal(result.body.ok, true, result.body.message);
  assert.deepEqual(result.body.data.removed, [bridge]);
  assert.equal(result.body.data.version, 3);
  assert.deepEqual(f.value.entries, [kept]);
  assert.equal(f.value.total, 1);
  assert.equal(f.value.content_digest, f.value.source_revision);
});
