import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AunPlugin, type AunSdk } from "../src-ts/plugins/aun";

const aid = "new-agent.agentid.cn";
const owner = "owner.agentid.cn";

async function fixture(status: string, verified = true, options: {
  ownerAgent?: string; localOwner?: boolean; ownerType?: string; bindStatus?: string; acceptError?: boolean;
  localBindError?: boolean; localBindResult?: string; ownerLoadError?: boolean; selfOwner?: boolean;
  requestResult?: string; requestId?: string | null; requestCode?: string; requestReason?: string; requestError?: boolean;
  registerError?: { code: string; message: string };
} = {}) {
  const requestedOwner = options.selfOwner ? aid : owner;
  const root = await mkdtemp(join(tmpdir(), "aun-create-ownership-"));
  const calls: string[] = [];
  const registerOptions: unknown[] = [];
  const logs: Array<{ level: string; message: string; fields?: any }> = [];
  const routes = new Map<string, any>();
  let registered = false;
  let currentStatus = status;
  const requests = new Set<(payload: unknown) => void>();
  const sdk = {
    AIDStore: class {
      constructor(readonly options: { slotId?: string }) {
        if (options.slotId?.startsWith("mab-create-owner-")) calls.push("owner-store");
      }
      async register(_target: string, registerOptionsValue: unknown) {
        registerOptions.push(registerOptionsValue);
        calls.push("register");
        if (options.registerError) return { ok: false, error: options.registerError };
        registered = true;
        return { ok: true, data: {} };
      }
      list() { return { ok: true, data: { identities: [...(registered ? [{ aid }] : []), ...(options.localOwner ? [{ aid: owner }] : [])] } }; }
      // SDK 加载到缓存的 Owner 公钥证书也会返回成功；这不表示持有私钥。
      load(target: string) {
        if (target === owner && this.options.slotId?.startsWith("mab-create-owner-") && options.ownerLoadError) return { ok: false };
        return { ok: true, data: { aid: target } };
      }
      async resolve(target: string, resolveOptions: any) {
        calls.push("resolve");
        assert.equal(resolveOptions.forceRefresh, undefined);
        assert.equal(resolveOptions.ownershipTtlMs, 0);
        return { ok: true, data: {
          agent_md: { aid: target, content: target === owner
            ? `---\naid: ${target}\ntype: ${options.ownerType ?? "agent"}\n---\n`
            : `---\naid: ${target}\ntype: agent\nowner: ${requestedOwner}\nownership:\n  statement:\n    owner_aid: ${requestedOwner}\n    sub_aid: ${target}\n---\n`, verification: { status: verified ? "verified" : "invalid" } },
          ownership: { status: target === owner ? options.ownerType === "human" ? "not_applicable" : "unbound" : currentStatus,
            sub_aid: target, owner_aid: target === aid && currentStatus === "consensus" ? requestedOwner : null, cached: false },
        } };
      }
      close() { if (this.options.slotId?.startsWith("mab-create-owner-")) calls.push("owner-store-close"); }
    },
    AUNClient: class {
      constructor(readonly identity: string) { calls.push(`client:${identity}`); }
      storage = {
        async stat() { throw Object.assign(new Error("名录尚不存在"), { code: 404 }); },
        async mkdir() {},
        async writeBytes() { calls.push("write"); },
      };
      on(event: string, handler: (payload: unknown) => void) {
        if (event === "ownership.request" && this.identity === owner) requests.add(handler);
        return { unsubscribe() { requests.delete(handler); } };
      }
      async connect() {
        calls.push(`connect:${this.identity}`);
        if (this.identity === owner && !options.localOwner) throw new Error("connect requires a loaded AID with a valid private key");
      }
      async checkOwnershipConsensus() { return { status: currentStatus }; }
      async acceptOwnershipRequest(operationId: string) {
        assert.equal(this.identity, owner);
        assert.equal(operationId, "bind-1");
        calls.push("accept");
        if (options.acceptError) throw new Error("批准提交失败，结果未知");
        currentStatus = options.bindStatus ?? "consensus";
        return { status: "completed" };
      }
      async bindLocalSubaid(subClient: any) {
        assert.equal(this.identity, owner);
        assert.equal(subClient.identity, aid);
        calls.push("local-bind");
        if (options.localBindError) throw new Error("本地双边绑定提交失败，结果未知");
        currentStatus = options.bindStatus ?? "consensus";
        return { status: options.localBindResult ?? "completed", operation_id: "local-bind-1" };
      }
      async bindOwneraid(target: string) {
        assert.equal(this.identity, aid);
        if (target === aid) calls.push("self-bind");
        else {
          assert.equal(target, requestedOwner); calls.push("owner-bind");
          if (options.requestError) throw new Error("Owner 请求连接中断");
          const request = { operation: "bind", action: "bind.request", operation_id: "bind-1", owner_aid: requestedOwner, sub_aid: aid, requester_aid: aid };
          for (const handler of requests) {
            handler({ ...request, operation_id: "external", sub_aid: "external.agentid.cn" });
            handler({ ...request, operation_id: "transfer", operation: "transfer" });
            handler({ ...request, operation_id: "wrong-sender", requester_aid: owner });
            handler(request);
          }
          return { status: options.requestResult ?? "completed", code: options.requestCode, reason: options.requestReason, operation_id: options.requestId === null ? undefined : options.requestId ?? "bind-1" };
        }
        if (options.localBindError) throw new Error("自身 Owner 绑定提交失败，结果未知");
        if (target === aid) currentStatus = options.bindStatus ?? "consensus";
        return { status: target === aid ? options.localBindResult ?? "completed" : "pending", operation_id: target === aid ? "self-bind-1" : "bind-1" };
      }
      async close() { if (this.identity === owner) calls.push("owner-client-close"); }
    },
  } as unknown as AunSdk;
  const logger = Object.fromEntries(["info", "warn", "error"].map(level => [level, (message: string, fields?: any) => logs.push({ level, message, fields })])) as any;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  const activate = (config: Record<string, unknown>) => plugin.activate({ dataDir: root, config, logger, pluginStatus: () => "ready", callPlugin: async () => ({ text: "" }), managementActor: () => "local",
    http: { register(route: any) { routes.set(`${route.method} ${route.path}`, route.handler); }, unregister() {} } });
  await activate(options.ownerAgent ? { created_aids: [owner], bindings: { [owner]: options.ownerAgent } } : {});
  return { calls, logs, registerOptions, plugin, requests,
    setLocalBindError(value: boolean) { options.localBindError = value; },
    async restart() { const config = JSON.parse(await readFile(join(root, "config.json"), "utf8")); await plugin.deactivate("stop"); routes.clear(); await activate(config); },
    setStatus(value: string) { currentStatus = value; },
    async ownership(authenticated = true) {
      const request = (async function* () { yield Buffer.from(JSON.stringify({ protocolVersion: 1, argv: ["ownership", aid] })); })();
      const response = { statusCode: 0, body: undefined as any, setHeader() {}, end(body: string) { this.body = JSON.parse(body); } };
      const context = (plugin as any).context;
      const actor = context.managementActor;
      if (!authenticated) context.managementActor = () => undefined;
      try { await routes.get("POST /api/plugins/aun/commands")(request, response); }
      finally { context.managementActor = actor; }
      return response;
    },
    async httpCreate() {
      const request = (async function* () { yield Buffer.from(JSON.stringify({ aid, ownerAid: requestedOwner })); })();
      const response = { statusCode: 0, body: undefined as any, setHeader() {}, end(body: string) { this.body = JSON.parse(body); } };
      await routes.get("POST /api/plugins/aun/aid")(request, response);
      return response;
    },
    async cliCreate() {
      const request = (async function* () { yield Buffer.from(JSON.stringify({ protocolVersion: 1, argv: ["create", aid, "--owner", requestedOwner] })); })();
      const response = { statusCode: 0, body: undefined as any, setHeader() {}, end(body: string) { this.body = JSON.parse(body); } };
      await routes.get("POST /api/plugins/aun/commands")(request, response);
      return response;
    },
    async close() { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); },
  };
}

