import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { AunPlugin, type AunSdk } from "../src-ts/plugins/aun";
import { loadAunSdkPackage } from "../src-ts/plugins/aun/sdk-loader";
import { bridgeAgentMdProfile } from "../src-ts/plugins/aun/bridge-agentmd";

const aid = "bridge246.agentid.cn", owner = "owner.agentid.cn";
const original = `---\naid: ${aid}\nname: bridge246\ntype: agent\nversion: 1.0.0\nowner: ${owner}\ndescription: 本机桌面能力总览与CLI中继\ntags: [桌面]\nownership:\n  statement:\n    owner_aid: ${owner}\n    sub_aid: ${aid}\n---\n# 原有调用说明\n请保留这段正文。\n`;

async function fixture(restore = false, archiveUntil?: number) {
  const root = await mkdtemp(join(process.env.TMPDIR!, "aun-bridge-agentmd-"));
  const real = await loadAunSdkPackage(join(process.cwd(), "node_modules/@agentunion/fastaun"));
  let content = original, revision = 1, writes = 0, rejected = false;
  const warnings: string[] = [];
  const storage = {
    async stat() { assert.fail("关联用途不读取 Owner 名录"); },
    async mkdir() { assert.fail("关联用途不创建 Owner 目录"); },
    async readBytes() { assert.fail("关联用途不读取 Owner 名录"); },
    async writeBytes() { assert.fail("关联用途不写入 Owner 名录"); },
  };
  const ownership = () => ({ status: "consensus", sub_aid: aid, owner_aid: owner, cached: archiveUntil !== undefined, lock: "locked", relation_version: 1, agent_md_etag: `"v${revision}"`,
    ...(archiveUntil === undefined ? {} : { valid_until: archiveUntil, archive_revision: 1, agent_md_sha256: createHash("sha256").update(content).digest("hex"), owner_md_etag: '"owner-v1"', owner_md_sha256: "a".repeat(64) }) });
  const sdk = {
    validateAgentMdDocument: real.validateAgentMdDocument,
    AIDStore: class {
      list() { return { ok: true, data: { identities: [{ aid }] } }; }
      load(target: string) { return { ok: target === aid, data: { aid: target } }; }
      async resolve(target: string) {
        assert.equal(target, aid);
        return { ok: true, data: { agent_md: { aid, content, etag: `"v${revision}"`, signature: { timestamp: 1793894400 + revision }, verification: { status: "verified" } }, ownership: ownership() } };
      }
      async uploadAgentMd(target: string, next: string, options: { sourceGuard(): void }) {
        assert.equal(target, aid); options.sourceGuard();
        if (rejected) return { ok: false, error: { code: "temporary" } };
        content = next; revision++; writes++; return { ok: true };
      }
      close() {}
    },
    AUNClient: class {
      storage = storage;
      on() { return { unsubscribe() {} }; }
      async connect() {}
      async close() {}
      async checkOwnershipConsensus() { return ownership(); }
      async call() { assert.fail("发布名片不向任何 Agent 发送聊天"); }
    },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { async publish() { assert.fail("用途发布不能进入桌面消息入口"); } } });
  const activate = () => plugin.activate({ dataDir: join(root, "data"), config: { aun_path: root, created_aids: [aid], ...(restore ? { bindings: { [aid]: "manager" } } : {}) },
    logger: { info() {}, warn(message) { warnings.push(message); }, error() {} }, pluginStatus: () => "ready", callPlugin: async () => { assert.fail("发布名片不能调用桌面"); }, http: { register() {}, unregister() {} } });
  return { plugin, warnings, activate, get content() { return content; }, get writes() { return writes; }, reject() { rejected = true; }, allow() { rejected = false; },
    metadata() { return real.validateAgentMdDocument!(content, { expectedAid: aid, validateOwnership: false }).frontmatter; },
    async close() { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); } };
}

test("Bridge 名称发布接受有效签名归属档案，过期档案仍不能编辑", async () => {
  for (const expired of [false, true]) {
    const f = await fixture(true, Math.floor(Date.now() / 1000) + (expired ? -60 : 3600));
    try {
      await f.activate();
      assert.equal(f.writes, expired ? 0 : 1, "协议有效期决定是否能发布名称");
      if (!expired) assert.equal(f.metadata().name, "bridge246 桌面桥接");
    } finally { await f.close(); }
  }
});

