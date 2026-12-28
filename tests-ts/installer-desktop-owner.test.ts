import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { Api, BridgeApiError, Journal, Paths, paths, readJson, saveJson } from "../installer/node/common";
import { SetupStep, Wizard } from "../installer/node/automatic";

const bridge = "bridge.agentid.cn", target = "phone.agentid.cn";
const consensus = (owner = target) => ({ type: "agent", declaredOwner: owner, ownership: { status: "consensus", owner_aid: owner } });
const pending = (owner: string | undefined = bridge) => ({ type: "agent", declaredOwner: owner, ownership: { status: owner ? "single_sided" : "unbound", owner_aid: owner } });
class OwnerApi implements Api {
  bindings: Record<string, string> = { [bridge]: "manager", "doubao.agentid.cn": "doubao" };
  config: any = { allowedPeers: ["friend.agentid.cn", bridge], allowedAgents: ["doubao"] };
  snapshots: any[] = [pending(), consensus()];
  sent: string[][] = [];
  writes: Array<[string, unknown]> = [];
  queries = 0;
  queried?: () => void;
  beforeSend?: () => Promise<void>;
  configWritten?: () => void;
  sendError?: Error;
  receipt: any = { aid: bridge, ownerAid: target, status: "pending", operationId: "owner-op-1" };
  async request<T = any>(path: string, method = "GET", body?: any): Promise<T> {
    if (path === "/api/plugins/aun/identities") { assert.equal(method, "GET"); return { bindings: { ...this.bindings }, bindingTimes: { [bridge]: "manager-1" } } as T; }
    assert.equal(path, "/api/plugins/manager/config");
    if (method === "PATCH") { assert.ok(Array.isArray(body.allowedAgents ?? this.config.allowedAgents), "manager 配置要求 allowedAgents 数组"); this.writes.push([path, structuredClone(body)]); this.config = { ...this.config, ...body }; this.configWritten?.(); }
    else assert.equal(method, "GET");
    return structuredClone(this.config) as T;
  }
  async command<T = any>(args: string[]): Promise<T> {
    if (args[0] === "ownership") {
      assert.deepEqual(args, ["ownership", bridge]); this.queries++; this.queried?.();
      return { data: structuredClone(this.snapshots.length > 1 ? this.snapshots.shift() : this.snapshots[0]) } as T;
    }
    assert.equal(args[0], "desktop-owner"); assert.equal(args[1], bridge); assert.equal(args[2], "--owner");
    this.sent.push([...args]); await this.beforeSend?.();
    if (this.sendError) throw this.sendError;
    return { data: this.receipt } as T;
  }
}
function wizard(controller = new AbortController()) {
  const steps: SetupStep[] = [], messages: string[] = [];
  const ui: Wizard = { signal: controller.signal, status: text => messages.push(text), progress: step => steps.push(step), async ask() { assert.fail("Owner 修复不得额外询问身份"); } };
  return { ui, steps, messages, controller };
}
async function fixture(work: (f: { service: any; api: OwnerApi; context: Paths; log: Journal; Type: any; root: string }) => Promise<void>) {
  const { DesktopOwner } = require("../installer/node/desktop-owner");
  const root = await mkdtemp(join(tmpdir(), "desktop-owner-"));
  try {
    const context = paths(join(root, "install"), { USERPROFILE: root, LOCALAPPDATA: join(root, "Local"), AGENT_BRIDGE_STATE_DIR: join(root, "state"), TMPDIR: root });
    const api = new OwnerApi(), log = new Journal(context);
    await work({ service: new DesktopOwner(api, context, log, { pollMs: 1 }), api, context, log, Type: DesktopOwner, root });
  } finally { await rm(root, { recursive: true, force: true }); }
}