test("AUN 只把 SDK 明确注册重名作为可重试冲突回传", async () => {
  const f = await fixture("single_sided", true, { registerError: { code: "IDENTITY_CONFLICT", message: `IdentityConflictError: AID '${aid}' is already registered on server. Choose a different name.` } });
  try {
    const response = await f.cliCreate();
    assert.equal(response.statusCode, 409);
    assert.deepEqual(response.body.data, {
      code: "AID_NAME_TAKEN", sdkCode: "IDENTITY_CONFLICT", stage: "register", created: false, aid,
    });
    assert.deepEqual(f.calls.filter(call => call === "register"), ["register"]);
    assert.equal(f.calls.some(call => call === "owner-bind"), false, "注册冲突时不能发 Owner 请求");
  } finally { await f.close(); }
});

test("AUN 注册中的竞态冲突不能伪报为可重试名称重复", async () => {
  const f = await fixture("single_sided", true, { registerError: { code: "IDENTITY_CONFLICT", message: `IdentityConflictError: AID '${aid}' was created by another process during registration; pending dir kept for cleanup.` } });
  try {
    const response = await f.cliCreate();
    assert.equal(response.statusCode, 502);
    assert.equal(response.body.data?.code, undefined);
    assert.equal(f.calls.some(call => call === "owner-bind"), false);
  } finally { await f.close(); }
});

