import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { AunPlugin, type AunSdk } from "../src-ts/plugins/aun";

const aid = "desktop-manager.agentid.cn", owner = "user.agentid.cn";
const operationId = "5ad49215-ae11-4001-849b-c05de5ff0a61";
async function fixture(options: {
  declaredOwner?: string; status?: string; type?: string; verified?: boolean; binding?: string; local?: boolean;
  authenticated?: boolean; legacy?: boolean; disconnect?: boolean; changeBinding?: boolean; changeBindingAtResolve?: number; changeBindingAfterSubmit?: boolean;
  finalOwner?: string; taskStatus?: string; noOperation?: boolean; submitError?: boolean; verifyError?: boolean; lock?: string;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "aun-desktop-owner-")), calls: string[] = [], routes = new Map<string, any>();
  let declared = options.declaredOwner, status = options.status ?? (declared ? "consensus" : "unbound"), submitted = false;
  const sdk = {
    AIDStore: class {
      list() { return { ok: true, data: { identities: [{ aid }] } }; }
      load() { return { ok: true, data: { aid } }; }
      async register() { throw new Error("不允许注册或重建身份"); }
      async uploadAgentMd() { throw new Error("不允许直接改归属文件"); }
      async resolve(target: string) {
        calls.push("resolve");
        if (submitted && options.verifyError) throw new Error("提交后查询连接中断");
        if (!submitted && options.changeBinding || calls.filter(call => call === "resolve").length === options.changeBindingAtResolve || submitted && options.changeBindingAfterSubmit) (plugin as any).bindings[aid] = "workbuddy";
        return { ok: true, data: { agent_md: { aid: target, content: `---\naid: ${target}\ntype: ${options.type ?? "agent"}\n${declared ? `owner: ${declared}\nownership:\n  statement:\n    sub_aid: ${target}\n    owner_aid: ${declared}\n` : ""}---\n`, verification: { status: options.verified === false ? "invalid" : "verified" } },
          ownership: { status, sub_aid: target, owner_aid: status === "consensus" ? declared : null, lock: options.lock ?? (status === "consensus" ? "locked" : "unlocked"), cached: false } } };
      }
      close() {}
    },
    AUNClient: class {
      on() { return { unsubscribe() {} }; }
      async connect() { if (options.disconnect) throw new Error("当前未连接"); }
      async close() {}
      async call() {}
      async checkOwnershipConsensus() { return { status }; }
      async acceptOwnershipRequest() { throw new Error("不允许泛化批准请求"); }
      async bindOwneraid(target: string) { assert.ok([aid, owner].includes(target)); calls.push("bind"); return submit(); }
      async transferSubaid(subject: string, target: string) { assert.equal(subject, aid); assert.equal(target, owner); calls.push("transfer"); return submit(); }
    },
  } as unknown as AunSdk;
  function submit() {
    submitted = true;
    if (options.submitError) throw Object.assign(new Error("审批通知结果未知"), { operation_id: operationId, stringCode: "unavailable" });
    if (options.finalOwner) { declared = options.finalOwner; status = "consensus"; }
    else if (!declared) { declared = owner; status = "single_sided"; }
    return { status: options.taskStatus ?? "completed", operation_id: options.noOperation ? undefined : operationId, code: options.taskStatus === "error" ? "unavailable" : undefined, reason: options.taskStatus === "error" ? "通知结果未知" : undefined };
  }
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  await plugin.activate({ dataDir: root, config: { created_aids: options.local === false ? [] : [aid], identities: [aid], bindings: { [aid]: options.binding ?? "manager" } },
    logger: { info() {}, warn() {}, error() {} }, pluginStatus: () => "ready", callPlugin: async () => ({ text: "" }),
    ...(options.legacy ? {} : { managementActor: () => options.authenticated === false ? undefined : "local" as const }),
    http: { register(route: any) { routes.set(`${route.method} ${route.path}`, route.handler); }, unregister() {} } });
  (plugin as any).syncOwnerDirectory = async (subject: string, target: string) => { assert.equal(subject, aid); assert.ok([owner, aid].includes(target)); calls.push("sync"); };
  calls.length = 0;
  return { plugin, calls,
    async run(command = "desktop-owner", args = [aid, "--owner", owner], remoteAddress = "127.0.0.1") {
      const request = (async function* () { yield Buffer.from(JSON.stringify({ protocolVersion: 1, argv: [command, ...args] })); })();
      Object.assign(request, { socket: { remoteAddress } });
      const response = { statusCode: 0, body: undefined as any, setHeader() {}, end(body: string) { this.body = JSON.parse(body); } };
      await routes.get("POST /api/plugins/aun/commands")(request, response); return response;
    },
    async close() { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); },
  };
}