test("管理员自身 Owner 转手机时等待旧声明切换，只有双重目标共识才成功", async () => fixture(async ({ service, api, context }) => {
  api.snapshots = [consensus(bridge), consensus(bridge), pending(target), pending(target), consensus()];
  api.beforeSend = async () => {
    const intent = await readJson<any>(service.file);
    assert.equal(intent.stage, "intent"); assert.equal(intent.aid, bridge); assert.equal(intent.ownerAid, target);
    assert.equal(intent.operationId, undefined, "发送前不得捏造 SDK 操作号");
  };
  const saved = { schemaVersion: 1, bridgeAid: bridge, ownerAid: bridge, ownerRequest: { operationId: "old-op", submittedAt: "2026-12-11T01:00:00Z" }, agents: { doubao: { aid: "doubao.agentid.cn", status: "bound", mode: "bind" } }, completed: true };
  await saveJson(join(context.state, "installer-onboarding.json"), saved);
  const ui = wizard(), result = await service.repair(target, ui.ui);
  assert.equal(result.status, "confirmed"); assert.equal(result.operationId, "owner-op-1");
  assert.equal(api.sent.length, 1); assert.ok(api.queries >= 5);
  assert.deepEqual(api.bindings, { [bridge]: "manager", "doubao.agentid.cn": "doubao" });
  const record = await readJson<any>(service.file); assert.equal(record.stage, "confirmed"); assert.equal(record.operationId, "owner-op-1");
  const current = await readJson<any>(join(context.state, "installer-onboarding.json"));
  assert.equal(current.ownerAid, target); assert.equal(current.ownerRequest.operationId, "owner-op-1");
  assert.deepEqual(current.agents, saved.agents); assert.equal(current.completed, true);
  assert.deepEqual(api.config.allowedPeers, ["friend.agentid.cn", bridge, target]); assert.deepEqual(api.config.allowedAgents, ["doubao"]);
  assert.deepEqual([...new Set(ui.steps.map(item => item.label))], ["核验归属", "发送通知", "已取得 operation_id", "等待合法 Owner 确认", "已确认"]);
}));

test("缺失 Owner 可发一次通知并恢复为当前管理员的目标共识", async () => fixture(async ({ service, api, context }) => {
  api.snapshots = [{ type: "agent", ownership: { status: "unbound" } }, consensus()];
  const result = await service.repair(target, wizard().ui);
  assert.equal(result.status, "confirmed"); assert.equal(api.sent.length, 1);
  assert.equal((await readJson<any>(join(context.state, "installer-onboarding.json"))).ownerAid, target);
}));

test("Owner 留空解析为自身并通过 SDK 命令提交，不只修改安装进度", async () => fixture(async ({ service, api, context }) => {
  api.snapshots = [{ type: "agent", ownership: { status: "unbound", lock: "unlocked", owner_aid: null } }, consensus(bridge)];
  api.receipt = { aid: bridge, ownerAid: bridge, status: "repaired", operationId: "self-owner-op" };
  const result = await service.repair("", wizard().ui);
  assert.equal(result.ownerAid, bridge); assert.equal(result.operationId, "self-owner-op");
  assert.deepEqual(api.sent, [["desktop-owner", bridge, "--owner", bridge]]);
  assert.equal((await readJson<any>(join(context.state, "installer-onboarding.json"))).ownerAid, bridge);
}));

for (const existing of [false, true]) test(`manager 缺少必填 allowedAgents 时补齐默认数组，Owner 已在名单：${existing}`, async () => fixture(async ({ service, api }) => {
  api.config = existing ? { allowedPeers: [bridge] } : {};
  api.snapshots = [consensus(bridge)];
  const result = await service.repair("", wizard().ui);
  assert.equal(result.status, "confirmed");
  assert.deepEqual(api.config, { allowedPeers: [bridge], allowedAgents: [] });
  assert.equal(api.sent.length, 0, "已存在的 Gateway 共识不重复发送");
}));

test("未锁定的单边外部声明可重新设为自身 Owner 并核验 Gateway 共识", async () => fixture(async ({ service, api }) => {
  api.snapshots = [{ type: "agent", declaredOwner: "old.agentid.cn", ownership: { status: "single_sided", lock: "unlocked", owner_aid: null } }, consensus(bridge)];
  api.receipt = { aid: bridge, ownerAid: bridge, status: "repaired", operationId: "self-owner-op" };
  assert.equal((await service.repair(bridge, wizard().ui)).ownerAid, bridge);
  assert.equal(api.sent.length, 1);
}));