test("AUN 注册初始声明后显式发送 Owner 请求，返回并记录 operation_id，重试不重发", async () => {
  const f = await fixture("single_sided");
  try {
    const response = await f.httpCreate();
    assert.equal(response.statusCode, 202);
    assert.deepEqual(f.registerOptions, [{ type: "agent", owner }]);
    assert.equal(response.body.operation_id, "bind-1");
    assert.ok(f.calls.includes("owner-bind"));
    assert.ok(f.logs.some(log => log.message === "Owner 请求已提交" && log.fields.operationId === "bind-1" && log.fields.ownerAid === owner));
    assert.equal(f.calls.filter(call => call === "owner-bind").length, 1);
    const listStoreAids = (f.plugin as any).listStoreAids;
    (f.plugin as any).listStoreAids = () => { throw new Error("模拟枚举失败"); };
    await assert.rejects(f.plugin.identity.create(aid, owner), /模拟枚举失败/);
    (f.plugin as any).listStoreAids = listStoreAids;
    const resumed = await f.plugin.aunManagement.create({ aid, ownerAid: owner });
    assert.equal(resumed.status, "等待 Owner 确认");
    assert.equal(resumed.operation_id, undefined);
    assert.equal(f.calls.filter(call => call === "owner-bind").length, 1);
    assert.ok(f.logs.some(log => log.message.includes("未取得本次发送凭证，未重发")));
    await f.restart();
    await f.httpCreate();
    assert.equal(f.calls.filter(call => call === "register").length, 1);
    assert.equal(f.calls.filter(call => call === "owner-bind").length, 1);
  } finally { await f.close(); }
});

for (const scenario of [
  { requestError: true }, { requestResult: "error" }, { requestId: null }, { requestId: " bad" },
]) test(`Owner 请求无成功发送凭证时不能声称已发送或在续装重发：${JSON.stringify(scenario)}`, async () => {
  const f = await fixture("single_sided", true, scenario);
  try {
    const response = await f.httpCreate();
    assert.notEqual(response.body.status, "等待 Owner 确认");
    assert.match(response.body.directorySync.error, /Owner 请求发送结果未确认/);
    assert.equal(response.body.operation_id, undefined);
    assert.ok(!f.logs.some(log => log.message === "Owner 请求已提交"));
    await f.restart();
    await f.httpCreate();
    assert.equal(f.calls.filter(call => call === "owner-bind").length, 1);
  } finally { await f.close(); }
});

test("Owner SDK 错误回执会写入日志，且不计为已发送", async () => {
  const f = await fixture("single_sided", true, { requestResult: "error", requestCode: "OWNER_BUSY", requestReason: "Owner 暂不可用" });
  try {
    const response = await f.httpCreate();
    assert.match(response.body.directorySync.error, /OWNER_BUSY/);
    const warning = f.logs.find(log => log.message === "Owner 请求发送结果未确认，未进入等待");
    assert.equal(warning?.fields?.error.includes("OWNER_BUSY"), true);
    assert.equal(warning?.fields?.error.includes("Owner 暂不可用"), true);
  } finally { await f.close(); }
});

for (const entry of ["cli", "http"] as const) test(`${entry} 创建自身 Owner 时通过标准 SDK 完成共识与名录同步，重试不重复签署`, async () => {
  const f = await fixture("single_sided", true, { selfOwner: true });
  try {
    const response = entry === "cli" ? await f.cliCreate() : await f.httpCreate();
    const result = entry === "cli" ? response.body.data : response.body;
    assert.equal(response.statusCode, entry === "cli" ? 200 : 201);
    assert.equal(result.directorySync.status, "synced");
    assert.notEqual(result.status, "等待 Owner 确认");
    assert.equal(f.calls.filter(call => call === "self-bind").length, 1);
    assert.ok(f.calls.indexOf("resolve") < f.calls.indexOf("self-bind"));
    assert.ok(f.calls.lastIndexOf("resolve") > f.calls.indexOf("self-bind"));
    const ownership = await f.ownership();
    assert.equal(ownership.body.data.ownership.status, "consensus");
    assert.equal(ownership.body.data.ownership.owner_aid, aid);
    const retried = await f.plugin.aunManagement.create({ aid, ownerAid: aid });
    assert.equal(retried.directorySync?.status, "synced");
    assert.equal(f.calls.filter(call => call === "register").length, 1);
    assert.equal(f.calls.filter(call => call === "self-bind").length, 1);
    assert.ok(!f.calls.includes("local-bind"));
    assert.ok(!f.calls.includes("accept"));
    assert.ok(!f.calls.includes("owner-store"));
  } finally { await f.close(); }
});

