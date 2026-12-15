import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { Api, BridgeApiError, paths } from "../installer/node/common";
const { WebSocketServer } = require("ws");

class NetworkApi implements Api {
  bindings: Record<string, string> = { "bridge.agentid.cn": "manager", "doubao.agentid.cn": "doubao", "dsh.agentid.cn": "dsh" };
  aids = Object.keys(this.bindings);
  created: string[] = [];
  createArgs: string[][] = [];
  creationUnknown = false;
  creationRejected = false;
  config: any = { aun_path: "/tmp/agent-bridge-network-own-aun", encryption_seed: "测试配置值", owner_aid: "owner.agentid.cn" };
  declaredOwner: string | undefined = "owner.agentid.cn";
  health: any = { details: { identityStorePath: "/tmp/agent-bridge-network-own-aun" } };
  async request<T>(path: string): Promise<T> {
    if (path === "/api/plugins/aun/identities") return { bindings: this.bindings } as T;
    if (path === "/api/plugins/aun/health") return this.health as T;
    assert.equal(path, "/api/plugins/aun/config");
    return this.config as T;
  }
  async command<T>(args: string[]): Promise<T> {
    if (args[0] === "list") return { data: { aids: this.aids } } as T;
    if (args[0] === "ownership") { assert.deepEqual(args, ["ownership", "bridge.agentid.cn"]); return { data: { declaredOwner: this.declaredOwner } } as T; }
    assert.equal(args[0], "create"); this.created.push(args[1]); this.createArgs.push(args);
    if (this.creationUnknown) throw new Error("创建结果未知");
    if (this.creationRejected) throw new BridgeApiError("服务已明确拒绝创建", { created: false, aid: args[1] });
    this.aids.push(args[1]); return { data: { aid: args[1] } } as T;
  }
}
async function fixture(work: (service: any, state: any) => Promise<void>) {
  const { DesktopNetwork } = require("../installer/node/desktop-network");
  const root = await mkdtemp(join(process.env.TMPDIR ?? "/tmp", "desktop-network-中文-"));
  const context = paths(join(root, "install"), { USERPROFILE: root, LOCALAPPDATA: join(root, "Local"), TMPDIR: root });
  if (process.platform === "win32") {
    assert.ok(process.env.MAB_INSTALLER_NATIVE_HELPER, "Windows 回归必须指定真实无窗口宿主");
    context.host = process.env.MAB_INSTALLER_NATIVE_HELPER;
  }
  const api = new NetworkApi(), requests: any[] = [], commands: string[][] = [], launches: any[] = [];
  let settings: any = { providerInstances: { retained: { driver: "codex", enabled: false } }, aunNetwork: { enabled: false, aid: "", allowedPeers: ["phone.agentid.cn"] } };
  const server = createServer((request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url === "/.well-known/t3/environment") { response.end(JSON.stringify({ environmentId: "test-environment", label: "手机环境", orchestrationProtocolVersion: 2 })); return; }
    assert.equal(request.url, "/api/aun/enrollment"); assert.equal(request.headers.authorization, "Bearer test-admin-token"); assert.equal(request.method, "POST");
    if (!settings.aunNetwork.enabled) { response.statusCode = 409; response.end(JSON.stringify({ error: "共享未就绪" })); return; }
    response.end(JSON.stringify({ qrUrl: "t3code://aun-pair#code=一次性真实服务码", expiresAt: Date.now() + 60000 }));
  });
  const websocket = new WebSocketServer({ server });
  websocket.on("connection", (socket: any, request: any) => {
    assert.equal(request.headers.authorization, "Bearer test-admin-token");
    socket.on("message", async (raw: any) => {
      const value = JSON.parse(String(raw));
      if (value._tag !== "Request") return;
      requests.push(value);
      if (value.tag === "subscribeServerConfig") {
        socket.send(JSON.stringify({ _tag: "Chunk", requestId: value.id, values: [{ type: "snapshot", config: { providers: [{ instanceId: "implicitExtra", driver: "futureDriver", enabled: true }], aunNetworkStatus: { state: settings.aunNetwork.enabled ? "ready" : "disabled", aid: settings.aunNetwork.aid, deviceId: "设备一" } } }] })); return;
      }
      if (value.tag === "server.updateSettings") {
        settings = { ...settings, ...value.payload.patch };
        const mutation = value.payload.providerInstanceMutation;
        if (mutation?.operation === "upsert") settings.providerInstances[mutation.instanceId] = mutation.instance;
        if (mutation?.operation === "remove") delete settings.providerInstances[mutation.instanceId];
        await mkdir(join(service.data, "userdata"), { recursive: true });
        await writeFile(join(service.data, "userdata", "settings.json"), JSON.stringify(settings));
      } else assert.equal(value.tag, "server.getSettings");
      socket.send(JSON.stringify({ _tag: "Exit", requestId: value.id, exit: { _tag: "Success", value: settings } }));
    });
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const origin = "http://127.0.0.1:" + (server.address() as any).port;
  await mkdir(join(context.install, "mobile", "server"), { recursive: true });
  await mkdir(join(context.install, "mobile", "runtime"), { recursive: true });
  await writeFile(join(context.install, "mobile", "server", "bin.mjs"), "");
  await writeFile(join(context.install, "mobile", "runtime", "node.exe"), "");
  await mkdir(join(context.install, "node"), { recursive: true }); await writeFile(join(context.install, "node", "desktop-acp.js"), "");
  let alive = true;
  const service = new DesktopNetwork(api, context, {
    alive() { return alive; },
    async stamp() { return alive ? "测试进程凭证" : undefined; },
    async terminate() { alive = false; },
    async execute(_file: string, args: string[]) { commands.push(args); return args.includes("issue") ? JSON.stringify({ token: "test-admin-token", sessionId: "本次管理会话" }) : ""; },
    async launch(file: string, args: string[], options: any) {
      alive = true;
      const base = args[args.indexOf("--base-dir") + 1];
      const settingsBeforeLaunch = await readFile(join(base, "userdata", "settings.json"), "utf8").then(JSON.parse, () => undefined);
      launches.push({ file, args, options, settingsBeforeLaunch });
      await mkdir(join(base, "userdata"), { recursive: true });
      await writeFile(join(base, "userdata", "server-runtime.json"), JSON.stringify({ version: 1, pid: process.pid, origin, port: (server.address() as any).port, startedAt: new Date().toISOString() }));
      return process.pid;
    },
  });
  try { await work(service, { root, api, context, commands, requests, launches, get settings() { return settings; } }); }
  finally { websocket.clients.forEach((socket: any) => socket.terminate()); await new Promise<void>(resolve => websocket.close(() => server.close(() => resolve()))); await rm(root, { recursive: true, force: true }); }
}

test("共享网络输入严格限定操作、AID 和撤销目标", () => {
  const { validateNetworkInput } = require("../installer/node/desktop-network");
  for (const [operation, input] of [["network-status", { token: "禁止" }], ["network-start", { hostAid: "../bad" }], ["network-revoke", {}], ["network-stop", { all: true }], ["network-unknown", {}], ["network-start", []]]) assert.throws(() => validateNetworkInput(operation, input));
  assert.deepEqual(validateNetworkInput("network-start", {}), {});
});

test("安装维护停止已核验的手机共享进程，保留共享设置和授权", async () => fixture(async (service, state) => {
  await service.run("network-start", {});
  const settings = structuredClone(state.settings);
  const identity = await readFile(service.identityFile, "utf8");
  await (service as any).stopForUpdate();
  assert.equal(await service.ownedRuntime(), undefined);
  assert.deepEqual(state.settings, settings);
  assert.equal(await readFile(service.identityFile, "utf8"), identity);
  await (service as any).stopForUpdate();
}));

test("安装换新不合规共享身份，保留旧身份和手机授权，重复执行不再申请", async () => fixture(async (service, state) => {
  const oldAid = "mobile-123456abcdef.agentid.cn";
  state.api.aids.push(oldAid);
  await mkdir(service.data, { recursive: true });
  await writeFile(service.identityFile, JSON.stringify({ hostAid: oldAid, creation: "ready" }));
  const original = state.api.command.bind(state.api);
  state.api.command = async (args: string[]) => args[0] === "ownership"
    ? { data: { type: "agent", declaredOwner: "owner.agentid.cn", ownership: { status: "consensus", owner_aid: "owner.agentid.cn" } } } : original(args);
  const wizard = { signal: new AbortController().signal, status() {}, progress() {}, async ask() { return ""; } };
  const settings = structuredClone(state.settings);
  await service.renewLegacyIdentity(wizard);
  const saved = JSON.parse(await readFile(service.identityFile, "utf8"));
  assert.match(saved.hostAid, /^mobile-[a-z0-9]{6}\.agentid\.cn$/);
  assert.ok(state.api.aids.includes(oldAid));
  assert.deepEqual(state.settings, settings);
  await service.renewLegacyIdentity(wizard);
  assert.equal(state.api.created.length, 1);
}));

test("缺少 T3 交付运行时明确报告不可用，不伪造二维码", async () => fixture(async (service, state) => {
  await rm(join(state.context.install, "mobile"), { recursive: true });
  const status = await service.run("network-status", {}); assert.equal(status.available, false); assert.equal(status.running, false);
  await assert.rejects(service.run("network-qr", {}), /运行|安装|组件/);
}));

test("一键启动复用持久共享身份，注册每个当前 Agent 并隔离工作目录", async () => fixture(async (service, state) => {
  const status = await service.run("network-start", {});
  assert.equal(status.running, true); assert.equal(status.enabled, true); assert.equal(status.state, "ready"); assert.equal(status.environmentId, "test-environment");
  assert.match(status.hostAid, /^mobile-[a-z0-9]{6}\.agentid\.cn$/); assert.equal(state.api.created.length, 1);
  assert.equal(state.launches.length, 1); const launch = state.launches[0];
  assert.ok(Number(launch.args[launch.args.indexOf("--port") + 1]) > 0); assert.ok(launch.args.includes("--no-browser")); assert.ok(launch.args.includes("--auto-bootstrap-project-from-cwd"));
  assert.equal(launch.options.env.AGENT_BRIDGE_STATE_DIR, state.context.state); assert.equal(launch.options.detached, true);
  assert.ok(launch.options.cwd.startsWith(state.context.user));
  const instances: any[] = Object.values(state.settings.providerInstances).filter((entry: any) => entry.driver === "acpRegistry");
  assert.equal(instances.length, 3); assert.deepEqual(instances.map(entry => entry.displayName).sort(), ["DSH", "豆包", "全部桌面 Agent（各自独立会话）"].sort());
  assert.ok(instances.every(entry => entry.config.commandPath === state.context.node));
  assert.equal(instances.filter(entry => entry.config.commandArgs.includes("--peer")).length, 2);
  assert.deepEqual(state.settings.providerInstances.bridge_all.config.commandArgs, [join(state.context.install, "node", "desktop-acp.js"), "--peers", "doubao.agentid.cn,dsh.agentid.cn"]);
  const caller = JSON.parse(await readFile(join(launch.args[launch.args.indexOf("--base-dir") + 1], "agent-bridge.json"), "utf8"));
  assert.deepEqual(caller.desktopFriends, { node: state.context.node, entry: join(state.context.install, "node", "entry.js"), installRoot: state.context.install, state: state.context.state, home: state.context.home, local: state.context.local });
  assert.equal(caller.aid, status.hostAid); assert.equal(caller.aunPath, resolve(state.api.health.details.identityStorePath));
  await service.run("network-start", {}); assert.equal(state.api.created.length, 1); assert.equal(state.launches.length, 1);
  assert.ok(state.settings.providerInstances.retained); assert.ok(state.commands.filter((args: string[]) => args.includes("revoke")).length >= 2);
}));

test("共享续装保留已生成的十二位后缀身份，不重新创建", async () => fixture(async (service, state) => {
  const aid = "mobile-123456abcdef.agentid.cn";
  state.api.aids.push(aid);
  await mkdir(service.data, { recursive: true });
  await writeFile(service.identityFile, JSON.stringify({ hostAid: aid, creation: "ready" }));
  const status = await service.run("network-start", {});
  assert.equal(status.hostAid, aid);
  assert.equal(state.api.created.length, 0);
}));

test("独立环境在首次启动前明确禁用默认提供方，保留原有非提供方设置", async () => fixture(async (service, state) => {
  await mkdir(join(service.data, "userdata"), { recursive: true });
  await writeFile(join(service.data, "userdata", "settings.json"), JSON.stringify({ theme: "dark", providerInstances: { local: { driver: "codex", enabled: true, config: { binaryPath: "原配置" } } }, projectSettingsOverrides: { project1: { branchNamingMode: "prompt", providerInstances: { codex: { enabled: true } } } } }));
  await service.run("network-start", {});
  const before = state.launches[0].settingsBeforeLaunch;
  assert.equal(before.theme, "dark");
  assert.equal(before.providerInstances.codex.enabled, false);
  assert.equal(before.providerInstances.claudeAgent.enabled, false);
  assert.equal(before.providerInstances.local.enabled, false);
  assert.equal(before.providerInstances.local.config.binaryPath, "原配置");
  assert.equal(before.projectSettingsOverrides.project1.providerInstances.codex.enabled, false);
  assert.equal(before.projectSettingsOverrides.project1.branchNamingMode, "prompt");
}));

test("运行中通过正式 schema 禁用所有非桥接提供方并清除项目重新启用覆盖", async () => fixture(async (service, state) => {
  state.settings.providerInstances.retained = { driver: "codex", enabled: true, usageAccess: "allowed", config: { binaryPath: "保留路径" } };
  state.settings.projectSettingsOverrides = { project1: { branchNamingMode: "prompt", providerInstances: { codex: { enabled: true }, retained: { enabled: true }, bridge_all: { enabled: false } } } };
  await service.run("network-start", {});
  for (const [id, instance] of Object.entries(state.settings.providerInstances) as [string, any][]) if (!id.startsWith("bridge_")) assert.equal(instance.enabled, false, id);
  assert.equal(state.settings.providerInstances.codex.enabled, false);
  assert.equal(state.settings.providerInstances.claudeAgent.enabled, false);
  assert.equal(state.settings.providerInstances.implicitExtra.enabled, false);
  assert.equal(state.settings.providerInstances.retained.config.binaryPath, "保留路径");
  assert.equal(state.settings.projectSettingsOverrides.project1.providerInstances.codex.enabled, false);
  assert.equal(state.settings.projectSettingsOverrides.project1.providerInstances.retained.enabled, false);
  assert.equal(state.settings.projectSettingsOverrides.project1.providerInstances.bridge_all.enabled, false);
  assert.equal(state.settings.projectSettingsOverrides.project1.branchNamingMode, "prompt");
  assert.ok(!state.requests.some((request: any) => request.payload.patch?.providerInstances));
}));

test("Agent 绑定变化时更新全部 Agent 成员，不足两个时移除组合入口", async () => fixture(async (service, state) => {
  await service.run("network-start", {});
  state.api.bindings["chatgpt.agentid.cn"] = "chatgpt";
  await service.run("network-start", {});
  assert.equal(state.settings.providerInstances.bridge_all.config.commandArgs.at(-1), "chatgpt.agentid.cn,doubao.agentid.cn,dsh.agentid.cn");
  delete state.api.bindings["dsh.agentid.cn"]; delete state.api.bindings["chatgpt.agentid.cn"];
  await service.run("network-start", {});
  assert.equal(state.settings.providerInstances.bridge_all, undefined);
  assert.equal(Object.values(state.settings.providerInstances).filter((entry: any) => entry.driver === "acpRegistry").length, 1);
}));

test("共享身份沿用配置中的用户 Owner，不把桥接管理员当作 Owner", async () => fixture(async (service, state) => {
  await service.run("network-start", {});
  assert.deepEqual(state.api.createArgs[0], ["create", state.api.created[0], "--owner", "owner.agentid.cn"]);
}));

test("默认 Owner 为空时核验管理员已声明的用户 Owner", async () => fixture(async (service, state) => {
  state.api.config.owner_aid = "";
  await service.run("network-start", {});
  assert.equal(state.api.createArgs[0].at(-1), "owner.agentid.cn");
}));

test("Bridge 自身持有时可作为共享身份 Owner", async () => fixture(async (service, state) => {
  state.api.config.owner_aid = ""; state.api.declaredOwner = "bridge.agentid.cn";
  await service.run("network-start", {});
  assert.equal(state.api.createArgs[0].at(-1), "bridge.agentid.cn");
}));

test("已完成的共享身份被移除后保留原记录，只申请一个新的六位身份并保留手机授权", async () => fixture(async (service, state) => {
  await service.run("network-start", {});
  await service.run("network-stop", {});
  const original = JSON.parse(await readFile(service.identityFile, "utf8"));
  state.api.aids = state.api.aids.filter((aid: string) => aid !== original.hostAid);
  const offline = await service.run("network-status", {});
  assert.equal(offline.state, "error"); assert.match(offline.error, /身份.*移除/);
  assert.deepEqual(offline.allowedPeers, ["phone.agentid.cn"]);
  const restarted = await service.run("network-start", {});
  assert.notEqual(restarted.hostAid, original.hostAid); assert.match(restarted.hostAid, /^mobile-[a-z0-9]{6}\.agentid\.cn$/);
  assert.deepEqual(restarted.allowedPeers, ["phone.agentid.cn"]);
  assert.deepEqual(JSON.parse(await readFile(join(service.data, "bridge-identity-previous.json"), "utf8")), original);
  await service.run("network-start", {}); assert.equal(state.api.created.length, 2);
}));

test("无法确认有效且未绑定的用户 Owner 时不提交创建，修正后仍可继续", async () => fixture(async (service, state) => {
  state.api.config.owner_aid = ""; state.api.declaredOwner = undefined;
  await assert.rejects(service.run("network-start", {}), /Owner/);
  state.api.config.owner_aid = "invalid-owner";
  await assert.rejects(service.run("network-start", {}), /Owner/);
  state.api.config.owner_aid = "doubao.agentid.cn";
  await assert.rejects(service.run("network-start", {}), /Owner/);
  assert.equal(state.api.created.length, 0);
  state.api.config.owner_aid = "owner.agentid.cn";
  await service.run("network-start", {}); assert.equal(state.api.created.length, 1);
}));

test("明确未创建的拒绝保留原 AID，允许修正后重试同一身份", async () => fixture(async (service, state) => {
  state.api.creationRejected = true;
  await assert.rejects(service.run("network-start", {}), /拒绝|创建/);
  state.api.creationRejected = false;
  await service.run("network-start", {});
  assert.equal(state.api.created.length, 2); assert.equal(new Set(state.api.created).size, 1);
}));

test("已有共享 AID 使用运行后台健康信息中的实际身份库路径", async () => fixture(async (service, state) => {
  state.api.config.aun_path = "";
  state.api.health.details.identityStorePath = join(state.root, "后台环境变量身份库");
  state.api.aids.push("existing.agentid.cn");
  await service.run("network-start", { hostAid: "existing.agentid.cn" });
  const caller = JSON.parse(await readFile(join(service.data, "agent-bridge.json"), "utf8"));
  assert.equal(caller.aunPath, state.api.health.details.identityStorePath); assert.equal(state.api.created.length, 0);
}));

test("后台未提供实际身份目录时拒绝猜测，外部身份目录继续拒绝", async () => fixture(async (service, state) => {
  state.api.health = {};
  await assert.rejects(service.run("network-start", {}), /身份.*目录|身份库/);
  state.api.health = { details: { identityStorePath: join(state.root, ".evolcore", "aun") } };
  await assert.rejects(service.run("network-start", {}), /独立|外部/);
  assert.equal(state.launches.length, 0);
}));

test("Windows 进程凭证查询使用 UTF-8 保留中文安装和状态路径", async () => fixture(async (service) => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const value = { ProcessId: process.pid, CreationDate: "固定创建时间", ExecutablePath: service.node, CommandLine: `${service.node} ${service.server} --base-dir ${service.data}` };
  service.io.execute = async (_file: string, args: string[]) => args.at(-1)!.includes("[Console]::OutputEncoding") && args.at(-1)!.includes("UTF8Encoding") ? JSON.stringify(value) : JSON.stringify(value).replaceAll("中文", "乱码");
  try {
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    const first = await service.processStamp(process.pid);
    assert.equal(typeof first, "string"); assert.equal(await service.processStamp(process.pid), first);
  } finally { Object.defineProperty(process, "platform", platform); }
}));