test("明确改填新目标时只替换未锁定的待审批记录并归档原凭证", async () => fixture(async ({ service, api, context }) => {
  const old = { schemaVersion: 1, aid: bridge, ownerAid: "old.agentid.cn", stage: "waiting", operationId: "old-op", createdAt: "2026-12-11T01:00:00Z", submittedAt: "2026-12-11T01:00:00Z" };
  await saveJson(service.file, old);
  const unlocked = { type: "agent", declaredOwner: old.ownerAid, ownership: { status: "single_sided", lock: "unlocked", owner_aid: null } };
  api.snapshots = [unlocked, unlocked, consensus()];
  await service.repair(target, wizard().ui);
  assert.equal(api.sent.length, 1); assert.equal((await readJson<any>(service.file)).ownerAid, target);
  const history = join(context.state, "desktop-owner-repair-history"), names = await readdir(history);
  assert.equal(names.length, 1); assert.deepEqual(await readJson(join(history, names[0])), old);
}));

test("替换前 Gateway 已锁定原外部 Owner 时不发送并保留原申请", async () => fixture(async ({ service, api }) => {
  const old = { schemaVersion: 1, aid: bridge, ownerAid: "old.agentid.cn", stage: "waiting", operationId: "old-op", createdAt: "2026-12-11T01:00:00Z", submittedAt: "2026-12-11T01:00:00Z" };
  await saveJson(service.file, old);
  api.snapshots = [{ type: "agent", declaredOwner: old.ownerAid, ownership: { status: "single_sided", lock: "unlocked", owner_aid: null } }, consensus(old.ownerAid)];
  await assert.rejects(service.repair(target, wizard().ui), /Owner|改变/);
  assert.equal(api.sent.length, 0); assert.deepEqual(await readJson(service.file), old);
}));

test("已有目标共识只查询并同步陈旧 onboarding，清掉旧 Owner 凭证", async () => fixture(async ({ service, api, context }) => {
  api.snapshots = [consensus()];
  await saveJson(join(context.state, "installer-onboarding.json"), { schemaVersion: 1, bridgeAid: bridge, ownerAid: bridge, ownerRequest: { operationId: "stale-operation", submittedAt: "2026-12-11T01:00:00Z" }, agents: {}, completed: false });
  await service.repair(target, wizard().ui);
  assert.equal(api.sent.length, 0);
  const current = await readJson<any>(join(context.state, "installer-onboarding.json"));
  assert.equal(current.ownerAid, target); assert.equal(current.ownerRequest, undefined);
  await service.repair(target, wizard().ui); assert.equal(api.sent.length, 0);
}));

test("查询已达成的新目标共识时也归档旧目标凭证", async () => fixture(async ({ service, api, context }) => {
  const old = { schemaVersion: 1, aid: bridge, ownerAid: bridge, stage: "confirmed", operationId: "old-op", createdAt: "2026-12-11T01:00:00Z", submittedAt: "2026-12-11T01:00:00Z" };
  await saveJson(service.file, old);
  api.snapshots = [consensus()];
  await service.repair(target, wizard().ui);
  assert.equal(api.sent.length, 0);
  const history = join(context.state, "desktop-owner-repair-history"), names = await readdir(history);
  assert.equal(names.length, 1); assert.deepEqual(await readJson(join(history, names[0])), old);
}));

test("发送未知和无 operation_id 的重入只读核对，不自动重发", async () => {
  for (const failure of ["error", "receipt"]) await fixture(async ({ service, api, context, log, Type }) => {
    api.snapshots = [pending()];
    if (failure === "error") api.sendError = new BridgeApiError("连接在发出后断开", { status: "unknown" });
    else api.receipt = { status: "unknown" };
    await assert.rejects(service.repair(target, wizard().ui), /未知|凭证|operation_id/);
    const record = await readJson<any>(service.file); assert.equal(record.stage, "unknown");
    const restored = new Type(api, { ...context, install: join(context.install, "new") }, log, { pollMs: 1 });
    assert.equal(restored.file, service.file, "应用升级沿用相同状态目录的意图");
    await assert.rejects(restored.repair(target, wizard().ui), /未知|未自动重发|不会.*重发/);
    assert.equal(api.sent.length, 1); assert.ok(api.queries >= 2);
    api.snapshots = [consensus()];
    await restored.repair(target, wizard().ui); assert.equal(api.sent.length, 1, "真实共识可解除未知，不补发通知");
  });
});