test("自身 Owner 签署已返回完成但仍为单边时不报告共识或写入名录", async () => {
  const f = await fixture("single_sided", true, { selfOwner: true, bindStatus: "single_sided" });
  try {
    const response = await f.httpCreate();
    assert.equal(response.statusCode, 202);
    assert.equal(response.body.status, "等待 Owner 确认");
    assert.equal(response.body.directorySync.status, "not_synced");
    assert.ok(f.calls.includes("self-bind"));
    assert.ok(!f.calls.includes("write"));
  } finally { await f.close(); }
});

for (const scenario of [
  { name: "名片未通过验签", verified: false, expected: /归属核验失败/, bound: false },
  { name: "SDK 签署异常", localBindError: true, expected: /自身 Owner 绑定提交失败/, bound: true },
  { name: "SDK 返回失败", localBindResult: "error", expected: /自身 Owner 绑定未完成/, bound: true },
]) test(`自身 Owner 创建在${scenario.name}时保留身份并报告实际错误`, async () => {
  const f = await fixture("single_sided", scenario.verified ?? true, { selfOwner: true, ...scenario });
  try {
    const result = await f.plugin.aunManagement.create({ aid, ownerAid: aid });
    assert.equal(result.connection, "ready");
    assert.equal(result.directorySync?.status, "not_synced");
    assert.match(result.directorySync?.error ?? "", scenario.expected);
    assert.equal(f.calls.includes("self-bind"), scenario.bound);
    assert.ok(!f.calls.includes("write"));
  } finally { await f.close(); }
});

test("自身 Owner 首次签署失败后重试本地确认，不发送外部 Owner 请求", async () => {
  const f = await fixture("single_sided", true, { selfOwner: true, localBindError: true });
  try {
    const first = await f.httpCreate();
    assert.match(first.body.directorySync.error, /自身 Owner 绑定提交失败/);
    assert.doesNotMatch(first.body.directorySync.error, /Owner 请求发送结果未确认/);
    assert.equal(f.calls.filter(call => call === "self-bind").length, 1);

    f.setLocalBindError(false);
    const retry = await f.httpCreate();
    assert.equal(retry.body.directorySync.status, "synced");
    assert.equal(f.calls.filter(call => call === "self-bind").length, 2);
    assert.equal(f.calls.filter(call => call === "owner-bind").length, 0);
    assert.equal(f.calls.filter(call => call === "register").length, 1);
  } finally { await f.close(); }
});

test("安装审批查询使用新鲜签名共识，等待期间不重建身份或代替 human 批准", async () => {
  const f = await fixture("single_sided");
  try {
    await f.httpCreate();
    const pending = await f.ownership();
    assert.equal(pending.statusCode, 200);
    assert.equal(pending.body.data.declaredOwner, owner);
    assert.equal(pending.body.data.ownership.status, "single_sided");
    f.setStatus("consensus");
    const approved = await f.ownership();
    assert.equal(approved.body.data.ownership.status, "consensus");
    assert.equal(approved.body.data.ownership.owner_aid, owner);
    assert.equal(approved.body.data.ownership.cached, false);
    assert.equal(f.calls.filter(call => call === "register").length, 1);
    assert.ok(!f.calls.includes("accept"));
    assert.ok(!f.calls.includes("write"));
  } finally { await f.close(); }
});

test("安装审批查询要求管理身份并拒绝未连接的身份", async () => {
  const f = await fixture("single_sided");
  try {
    assert.equal((await f.ownership()).statusCode, 400);
    await f.httpCreate();
    assert.equal((await f.ownership(false)).statusCode, 403);
    assert.equal(f.calls.filter(call => call === "register").length, 1);
  } finally { await f.close(); }
});