test("关联 manager 后只发布自身名称与描述，无 Owner 私钥仍就绪", async () => {
  const f = await fixture();
  try {
    await f.activate();
    await f.plugin.identity.bind("manager", aid, 26107);
    assert.equal(f.writes, 1);
    assert.equal(f.metadata().name, "bridge246 桌面桥接");
    assert.match(String(f.metadata().description), /桌面桥接.*\/abhelp.*\/ablist.*\/abcall/);
    assert.match(f.content, /# 原有调用说明\n请保留这段正文。/);
    assert.equal(f.metadata().owner, owner);
    assert.deepEqual(f.metadata().ownership, { statement: { owner_aid: owner, sub_aid: aid } });
    assert.deepEqual(f.metadata().tags, ["桌面"]);
    assert.equal(Object.hasOwn(f.metadata(), "exttype"), false);
    assert.equal((await f.plugin.health()).details?.bridgeAgentMd && ((await f.plugin.health()).details!.bridgeAgentMd as any)[aid].status, "ready");
  } finally { await f.close(); }
});

test("解绑禁用与改绑只撤下自身用途，撤下失败保留原关联", async () => {
  for (const change of ["unbind", "workbuddy", "disable"]) {
    const f = await fixture();
    try {
      await f.activate(); await f.plugin.identity.bind("manager", aid, 26107);
      f.reject();
      await assert.rejects(f.plugin.identity.unbind!("manager", aid, 26107), /关联保持不变/);
      assert.equal(((await f.plugin.health()).details!.bindings as any)[aid], "manager");
      f.allow();
      if (change === "unbind") await f.plugin.identity.unbind!("manager", aid, 26107);
      else if (change === "disable") await (f.plugin as any).disableAid(aid);
      else await f.plugin.identity.bind(change, aid, 26107);
      assert.match(String(f.metadata().description), /已解除/);
      assert.doesNotMatch(String(f.metadata().description), /桌面桥接/);
      assert.doesNotMatch(String(f.metadata().name), /桌面桥接/);
      assert.equal(f.metadata().owner, owner);
      assert.match(f.content, /# 原有调用说明\n请保留这段正文。/);
    } finally { await f.close(); }
  }
});

test("恢复已有 manager 关联时补齐名片，重复恢复不重复上传", async () => {
  const f = await fixture(true);
  try {
    await f.activate(); assert.equal(f.writes, 1);
    await f.plugin.deactivate("reload");
    await f.activate(); assert.equal(f.writes, 1);
    assert.equal(f.metadata().name, "bridge246 桌面桥接");
  } finally { await f.close(); }
});

test("名片发布失败保留已成功关联并暴露待重试状态，恢复后可补齐", async () => {
  const f = await fixture();
  try {
    await f.activate(); f.reject();
    await f.plugin.identity.bind("manager", aid, 26107);
    assert.equal((await f.plugin.health()).details?.bindings && ((await f.plugin.health()).details!.bindings as any)[aid], "manager");
    assert.equal(f.writes, 0);
    assert.equal(((await f.plugin.health()).details!.bridgeAgentMd as any)[aid].status, "pending");
    assert.ok(f.warnings.some(message => message.includes("Bridge 名片")));
    f.allow(); await (f.plugin as any).retryBridgeAgentMd();
    assert.equal(f.writes, 1);
  } finally { await f.close(); }
});

test("关联普通桌面插件不发布 Bridge 名片", async () => {
  const f = await fixture();
  try {
    await f.activate(); await f.plugin.identity.bind("workbuddy", aid, 26107);
    assert.equal(f.writes, 0); assert.equal(f.content, original);
  } finally { await f.close(); }
});

test("已有用途名称和自定义桥接描述保留，并幂等补齐默认回传要求", () => {
  const profile = { name: "246 桌面桥接", description: "246 的桌面桥接，仅处理本机获准任务" };
  const updated = bridgeAgentMdProfile(aid, profile);
  assert.equal(updated.name, profile.name);
  assert.ok(updated.description.startsWith(profile.description));
  assert.match(updated.description, /默认回传.*原会话/);
  assert.match(updated.description, /不等待用户追问/);
  assert.deepEqual(bridgeAgentMdProfile(aid, updated), updated);
  assert.deepEqual(bridgeAgentMdProfile(aid, { name: "我的开发机" }).name, "我的开发机（bridge246 桌面桥接）");
});