test("取消审批等待保留 operation_id，重开后只查原请求", async () => fixture(async ({ service, api, context, log, Type }) => {
  api.snapshots = [pending()];
  const first = wizard();
  const progress = first.ui.progress;
  first.ui.progress = step => { progress(step); if (step.label === "等待合法 Owner 确认") first.controller.abort(new Error("用户取消等待")); };
  await assert.rejects(service.repair(target, first.ui), /取消/);
  assert.equal(api.sent.length, 1);
  const record = await readJson<any>(service.file); assert.equal(record.operationId, "owner-op-1"); assert.equal(record.stage, "waiting");
  api.snapshots = [pending(), consensus()];
  await new Type(api, context, log, { pollMs: 1 }).repair(target, wizard().ui);
  assert.equal(api.sent.length, 1);
}));

test("外部其他 Owner、多个管理员、异目标待处理意图均不发送", async () => {
  for (const mode of ["foreign", "multiple", "other-intent"]) await fixture(async ({ service, api }) => {
    if (mode === "foreign") api.snapshots = [consensus("outside.agentid.cn")];
    if (mode === "multiple") api.bindings["other.agentid.cn"] = "manager";
    if (mode === "other-intent") await saveJson(service.file, { schemaVersion: 1, aid: bridge, ownerAid: "other.agentid.cn", stage: "waiting", operationId: "other-op", submittedAt: "2026-12-11T01:00:00Z", createdAt: "2026-12-11T01:00:00Z" });
    await assert.rejects(service.repair(target, wizard().ui), /Owner|管理员|目标|意图/);
    assert.equal(api.sent.length, 0); assert.equal(api.writes.length, 0);
  });
});

test("只有目标声明但共识仍为旧 Owner 时不成功，未知意图恢复不能重发", async () => fixture(async ({ service, api }) => {
  api.snapshots = [pending(), { type: "agent", declaredOwner: target, ownership: { status: "consensus", owner_aid: bridge } }];
  const ui = wizard();
  api.queried = () => { if (api.queries === 3) ui.controller.abort(new Error("停止无效共识等待")); };
  await assert.rejects(service.repair(target, ui.ui));
  assert.notEqual((await readJson<any>(service.file)).stage, "confirmed");
  assert.equal(api.writes.length, 0);
}));

test("Owner 修复输入只接受一个具体 AID，独立任务接受并校验新操作", async () => fixture(async ({ context, log }) => {
  const { validateOwnerInput } = require("../installer/node/desktop-owner");
  assert.deepEqual(validateOwnerInput({ ownerAid: target }), { ownerAid: target });
  for (const value of [null, [], {}, { ownerAid: "*" }, { ownerAid: target, aid: bridge }]) assert.throws(() => validateOwnerInput(value));
  const { DesktopTasks } = require("../installer/node/desktop-tasks");
  const tasks = new DesktopTasks(context, log, async () => {});
  const started = await tasks.start("owner-repair", { ownerAid: target });
  assert.equal(started.operation, "owner-repair");
  const statusFile = join(tasks.directory(started.id), "status.json"), old = await readJson<any>(statusFile);
  delete old.task.operation; await saveJson(statusFile, old);
  assert.equal((await tasks.get(started.id)).operation, "owner-repair", "旧记录从顶层 operation 派生");
  await tasks.work(started.id, async (operation: string, input: any) => { assert.equal(operation, "owner-repair"); assert.equal(input.ownerAid, target); return {}; });
  assert.equal((await tasks.get(started.id)).status, "completed");
  await assert.rejects(tasks.start("unsupported", {}), /操作|任务/);
}));