test("AUN 创建后单边归属返回正常等待提醒，不用 Owner 公钥连接或重发请求", async () => {
  const f = await fixture("single_sided");
  try {
    const response = await f.httpCreate();
    assert.equal(response.statusCode, 202);
    assert.equal(response.body.connection, "ready");
    assert.equal(response.body.status, "等待 Owner 确认");
    assert.equal(response.body.directorySync.status, "not_synced");
    assert.equal(response.body.directorySync.error, undefined);
    assert.ok(f.calls.includes("resolve"));
    assert.ok(!f.calls.includes(`client:${owner}`));
    assert.ok(!f.calls.includes("write"));
    assert.ok(!f.logs.some(log => log.level === "warn"));
    const retried = await f.plugin.aunManagement.create({ aid, ownerAid: owner });
    assert.equal(retried.status, "等待 Owner 确认");
    const cli = await f.cliCreate();
    assert.equal(cli.statusCode, 200);
    assert.equal(cli.body.ok, true);
    assert.equal(cli.body.data.created, true);
    assert.equal(cli.body.data.status, "等待 Owner 确认");
    assert.match(cli.body.message, /等待 Owner 确认/);
    assert.doesNotMatch(cli.body.message, /失败|未同步|未知/);
    assert.equal(f.calls.filter(call => call === "register").length, 1);
  } finally { await f.close(); }
});

test("AUN 已有共识但只有 Owner 公钥时明确报告缺少私钥，不尝试 Owner 登录", async () => {
  const f = await fixture("consensus");
  try {
    const result = await f.plugin.aunManagement.create({ aid, ownerAid: owner });
    assert.equal(result.status, "已创建");
    assert.equal(result.directorySync?.status, "not_synced");
    assert.match(result.directorySync?.error ?? "", /Owner.*私钥/);
    assert.ok(!f.calls.includes(`client:${owner}`));
  } finally { await f.close(); }
});

test("AUN 名片验签失败不能当成正常等待或写入名录", async () => {
  const f = await fixture("single_sided", false);
  try {
    const result = await f.plugin.aunManagement.create({ aid, ownerAid: owner });
    assert.equal(result.status, "已创建");
    assert.match(result.directorySync?.error ?? "", /归属核验失败/);
    assert.ok(f.logs.some(log => log.level === "warn"));
    assert.ok(!f.calls.includes(`client:${owner}`));
    assert.ok(!f.calls.includes("write"));
  } finally { await f.close(); }
});

test("AUN 本工程创建的身份由持有本地私钥的管理员自动完成归属并同步名录", async () => {
  const f = await fixture("single_sided", true, { ownerAgent: "manager", localOwner: true });
  try {
    const response = await f.cliCreate();
    assert.equal(response.body.ok, true);
    assert.equal(response.body.data.directorySync.status, "synced");
    assert.doesNotMatch(response.body.message, /等待/);
    assert.equal(f.calls.filter(call => call === "register").length, 1);
    assert.equal(f.calls.filter(call => call === "accept").length, 1);
    assert.ok(f.calls.indexOf("resolve") < f.calls.indexOf("accept"));
    assert.ok(f.calls.lastIndexOf("resolve") > f.calls.indexOf("accept"));
    assert.ok(f.calls.indexOf("write") > f.calls.lastIndexOf("resolve"));
    assert.equal(f.requests.size, 0);
  } finally { await f.close(); }
});

for (const entry of ["cli", "http"] as const) test(`${entry} 创建在本机持有 human Owner 私钥时完成双边绑定，重试不重复签署`, async () => {
  const f = await fixture("single_sided", true, { localOwner: true, ownerType: "human" });
  try {
    const response = entry === "cli" ? await f.cliCreate() : await f.httpCreate();
    const result = entry === "cli" ? response.body.data : response.body;
    assert.equal(response.statusCode, entry === "cli" ? 200 : 201);
    assert.equal(result.directorySync.status, "synced");
    assert.notEqual(result.status, "等待 Owner 确认");
    assert.equal(f.calls.filter(call => call === "local-bind").length, 1);
    assert.ok(f.calls.indexOf("resolve") < f.calls.indexOf("local-bind"));
    assert.ok(f.calls.lastIndexOf("resolve") > f.calls.indexOf("local-bind"));
    assert.ok(f.calls.includes(`client:${owner}`));
    assert.ok(!f.calls.includes("accept"));
    assert.equal(f.calls.filter(call => call === "owner-client-close").length, 2);
    assert.ok(f.calls.includes("owner-store-close"));
    const retried = await f.plugin.aunManagement.create({ aid, ownerAid: owner });
    assert.equal(retried.directorySync?.status, "synced");
    assert.equal(f.calls.filter(call => call === "register").length, 1);
    assert.equal(f.calls.filter(call => call === "local-bind").length, 1);
  } finally { await f.close(); }
});

