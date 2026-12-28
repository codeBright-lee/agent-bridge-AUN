import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { Journal, paths, saveJson } from "../installer/node/common";
import { DesktopMaintenance } from "../installer/node/desktop";
import { WindowsBridge } from "../installer/node/windows";

async function fixture(work: (service: DesktopMaintenance, api: any, context: any) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "desktop-feedback-"));
  try {
    const context = paths(join(root, "install"), { USERPROFILE: root, LOCALAPPDATA: join(root, "Local"), TMPDIR: root });
    const api = {
      bindings: { "bridge.agentid.cn": "manager", "doubao.agentid.cn": "doubao", "cc.agentid.cn": "cc-tunnel" } as Record<string, string>,
      owner: "owner.agentid.cn", ownership: "consensus", listFails: false,
      async request(path: string) {
        if (path === "/api/plugins/aun/identities") return { bindings: this.bindings, groups: { muAgentBridge: [] } };
        if (path === "/api/plugins") return { plugins: [] };
        if (path === "/api/agents/availability") return { agents: [{ id: "workbuddy", available: true }] };
        throw new Error("未约定查询：" + path);
      },
      async command(argv: string[]) {
        if (argv[0] === "list") { if (this.listFails) throw new Error("本地身份列表暂不可用"); return { data: { aids: [] } }; }
        assert.deepEqual(argv, ["ownership", "bridge.agentid.cn"]);
        return { data: { type: "agent", declaredOwner: this.owner, ownership: { status: this.ownership, owner_aid: this.owner } } };
      },
    };
    class Bridge extends WindowsBridge {
      async taskXml() { return undefined; }
      async findExecutable() { return undefined; }
    }
    class Service extends DesktopMaintenance { async api() { return api as any; } }
    const log = new Journal(context);
    await work(new Service(context, log, new Bridge(context, log), "win32"), api, context);
  } finally { await rm(root, { recursive: true, force: true }); }
}

test("扫描关联以 ABWeb 相同 bindings 为准，未发现程序和列表查询失败仍保留已关联", async () => fixture(async (service, api) => {
  api.listFails = true;
  const agents = await service.scan(api);
  assert.equal((agents.find(a => a.id === "doubao") as any).bound, true);
  assert.equal(agents.find(a => a.id === "doubao")!.detected, false);
  assert.equal((agents.find(a => a.id === "workbuddy") as any).bound, false);
  assert.equal((agents.find(a => a.id === "cc-tunnel") as any)?.bound, true);
}));

test("状态始终回读 Owner，实时解绑覆盖旧安装进度", async () => fixture(async (service, api, context) => {
  await saveJson(join(context.state, "installer-onboarding.json"), { schemaVersion: 1, bridgeAid: "bridge.agentid.cn", ownerAid: "bridge.agentid.cn", completed: true, agents: { workbuddy: { aid: "old.agentid.cn", status: "bound" } } });
  const result: any = await service.status();
  assert.equal(result.ownerAid, "owner.agentid.cn");
  assert.equal(result.ownerEditable, true);
  assert.equal(result.ownerTargetLocked, true);
  assert.equal(result.ownershipStatus, "consensus");
  assert.equal(result.agents.find((a: any) => a.id === "workbuddy").bound, false);
  assert.equal(result.agents.find((a: any) => a.id === "workbuddy").aid, undefined);
  api.owner = "bridge.agentid.cn";
  assert.equal((await service.status() as any).ownerEditable, true);
  assert.equal((await service.status() as any).ownerTargetLocked, false);
}));

test("Owner 已声明外部目标时，取消后的原请求仍可继续查询且目标锁定", async () => fixture(async (service, api, context) => {
  api.ownership = "single_sided";
  const submittedAt = "2026-12-28T06:54:48.195Z";
  await saveJson(join(context.state, "desktop-owner-repair.json"), { schemaVersion: 1, aid: "bridge.agentid.cn", ownerAid: api.owner, stage: "waiting", operationId: "operation-owner-123", createdAt: "2026-12-28T06:54:43.745Z", submittedAt });
  const result: any = await service.status();
  assert.equal(result.ownerEditable, true);
  assert.equal(result.ownerTargetLocked, true);
  assert.equal(result.ownerRepair.ownerAid, api.owner);
  assert.equal(result.ownerRepair.operationId, "operation-owner-123");
  assert.equal(result.ownerRepair.submittedAt, submittedAt);
}));

test("当前 manager 已解绑时，不把旧安装进度当作现有管理员", async () => fixture(async (service, api, context) => {
  await saveJson(join(context.state, "installer-onboarding.json"), { schemaVersion: 1, bridgeAid: "bridge.agentid.cn", ownerAid: "owner.agentid.cn", completed: true, agents: {} });
  api.bindings = {};
  const result: any = await service.status();
  assert.equal(result.bridgeAid, undefined);
  assert.equal(result.ownerAid, undefined);
  assert.equal(result.ownerEditable, false);
  assert.equal(result.needsInitialization, false);
}));

test("核验完成的自身 Owner 记录不锁住后续设置用户 Owner 的输入", async () => fixture(async (service, api, context) => {
  api.owner = "bridge.agentid.cn";
  await saveJson(join(context.state, "desktop-owner-repair.json"), { schemaVersion: 1, aid: api.owner, ownerAid: api.owner, stage: "confirmed", createdAt: new Date().toISOString() });
  const result: any = await service.status();
  assert.equal(result.ownerEditable, true);
  assert.equal(result.ownerTargetLocked, false);
  assert.equal(result.ownerRepair, undefined);
}));

test("未锁定的单边声明允许填写新 Owner，缺少 Gateway 锁定信息时不能改目标", async () => fixture(async (service, api) => {
  api.command = async () => ({ data: { type: "agent", declaredOwner: api.owner, ownership: { status: "single_sided", lock: "unlocked", owner_aid: null } } });
  let result: any = await service.status();
  assert.equal(result.ownerEditable, true); assert.equal(result.ownerTargetLocked, false);
  api.command = async () => ({ data: { type: "agent", declaredOwner: api.owner, ownership: { status: "single_sided" } } });
  result = await service.status(); assert.equal(result.ownerTargetLocked, true);
}));

test("后台就绪而尚无管理员时明确需要首次自动初始化", async () => fixture(async (service, api) => {
  api.bindings = {};
  const result: any = await service.status();
  assert.equal(result.needsInitialization, true);
  assert.equal(result.bridgeAid, undefined);
}));