test("管理员和已绑定 Agent 身份不能被共享环境接管", async () => fixture(async (service, state) => {
  for (const hostAid of Object.keys(state.api.bindings)) await assert.rejects(service.run("network-start", { hostAid }), /独立|绑定|管理员/);
  assert.equal(state.launches.length, 0); assert.equal(state.api.created.length, 0);
}));

test("未知创建结果保留同一意图，后续重试不会生成第二个共享身份", async () => fixture(async (service, state) => {
  state.api.creationUnknown = true;
  await assert.rejects(service.run("network-start", {}), /创建|未知/);
  await assert.rejects(service.run("network-start", {}), /创建|未知/);
  assert.equal(state.api.created.length, 1); assert.equal(state.launches.length, 0);
}));

test("二维码来自服务 enrollment，关闭与撤销均走正式 RPC 保留其它设置", async () => fixture(async (service, state) => {
  await service.run("network-start", {});
  const qr = await service.run("network-qr", {}); assert.match(qr.qrUrl, /^t3code:\/\/aun-pair#/); assert.ok(qr.expiresAt > Date.now()); assert.ok(Buffer.from(qr.qrPngBase64, "base64").subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])));
  await service.run("network-revoke", { peerAid: "phone.agentid.cn" }); assert.deepEqual(state.settings.aunNetwork.allowedPeers, []);
  const stopped = await service.run("network-stop", {}); assert.equal(stopped.running, false); assert.equal(stopped.enabled, false); assert.equal(stopped.state, "disabled");
  assert.ok(state.settings.providerInstances.retained); assert.ok(state.requests.some((request: any) => request.tag === "server.updateSettings" && request.payload.patch.aunNetwork?.enabled === false));
  await assert.rejects(service.run("network-qr", {}), /就绪|共享/);
}));


test("回收失效 Agent provider，保留其它独立 T3 设置", async () => fixture(async (service, state) => {
  await service.run("network-start", {});
  delete state.api.bindings["dsh.agentid.cn"];
  await service.run("network-start", {});
  const providers = Object.values(state.settings.providerInstances) as any[];
  assert.equal(providers.filter(entry => entry.driver === "acpRegistry").length, 1);
  assert.ok(state.settings.providerInstances.retained);
}));

test("被掩码的存储口令从本工程状态读取且不写入管理返回值", async () => fixture(async (service, state) => {
  state.api.config.encryption_seed = "******";
  await mkdir(join(state.context.state, "aun"), { recursive: true });
  await writeFile(join(state.context.state, "aun", "config.json"), JSON.stringify({ encryption_seed: "本工程真实测试配置值" }));
  const status = await service.run("network-start", {});
  const caller = JSON.parse(await readFile(join(service.data, "agent-bridge.json"), "utf8"));
  assert.equal(caller.encryptionSeed, "本工程真实测试配置值");
  assert.ok(!JSON.stringify(status).includes(caller.encryptionSeed));
}));

test("共享进程凭证变化时拒绝关闭，不撤销其它服务设置", async () => fixture(async (service, state) => {
  await service.run("network-start", {});
  const ownerFile = join(service.data, "bridge-process.json");
  const owner = JSON.parse(await readFile(ownerFile, "utf8")); owner.stamp = "其它进程凭证";
  await writeFile(ownerFile, JSON.stringify(owner));
  await assert.rejects(service.run("network-stop", {}), /凭证/);
  assert.equal(state.settings.aunNetwork.enabled, true);
}));

test("管理员未唯一配置或 Agent 超过上限时不创建共享身份", async () => fixture(async (service, state) => {
  state.api.bindings["second.agentid.cn"] = "manager";
  await assert.rejects(service.run("network-start", {}), /唯一/);
  delete state.api.bindings["second.agentid.cn"];
  for (let i = 0; i < 33; i++) state.api.bindings[`agent${i}.agentid.cn`] = "doubao";
  await assert.rejects(service.run("network-start", {}), /32/);
  assert.equal(state.api.created.length, 0);
}));


test("共享默认启动复用独立 Windows 任务启动器，保留专属日志和后台环境", async () => fixture(async (service, state) => {
  const processModule = require("../installer/node/desktop-process");
  const original = processModule.launchDesktopProcess, calls: any[] = [];
  processModule.launchDesktopProcess = async (context: any, spec: any) => { calls.push({ context, spec }); return { pid: 43210, logPath: spec.logPath, taskName: "本轮独立任务" }; };
  try {
    const { DesktopNetwork } = require("../installer/node/desktop-network");
    const actual = new DesktopNetwork(state.api, state.context);
    const args = [actual.server, "--base-dir", actual.data];
    const options = { cwd: join(actual.data, "workspace"), detached: true, env: { AGENT_BRIDGE_STATE_DIR: state.context.state, T3CODE_HOME: actual.data } };
    assert.equal(await actual.io.launch(actual.node, args, options), 43210);
    assert.equal(calls.length, 1);
    const { context, spec } = calls[0];
    assert.equal(context, state.context); assert.match(spec.id, /^[a-f0-9-]{36}$/);
    assert.equal(spec.directory, join(actual.data, "processes"));
    assert.equal(spec.executable, actual.node); assert.deepEqual(spec.args, args);
    assert.equal(spec.cwd, options.cwd); assert.deepEqual(spec.env, options.env);
    assert.equal(spec.logPath, join(actual.data, "server-stderr.log"));
  } finally { processModule.launchDesktopProcess = original; }
}));


test("旧安装仍占用同一共享环境时明确报告，禁止重启覆盖凭证或伪装停止", async () => fixture(async (service, state) => {
  await service.run("network-start", {});
  const owner = await readFile(service.ownerFile, "utf8");
  service.io.stamp = async () => undefined;
  const status = await service.run("network-status", {});
  assert.equal(status.state, "error"); assert.equal(status.running, false);
  assert.match(status.error, /其它安装|旧版/);
  await assert.rejects(service.run("network-start", {}), /其它安装|旧版/);
  await assert.rejects(service.run("network-stop", {}), /其它安装|旧版/);
  assert.equal(state.launches.length, 1);
  assert.equal(await readFile(service.ownerFile, "utf8"), owner);
  assert.equal(state.settings.aunNetwork.enabled, true);
}));


test("安装换新遇到已移除的旧格式共享身份时恢复六位身份而不阻断 setup", async () => fixture(async (service, state) => {
  await mkdir(service.data, { recursive: true });
  const original = { hostAid: "mobile-abc12.agentid.cn", creation: "ready" };
  await writeFile(service.identityFile, JSON.stringify(original));
  const wizard = { signal: new AbortController().signal, status() {}, progress() {}, async ask() { return ""; } };
  await service.renewLegacyIdentity(wizard);
  const saved = JSON.parse(await readFile(service.identityFile, "utf8"));
  assert.match(saved.hostAid, /^mobile-[a-z0-9]{6}\.agentid\.cn$/);
  assert.deepEqual(JSON.parse(await readFile(join(service.data, "bridge-identity-previous.json"), "utf8")), original);
  await service.renewLegacyIdentity(wizard);
  assert.equal(state.api.created.length, 1);
}));