test("Owner 任务按实际时间保留被替换的步骤及最终失败", async () => fixture(async ({ context, log }) => {
  const { DesktopTasks } = await import("../installer/node/desktop-tasks");
  const tasks = new DesktopTasks(context, log, async () => {});
  const started = await tasks.start("owner-repair", { ownerAid: target });
  await tasks.work(started.id, async (_operation, _input, ui) => {
    ui.progress({ id: "send", label: "发送", status: "running", detail: "正在发送" });
    ui.status("正在发送");
    ui.progress({ id: "send", label: "发送", status: "done", detail: "已发送" });
    throw new Error("核验失败");
  });
  const record = await readJson<any>(join(tasks.directory(started.id), "status.json"));
  assert.deepEqual(record.task.events?.slice(1).map(({ state, message }: { state: string; message: string }) => [state, message]), [
    ["waiting", "正在发送"], ["success", "已发送"], ["error", "核验失败"],
  ]);
  assert.ok(record.task.events.every(({ at }: { at: number }, index: number, events: { at: number }[]) => Number.isSafeInteger(at)
    && at > 0 && (index === 0 || at >= events[index - 1].at)));
  assert.equal(record.task.steps.length, 1, "原步骤摘要保持兼容");
}));


test("SDK 回执属于其他 Owner 时保留未知，不采用错误 operation_id", async () => fixture(async ({ service, api }) => {
  api.receipt = { aid: bridge, ownerAid: "other.agentid.cn", operationId: "wrong-owner-op" };
  api.snapshots = [pending()];
  await assert.rejects(service.repair(target, wizard().ui), /未知|凭证|不一致/);
  const record = await readJson<any>(service.file);
  assert.equal(record.stage, "unknown"); assert.equal(record.operationId, undefined); assert.equal(api.sent.length, 1);
}));

test("归属在保存完成前变化时不会报告成功或覆盖原 Agent 关联", async () => fixture(async ({ service, api }) => {
  api.snapshots = [pending(), consensus(), consensus("outside.agentid.cn")];
  await assert.rejects(service.repair(target, wizard().ui), /Owner|改变/);
  assert.notEqual((await readJson<any>(service.file)).stage, "confirmed");
  assert.equal(api.bindings["doubao.agentid.cn"], "doubao");
}));


test("中断意图与同目标待审批凭证都不会触发新发送", async () => {
  for (const stage of ["intent", "waiting"]) await fixture(async ({ service, api }) => {
    await saveJson(service.file, { schemaVersion: 1, aid: bridge, ownerAid: target, stage, createdAt: "2026-12-11T01:00:00Z", ...(stage === "waiting" ? { operationId: "original-op", submittedAt: "2026-12-11T01:00:00Z" } : {}) });
    api.snapshots = stage === "waiting" ? [pending(), consensus()] : [pending()];
    if (stage === "intent") await assert.rejects(service.repair(target, wizard().ui), /未知|不会.*重发/);
    else assert.equal((await service.repair(target, wizard().ui)).operationId, "original-op");
    assert.equal(api.sent.length, 0);
  });
});

test("SDK 错误内的可信 operation_id 保存为未知，下一轮仍不补发", async () => fixture(async ({ service, api }) => {
  api.snapshots = [pending()];
  api.sendError = new BridgeApiError("结果未知", { aid: bridge, ownerAid: target, code: "OWNERSHIP_RESULT_UNKNOWN", operationId: "uncertain-op", resendAllowed: false });
  await assert.rejects(service.repair(target, wizard().ui), /未知/);
  const record = await readJson<any>(service.file); assert.equal(record.operationId, "uncertain-op"); assert.equal(record.stage, "unknown");
  await assert.rejects(service.repair(target, wizard().ui), /未知/); assert.equal(api.sent.length, 1);
}));