test("桌面无 Owner 身份通过标准绑定等待用户审批，携带凭证且不提前写名录", async () => {
  const f = await fixture();
  try {
    const result = await f.run();
    assert.equal(result.statusCode, 200, result.body.message);
    assert.equal(result.body.data.status, "pending"); assert.equal(result.body.data.operationId, operationId);
    assert.equal(result.body.data.aid, aid); assert.equal(result.body.data.ownerAid, owner);
    assert.equal(result.body.data.ownership.status, "single_sided"); assert.equal(result.body.data.directorySync.status, "not_synced");
    assert.deepEqual(f.calls.filter(call => call !== "resolve"), ["bind"]);
  } finally { await f.close(); }
});

test("同 Owner 桌面入口复用修复并核验共识，同步名录但不重复提交", async () => {
  const f = await fixture({ declaredOwner: owner });
  try {
    const result = await f.run();
    assert.equal(result.body.data.status, "repaired", result.body.message);
    assert.equal(result.body.data.directorySync.status, "synced");
    assert.deepEqual(f.calls.filter(call => call !== "resolve"), ["sync"]);
  } finally { await f.close(); }
});

test("同 Owner 单边修复通过桌面入口返回待确认与名录状态", async () => {
  const f = await fixture({ declaredOwner: owner, status: "single_sided" });
  try { const result = await f.run(); assert.equal(result.body.data.status, "pending"); assert.equal(result.body.data.operationId, operationId); assert.equal(result.body.data.directorySync.status, "not_synced"); }
  finally { await f.close(); }
});

test("尚未锁定的外部单边声明可以正式重新提交自身 Owner", async () => {
  const f = await fixture({ declaredOwner: "old.agentid.cn", status: "single_sided", finalOwner: aid });
  try {
    const result = await f.run("desktop-owner", [aid, "--owner", aid]);
    assert.equal(result.body.ok, true, result.body.message); assert.equal(result.body.data.status, "repaired");
    assert.equal(result.body.data.ownership.owner_aid, aid); assert.equal(result.body.data.operationId, operationId);
    assert.deepEqual(f.calls.filter(call => call !== "resolve"), ["bind", "sync"]);
  } finally { await f.close(); }
});

test("self-owner 使用正式转移，SDK completed 仍保留旧共识时返回 pending", async () => {
  const f = await fixture({ declaredOwner: aid });
  try {
    const result = await f.run();
    assert.equal(result.statusCode, 200, result.body.message); assert.equal(result.body.data.status, "pending");
    assert.equal(result.body.data.operationId, operationId); assert.equal(result.body.data.ownership.owner_aid, aid);
    assert.deepEqual(f.calls.filter(call => call !== "resolve"), ["transfer"]);
  } finally { await f.close(); }
});

test("转移真实共识已变为目标用户时返回 repaired 并同步名录", async () => {
  const f = await fixture({ declaredOwner: aid, finalOwner: owner });
  try {
    const result = await f.run();
    assert.equal(result.body.data.status, "repaired", result.body.message);
    assert.equal(result.body.data.ownership.owner_aid, owner); assert.equal(result.body.data.operationId, operationId);
    assert.deepEqual(f.calls.filter(call => call !== "resolve"), ["transfer", "sync"]);
  } finally { await f.close(); }
});