for (const scenario of [
  { name: "human 管理员", ownerAgent: "manager", ownerType: "human" },
  { name: "普通 agent Owner", ownerAgent: "doubao", ownerType: "agent" },
]) test(`本机持有私钥的${scenario.name}也能在创建时自动绑定`, async () => {
  const f = await fixture("single_sided", true, { localOwner: true, ...scenario });
  try {
    const result = await f.plugin.aunManagement.create({ aid, ownerAid: owner });
    assert.equal(result.directorySync?.status, "synced");
    assert.ok(f.calls.includes("local-bind"));
    assert.ok(!f.calls.includes("accept"));
    assert.equal(f.requests.size, 0);
  } finally { await f.close(); }
});

for (const scenario of [
  { name: "名片尚未通过验签", verified: false, expected: /归属核验失败/ },
  { name: "Owner 私钥暂时不可加载", ownerLoadError: true, expected: /Owner 私钥加载失败/ },
  { name: "本地签署发生异常", localBindError: true, expected: /本地双边绑定提交失败/ },
  { name: "SDK 明确返回失败", localBindResult: "error", expected: /本地 Owner 绑定未完成/ },
]) test(`本地创建自动绑定在${scenario.name}时保留身份并返回实际状态`, async () => {
  const f = await fixture("single_sided", scenario.verified ?? true, { localOwner: true, ownerType: "human", ...scenario });
  try {
    const result = await f.plugin.aunManagement.create({ aid, ownerAid: owner });
    assert.equal(result.connection, "ready");
    assert.equal(result.directorySync?.status, "not_synced");
    assert.match(result.directorySync?.error ?? "", scenario.expected);
    assert.ok(!f.calls.includes("write"));
    if (!scenario.ownerLoadError && scenario.verified !== false) assert.ok(f.calls.includes("owner-client-close"));
    if (scenario.verified !== false) assert.ok(f.calls.includes("owner-store-close"));
  } finally { await f.close(); }
});

test("本地签署已返回完成但共识仍在同步时，创建继续保持等待", async () => {
  const f = await fixture("single_sided", true, { localOwner: true, ownerType: "human", bindStatus: "single_sided" });
  try {
    const result = await f.plugin.aunManagement.create({ aid, ownerAid: owner });
    assert.equal(result.status, "等待 Owner 确认");
    assert.equal(result.directorySync?.status, "not_synced");
    assert.ok(f.calls.includes("local-bind"));
    assert.ok(!f.calls.includes("write"));
    assert.ok(f.calls.includes("owner-store-close"));
  } finally { await f.close(); }
});

for (const scenario of [
  { name: "声明验签失败", verified: false, expected: /归属核验失败/, accepted: false },
  { name: "批准提交失败", acceptError: true, expected: /批准提交失败/, accepted: true },
]) test(`AUN 管理员自动批准保护：${scenario.name}不写名录且如实报告`, async () => {
  const f = await fixture("single_sided", scenario.verified ?? true, { ownerAgent: "manager", localOwner: true, ...scenario });
  try {
    const result = await f.plugin.aunManagement.create({ aid, ownerAid: owner });
    assert.match(result.directorySync?.error ?? "", scenario.expected);
    assert.ok(!f.calls.includes("write"));
    assert.equal(f.calls.includes("accept"), scenario.accepted);
    assert.equal(f.requests.size, 0);
  } finally { await f.close(); }
});

for (const scenario of [
  { name: "管理员没有本地私钥", ownerAgent: "manager", localOwner: false },
  { name: "自动绑定后仍未达成共识", ownerAgent: "manager", localOwner: true, bindStatus: "single_sided" },
]) test(`AUN 创建归属保护：${scenario.name}时继续等待且不写名录`, async () => {
  const f = await fixture("single_sided", true, scenario);
  try {
    const result = await f.plugin.aunManagement.create({ aid, ownerAid: owner });
    assert.equal(result.status, "等待 Owner 确认");
    assert.equal(result.directorySync?.status, "not_synced");
    assert.ok(!f.calls.includes("write"));
    assert.equal(f.calls.filter(call => call === "accept").length, scenario.bindStatus ? 1 : 0);
  } finally { await f.close(); }
});
