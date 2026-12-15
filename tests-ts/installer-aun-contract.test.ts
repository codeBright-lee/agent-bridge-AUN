import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { AutomaticSetup } from "../installer/node/automatic";
import { Api, Journal, paths } from "../installer/node/common";
import { AunPlugin, type AunSdk } from "../src-ts/plugins/aun";

const aid = "installer-contract.agentid.cn", owner = "owner.agentid.cn";
const legacy = "legacy-installer.agentid.cn", local = "local-only.agentid.cn";

async function fixture(created = true) {
  assert.ok(process.env.TMPDIR);
  const root = await mkdtemp(join(process.env.TMPDIR, "installer-aun-contract-")), dataDir = join(root, "state");
  const context = paths(join(root, "install"), { USERPROFILE: root, LOCALAPPDATA: join(root, "Local"), APPDATA: join(root, "Roaming"), TMPDIR: root });
  const routes = new Map<string, any>(), calls: string[] = [];
  const stored = new Set([legacy, local, ...(created ? [aid] : [])]);
  let agentReady = false;
  // 沿用 aun-create-ownership 的最小 SDK 形状，由真实 AUN 入口检查签名名片与新鲜共识。
  const sdk = {
    AIDStore: class {
      list() { return { ok: true, data: { identities: [...stored].map(aid => ({ aid })) } }; }
      load(aid: string) { return { ok: stored.has(aid), data: stored.has(aid) ? { aid } : undefined }; }
      async register(aid: string) { calls.push("register:" + aid); stored.add(aid); return { ok: true, data: {} }; }
      async resolve(aid: string, options: any) {
        calls.push("resolve:" + aid);
        assert.equal(options.ownershipTtlMs, 0);
        const ownership = await options.ownership.checkOwnershipConsensus(aid);
        return { ok: true, data: {
          agent_md: { aid, content: `---\naid: ${aid}\ntype: agent\nowner: ${owner}\nownership:\n  statement:\n    owner_aid: ${owner}\n    sub_aid: ${aid}\n---\n`, verification: { status: "verified" } },
          ownership,
        } };
      }
      close() {}
    },
    AUNClient: class {
      constructor(readonly aid: string) {}
      on() { return { unsubscribe() {} }; }
      async connect() { calls.push("connect:" + this.aid); }
      async checkOwnershipConsensus(aid: string, force: boolean) {
        assert.equal(aid, this.aid); assert.equal(force, true);
        calls.push("consensus:" + aid);
        return { status: "consensus", sub_aid: aid, owner_aid: owner, cached: false };
      }
      async close() {}
    },
  } as unknown as AunSdk;
  let plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  const activate = (config: Record<string, unknown>) => plugin.activate({ dataDir, config,
    logger: { info() {}, warn() {}, error() {} }, pluginStatus: () => agentReady ? "ready" : "installed", callPlugin: async () => ({ text: "" }), managementActor: () => "local",
    http: { register(route: any) { routes.set(`${route.method} ${route.path}`, route.handler); }, unregister() {} } });
  await mkdir(dataDir);
  await writeFile(join(root, "created-aids.json"), JSON.stringify([legacy]));
  const config = { aun_path: join(root, "aun"), created_aids: created ? [aid] : [], identities: created ? [aid] : [], bindings: {} };
  await writeFile(join(dataDir, "config.json"), JSON.stringify(config));
  await activate(config);
  async function request(method: string, path: string, body?: unknown) {
    const response = { statusCode: 0, body: undefined as any, setHeader() {}, end(body: string) { this.body = JSON.parse(body); } };
    await routes.get(`${method} ${path}`)((async function* () { if (body !== undefined) yield Buffer.from(JSON.stringify(body)); })(), response);
    return response;
  }
  const command = (argv: string[]) => request("POST", "/api/plugins/aun/commands", { protocolVersion: 1, argv });
  const api = {
    async request(path: string, method = "GET", body?: any) {
      calls.push(method + " " + path);
      if (path === "/api/plugins") return { plugins: [{ id: "dsh", status: agentReady ? "ready" : "installed" }] };
      if (path === "/api/plugins/dsh/config") return {};
      if (path === "/api/plugins/dsh/health") return { status: agentReady ? "ready" : "degraded" };
      if (path === "/api/plugins/dsh/start") { agentReady = true; return { ok: true }; }
      if (path === "/api/plugins/dsh/aid") { await plugin.identity.bind("dsh", body.aid, 0); return { ok: true }; }
      return (await request(method, path, body)).body;
    },
    async command(argv: string[]) {
      const result = await command(argv);
      assert.equal(result.statusCode, 200, JSON.stringify(result.body)); return result.body;
    },
  } as unknown as Api;
  return { calls, command, context, api, get plugin() { return plugin; },
    identities: async () => (await request("GET", "/api/plugins/aun/identities")).body,
    async restart() {
      const saved = JSON.parse(await readFile(join(dataDir, "config.json"), "utf8"));
      await plugin.deactivate("stop"); routes.clear();
      plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
      await activate(saved);
    },
    async close() { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); },
  };
}

