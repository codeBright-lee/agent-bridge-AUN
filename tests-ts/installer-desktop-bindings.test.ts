import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { DesktopMaintenance, validateDesktopInput } from "../installer/node/desktop";
import { BridgeApi, Journal, paths, readJson, saveJson } from "../installer/node/common";

test("桌面解除关联沿用后台接口，保留管理员和其他客户端", async () => {
  const root = await mkdtemp(join(process.env.TMPDIR!, "desktop-bindings-"));
  try {
    const context = paths(root, { USERPROFILE: root, LOCALAPPDATA: join(root, "Local"), TMPDIR: root });
    const bindings: Record<string, string> = { "bridge.agentid.cn": "manager", "one.agentid.cn": "doubao", "two.agentid.cn": "doubao", "other.agentid.cn": "dsh" };
    const writes: unknown[] = [];
    const api = { async command(argv: string[]) {
      assert.deepEqual(argv, ["ownership", "bridge.agentid.cn"]);
      return { data: { type: "agent", declaredOwner: "owner.agentid.cn" } };
    }, async request(path: string, method = "GET", body?: any) {
      if (path.endsWith("/identities")) return { bindings: { ...bindings } };
      assert.equal(path, "/api/plugins/aun/unbind"); assert.equal(method, "POST");
      assert.deepEqual(Object.keys(body), ["aid"], "不启用强制解除");
      writes.push(body.aid); delete bindings[body.aid]; return { ok: true };
    } };
    class Fixture extends DesktopMaintenance { override async api() { return api as unknown as BridgeApi; } }
    const service = new Fixture(context, new Journal(context), undefined, "win32");
    await service.run("agent-unbind", { pluginId: "doubao", aids: ["one.agentid.cn", "two.agentid.cn"] });
    assert.deepEqual(writes, ["one.agentid.cn", "two.agentid.cn"]);
    assert.deepEqual(bindings, { "bridge.agentid.cn": "manager", "other.agentid.cn": "dsh" });
    await assert.rejects(service.run("agent-unbind", { pluginId: "doubao", aids: ["other.agentid.cn"] }), /关联.*变化|不一致/);
    assert.equal(writes.length, 2);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("桌面解除关联拒绝管理员、空列表、重复身份及未知参数", () => {
  for (const input of [
    { pluginId: "manager", aids: ["bridge.agentid.cn"] },
    { pluginId: "doubao", aids: [] },
    { pluginId: "doubao", aids: ["one.agentid.cn", "one.agentid.cn"] },
    { pluginId: "doubao", aids: ["one.agentid.cn"], force: true },
    { pluginId: "doubao", aids: ["错误身份"] },
  ]) assert.throws(() => validateDesktopInput("agent-unbind", input));
  assert.deepEqual(validateDesktopInput("agent-unbind", { pluginId: "doubao", aids: ["one.agentid.cn"] }), { pluginId: "doubao", aids: ["one.agentid.cn"] });
});

for (const scenario of ["关联已变化", "后台拒绝", "回读不一致"]) test("桌面解除关联处理：" + scenario, async () => {
  const root = await mkdtemp(join(process.env.TMPDIR!, "desktop-bindings-check-"));
  try {
    const context = paths(root, { USERPROFILE: root, LOCALAPPDATA: join(root, "Local"), TMPDIR: root });
    const progress = { schemaVersion: 1, bridgeAid: "bridge.agentid.cn", ownerAid: "owner.agentid.cn", agents: { doubao: { mode: "create", status: "bound", aid: "one.agentid.cn" } }, completed: true };
    await saveJson(join(context.state, "installer-onboarding.json"), progress);
    const bindings: Record<string, string> = { "one.agentid.cn": "doubao" };
    if (scenario === "关联已变化") bindings["new.agentid.cn"] = "doubao";
    let writes = 0;
    const api = { async request(path: string) {
      if (path.endsWith("/identities")) return { bindings: { ...bindings } };
      writes++;
      if (scenario === "后台拒绝") throw new Error("后台拒绝解除");
      return { ok: true };
    } };
    class Fixture extends DesktopMaintenance { override async api() { return api as unknown as BridgeApi; } }
    const service = new Fixture(context, new Journal(context), undefined, "win32");
    await assert.rejects(service.run("agent-unbind", { pluginId: "doubao", aids: ["one.agentid.cn"] }), /关联已变化|后台拒绝|回读不一致/);
    assert.equal(writes, scenario === "关联已变化" ? 0 : 1);
    assert.equal(bindings["one.agentid.cn"], "doubao");
    assert.deepEqual(await readJson(join(context.state, "installer-onboarding.json")), progress, "解绑失败保留原安装进度，允许继续取消关联");
  } finally { await rm(root, { recursive: true, force: true }); }
});