test("允许列表写入期间 Owner 已变化时，不把安装进度更新成错误成功", async () => fixture(async ({ service, api, context }) => {
  const saved = { schemaVersion: 1, bridgeAid: bridge, ownerAid: bridge, agents: {}, completed: false };
  await saveJson(join(context.state, "installer-onboarding.json"), saved);
  api.snapshots = [pending(), consensus()];
  api.configWritten = () => { api.snapshots = [consensus("outside.agentid.cn")]; };
  await assert.rejects(service.repair(target, wizard().ui), /Owner|改变/);
  assert.notEqual((await readJson<any>(service.file)).stage, "confirmed");
  assert.equal((await readJson<any>(join(context.state, "installer-onboarding.json"))).ownerAid, bridge);
}));

test("已确认自身 Owner 后可安全转为手机 Owner，先替换意图再发送一次", async () => fixture(async ({ service, api, context }) => {
  api.snapshots = [consensus(bridge)];
  await service.repair(bridge, wizard().ui);
  assert.equal(api.sent.length, 0);
  const first = await readJson<any>(service.file);
  assert.equal(first.stage, "confirmed"); assert.equal(first.ownerAid, bridge);
  api.snapshots = [consensus(bridge), consensus(bridge), consensus()];
  api.beforeSend = async () => {
    const intent = await readJson<any>(service.file);
    assert.equal(intent.stage, "intent"); assert.equal(intent.ownerAid, target);
    assert.equal(intent.operationId, undefined, "不能沿用自身确认的旧凭证");
  };
  const result = await service.repair(target, wizard().ui);
  assert.equal(result.status, "confirmed"); assert.equal(result.ownerAid, target);
  assert.equal(api.sent.length, 1);
  assert.equal((await readJson<any>(service.file)).ownerAid, target);
  assert.equal((await readJson<any>(join(context.state, "installer-onboarding.json"))).ownerAid, target);
  await service.repair(target, wizard().ui); assert.equal(api.sent.length, 1);
}));

test("自身共识不足、其他管理员及未完成记录不能被新目标替换", async () => {
  for (const mode of ["single-sided", "unbound", "other-manager", "intent", "submitted", "waiting", "unknown"]) await fixture(async ({ service, api }) => {
    const stage = ["intent", "submitted", "waiting", "unknown"].includes(mode) ? mode : "confirmed";
    const original = { schemaVersion: 1, aid: mode === "other-manager" ? "other.agentid.cn" : bridge, ownerAid: bridge, stage, createdAt: "2026-12-11T01:00:00Z", ...(["submitted", "waiting", "unknown"].includes(stage) ? { operationId: "original-op", submittedAt: "2026-12-11T01:00:00Z" } : {}) };
    await saveJson(service.file, original);
    api.snapshots = [mode === "single-sided" ? pending(bridge) : mode === "unbound" ? { type: "agent", ownership: { status: "unbound" } } : consensus(bridge)];
    await assert.rejects(service.repair(target, wizard().ui), /Owner|目标|意图|管理员/);
    assert.equal(api.sent.length, 0); assert.deepEqual(await readJson(service.file), original);
  });
});

test("替换已完成记录前自身共识已变化时保留旧记录且不发送", async () => fixture(async ({ service, api }) => {
  api.snapshots = [consensus(bridge)]; await service.repair(bridge, wizard().ui);
  const original = await readJson(service.file);
  api.snapshots = [consensus(bridge), consensus()];
  await assert.rejects(service.repair(target, wizard().ui), /改变|意图/);
  assert.equal(api.sent.length, 0); assert.deepEqual(await readJson(service.file), original);
}));

test("并发替换已确认自身记录只发送一个新目标通知", async () => fixture(async ({ service, api }) => {
  api.snapshots = [consensus(bridge)]; await service.repair(bridge, wizard().ui);
  api.beforeSend = async () => { api.snapshots = [consensus()]; };
  const results = await Promise.allSettled([service.repair(target, wizard().ui), service.repair(target, wizard().ui)]);
  assert.ok(results.some(result => result.status === "fulfilled"));
  assert.equal(api.sent.length, 1);
  assert.equal((await readJson<any>(service.file)).ownerAid, target);
  assert.equal((await readJson<any>(service.file)).stage, "confirmed");
}));
