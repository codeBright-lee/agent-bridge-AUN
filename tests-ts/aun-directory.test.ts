import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AunPlugin, type AunSdk } from "../src-ts/plugins/aun";
import { addOwnerContact, OWNER_CONTACTS_PATH } from "../src-ts/plugins/aun/owner-directory";

const self = "agentrouter.agentid.cn";
const owner = "owner.agentid.cn";
const contact = "test001.agentid.cn";

async function fixture(options: { localOwner?: boolean; publicOwner?: boolean; multiple?: boolean; status?: string; declaredOwner?: string; verified?: boolean; bindStatus?: string; authenticated?: boolean; bindError?: boolean; legacyCore?: boolean; noDeclaredOwner?: boolean; unverifiedAids?: string[]; unboundStoreAid?: string; ownershipReadError?: boolean; disconnectDuringResolve?: boolean; disconnectDuringBind?: boolean; ownerAid?: string } = {}) {
  const root = await mkdtemp(join(tmpdir(), "aun-directory-cli-"));
  let bytes: Uint8Array | undefined;
  let version = 0;
  const calls: Array<{ action: string; aid?: string; options?: any }> = [];
  const storage = {
    async stat(_path: string, opts: any) {
      calls.push({ action: "stat", options: opts });
      if (!bytes) throw Object.assign(new Error("名录不存在"), { code: "ENOENT" });
      return { size: bytes.length, version, type: "file" };
    },
    async readBytes(_path: string, opts: any) { calls.push({ action: "read", options: opts }); return bytes!.slice(opts.offset ?? 0, opts.limit === undefined ? undefined : (opts.offset ?? 0) + opts.limit); },
    async writeBytes(_path: string, value: Uint8Array) { bytes = value; version++; calls.push({ action: "write" }); return { version }; },
    async mkdir() {},
    lowlevel: { async call(method: string, opts: any): Promise<Record<string, unknown>> {
      calls.push({ action: "read", options: { ...opts, owner: opts.owner_aid } });
      assert.equal(method, "storage.get_object");
      assert.equal(opts.consistency, "authoritative");
      return { ...opts, exists: Boolean(bytes), version, size_bytes: bytes?.length, content: Buffer.from(bytes!).toString("base64"), sha256: createHash("sha256").update(bytes!).digest("hex") };
    } },
  };
  await addOwnerContact(storage, contact, options.ownerAid ?? owner);
  calls.length = 0;
  let status = options.status ?? "consensus";
  let activeResponse: EventEmitter | undefined;
  const routes = new Map<string, any>();
  const sdk = {
    AIDStore: class {
      list() { return { ok: true, data: { identities: [self, ...(options.localOwner ? [owner] : []), ...(options.multiple ? ["second.agentid.cn"] : []), ...(options.unboundStoreAid ? [options.unboundStoreAid] : [])].map(aid => ({ aid })) } }; }
      load(aid: string) { return { ok: aid !== owner || options.localOwner === true || options.publicOwner === true, data: { aid } }; }
      async register() { calls.push({ action: "register" }); throw new Error("不应重新注册"); }
      async resolve(aid: string, opts: any) {
        calls.push({ action: "resolve", aid, options: opts });
        if (options.disconnectDuringResolve) activeResponse?.emit("close");
        if (options.ownershipReadError) return { ok: false, error: { code: "forbidden", message: "读取归属被拒绝" } };
        const declared = options.noDeclaredOwner ? undefined : options.declaredOwner ?? options.ownerAid ?? owner;
        return { ok: true, data: {
          agent_md: { aid, content: `---\naid: ${aid}\ntype: agent\n${status === "unbound" || !declared ? "" : `owner: ${declared}\nownership:\n  statement:\n    owner_aid: ${declared}\n    sub_aid: ${aid}\n`}---\n`, verification: { status: options.verified === false || options.unverifiedAids?.includes(aid) ? "invalid" : "verified" } },
          ownership: { status, sub_aid: aid, owner_aid: status === "consensus" ? declared : null, checked_at: Date.now(), cached: false },
        } };
      }
      close() {}
    },
    AUNClient: class {
      storage = storage;
      constructor(readonly aid: string) { calls.push({ action: "client", aid }); }
      on() { return { unsubscribe() {} }; }
      async connect(opts?: any) { calls.push({ action: "connect", aid: this.aid, options: opts }); }
      async close() { calls.push({ action: "close", aid: this.aid }); }
      async call() {}
      async checkOwnershipConsensus() { return { status }; }
      async bindOwneraid(aid: string) { calls.push({ action: "bind", aid }); if (options.disconnectDuringBind) activeResponse?.emit("close"); if (options.bindError) throw Object.assign(new Error("Owner 请求被远端拒绝"), { stringCode: "forbidden", code: 403 }); status = options.bindStatus ?? "single_sided"; return { status: "completed", operation_id: "request-1" }; }
      async bindLocalSubaid(sub: { aid: string }) { calls.push({ action: "bindLocal", aid: sub.aid }); status = options.bindStatus ?? "consensus"; return { status: "completed", operation_id: "local-1" }; }
    },
  } as unknown as AunSdk;
  const bindings = { [self]: "workbuddy", ...(options.multiple ? { "second.agentid.cn": "dsh" } : {}) };
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  await plugin.activate({ dataDir: root, config: { created_aids: Object.keys(bindings), bindings, owner_aid: "untrusted-config.agentid.cn" },
    logger: { info() {}, warn() {}, error() {} }, pluginStatus: () => "ready", callPlugin: async () => ({ text: "" }), ...(options.legacyCore ? {} : { managementActor: () => options.authenticated === false ? undefined : ("local" as const) }),
    http: { register(route: any) { routes.set(`${route.method} ${route.path}`, route.handler); return () => undefined; }, unregister() {} } });
  calls.length = 0;
  return {
    calls, plugin, storage,
    setBytes(value: Uint8Array) { bytes = value; version++; },
    changeDirectory(change: (directory: any) => void) {
      const directory = JSON.parse(Buffer.from(bytes!).toString("utf8"));
      change(directory);
      const canonical = (value: any): string => Array.isArray(value) ? `[${value.map(canonical).join(",")}]`
        : value && typeof value === "object" ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}` : JSON.stringify(value);
      const { owner, personal_assistant, entries, groups, blocked_aids } = directory;
      directory.content_digest = createHash("sha256").update(canonical({ owner, ...(personal_assistant === undefined ? {} : { personal_assistant }), entries, groups, blocked_aids })).digest("hex");
      bytes = Buffer.from(JSON.stringify(directory)); version++;
    },
    async run(argv: string[], remoteAddress = "127.0.0.1") {
      const request = (async function* () { yield Buffer.from(JSON.stringify({ protocolVersion: 1, argv })); })();
      Object.assign(request, { socket: { remoteAddress } });
      const response = Object.assign(new EventEmitter(), { statusCode: 0, writableEnded: false, body: undefined as any, setHeader() {}, end(body: string) { this.writableEnded = true; this.body = JSON.parse(body); } });
      activeResponse = response;
      await routes.get("POST /api/plugins/aun/commands")(request, response);
      return response;
    },
    async close() { await plugin.deactivate("stop"); await rm(root, { force: true, recursive: true }); },
  };
}

test("名录 show 使用指定身份与新鲜归属读取，查询不写入或借用 Owner 私钥", async () => {
  const f = await fixture({ localOwner: true });
  try {
    const result = await f.run(["directory", "show", contact, "--self", self]);
    assert.equal(result.statusCode, 200, result.body.message);
    assert.equal(result.body.data.entry.aid, contact);
    assert.equal(result.body.data.ownerAid, owner);
    const lookup = f.calls.find(item => item.action === "resolve")!;
    assert.equal(lookup.options.forceRefresh, undefined);
    assert.equal(lookup.options.ownershipTtlMs, 0);
    assert.ok(f.calls.some(item => item.action === "read" && item.options.owner === owner));
    assert.ok(f.calls.some(item => item.action === "read" && item.options.consistency === "authoritative"));
    assert.ok(f.calls.every(item => item.action !== "stat"));
    assert.ok(f.calls.every(item => !["write", "client", "register", "bind", "bindLocal"].includes(item.action)));
  } finally { await f.close(); }
});

test("根身份与联系人重复时保留联系人名称、备注及显式权限", async () => {
  const f = await fixture();
  try {
    f.changeDirectory(directory => {
      directory.personal_assistant = { aid: contact, name: "旧名称" };
      Object.assign(directory.entries[0], { name: "自定义名称", remark: "保留备注", allow_pa_use: false });
    });
    const result = await f.run(["directory", "show", "自定义名称"]);
    assert.equal(result.body.ok, true, result.body.message);
    assert.equal(result.body.data.entry.remark, "保留备注");
    assert.equal(result.body.data.entry.allow_pa_use, false);
  } finally { await f.close(); }
});

for (const [field, change] of [
  ["personal_assistant", (directory: any) => { directory.personal_assistant = "格式损坏"; }],
  ["name", (directory: any) => { directory.entries[0].name = 123; }],
  ["allow_pa_use", (directory: any) => { directory.entries[0].allow_pa_use = "false"; }],
] as const) {
  test(`摘要正确但 ${field} 格式损坏的名录被拒绝`, async () => {
    const f = await fixture();
    try {
      f.changeDirectory(change);
      const result = await f.run(["directory", "list"]);
      assert.equal(result.body.data.code, "DIRECTORY_INVALID");
      assert.ok(f.calls.every(item => item.action !== "write"));
    } finally { await f.close(); }
  });
}

test("名录 list 包含 Owner，分页，名称查询，并对未命中返回错误码", async () => {
  const f = await fixture();
  try {
    const first = await f.run(["directory", "list", "--limit", "1"]);
    assert.equal(first.body.data.entries.length, 1);
    assert.equal(first.body.data.total, 2);
    assert.equal(first.body.data.hasMore, true);
    const next = await f.run(["directory", "list", "--limit", "1", "--page", "2"]);
    assert.equal(next.body.data.entries[0].aid, contact);
    assert.equal(next.body.data.hasMore, false);
    const missing = await f.run(["directory", "show", "missing.agentid.cn"]);
    assert.equal(missing.body.ok, false);
    assert.equal(missing.body.data.code, "DIRECTORY_NOT_FOUND");
  } finally { await f.close(); }
});

test("多个连接不猜测 self，拒绝未连接身份和无效参数", async () => {
  const f = await fixture({ multiple: true });
  try {
    for (const args of [["list"], ["list", "--self", contact], ["list", "--self", self, "--limit", "101"], ["show", "--self", self]]) {
      const result = await f.run(["directory", ...args]);
      assert.equal(result.body.ok, false);
      assert.equal(result.body.data.code, "INVALID_REQUEST");
    }
    assert.equal(f.calls.length, 0);
  } finally { await f.close(); }
});

for (const options of [{ verified: false }, { status: "single_sided" }, { status: "unavailable" }]) {
  test(`名录不使用未经确认的 Owner：${JSON.stringify(options)}`, async () => {
    const f = await fixture(options);
    try {
      const result = await f.run(["directory", "list"]);
      assert.equal(result.body.ok, false);
      assert.ok(result.body.data.code.startsWith("OWNERSHIP_"));
      assert.ok(f.calls.every(item => item.action !== "read"));
    } finally { await f.close(); }
  });
}

test("非法摘要和超大名录不会被当成空名录，也不会覆盖远端内容", async () => {
  const f = await fixture();
  try {
    f.setBytes(Buffer.from('{"schema_version":2,"scope":"contacts","owner":{"aid":"owner.agentid.cn"},"entries":[],"groups":[],"blocked_aids":[],"total":0,"group_total":0,"content_digest":"bad"}'));
    assert.equal((await f.run(["directory", "list"])).body.data.code, "DIRECTORY_INVALID");
    f.setBytes(Buffer.alloc(128 * 1024 + 1));
    assert.equal((await f.run(["directory", "list"])).body.data.code, "OUTPUT_LIMIT");
    assert.ok(f.calls.every(item => item.action !== "write"));
  } finally { await f.close(); }
});

test("服务端声明摘要与本地重算不一致时仍读取权威 contacts", async () => {
  const f = await fixture();
  try {
    f.setBytes(Buffer.from(JSON.stringify({
      schema_version: 2,
      scope: "contacts",
      owner: { aid: owner, name: "Owner" },
      entries: [{ aid: contact, name: "测试联系人", owner_aid: owner, type: "agent", allow_pa_use: true }],
      total: 1,
      groups: [],
      group_total: 0,
      blocked_aids: [],
      content_digest: "0".repeat(64),
    })));
    const result = await f.run(["directory", "list"]);
    assert.equal(result.statusCode, 200, result.body.message);
    assert.equal(result.body.ok, true);
    assert.equal(result.body.data.total, 2);
  } finally { await f.close(); }
});

test("旧 AID 本地双边修复，不重新注册或改 Agent 绑定", async () => {
  const f = await fixture({ localOwner: true, status: "single_sided" });
  try {
    const result = await f.run(["repair-owner", self, "--owner", owner]);
    assert.equal(result.statusCode, 200, result.body.message);
    assert.equal(result.body.data.status, "repaired");
    assert.equal(result.body.data.directorySync.status, "synced");
    assert.equal(f.calls.filter(item => item.action === "bindLocal").length, 1);
    assert.ok(f.calls.every(item => item.action !== "register" && !(item.action === "close" && item.aid === self)));
    assert.equal(((await f.plugin.health()).details?.bindings as Record<string, string>)[self], "workbuddy");
  } finally { await f.close(); }
});

test("旧自身 Owner 通过同一身份标准绑定修复并保持 Agent 关联，重复修复不再签署", async () => {
  const f = await fixture({ ownerAid: self, status: "single_sided", bindStatus: "consensus" });
  try {
    const result = await f.run(["repair-owner", self, "--owner", self]);
    assert.equal(result.statusCode, 200, result.body.message);
    assert.equal(result.body.data.status, "repaired");
    assert.equal(result.body.data.ownership.owner_aid, self);
    assert.equal(result.body.data.directorySync.status, "synced");
    assert.equal(f.calls.filter(item => item.action === "bind" && item.aid === self).length, 1);
    assert.ok(f.calls.every(item => !["bindLocal", "register", "close"].includes(item.action)));
    const retried = await f.run(["repair-owner", self, "--owner", self]);
    assert.equal(retried.body.data.status, "repaired");
    assert.equal(f.calls.filter(item => item.action === "bind").length, 1);
    assert.equal(((await f.plugin.health()).details?.bindings as Record<string, string>)[self], "workbuddy");
  } finally { await f.close(); }
});

test("自身 Owner 修复签署完成仍为单边时保持 pending 且不写名录", async () => {
  const f = await fixture({ ownerAid: self, status: "single_sided" });
  try {
    const result = await f.run(["repair-owner", self, "--owner", self]);
    assert.equal(result.statusCode, 200, result.body.message);
    assert.equal(result.body.data.status, "pending");
    assert.equal(result.body.data.ownership.status, "single_sided");
    assert.ok(f.calls.every(item => !["bindLocal", "write"].includes(item.action)));
  } finally { await f.close(); }
});

test("SDK completed 但单边关系仍返回 pending，不同步名录", async () => {
  const f = await fixture({ status: "single_sided" });
  try {
    const result = await f.run(["repair-owner", self, "--owner", owner]);
    assert.equal(result.body.data.status, "pending");
    assert.equal(result.body.data.operationId, "request-1");
    assert.match(result.body.message, /等待.*Owner/);
    assert.ok(f.calls.every(item => !["write", "register", "bindLocal"].includes(item.action)));
  } finally { await f.close(); }
});

test("缓存的 Owner 公钥不触发本地双边修复，使用正式 Owner 请求", async () => {
  const f = await fixture({ publicOwner: true, status: "single_sided" });
  try {
    const result = await f.run(["repair-owner", self, "--owner", owner]);
    assert.equal(result.body.data.status, "pending");
    assert.ok(f.calls.some(item => item.action === "bind"));
    assert.ok(f.calls.every(item => item.action !== "bindLocal" && item.action !== "write"));
  } finally { await f.close(); }
});

test("同 Owner 共识修复幂等，不重复绑定；无本地 Owner 说明名录未同步", async () => {
  const f = await fixture();
  try {
    const result = await f.run(["repair-owner", self, "--owner", owner]);
    assert.equal(result.body.data.status, "repaired");
    assert.equal(result.body.data.directorySync.status, "not_synced");
    assert.ok(f.calls.every(item => !["bind", "bindLocal", "register"].includes(item.action)));
  } finally { await f.close(); }
});

test("远端拒绝归属修复保留具体 SDK 错误码与阶段", async () => {
  const f = await fixture({ status: "single_sided", bindError: true });
  try {
    const result = await f.run(["repair-owner", self, "--owner", owner]);
    assert.equal(result.body.ok, false);
    assert.equal(result.body.data.code, "forbidden");
    assert.equal(result.body.data.stage, "bind");
    assert.match(result.body.message, /远端拒绝/);
  } finally { await f.close(); }
});

test("名录读权限由 self 的 Storage 决定，拒绝时不切换本地 Owner", async () => {
  const f = await fixture({ localOwner: true });
  try {
    f.storage.lowlevel.call = async () => { throw Object.assign(new Error("当前身份无名录读取权限"), { code: 403, stringCode: "forbidden" }); };
    const result = await f.run(["directory", "list"]);
    assert.equal(result.body.data.code, "DIRECTORY_READ_FAILED");
    assert.equal(result.body.data.sdkCode, "forbidden");
    assert.ok(f.calls.every(item => item.action !== "client" && item.action !== "write"));
  } finally { await f.close(); }
});

test("目录与修复命令需要管理身份", async () => {
  const f = await fixture({ authenticated: false });
  try {
    for (const args of [["directory", "list"], ["repair-owner", self, "--owner", owner]]) {
      const result = await f.run(args);
      assert.equal(result.statusCode, 403);
      assert.equal(result.body.data.code, "MANAGEMENT_AUTH_REQUIRED");
    }
    assert.equal(f.calls.length, 0);
  } finally { await f.close(); }
});

test("旧核心未提供管理身份时仅允许 loopback 本机 CLI 管理命令", async () => {
  const f = await fixture({ legacyCore: true });
  try {
    const local = await f.run(["directory", "list"], "::ffff:127.0.0.1");
    assert.equal(local.statusCode, 200, local.body.message);
    const remote = await f.run(["directory", "list"], "192.168.31.141");
    assert.equal(remote.statusCode, 403);
    assert.equal(remote.body.data.code, "MANAGEMENT_AUTH_REQUIRED");
  } finally { await f.close(); }
});

test("新版核心提供的拒绝结果优先于 loopback fallback", async () => {
  const f = await fixture({ authenticated: false });
  try {
    const result = await f.run(["directory", "list"], "127.0.0.1");
    assert.equal(result.statusCode, 403);
    assert.equal(result.body.data.code, "MANAGEMENT_AUTH_REQUIRED");
  } finally { await f.close(); }
});

test("批量修复只处理已连接且已绑定的 AID，并按验签 Owner 同步名录", async () => {
  const f = await fixture({ localOwner: true, multiple: true, status: "single_sided", unboundStoreAid: "notbound.agentid.cn" });
  try {
    const result = await f.run(["repair-old-aids"]);
    assert.equal(result.statusCode, 200, result.body.message);
    assert.deepEqual(result.body.data.results.map((item: any) => item.aid), [self, "second.agentid.cn"]);
    assert.ok(result.body.data.results.every((item: any) => item.status === "repaired" && item.ownerAid === owner && item.directorySync.status === "synced"));
    assert.equal(result.body.data.repaired, 2);
    assert.equal(f.calls.filter(item => item.action === "bindLocal").length, 1);
    assert.ok(!f.calls.some(item => item.aid === "notbound.agentid.cn"));
  } finally { await f.close(); }
});

test("批量修复缺少验签 Owner 时跳过且不使用配置中的默认 Owner", async () => {
  const f = await fixture({ status: "unbound", noDeclaredOwner: true });
  try {
    const result = await f.run(["repair-old-aids"]);
    assert.equal(result.body.data.skipped, 1);
    assert.equal(result.body.data.results[0].status, "skipped");
    assert.ok(f.calls.every(item => !["bind", "bindLocal", "write"].includes(item.action)));
  } finally { await f.close(); }
});

test("批量修复将待 Owner 确认操作号返回给调用方", async () => {
  const f = await fixture({ status: "single_sided" });
  try {
    const result = await f.run(["repair-old-aids"]);
    assert.equal(result.body.data.pending, 1);
    assert.equal(result.body.data.results[0].status, "pending");
    assert.equal(result.body.data.results[0].operationId, "request-1");
    assert.match(result.body.data.results[0].message, /Owner/);
  } finally { await f.close(); }
});

test("批量修复单项签名错误时仍继续处理其他 AID", async () => {
  const f = await fixture({ localOwner: true, multiple: true, status: "single_sided", unverifiedAids: [self] });
  try {
    const result = await f.run(["repair-old-aids"]);
    assert.equal(result.statusCode, 502);
    assert.equal(result.body.ok, false);
    assert.equal(result.body.data.failed, 1);
    assert.equal(result.body.data.repaired, 1);
    assert.equal(result.body.data.results.find((item: any) => item.aid === self).status, "failed");
    assert.equal(result.body.data.results.find((item: any) => item.aid === "second.agentid.cn").status, "repaired");
  } finally { await f.close(); }
});

test("批量修复的 Owner 权限错误包含管理员处理线索和 SDK 错误码", async () => {
  const f = await fixture({ status: "single_sided", bindError: true });
  try {
    const result = await f.run(["repair-old-aids"]);
    assert.equal(result.statusCode, 502);
    assert.equal(result.body.data.results[0].ownerAid, owner);
    assert.equal(result.body.data.results[0].code, "forbidden");
    assert.match(result.body.data.results[0].nextAction, /Owner 或主机管理员/);
  } finally { await f.close(); }
});

test("批量修复读取签名归属失败时提示管理员核查且不猜测 Owner", async () => {
  const f = await fixture({ ownershipReadError: true });
  try {
    const result = await f.run(["repair-old-aids"]);
    assert.equal(result.body.data.failed, 1);
    assert.equal(result.body.data.results[0].code, "OWNERSHIP_UNVERIFIED");
    assert.equal(result.body.data.results[0].ownerAid, undefined);
    assert.match(result.body.data.results[0].nextAction, /本机 AUN 或主机管理员/);
    assert.match(result.body.data.results[0].nextAction, /不要猜测 Owner/);
  } finally { await f.close(); }
});

test("CLI 连接在归属读取期间关闭后不启动该 AID 的修复", async () => {
  const f = await fixture({ disconnectDuringResolve: true, status: "single_sided" });
  try {
    const result = await f.run(["repair-old-aids"]);
    assert.equal(result.body.data.cancelled, true);
    assert.equal(result.body.data.results[0].status, "cancelled");
    assert.ok(f.calls.every(item => !["bind", "bindLocal", "write"].includes(item.action)));
  } finally { await f.close(); }
});

test("CLI 连接在首个 AID 的 Owner 请求开始后关闭时允许当前项结束但不启动下一个", async () => {
  const f = await fixture({ multiple: true, status: "single_sided", disconnectDuringBind: true });
  try {
    const result = await f.run(["repair-old-aids"]);
    assert.equal(result.body.data.cancelled, true);
    assert.equal(result.body.data.pending, 1);
    assert.deepEqual(f.calls.filter(item => item.action === "bind").map(item => item.aid), [owner]);
    assert.ok(!f.calls.some(item => item.action === "resolve" && item.aid === "second.agentid.cn"));
  } finally { await f.close(); }
});

test("未归属身份只查自己的名录，不能使用默认 Owner 配置", async () => {
  const f = await fixture({ status: "unbound" });
  try {
    const result = await f.run(["directory", "list"]);
    assert.equal(result.body.data.code, "DIRECTORY_INVALID", "fixture 的名录属于另一 Owner，必须拒绝");
    assert.ok(f.calls.some(item => item.action === "read" && item.options.owner === self));
    assert.ok(f.calls.every(item => !item.options?.owner || item.options.owner === self));
  } finally { await f.close(); }
});

for (const status of ["consensus", "single_sided", "released"]) {
  test(`修复拒绝不同 Owner 或已释放材料：${status}`, async () => {
    const f = await fixture({ status, declaredOwner: "another.agentid.cn" });
    try {
      const result = await f.run(["repair-owner", self, "--owner", owner]);
      assert.equal(result.body.ok, false);
      assert.ok(f.calls.every(item => !["write", "bind", "bindLocal", "register"].includes(item.action)));
    } finally { await f.close(); }
  });
}