for (const options of [{ declaredOwner: "other.agentid.cn" }, { declaredOwner: aid, status: "single_sided", lock: "locked" }, { declaredOwner: "other.agentid.cn", status: "single_sided", lock: "locked" }, { declaredOwner: aid, status: "released" }, { type: "human" }, { verified: false }, { binding: "workbuddy" }, { local: false }, { disconnect: true }, { changeBinding: true }, { declaredOwner: owner, status: "single_sided", changeBindingAtResolve: 2 }]) {
  test(`桌面归属入口拒绝不满足当前管理员及签名归属前提：${JSON.stringify(options)}`, async () => {
    const f = await fixture(options);
    try { const result = await f.run(); assert.equal(result.body.ok, false); assert.ok(!f.calls.some(call => ["bind", "transfer", "sync"].includes(call))); }
    finally { await f.close(); }
  });
}

for (const options of [{ declaredOwner: aid, taskStatus: "error" }, { declaredOwner: aid, submitError: true }, { declaredOwner: aid, verifyError: true }, { declaredOwner: aid, changeBindingAfterSubmit: true }, { taskStatus: "error" }, { declaredOwner: owner, status: "single_sided", taskStatus: "error" }, { declaredOwner: owner, status: "single_sided", submitError: true }, { declaredOwner: owner, status: "single_sided", verifyError: true }, { declaredOwner: owner, status: "single_sided", submitError: true, verifyError: true }, { declaredOwner: owner, status: "single_sided", finalOwner: owner, changeBindingAfterSubmit: true }]) {
  test(`未知提交结果返回原 operationId，明确禁止自动重发：${JSON.stringify(options)}`, async () => {
    const f = await fixture(options);
    try {
      const result = await f.run();
      assert.equal(result.body.ok, false); assert.equal(result.body.data.code, "OWNERSHIP_RESULT_UNKNOWN");
      assert.equal(result.body.data.operationId, operationId); assert.equal(result.body.data.aid, aid); assert.equal(result.body.data.ownerAid, owner);
      assert.equal(result.body.data.resendAllowed, false); assert.ok(!f.calls.includes("sync"));
    } finally { await f.close(); }
  });
}

for (const options of [{ noOperation: true }, { declaredOwner: owner, status: "single_sided", noOperation: true }]) {
  test(`SDK 缺少操作凭证时不能声称审批请求已发送：${JSON.stringify(options)}`, async () => {
    const f = await fixture(options);
    try { const result = await f.run(); assert.equal(result.body.ok, false); assert.equal(result.body.data.code, "OWNERSHIP_RESULT_UNKNOWN"); assert.equal(result.body.data.resendAllowed, false); }
    finally { await f.close(); }
  });
}

test("原 repair-owner 继续拒绝从自身 Owner 转移给其他用户", async () => {
  const f = await fixture({ declaredOwner: aid });
  try { const result = await f.run("repair-owner"); assert.equal(result.body.data.code, "OWNERSHIP_CONFLICT"); assert.ok(!f.calls.some(call => ["bind", "transfer", "sync"].includes(call))); }
  finally { await f.close(); }
});

test("desktop-owner 与原修复命令采用相同的管理认证边界", async () => {
  const denied = await fixture({ authenticated: false }), legacy = await fixture({ legacy: true });
  try {
    assert.equal((await denied.run()).body.data.code, "MANAGEMENT_AUTH_REQUIRED");
    assert.equal(denied.calls.length, 0);
    assert.equal((await legacy.run("desktop-owner", [aid, "--owner", owner], "192.168.31.141")).body.data.code, "MANAGEMENT_AUTH_REQUIRED");
    assert.equal((await legacy.run()).body.data.status, "pending");
  } finally { await denied.close(); await legacy.close(); }
});

