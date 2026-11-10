import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AunPlugin, type AunSdk } from "../src-ts/plugins/aun";

const aid = "new-agent.agentid.cn";
const owner = "owner.agentid.cn";

async function fixture(status: string, verified = true) {
  const root = await mkdtemp(join(tmpdir(), "aun-create-ownership-"));
  const calls: string[] = [];
  const logs: Array<{ level: string; message: string }> = [];
  const routes = new Map<string, any>();
  let registered = false;
  const sdk = {
    AIDStore: class {
      async register() { calls.push("register"); registered = true; return { ok: true, data: {} }; }
      list() { return { ok: true, data: { identities: registered ? [{ aid }] : [] } }; }
      // SDK 加载到缓存的 Owner 公钥证书也会返回成功；这不表示持有私钥。
      load(target: string) { return { ok: true, data: { aid: target } }; }
      async resolve(target: string, options: any) {
        calls.push("resolve");
        assert.equal(options.forceRefresh, true);
        assert.equal(options.ownershipTtlMs, 0);
        return { ok: true, data: {
          agent_md: { aid: target, content: `---\naid: ${target}\ntype: agent\nowner: ${owner}\nownership:\n  statement:\n    owner_aid: ${owner}\n    sub_aid: ${target}\n---\n`, verification: { status: verified ? "verified" : "invalid" } },
          ownership: { status, sub_aid: target, owner_aid: status === "consensus" ? owner : null, cached: false },
        } };
      }
      close() {}
    },
    AUNClient: class {
      constructor(readonly identity: string) { calls.push(`client:${identity}`); }
      storage = { async writeBytes() { calls.push("write"); } };
      on() { return { unsubscribe() {} }; }
      async connect() {
        calls.push(`connect:${this.identity}`);
        if (this.identity === owner) throw new Error("connect requires a loaded AID with a valid private key");
      }
      async checkOwnershipConsensus() { return { status }; }
      async close() {}
    },
  } as unknown as AunSdk;
  const logger = Object.fromEntries(["info", "warn", "error"].map(level => [level, (message: string) => logs.push({ level, message })])) as any;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  await plugin.activate({ dataDir: root, config: {}, logger, pluginStatus: () => "ready", callPlugin: async () => ({ text: "" }),
    http: { register(route: any) { routes.set(`${route.method} ${route.path}`, route.handler); }, unregister() {} } });
  return { calls, logs, plugin,
    async httpCreate() {
      const request = (async function* () { yield Buffer.from(JSON.stringify({ aid, ownerAid: owner })); })();
      const response = { statusCode: 0, body: undefined as any, setHeader() {}, end(body: string) { this.body = JSON.parse(body); } };
      await routes.get("POST /api/plugins/aun/aid")(request, response);
      return response;
    },
    async cliCreate() {
      const request = (async function* () { yield Buffer.from(JSON.stringify({ protocolVersion: 1, argv: ["create", aid, "--owner", owner] })); })();
      const response = { statusCode: 0, body: undefined as any, setHeader() {}, end(body: string) { this.body = JSON.parse(body); } };
      await routes.get("POST /api/plugins/aun/commands")(request, response);
      return response;
    },
    async close() { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); },
  };
}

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