test("AUN 重启后创建账本中的未绑定身份仍列入项目分组，但 ownership 返回 409", async () => {
  const f = await fixture();
  try {
    await f.restart();
    const identities = await f.identities();
    assert.deepEqual(identities.groups.muAgentBridge, [aid, legacy].sort());
    assert.deepEqual(identities.groups.localMuAgentBridge, [local]);
    assert.deepEqual(identities.bindings, {});
    const ownership = await f.command(["ownership", aid]);
    assert.equal(ownership.statusCode, 409);
    assert.match(ownership.body.message, /尚未连接.*恢复原身份连接/);
    assert.ok(!f.calls.some(call => call.startsWith("connect:") || call.startsWith("resolve:")));
  } finally { await f.close(); }
});

test("安装器先初始化客户端再关联既有身份，真实 AUN 入口恢复连接并核验 Owner 共识", async () => {
  const f = await fixture();
  try {
    await assert.rejects(f.plugin.identity.bind("dsh", aid, 0), /目标 Agent 插件未启动/);
    const setup = new AutomaticSetup(f.api, f.context, new Journal(f.context), { signal: new AbortController().signal, status() {}, progress() {}, async ask() { return ""; } }, async () => undefined);
    await setup.initialize("dsh");
    await setup.bind(aid, "dsh");
    await setup.owner(aid, owner);
    assert.ok(f.calls.indexOf("POST /api/plugins/dsh/start") < f.calls.indexOf("connect:" + aid));
    assert.ok(f.calls.includes("resolve:" + aid));
    assert.ok(f.calls.includes("consensus:" + aid));
    assert.equal((await f.identities()).bindings[aid], "dsh");
    assert.ok(!f.calls.some(call => call.startsWith("register:")));
  } finally { await f.close(); }
});

test("自动发现显式离线关联已安装 Agent，普通关联仍要求启动且不会注册新身份", async () => {
  const f = await fixture();
  try {
    (f.plugin as any).controlRequest = async (path: string) => {
      assert.equal(path, "/api/plugins");
      return { ok: true, plugins: [{ id: "dsh", type: "agent", status: "installed" }] };
    };
    await assert.rejects(f.plugin.identity.bind("dsh", aid, 0), /目标 Agent 插件未启动/);
    const result = await f.command(["bind", aid, "dsh", "--offline"]);
    assert.equal(result.statusCode, 200, JSON.stringify(result.body));
    assert.equal((await f.identities()).bindings[aid], "dsh");
    assert.ok(!f.calls.some(call => call.startsWith("register:") || call.endsWith("/start")));
    await f.restart();
    assert.equal((await f.identities()).bindings[aid], "dsh");
  } finally { await f.close(); }
});

test("幂等 create 能在重启后恢复已创建但未绑定的身份连接，不重复注册", async () => {
  const f = await fixture(false);
  try {
    const create = ["create", aid, "--owner", owner];
    assert.equal((await f.command(create)).statusCode, 200);
    await f.restart();
    assert.equal((await f.command(["ownership", aid])).statusCode, 409);
    const restored = await f.command(create);
    assert.equal(restored.statusCode, 200);
    assert.equal(restored.body.data.connection, "ready");
    assert.equal((await f.command(["ownership", aid])).statusCode, 200);
    assert.equal(f.calls.filter(call => call === "register:" + aid).length, 1);
    assert.equal(f.calls.filter(call => call === "connect:" + aid).length, 2);
    assert.deepEqual((await f.identities()).bindings, {});
  } finally { await f.close(); }
});