test("desktop-owner 严格限定三个参数和有效 AID", async () => {
  const f = await fixture();
  try { for (const args of [[], [aid, "--owner", "bad"], [aid, "--owner", owner, "extra"], [aid, "--to", owner]]) assert.equal((await f.run("desktop-owner", args)).body.ok, false); assert.equal(f.calls.length, 0); }
  finally { await f.close(); }
});

test("已安装 SDK 的 self-owner 转移一次完成原 Owner 与 subject 动作，只等待新 Owner 审批", async () => {
  const modulePath = pathToFileURL(join(process.cwd(), "node_modules", "@agentunion", "fastaun", "dist", "ownership-workflow.js")).href;
  const { OwnershipWorkflow } = await new Function("modulePath", "return import(modulePath)")(modulePath);
  const calls: string[] = [], requests: any[] = [];
  let activeOwner = aid, version = 1;
  const statement = (target: string, generation = 1) => ({ version: 2, owner_aid: target, sub_aid: aid, relation_version: generation, declaration_id: "ff12782e-5d2a-4ced-a556-408ef8c1e8d0", declared_at: 1 });
  let agent = { frontmatter: { type: "agent" }, statement: statement(aid) };
  const owners = new Map<string, any>([[aid, { action: "declare", statement: statement(aid) }]]);
  const consensus = () => ({ status: "consensus", sub_aid: aid, owner_aid: activeOwner, relation_version: version, lock: "locked" });
  const files = {
    async readAgent() { return { exists: true, content: JSON.stringify(agent), etag: "fixture", relation_version: version, lock: "locked", owner_aid: activeOwner }; },
    async readOwner(target: string) { return { exists: owners.has(target), content: JSON.stringify(owners.get(target) ?? {}) }; },
    async verifyFile(raw: string) { return JSON.parse(raw); },
    async transferOwneraid(task: any) { calls.push("旧 Owner 授权"); owners.set(aid, { action: "transfer_owner", statement: statement(aid), transfer: { new_owner_aid: owner, target_relation_version: task.target_relation_version } }); },
    async declareOwneraid(task: any) { calls.push("subject 同意并暂存"); assert.equal(task.stage, true); agent = { frontmatter: { type: "agent" }, statement: statement(owner, task.target_relation_version) }; },
    async declareSubaid(task: any) { calls.push("新 Owner 同意"); owners.set(owner, { action: "declare", statement: statement(owner, task.target_relation_version) }); activeOwner = owner; version = task.target_relation_version; },
    async checkConsensus() { return consensus(); },
    async cleanupOwnerFile() { calls.push("清理旧授权"); },
  };
  const source = new OwnershipWorkflow({ currentAid: () => aid, currentType: () => "agent", files, emit(event: string) { calls.push(event); }, async send(to: string, payload: any) { assert.equal(to, owner); requests.push(payload); } });
  const target = new OwnershipWorkflow({ currentAid: () => owner, currentType: () => "human", files, emit(event: string) { calls.push(event); }, async send(to: string, payload: any) { assert.equal(to, aid); await source.receive(owner, payload); } });
  const result = await source.transferSubaid(aid, owner);
  assert.equal(result.status, "completed"); assert.equal(activeOwner, aid, "本地动作完成不代表外部审批完成");
  assert.deepEqual(calls.filter(call => !call.startsWith("ownership.")), ["旧 Owner 授权", "subject 同意并暂存"]);
  assert.equal(requests.length, 1); assert.equal(requests[0].action, "transfer.request");
  await target.receive(aid, requests[0]);
  await target.acceptOwnershipRequest(result.operation_id);
  assert.equal(activeOwner, owner); assert.equal(version, 2);
  assert.ok(calls.includes("新 Owner 同意")); assert.ok(calls.includes("清理旧授权"));
});
