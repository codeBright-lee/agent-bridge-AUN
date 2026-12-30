import assert from "node:assert/strict";
import { copyFile, mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { createContext, Script } from "node:vm";
import test from "node:test";
import { AutomaticSetup, newAgentAid, SetupStep, Wizard } from "../installer/node/automatic";
import { Api, BridgeApi, BridgeApiError, isValidOnboardingProgress, Journal, paths, pause, readJson, run, saveJson, systemExe } from "../installer/node/common";
import { InstallerUi } from "../installer/node/ui";
import { ConsoleWizard } from "../installer/node/console";
import { isTopicId } from "../src-ts/plugins/aun/thread-types";
import { decodeTaskXml, WindowsBridge } from "../installer/node/windows";
import { DesktopMaintenance, validateDesktopInput } from "../installer/node/desktop";
import { promisify } from "node:util";
import * as common from "../installer/node/common";

const execute = promisify(execFile);

test("Unicode 任务 XML 可从 PowerShell 的 Base64 输出还原中文目录", () => {
  const xml = "<Task><Command>C:\\Users\\molian\\Agent Bridge 自选目录\\node.exe</Command></Task>";
  assert.equal(decodeTaskXml(Buffer.from(xml, "utf8").toString("base64")), xml);
  assert.throws(() => decodeTaskXml(""), /无法读取/);
  assert.throws(() => decodeTaskXml("not base64!"), /无效/);
  assert.throws(() => decodeTaskXml(Buffer.from("任务读取失败").toString("base64")), /无法读取/);
});

test("新安装的临时目录与维护日志统一使用总包名", async () => {
  const f = await fixture();
  try {
    const context = paths(join(f.root, "Local", "agent-bridge-aun"), { USERPROFILE: f.root, LOCALAPPDATA: join(f.root, "Local") });
    assert.equal(context.temp.startsWith(join(context.local, "agent-bridge-aun", "temporary")), true);
    assert.equal(new Journal(context).file, join(context.local, "agent-bridge-aun", "maintenance.log"));
    const wxs = await readFile("installer/Product.wxs", "utf8");
    assert.match(wxs, /Id="INSTALLFOLDER" Name="agent-bridge-aun"/);
    assert.doesNotMatch(wxs, /Name="mu-agent-bridge"|LocalAppDataFolder\]mu-agent-bridge/);
  } finally { await f.close(); }
});

test("安装维护日志逐条执行容量上限，超长输出不占满磁盘", async () => {
  const f = await fixture();
  try {
    await writeFile(f.log.file, "旧".repeat(1024 * 1024));
    f.log.write("最新维护结果");
    assert.ok((await stat(f.log.file)).size <= 2 * 1024 * 1024);
    assert.match(await readFile(f.log.file, "utf8"), /最新维护结果/);
    f.log.write("超长".repeat(1024 * 1024));
    assert.ok((await stat(f.log.file)).size <= 2 * 1024 * 1024);
  } finally { await f.close(); }
});

async function fixture() {
  assert.ok(process.env.TMPDIR, "测试必须使用会话 TMPDIR");
  const root = await mkdtemp(join(process.env.TMPDIR, "node-installer-"));
  const context = paths(join(root, "安装目录"), { USERPROFILE: root, LOCALAPPDATA: join(root, "Local"), APPDATA: join(root, "Roaming"), TMPDIR: root });
  if (process.platform === "win32") {
    assert.ok(process.env.MAB_INSTALLER_NATIVE_HELPER, "Windows 回归必须指定真实无窗口宿主");
    await mkdir(context.install, { recursive: true });
    await copyFile(process.env.MAB_INSTALLER_NATIVE_HELPER, context.host);
  }
  const log = new Journal(context), controller = new AbortController();
  const questions: string[] = [], messages: string[] = [], steps: SetupStep[] = [];
  const ui: Wizard = { signal: controller.signal, status: message => messages.push(message), progress: step => steps.push(step), async ask(message) { questions.push(message); return message.includes("WorkBuddy") ? "yes" : "owner.agentid.cn"; } };
  return { root, context, log, controller, ui, questions, messages, steps, close: () => rm(root, { recursive: true, force: true }) };
}

test("已配置且存在的豆包主程序优先于用户目录中的更新器", async () => {
  const f = await fixture();
  try {
    const executable = join(f.context.local, "Doubao", "Application", "app", "Doubao.exe");
    const updater = join(f.context.local, "Doubao", "User Data", "update_data", "Doubao_update", "launcher", "Doubao.exe");
    for (const file of [executable, updater]) { await mkdir(join(file, ".."), { recursive: true }); await writeFile(file, "仅供路径发现，不执行"); }
    assert.equal(await new WindowsBridge(f.context, f.log).findExecutable("doubao", executable), executable);
  } finally { await f.close(); }
});
test("安装器识别已配置的 DSH NEXT 主程序", async () => {
  const f = await fixture();
  try {
    const executable = join(f.context.local, "Programs", "DSH NEXT", "DSH NEXT.exe");
    await mkdir(join(executable, ".."), { recursive: true });
    await writeFile(executable, "仅供路径发现，不执行");
    assert.equal(await new WindowsBridge(f.context, f.log).findExecutable("dsh", executable), executable);
  } finally { await f.close(); }
});

test("Codex 桌面发现排除同名 CLI，并修复原先误选的程序路径", async t => {
  const f = await fixture();
  const executable = (subsystem: number) => {
    const bytes = Buffer.alloc(256);
    bytes.write("MZ"); bytes.writeUInt32LE(64, 60);
    bytes.write("PE\0\0", 64); bytes.writeUInt16LE(0x20b, 88);
    bytes.writeUInt16LE(subsystem, 156);
    return bytes;
  };
  try {
    const directory = join(f.context.local, "Programs", "OpenAI Codex", "app-2.0.0");
    const desktop = join(directory, "ChatGPT.exe"), cli = join(directory, "resources", "codex.exe");
    for (const [file, subsystem] of [[desktop, 2], [cli, 3]] as const) {
      await mkdir(join(file, ".."), { recursive: true }); await writeFile(file, executable(subsystem));
    }
    t.mock.method(common, "run", async (file: string, args: string[]) => {
      assert.equal(file, f.context.host); assert.deepEqual(args, ["applications"]);
      return "[]";
    });
    const bridge = new WindowsBridge(f.context, f.log);
    assert.equal(await bridge.findExecutable("chatgpt"), desktop);
    assert.equal(await bridge.findExecutable("chatgpt", cli), desktop, "旧配置不能继续复用控制台 EXE");
    await rm(desktop);
    assert.equal(await bridge.findExecutable("chatgpt", cli), undefined, "只装 CLI 不能报告发现桌面客户端");
    await writeFile(cli, "安装尚未完成");
    assert.equal(await bridge.findExecutable("chatgpt", cli), undefined);
    const codexDesktop = join(directory, "Codex.exe");
    await writeFile(codexDesktop, executable(2));
    assert.equal(await bridge.findExecutable("chatgpt", codexDesktop), codexDesktop);
  } finally { await f.close(); }
});

test("Codex Store 安装无需卸载注册表即可发现，优先桌面入口并排除 CLI", async t => {
  const f = await fixture();
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  try {
    const directory = join(f.root, "WindowsApps", "OpenAI.Codex_26.1218.14179.0", "app");
    const desktop = join(directory, "ChatGPT.exe"), cli = join(directory, "resources", "codex.exe");
    const bytes = Buffer.alloc(256);
    bytes.write("MZ"); bytes.writeUInt32LE(64, 60); bytes.write("PE\0\0", 64);
    bytes.writeUInt16LE(0x20b, 88); bytes.writeUInt16LE(2, 156);
    await mkdir(join(cli, ".."), { recursive: true });
    await writeFile(desktop, bytes);
    bytes.writeUInt16LE(3, 156); await writeFile(cli, bytes);
    t.mock.method(common, "run", async (file: string, args: string[]) => {
      if (file === f.context.host) { assert.deepEqual(args, ["applications"]); return "[]"; }
      assert.match(file, /powershell\.exe$/i);
      const script = Buffer.from(args.at(-1)!, "base64").toString("utf16le");
      assert.match(script, /Get-AppxPackage/);
      return JSON.stringify([desktop, cli]);
    });
    Object.defineProperty(process, "platform", { value: "win32" });
    const bridge = new WindowsBridge(f.context, f.log);
    assert.equal(await bridge.findExecutable("chatgpt"), desktop);
    await rm(desktop);
    assert.equal(await bridge.findExecutable("chatgpt"), undefined, "失效 Store 桌面入口不能回退到 CLI");
  } finally {
    Object.defineProperty(process, "platform", platform);
    await f.close();
  }
});

test("安装初始化显示后台返回的实际端口，不使用配置端口代替", async () => {
  const f = await fixture();
  const api: Api = {
    command: async () => { throw new Error("不应创建身份"); },
    async request<T = any>(path: string): Promise<T> {
      if (path === "/api/plugins") return { plugins: [{ id: "doubao", status: "ready" }] } as T;
      if (path === "/api/plugins/doubao/health") return { status: "ready", details: { transport: "cdp", port: 52722 } } as T;
      throw new Error(`不应猜测配置端口：${path}`);
    },
  };
  try {
    await new AutomaticSetup(api, f.context, f.log, f.ui, async () => undefined).initialize("doubao");
    assert.match(await readFile(f.log.file, "utf8"), /52722/);
    assert.doesNotMatch(await readFile(f.log.file, "utf8"), /9227|9230/);
  } finally { await f.close(); }
});

class FakeApi implements Api {
  owners = new Map<string, string>();
  bindings: Record<string, string> = {};
  bindingTimes: Record<string, string> = {};
  unmanagedAids = new Set<string>();
  created: string[][] = [];
  attemptedCreates: string[][] = [];
  bridgeNameConflicts = 0;
  bridgeCreateFailure = false;
  foreignBridgeAids = new Set<string>();
  calls: Array<[string, string, unknown]> = [];
  failure?: string;
  workbuddyTransport = "cdp";
  messageMode: "correct" | "pending" | "wrong" = "correct";
  messages: Array<{ argv: string[]; record: any; token: string }> = [];
  messageQueries = 0;
  ownerQueries = 0;
  async command<T = any>(argv: string[]): Promise<T> {
    if (argv[0] === "bind") {
      assert.equal(argv[3], "--offline");
      this.calls.push(["offline-bind", "POST", [...argv]]);
      this.bindings[argv[1]] = argv[2]; this.bindingTimes[argv[1]] = `绑定-${this.calls.length}`;
      return { ok: true, data: { aid: argv[1], agent: argv[2] } } as T;
    }
    if (argv[0] === "message") {
      let message = this.messages.find(message => message.record.requestId === argv[2]);
      if (argv[1] === "send") {
        const option = (name: string) => argv[argv.indexOf(name) + 1];
        const text = option("--text"), token = text.split("只回复：")[1]?.trim() ?? "";
        const record = { selfAid: option("--self"), peerAid: option("--to"), requestId: `test-${this.messages.length + 1}`, status: "pending", payload: { type: "text", text, thread_id: option("--thread") } };
        message = { argv: [...argv], record, token }; this.messages.push(message);
      } else this.messageQueries++;
      assert.ok(message, "消息查询必须复用原请求");
      const response = this.messageMode === "pending" ? undefined : { type: "text", role: "reply", request_id: message.record.requestId, thread_id: message.record.payload.thread_id, text: this.messageMode === "correct" ? message.token : "这不是所要求的校验码" };
      return { ok: true, data: { action: argv[1], record: { ...message.record, deliveryStatus: "delivered", response } } } as T;
    }
    if (argv[0] === "list") return { data: { aids: [...this.owners.keys()], bindings: { ...this.bindings } } } as T;
    if (argv[0] === "default-owner") return { data: { owner_aid: "owner.agentid.cn" } } as T;
    if (argv[0] === "create") {
      this.attemptedCreates.push([...argv]);
      if (argv[1].startsWith("bridge-") && this.bridgeNameConflicts > 0) {
        this.bridgeNameConflicts--;
        throw new BridgeApiError("AID 名称已被占用", { code: "AID_NAME_TAKEN", stage: "register", created: false, aid: argv[1] });
      }
      if (this.foreignBridgeAids.has(argv[1])) throw new BridgeApiError("AID 名称已被占用", { code: "AID_NAME_TAKEN", stage: "register", created: false, aid: argv[1] });
      if (argv[1].startsWith("bridge-") && this.bridgeCreateFailure) throw new Error("模拟连接超时，创建结果未确认");
      if (!this.owners.has(argv[1])) this.owners.set(argv[1], argv[3]); this.created.push(argv);
      if (this.failure === "create" && argv[1].startsWith("qwenwork-")) throw new Error("模拟创建中断，保留 planned AID。");
      return { ok: true, data: { status: "existing", operationId: argv[3] === "owner.agentid.cn" ? "owner-op-1" : `child-op-${this.created.length}` } } as T;
    }
    if (argv[0] === "ownership") { this.ownerQueries++; return { data: { type: "agent", declaredOwner: this.failure === "owner" ? "changed.agentid.cn" : this.owners.get(argv[1]), ownership: { status: "consensus", owner_aid: this.owners.get(argv[1]), cached: false } } } as T; }
    throw new Error(`测试中出现未约定的命令：${argv}`);
  }
  async request<T = any>(path: string, method = "GET", body?: any): Promise<T> {
    this.calls.push([path, method, body]);
    if (path === "/api/plugins/aun/identities") return { bindings: { ...this.bindings }, bindingTimes: { ...this.bindingTimes }, groups: { muAgentBridge: [...this.owners.keys()].filter(aid => !this.unmanagedAids.has(aid)) } } as T;
    if (path === "/api/plugins") return { plugins: ["manager", "workbuddy", "qwenwork"].map(id => ({ id, displayName: id, status: "ready" })) } as T;
    if (path === "/api/agents/availability") return { agents: ["workbuddy", "qwenwork"].map(id => ({ id, available: true })) } as T;
    if (path.endsWith("/health")) return { status: "ready", details: { transport: this.workbuddyTransport } } as T;
    if (path.endsWith("/config")) return { transport: this.workbuddyTransport, allowedPeers: [], allowedAgents: [] } as T;
    if (path.endsWith("/aid")) { this.bindings[body.aid] = path.split("/")[3]; this.bindingTimes[body.aid] = `绑定-${this.calls.length}`; }
    if (path === "/api/plugins/aun/unbind") { delete this.bindings[body.aid]; delete this.bindingTimes[body.aid]; }
    return { ok: true } as T;
  }
}

function desktopService(f: Awaited<ReturnType<typeof fixture>>, api: FakeApi, stopDesktop?: (executable: string) => Promise<unknown>) {
  class Bridge extends WindowsBridge {
    async findExecutable(id: string) { return ["workbuddy", "qwenwork"].includes(id) ? "客户端.exe" : undefined; }
  }
  class Service extends DesktopMaintenance { async api() { return api as unknown as BridgeApi; } }
  return new Service(f.context, f.log, new Bridge(f.context, f.log), "win32", stopDesktop);
}

test("安装预创建已发现 Agent 的 AID，未选择时不关联或重启，稍后复用原身份", async () => {
  const f = await fixture(), api = new FakeApi();
  const module = require("../installer/node/npm-install"), original = module.installNpmBackend;
  module.installNpmBackend = async () => ({ api, version: "1.0.113", pluginFailures: [] });
  f.ui.identity = async initial => initial;
  try {
    const service = desktopService(f, api, async () => assert.fail("未确认前不得停止客户端"));
    await service.work("setup", {}, f.ui);
    const file = join(f.context.state, "installer-onboarding.json");
    const prepared: any = await readJson(file);
    for (const id of ["workbuddy", "qwenwork"]) {
      const entry = prepared.agents[id];
      assert.match(entry.aid, new RegExp(`^${id}-[a-z0-9]{6}\\.agentid\\.cn$`));
      assert.equal(entry.status, "created");
      assert.equal(api.owners.get(entry.aid), prepared.bridgeAid);
      assert.equal(api.bindings[entry.aid], undefined, "未选择的客户端只有身份，没有关联");
    }
    assert.equal(api.calls.some(([path, method]) => method !== "GET" && /\/(?:workbuddy|qwenwork)\//.test(path)), false);
    const childCreates = () => api.created.filter(argv => !argv[1].startsWith("bridge-")).length;
    const count = childCreates();
    await service.work("setup", {}, f.ui);
    assert.equal(childCreates(), count, "续装复用已创建的身份");
    const scanned = await service.scan(api);
    assert.equal(scanned.find(agent => agent.id === "workbuddy")?.aid, prepared.agents.workbuddy.aid);
    assert.equal(scanned.find(agent => agent.id === "workbuddy")?.bound, false);
    await service.work("onboard", { agents: { qwenwork: { mode: "bind", aid: prepared.agents.qwenwork.aid } }, noDesktopRestart: false }, f.ui);
    assert.equal(api.bindings[prepared.agents.qwenwork.aid], "qwenwork");
    assert.equal(api.bindings[prepared.agents.workbuddy.aid], undefined);
    assert.equal(childCreates(), count, "稍后关联不另建 AID");
    assert.equal(api.messages.length, 0);
  } finally { module.installNpmBackend = original; await f.close(); }
});

test("安装插件更新失败仍准备其它客户端身份，单项重试不重跑成功项", async () => {
  const f = await fixture(), api = new FakeApi();
  const module = require("../installer/node/npm-install"), original = module.installNpmBackend;
  let downloads = 0;
  module.installNpmBackend = async () => { downloads++; return { api, version: "1.0.123", pluginFailures: ["doubao：npm 下载失败"] }; };
  f.ui.identity = async initial => initial;
  try {
    const service = desktopService(f, api);
    const result: any = await service.work("setup", {}, f.ui);
    assert.equal(result.partial, true);
    assert.match(result.failures.join("；"), /doubao.*npm 下载失败/);
    const file = join(f.context.state, "installer-onboarding.json"), prepared: any = await readJson(file);
    assert.ok(prepared.agents.workbuddy.aid); assert.ok(prepared.agents.qwenwork.aid);
    const creates = api.created.filter(args => !args[1].startsWith("bridge-")).length;
    api.calls.length = 0;
    await service.work("setup-agent", { pluginId: "qwenwork" }, f.ui);
    assert.equal(downloads, 1, "单项重试不得重新安装后台");
    assert.equal(api.created.filter(args => !args[1].startsWith("bridge-")).length, creates, "单项重试保留已准备身份");
    assert.equal(api.calls.some(([path]) => path.includes("/workbuddy/")), false, "不读取或启动成功的客户端");
    assert.equal(api.messages.length, 0);
  } finally { module.installNpmBackend = original; await f.close(); }
});

test("桌面插件单项更新只请求选中插件，失效选择拒绝进入任务", async () => {
  const f = await fixture(), api = new FakeApi();
  const module = require("../installer/node/npm-install"), original = module.updatePlugins;
  const calls: string[] = [];
  module.updatePlugins = async (_api: unknown, _wizard: unknown, id: string) => { calls.push(id); return []; };
  try {
    const service = desktopService(f, api);
    const result: any = await service.work("plugin-update", { pluginId: "doubao" }, f.ui);
    assert.deepEqual(calls, ["doubao"]); assert.equal(result.partial, false);
    for (const operation of ["plugin-update", "setup-agent"]) {
      for (const input of [{}, { pluginId: "../doubao" }, { pluginId: "" }, { pluginId: "doubao", agents: {} }]) assert.throws(() => validateDesktopInput(operation, input));
    }
    assert.throws(() => validateDesktopInput("setup-agent", { pluginId: "manager" }));
    for (const pluginId of ["aun", "abweb", "manager"]) assert.equal(validateDesktopInput("plugin-update", { pluginId }).pluginId, pluginId);
  } finally { module.updatePlugins = original; await f.close(); }
});

test("旧安装跳过项仍预创建身份，既有关联未选时不检查连接或重启", async () => {
  const f = await fixture(), api = new FakeApi();
  const bridgeAid = "bridge-abc123.agentid.cn", aid = "workbuddy-def456.agentid.cn";
  api.owners.set(bridgeAid, bridgeAid); api.bindings[bridgeAid] = "manager";
  api.owners.set(aid, bridgeAid); api.bindings[aid] = "workbuddy";
  try {
    await saveJson(join(f.context.state, "installer-onboarding.json"), { schemaVersion: 1, bridgeAid, ownerAid: bridgeAid,
      agents: { qwenwork: { mode: "skip", status: "skipped" } }, completed: true });
    const state = await new AutomaticSetup(api, f.context, f.log, f.ui, async id => ["workbuddy", "qwenwork"].includes(id) ? "客户端.exe" : undefined,
      { identitiesOnly: true, noDesktopRestart: true, deferDesktopConnection: true }).run();
    assert.equal(state.agents.workbuddy.aid, aid);
    assert.equal(state.agents.workbuddy.status, "preserved");
    assert.equal(state.agents.qwenwork.status, "created");
    assert.equal(api.bindings[state.agents.qwenwork.aid!], undefined);
    assert.equal(api.calls.some(([path]) => /\/(?:workbuddy|qwenwork)\/(?:health|start|stop|config)$/.test(path) && !path.endsWith("/config")), false);
    assert.equal(api.messages.length, 0);
  } finally { await f.close(); }
});

test("预创建身份断开后可恢复原连接，并在稍后关联时复用原 AID", async () => {
  const f = await fixture();
  const disconnected = new Set<string>();
  const api = new class extends FakeApi {
    async command<T = any>(argv: string[]): Promise<T> {
      if (argv[0] === "ownership" && disconnected.has(argv[1])) throw new Error("此 AID 尚未连接，请先恢复原身份连接");
      if (argv[0] === "create") disconnected.delete(argv[1]);
      return super.command<T>(argv);
    }
  }();
  f.ui.identity = async initial => initial;
  const options = { identitiesOnly: true, deferDesktopConnection: true, noDesktopRestart: true };
  try {
    const setup = () => new AutomaticSetup(api, f.context, f.log, f.ui, async id => ["qwenwork", "workbuddy"].includes(id) ? "客户端.exe" : undefined, options).run();
    const first = await setup();
    // 复现曾经关联、后来在外部解除的续装进度。
    first.agents.qwenwork = { ...first.agents.qwenwork, mode: "bind", status: "bound" };
    await saveJson(join(f.context.state, "installer-onboarding.json"), first);
    for (const agent of Object.values(first.agents)) disconnected.add(agent.aid!);
    assert.equal((await setup()).completed, true);
    const aid = first.agents.qwenwork.aid!;
    disconnected.add(aid);
    const result: any = await desktopService(f, api).work("onboard", { agents: { qwenwork: { mode: "bind", aid } }, noDesktopRestart: false }, f.ui);
    assert.equal(result.partial, false);
    assert.equal(api.bindings[aid], "qwenwork");
    assert.equal(new Set(api.created.map(argv => argv[1])).size, 3, "恢复连接不得注册其它身份");
  } finally { await f.close(); }
});

test("预创建中断后核验同一身份，Owner 不符时保留并阻止关联", async () => {
  const f = await fixture(), api = new FakeApi();
  f.ui.identity = async initial => initial;
  try {
    api.failure = "create";
    const options = { identitiesOnly: true, deferDesktopConnection: true, noDesktopRestart: true } as any;
    await new AutomaticSetup(api, f.context, f.log, f.ui, async () => "客户端.exe", options).run();
    const before: any = await readJson(join(f.context.state, "installer-onboarding.json"));
    assert.equal(before.agents.qwenwork.status, "planned");
    api.failure = undefined;
    const result: any = await new AutomaticSetup(api, f.context, f.log, f.ui, async () => "客户端.exe", options).run();
    assert.equal(result.agents.qwenwork.aid, before.agents.qwenwork.aid);
    assert.equal(result.agents.qwenwork.status, "created");
    assert.equal(api.attemptedCreates.filter(argv => argv[1] === before.agents.qwenwork.aid).length, 1);
    api.owners.set(before.agents.qwenwork.aid, "other.agentid.cn");
    await assert.rejects(desktopService(f, api).work("onboard", { agents: { qwenwork: { mode: "bind", aid: before.agents.qwenwork.aid } }, noDesktopRestart: false }, f.ui), /Owner/);
    assert.equal(api.bindings[before.agents.qwenwork.aid], undefined);
  } finally { await f.close(); }
});

test("桌面自动发现为已安装客户端生成短 AID，未连接 CDP 也先关联且不重启或发消息", async () => {
  const f = await fixture();
  const api = new class extends FakeApi {
    async request<T = any>(path: string, method = "GET", body?: any): Promise<T> {
      if (path === "/api/plugins") return { plugins: ["manager", "workbuddy", "qwenwork", "doubao"].map(id => ({ id, displayName: id, status: "ready" })) } as T;
      if (path === "/api/agents/availability") return { agents: ["workbuddy", "qwenwork", "doubao"].map(id => ({ id, available: true })) } as T;
      if (path.endsWith("/aid") && !path.includes("/manager/")) throw new Error("普通关联入口要求目标 Agent 已启动");
      return super.request<T>(path, method, body);
    }
  }();
  api.workbuddyTransport = "stdio";
  f.ui.identity = async initial => initial;
  try {
    const result: any = await desktopService(f, api).work("onboard", { agents: {}, autoDiscover: true, noDesktopRestart: true } as any, f.ui);
    assert.equal(result.partial, true);
    const state: any = await readJson(join(f.context.state, "installer-onboarding.json"));
    assert.equal(state.completed, false);
    assert.equal(state.failures.length, 1);
    assert.equal(state.ownerAid, state.bridgeAid);
    assert.match(state.agents.workbuddy.aid, /^workbuddy-[a-z0-9]{6}\.agentid\.cn$/);
    assert.match(state.agents.qwenwork.aid, /^qwenwork-[a-z0-9]{6}\.agentid\.cn$/);
    assert.match(state.agents.doubao.aid, /^doubao-[a-z0-9]{6}\.agentid\.cn$/);
    for (const id of ["workbuddy", "qwenwork", "doubao"]) {
      assert.equal(api.bindings[state.agents[id].aid], id);
      assert.equal(api.owners.get(state.agents[id].aid), state.bridgeAid);
    }
    assert.equal(api.created.length, 4);
    assert.equal(api.calls.filter(([path]) => path === "offline-bind").length, 3);
    assert.equal(api.messages.length, 0);
    assert.equal(api.calls.some(([path]) => /\/(?:start|stop|restart-desktop)$/.test(path) && !path.includes("/manager/")), false);
    const workbuddy = f.steps.filter(step => step.id === "workbuddy").at(-1)!;
    assert.equal(workbuddy.status, "failed", "CDP 连接异常必须作为非阻断步骤显示");
    assert.match(workbuddy.detail, /已关联.*桌面连接未就绪/);
    assert.match(workbuddy.error!, /本次未重启或发送测试消息/);
    assert.equal(state.agents.chatgpt, undefined, "未发现的客户端不得创建身份");
  } finally { await f.close(); }
});

for (const fails of [false, true]) test(`MSI 初始化保留关联并恢复未就绪客户端：${fails ? "重启失败" : "重启成功"}`, async () => {
  const f = await fixture(), api = new FakeApi();
  const module = require("../installer/node/npm-install"), original = module.installNpmBackend;
  module.installNpmBackend = async () => ({ api, version: "1.0.113", pluginFailures: [] });
  const request = api.request.bind(api);
  let restarted = false, stoppedExecutable: string | undefined;
  api.request = async (path: string, method?: string, body?: any) => {
    if (path === "/api/plugins/qwenwork/health") return (restarted ? { status: "ready", details: { port: 52722 } } : { status: "degraded", message: "CDP 不可用" }) as any;
    const result = await request(path, method, body);
    if (path === "/api/plugins/qwenwork/start" && method === "POST") restarted = true;
    return result;
  };
  f.ui.identity = async initial => initial;
  try {
    const service = desktopService(f, api, async executable => {
      stoppedExecutable = executable;
      if (fails) throw new Error("客户端重启失败：拒绝访问 PID=4321");
      return [4321];
    });
    const prepared: any = await service.work("setup", {}, f.ui);
    assert.equal(prepared.version, "1.0.113");
    assert.equal(stoppedExecutable, undefined, "身份准备阶段不得重启");
    const result: any = await service.work("onboard", { agents: {
      qwenwork: { mode: "bind", aid: prepared.agents.qwenwork.aid },
      workbuddy: { mode: "bind", aid: prepared.agents.workbuddy.aid }
    }, noDesktopRestart: false }, f.ui);
    assert.equal(stoppedExecutable, "客户端.exe");
    assert.ok(api.calls.some(([path, method]) => path === "/api/plugins/qwenwork/stop" && method === "POST"));
    assert.equal(api.calls.some(([path, method]) => path === "/api/plugins/qwenwork/start" && method === "POST"), !fails);
    assert.equal(api.calls.some(([path]) => /workbuddy\/(?:start|stop|restart-desktop)$/.test(path)), false, "已就绪客户端继续复用连接");
    assert.equal(api.messages.length, 0, "安装恢复连接不自动发送聊天消息");
    const state: any = await readJson(join(f.context.state, "installer-onboarding.json"));
    assert.equal(state.completed, !fails); assert.equal(state.ownerAid, state.bridgeAid);
    for (const id of ["qwenwork", "workbuddy"]) {
      assert.ok(api.bindings[state.agents[id].aid], `${id} 的身份关联必须保留`);
      assert.equal(state.agents[id].messageTest, undefined);
    }
    assert.equal(result.failures.length, fails ? 1 : 0);
    assert.equal(result.partial, fails);
    if (fails) assert.match(result.failures[0], /拒绝访问 PID=4321/);
    else assert.match(await readFile(f.log.file, "utf8"), /52722/);
  } finally { module.installNpmBackend = original; await f.close(); }
});

test("桌面页重连只处理已关联 Agent，并在启动后核验实时连接", async () => {
  const f = await fixture(), api = new FakeApi(), aid = "qw12345.agentid.cn";
  api.owners.set("bridge.agentid.cn", "bridge.agentid.cn"); api.bindings["bridge.agentid.cn"] = "manager";
  api.owners.set(aid, "bridge.agentid.cn"); api.bindings[aid] = "qwenwork";
  let terminated: string | undefined;
  try {
    const setup = new AutomaticSetup(api, f.context, f.log, f.ui, async () => "QwenWork.exe", {}, async executable => { terminated = executable; return [4321]; });
    const result: any = await (setup as any).reconnectBoundAgent("qwenwork");
    assert.equal(terminated, "QwenWork.exe");
    assert.equal(result.aid, aid);
    assert.ok(api.calls.some(([path, method]) => path === "/api/plugins/qwenwork/stop" && method === "POST"));
    assert.ok(api.calls.some(([path, method]) => path === "/api/plugins/qwenwork/start" && method === "POST"));
    assert.match(await readFile(f.log.file, "utf8"), /PID=4321/);
    assert.match(await readFile(f.log.file, "utf8"), /停止请求已返回/);
    assert.match(await readFile(f.log.file, "utf8"), /启动请求已返回/);
    assert.match(await readFile(f.log.file, "utf8"), /健康检查/);
    assert.equal(api.bindings[aid], "qwenwork");
  } finally { await f.close(); }
});

test("桌面页连通性测试复用当前绑定，单独发送一次消息", async () => {
  const f = await fixture(), api = new FakeApi(), aid = "qw12345.agentid.cn";
  api.owners.set("bridge.agentid.cn", "bridge.agentid.cn"); api.bindings["bridge.agentid.cn"] = "manager";
  api.owners.set(aid, "bridge.agentid.cn"); api.bindings[aid] = "qwenwork";
  await saveJson(join(f.context.state, "installer-onboarding.json"), { schemaVersion: 1, bridgeAid: "bridge.agentid.cn", ownerAid: "bridge.agentid.cn", agents: { qwenwork: { aid, status: "bound" } }, completed: false });
  const service = desktopService(f, api);
  try {
    const result: any = await service.work("agent-test" as any, { pluginId: "qwenwork" } as any, f.ui);
    assert.equal(result.aid, aid);
    assert.equal(api.messages.length, 1);
    assert.equal(api.messages[0].record.peerAid, aid);
    assert.ok(api.bindings[aid], "测试不得改动原关联");
  } finally { await f.close(); }
});

test("桌面明确重试失败的消息测试时保留旧凭证并发送新请求，未知请求只查询", async () => {
  for (const status of ["failed", "pending", "unknown"]) {
    const f = await fixture(), api = new FakeApi(), aid = "qw12345.agentid.cn";
    const bridgeAid = "bridge.agentid.cn", original = { selfAid: bridgeAid, threadId: "thread-1798530671885-72ce-0d79", token: "安装测试通过-165b1127b407", requestId: "task-failed" };
    api.owners.set(bridgeAid, bridgeAid); api.bindings[bridgeAid] = "manager";
    api.owners.set(aid, bridgeAid); api.bindings[aid] = "qwenwork";
    await saveJson(join(f.context.state, "installer-onboarding.json"), { schemaVersion: 1, bridgeAid, ownerAid: bridgeAid, agents: { qwenwork: { aid, status: "bound", messageTest: original } }, completed: false });
    const command = api.command.bind(api);
    let queries = 0;
    api.command = async <T = any>(argv: string[]): Promise<T> => {
      if (argv[0] === "message" && argv[1] === "query" && argv[2] === original.requestId) {
        queries++;
        if (status !== "failed") throw new Error("原请求仍在等待，仅核对原记录");
        return { data: { record: { selfAid: bridgeAid, peerAid: aid, requestId: original.requestId, status, payload: { thread_id: original.threadId } } } } as T;
      }
      return command<T>(argv);
    };
    try {
      const service = desktopService(f, api);
      if (status === "failed") {
        await service.work("agent-test", { pluginId: "qwenwork" }, f.ui);
        const saved = await readJson<any>(join(f.context.state, "installer-onboarding.json"));
        assert.equal(api.messages.length, 1);
        assert.notEqual(saved.agents.qwenwork.messageTest.requestId, original.requestId);
        assert.notEqual(saved.agents.qwenwork.messageTest.threadId, original.threadId);
        assert.equal(saved.agents.qwenwork.messageTest.reply, api.messages[0].token);
        const archive = join(f.context.state, "installer-message-tests");
        assert.deepEqual(await readJson(join(archive, (await readdir(archive))[0])), { ...original, aid, status: "failed" });
        assert.match(await readFile(f.log.file, "utf8"), /task-failed/);
      } else {
        await assert.rejects(service.work("agent-test", { pluginId: "qwenwork" }, f.ui), /原请求仍在等待/);
        assert.equal(api.messages.length, 0);
        assert.deepEqual((await readJson<any>(join(f.context.state, "installer-onboarding.json"))).agents.qwenwork.messageTest, original);
      }
      assert.equal(queries, 1);
      assert.equal(api.bindings[aid], "qwenwork");
    } finally { await f.close(); }
  }
});

test("桌面批量重连逐项执行，权限失败不丢失关联且继续其它客户端", async () => {
  const f = await fixture(), api = new FakeApi();
  api.owners.set("bridge.agentid.cn", "bridge.agentid.cn"); api.bindings["bridge.agentid.cn"] = "manager";
  for (const id of ["qwenwork", "workbuddy"]) { const aid = `${id}.agentid.cn`; api.owners.set(aid, "bridge.agentid.cn"); api.bindings[aid] = id; }
  class Service extends DesktopMaintenance { async api() { return api as unknown as BridgeApi; } }
  class Bridge extends WindowsBridge { async findExecutable(id: string) { return `${id}.exe`; } }
  const service = new Service(f.context, f.log, new Bridge(f.context, f.log), "win32", async executable => {
    if (executable === "qwenwork.exe") throw new Error("taskkill 失败：PID=9876；用户 SID=当前用户；系统错误=拒绝访问");
    return [4321];
  });
  try {
    const result: any = await service.work("agent-connect", { pluginIds: ["qwenwork", "workbuddy"] } as any, f.ui);
    assert.equal(result.partial, true);
    assert.match(result.failures[0], /PID=9876.*拒绝访问/);
    assert.match(result.message, /成功 1 个，失败 1 个/);
    assert.equal(result.connected[0].pluginId, "workbuddy");
    assert.equal(api.bindings["qwenwork.agentid.cn"], "qwenwork");
    assert.equal(api.messages.length, 0);
  } finally { await f.close(); }
});

test("连接未就绪的单独测试不发送消息，扫描展示连接及旧测试状态", async () => {
  const f = await fixture(), api = new FakeApi(), aid = "qwenwork.agentid.cn";
  api.owners.set("bridge.agentid.cn", "bridge.agentid.cn"); api.bindings["bridge.agentid.cn"] = "manager";
  api.owners.set(aid, "bridge.agentid.cn"); api.bindings[aid] = "qwenwork";
  const request = api.request.bind(api);
  api.request = async (path, method, body) => path === "/api/plugins/qwenwork/health" ? { status: "degraded", message: "CDP 不可用" } as any : request(path, method, body);
  try {
    const service = desktopService(f, api);
    await assert.rejects(service.work("agent-test", { pluginId: "qwenwork" }, f.ui), /先执行.*重启并连接/);
    assert.equal(api.messages.length, 0);
    const qwen = (await service.scan(api)).find(agent => agent.id === "qwenwork")!;
    assert.equal(qwen.connectionStatus, "unavailable");
    assert.match(qwen.connectionError!, /CDP/);
    assert.equal(qwen.testPassed, false);
  } finally { await f.close(); }
});

test("桌面手工关联同样保留 CDP 失败项，不重启也不发送测试消息", async () => {
  const f = await fixture(), api = new FakeApi();
  const request = api.request.bind(api);
  api.request = async (path, method, body) => path === "/api/plugins/qwenwork/health"
    ? { status: "degraded", message: "CDP 不可用" } as any : request(path, method, body);
  try {
    const result: any = await desktopService(f, api).work("onboard", { agents: { qwenwork: { mode: "create" } }, noDesktopRestart: true }, f.ui);
    assert.equal(result.partial, true);
    assert.equal(api.bindings[result.agents.qwenwork.aid], "qwenwork");
    assert.equal(api.messages.length, 0);
    assert.equal(api.calls.some(([path]) => /\/qwenwork\/(?:start|stop|restart-desktop)$/.test(path)), false);
  } finally { await f.close(); }
});

test("桌面自动发现只接受明确布尔选项，不混用手工选择或客户端重启", () => {
  const input = { agents: {}, autoDiscover: true, noDesktopRestart: true };
  assert.deepEqual(validateDesktopInput("onboard", input), input);
  for (const value of [
    { ...input, autoDiscover: "true" },
    { ...input, noDesktopRestart: false },
    { ...input, agents: { workbuddy: { mode: "create" } } },
  ]) assert.throws(() => validateDesktopInput("onboard", value));
});

test("桌面升级自动发现只补充新客户端，保留已有绑定与 Bridge 的外部 Owner", async () => {
  const f = await fixture(), api = new FakeApi();
  const bridgeAid = "bridge.agentid.cn", existingAid = "existing.agentid.cn", ownerAid = "external.agentid.cn";
  api.owners.set(bridgeAid, ownerAid); api.bindings[bridgeAid] = "manager";
  api.owners.set(existingAid, "original.agentid.cn"); api.bindings[existingAid] = "workbuddy";
  await saveJson(join(f.context.state, "installer-onboarding.json"), { schemaVersion: 1, bridgeAid, ownerAid, agents: {}, completed: true });
  try {
    const service = desktopService(f, api);
    const state: any = await service.work("onboard", { agents: {}, autoDiscover: true, noDesktopRestart: true } as any, f.ui);
    assert.equal(state.bridgeAid, bridgeAid); assert.equal(state.ownerAid, ownerAid);
    assert.equal(state.agents.workbuddy.aid, existingAid);
    assert.equal(api.owners.get(existingAid), "original.agentid.cn");
    assert.equal(api.bindings[existingAid], "workbuddy");
    assert.equal(api.owners.get(state.agents.qwenwork.aid), bridgeAid);
    assert.equal(api.created.some(argv => argv[1] === existingAid || argv[1] === ownerAid), false);
    const created = api.created.filter(argv => argv[1] !== bridgeAid).length;
    await service.work("onboard", { agents: {}, autoDiscover: true, noDesktopRestart: true } as any, f.ui);
    assert.equal(api.created.filter(argv => argv[1] !== bridgeAid).length, created, "重复自动发现不得增加客户端身份");
    assert.equal(api.messages.length, 0);
  } finally { await f.close(); }
});

test("桌面自动关联后手工解绑保留跳过意图，明确选择后才允许重新接入", async () => {
  const f = await fixture(), api = new FakeApi(); f.ui.identity = async initial => initial;
  try {
    const service = desktopService(f, api);
    const options = { agents: {}, autoDiscover: true, noDesktopRestart: true } as any;
    const first: any = await service.work("onboard", options, f.ui);
    const aid = first.agents.workbuddy.aid;
    await service.run("agent-unbind", { pluginId: "workbuddy", aids: [aid] });
    const second: any = await service.work("onboard", options, f.ui);
    assert.equal(api.bindings[aid], undefined);
    assert.equal(Object.values(api.bindings).includes("workbuddy"), false);
    assert.equal(second.agents.workbuddy.status, "skipped");
    const scan = await service.scan(api);
    assert.equal((scan.find(agent => agent.id === "workbuddy") as any).autoBindEligible, false);
    const rebound: any = await service.work("onboard", { agents: { workbuddy: { mode: "bind", aid } }, noDesktopRestart: true }, f.ui);
    assert.equal(rebound.agents.workbuddy.aid, aid);
    assert.equal(api.bindings[aid], "workbuddy");
    assert.equal(api.created.filter(argv => argv[1] === aid).length, 1);
  } finally { await f.close(); }
});

test("没有安装进度的旧后台手工解绑也保留跳过意图和现有管理员归属", async () => {
  const f = await fixture(), api = new FakeApi(), bridgeAid = "bridge.agentid.cn", ownerAid = "external.agentid.cn", aid = "existing.agentid.cn";
  api.owners.set(bridgeAid, ownerAid); api.bindings[bridgeAid] = "manager";
  api.owners.set(aid, "original.agentid.cn"); api.bindings[aid] = "workbuddy";
  try {
    const service = desktopService(f, api);
    await service.run("agent-unbind", { pluginId: "workbuddy", aids: [aid] });
    const saved = await readJson<any>(join(f.context.state, "installer-onboarding.json"));
    assert.equal(saved.bridgeAid, bridgeAid); assert.equal(saved.ownerAid, ownerAid);
    assert.deepEqual(saved.agents.workbuddy, { mode: "skip", status: "skipped" });
    const result: any = await service.work("onboard", { agents: {}, autoDiscover: true, noDesktopRestart: true }, f.ui);
    assert.equal(Object.values(api.bindings).includes("workbuddy"), false);
    assert.equal(result.ownerAid, ownerAid); assert.equal(api.owners.get(aid), "original.agentid.cn");
  } finally { await f.close(); }
});

test("扫描标记首次及升级新发现客户端，已有绑定和已有进度不自动重复提交", async () => {
  const f = await fixture(), api = new FakeApi();
  try {
    const service = desktopService(f, api);
    const initial = await service.scan(api);
    assert.equal((initial.find(agent => agent.id === "qwenwork") as any).autoBindEligible, true);
    await saveJson(join(f.context.state, "installer-onboarding.json"), { schemaVersion: 1, bridgeAid: "bridge.agentid.cn", ownerAid: "owner.agentid.cn", agents: { workbuddy: { mode: "skip", status: "skipped" } }, completed: true });
    const upgraded = await service.scan(api);
    assert.equal((upgraded.find(agent => agent.id === "workbuddy") as any).autoBindEligible, false);
    assert.equal((upgraded.find(agent => agent.id === "qwenwork") as any).autoBindEligible, true);
    assert.equal((upgraded.find(agent => agent.id === "doubao") as any).autoBindEligible, false);
    api.bindings["existing.agentid.cn"] = "qwenwork";
    assert.equal(((await service.scan(api)).find(agent => agent.id === "qwenwork") as any).autoBindEligible, false);
  } finally { await f.close(); }
});

test("升级补充新发现客户端时不重试原先创建结果未知的计划 AID", async () => {
  const f = await fixture(), api = new FakeApi(), bridgeAid = "bridge.agentid.cn", plannedAid = "qw12345.agentid.cn";
  api.owners.set(bridgeAid, bridgeAid); api.bindings[bridgeAid] = "manager";
  await saveJson(join(f.context.state, "installer-onboarding.json"), { schemaVersion: 1, bridgeAid, ownerAid: bridgeAid, agents: { qwenwork: { mode: "create", status: "planned", aid: plannedAid } }, completed: false });
  try {
    const state: any = await desktopService(f, api).work("onboard", { agents: {}, autoDiscover: true, noDesktopRestart: true }, f.ui);
    assert.equal(api.created.some(argv => argv[1] === plannedAid), false);
    assert.equal(api.bindings[plannedAid], undefined);
    assert.equal(state.agents.qwenwork.status, "planned");
    assert.equal(api.bindings[state.agents.workbuddy.aid], "workbuddy");
  } finally { await f.close(); }
});

test("自动发现遇到缺少Owner发送凭证的单边Bridge立即停止，不扫描或创建桌面身份", async () => {
  const f = await fixture(), api = new FakeApi(), bridgeAid = "bridge.agentid.cn", ownerAid = "owner.agentid.cn";
  api.owners.set(bridgeAid, ownerAid); api.bindings[bridgeAid] = "manager";
  await saveJson(join(f.context.state, "installer-onboarding.json"), { schemaVersion: 1, bridgeAid, ownerAid, agents: {}, completed: false });
  const command = api.command.bind(api), originalCreated = api.created;
  api.command = async <T = any>(argv: string[]): Promise<T> => argv[0] === "ownership"
    ? { data: { type: "agent", declaredOwner: ownerAid, ownership: { status: "single_sided", owner_aid: null, cached: false } } } as T
    : command(argv);
  try {
    await assert.rejects(desktopService(f, api).work("onboard", { agents: {}, autoDiscover: true, noDesktopRestart: true }, f.ui), /发送凭证缺失/);
    assert.deepEqual(api.created, [["create", bridgeAid, "--owner", ownerAid]], "只恢复管理员本地身份，不重发Owner请求或创建客户端身份");
    assert.deepEqual(originalCreated, api.created);
    assert.equal(api.calls.some(([path]) => path === "/api/agents/availability"), false);
  } finally { await f.close(); }
});

test("桌面绑定后通过管理员 AID 发送测试，必须收到原请求的正确回复才完成", async () => {
  const f = await fixture(), api = new FakeApi();
  try {
    const setup = new AutomaticSetup(api, f.context, f.log, f.ui, async id => ["workbuddy", "qwenwork"].includes(id) ? "客户端.exe" : undefined);
    const result = await setup.run();
    assert.equal(result.completed, true);
    assert.equal(api.messages.length, 2, "绑定成功后仍缺少真实消息测试");
    const saved = await readJson<any>(join(f.context.state, "installer-onboarding.json"));
    for (const message of api.messages) {
      assert.equal(isTopicId(message.record.payload.thread_id), true, "测试话题必须符合 AUN 协议，才能独立路由桌面会话");
      assert.equal(message.record.selfAid, result.bridgeAid);
      assert.ok(message.token.length >= 12);
      assert.equal(message.argv[message.argv.indexOf("--encrypt") + 1], "yes");
      const id = api.bindings[message.record.peerAid];
      assert.equal(saved.agents[id].messageTest.reply, message.token);
      assert.equal(saved.agents[id].messageTest.requestId, message.record.requestId);
      assert.ok(f.steps.some(step => step.id === id && step.detail.includes(message.token)));
    }
    await setup.run();
    assert.equal(api.messages.length, 2, "已通过的连通性测试不应在续装重复发送");
  } finally { await f.close(); }
});

for (const mode of ["分片完成", "分片尚未完成", "混入其它请求", "重复分片"] as const) test(`安装消息测试${mode}时仅核验原请求的完整回复`, async t => {
  const f = await fixture(), api = new FakeApi(), command = api.command.bind(api);
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  api.command = async <T = any>(argv: string[]): Promise<T> => {
    const result: any = await command(argv);
    if (argv[0] === "message") {
      const record = result.data.record, token = api.messages[0].token;
      const payload = (text: string, chunk_id: string, reply_state: string) => ({ type: "text", role: "reply", thread_id: record.payload.thread_id, request_id: record.requestId, text, chunk_id, reply_state });
      const first = { payload: payload(token.slice(0, 2), "chunk-1", "streaming") };
      record.replies = [first, ...(mode === "重复分片" ? [structuredClone(first)] : []), { payload: payload(token.slice(2), "chunk-2", "streaming") }];
      if (mode === "混入其它请求") record.replies[1].payload.request_id = "other-request";
      record.response = payload("", "chunk-3", "completed");
      if (mode === "分片尚未完成") delete record.response;
      record.status = mode === "分片尚未完成" ? "pending" : "completed";
      if (argv[1] === "query") now += 180_001;
    }
    return result;
  };
  try {
    const setup = new AutomaticSetup(api, f.context, f.log, f.ui, async id => id === "workbuddy" ? "客户端.exe" : undefined, { selectedAgentIds: ["workbuddy"] });
    const result = await setup.run(), complete = mode === "分片完成" || mode === "重复分片";
    assert.equal(result.completed, complete);
    assert.equal(result.agents.workbuddy.messageTest?.reply, complete ? api.messages[0].token : undefined);
    assert.equal(api.messages.length, 1);
    if (complete) { assert.equal((await setup.run()).completed, true); assert.equal(api.messages.length, 1, "验收恢复不重复发消息"); }
  } finally { await f.close(); }
});

test("桌面按显式选择范围配置，不触碰未选择的客户端", async () => {
  const f = await fixture(), api = new FakeApi();
  try {
    const state = await new AutomaticSetup(api, f.context, f.log, f.ui,
      async id => ["workbuddy", "qwenwork"].includes(id) ? "客户端.exe" : undefined,
      { selectedAgentIds: ["qwenwork"] }).run();
    assert.equal(state.completed, true);
    assert.equal(api.calls.some(([path]) => path.startsWith("/api/plugins/workbuddy/")), false);
    assert.equal(api.created.some(args => args[1].startsWith("workbuddy-")), false);
    assert.equal(api.bindings[Object.keys(api.bindings).find(aid => aid.startsWith("qw"))!], "qwenwork");
  } finally { await f.close(); }
});

test("空桌面选择仅初始化 Bridge 管理员，不探测客户端", async () => {
  const f = await fixture(), api = new FakeApi();
  try {
    const state = await new AutomaticSetup(api, f.context, f.log, f.ui, async () => {
      assert.fail("空选择不应扫描客户端");
    }, { selectedAgentIds: [] }).run();
    assert.equal(state.completed, true);
    assert.deepEqual(api.created.map(args => args[0]), ["create"]);
    assert.equal(Object.values(api.bindings).filter(id => id === "manager").length, 1);
    assert.equal(api.calls.some(([path]) => path === "/api/plugins"), false);
  } finally { await f.close(); }
});

for (const mode of ["pending", "wrong"] as const) test(`桌面测试${mode === "pending" ? "仅投递" : "回复不符"}时保留绑定，重试查询原请求不重发`, async t => {
  const f = await fixture(), api = new FakeApi();
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  api.messageMode = mode;
  const command = api.command.bind(api);
  api.command = async <T = any>(argv: string[]): Promise<T> => {
    const result = await command<T>(argv);
    if (argv[0] === "message" && argv[1] === "query") now += 180_001;
    return result;
  };
  try {
    const setup = new AutomaticSetup(api, f.context, f.log, f.ui, async id => ["workbuddy", "qwenwork"].includes(id) ? "客户端.exe" : undefined, { agents: { qwenwork: { mode: "skip" } } });
    const first = await setup.run();
    assert.equal(first.completed, false, "消息未得到正确回复不能报告完成");
    assert.equal(api.bindings[first.agents.workbuddy.aid!], "workbuddy");
    assert.equal(api.messages.length, 1, "跳过项不得发送测试");
    assert.match(first.failures?.join("\n") ?? "", mode === "wrong" ? /回复.*不符|不匹配/ : /超时/);
    api.messageMode = "correct";
    const repeated = await setup.run();
    assert.equal(repeated.completed, true);
    assert.equal(api.messages.length, 1);
    assert.ok(api.messageQueries > 0);
    assert.equal(api.created.filter(args => args[1].startsWith("workbuddy-")).length, 1);
  } finally { await f.close(); }
});

test("测试发送结果未知时保留现场，续装不得自动重发", async () => {
  const f = await fixture(), api = new FakeApi();
  const command = api.command.bind(api);
  api.command = async <T = any>(argv: string[]): Promise<T> => {
    if (argv[0] === "message" && argv[1] === "send") { await command(argv); throw new Error("发送连接中断，投递结果未知"); }
    return command<T>(argv);
  };
  try {
    const setup = new AutomaticSetup(api, f.context, f.log, f.ui, async id => ["workbuddy", "qwenwork"].includes(id) ? "客户端.exe" : undefined, { agents: { qwenwork: { mode: "skip" } } });
    assert.equal((await setup.run()).completed, false);
    const second = await setup.run();
    assert.equal(second.completed, false);
    assert.equal(api.messages.length, 1);
    assert.match(second.failures?.join("\n") ?? "", /未知.*未.*重发|未取得请求号/);
  } finally { await f.close(); }
});

for (const matching of [true, false]) test(`发送报错含${matching ? "原" : "其它"}身份请求号时${matching ? "保存并查询" : "拒绝保存"}，不重复发送`, async () => {
  const f = await fixture(), api = new FakeApi();
  const server = createServer(async (req, res) => {
    try {
      let raw = ""; for await (const chunk of req) raw += chunk;
      const body = raw ? JSON.parse(raw) : undefined;
      const result: any = req.url === "/api/plugins/aun/commands" ? await api.command(body.argv) : await api.request(req.url!, req.method, body);
      if (body?.argv?.[0] === "message" && body.argv[1] === "send") {
        const record = result.data.record;
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, data: { requestId: record.requestId, selfAid: matching ? record.selfAid : "other.agentid.cn", peerAid: record.peerAid, status: "unknown" } })); return;
      }
      res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, ...result }));
    } catch (error) { res.writeHead(500); res.end(String(error)); }
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  try {
    const setup = new AutomaticSetup(new BridgeApi(address.port), f.context, f.log, f.ui, async id => id === "workbuddy" ? "客户端.exe" : undefined, { agents: { qwenwork: { mode: "skip" } } });
    const first = await setup.run();
    assert.equal(first.completed, false);
    const saved = await readJson<any>(join(f.context.state, "installer-onboarding.json"));
    assert.equal(saved.agents.workbuddy.messageTest.requestId, matching ? api.messages[0].record.requestId : undefined);
    const repeated = await setup.run();
    assert.equal(repeated.completed, matching, JSON.stringify(repeated.failures));
    assert.equal(api.messages.length, 1);
    assert.equal(api.messageQueries, matching ? 1 : 0);
  } finally { await new Promise<void>(done => server.close(() => done())); await f.close(); }
});

test("测试回包身份或话题不符时拒绝成功，不解除原绑定", async () => {
  const f = await fixture(), api = new FakeApi();
  const command = api.command.bind(api);
  api.command = async <T = any>(argv: string[]): Promise<T> => {
    const result: any = await command(argv);
    if (argv[0] === "message") result.data.record.peerAid = "other.agentid.cn";
    return result;
  };
  try {
    const result = await new AutomaticSetup(api, f.context, f.log, f.ui, async id => ["workbuddy", "qwenwork"].includes(id) ? "客户端.exe" : undefined, { agents: { qwenwork: { mode: "skip" } } }).run();
    assert.equal(result.completed, false);
    assert.match(result.failures?.join("\n") ?? "", /测试.*不一致|消息.*不匹配/);
    assert.equal(api.bindings[result.agents.workbuddy.aid!], "workbuddy");
  } finally { await f.close(); }
});

test("桌面关联时间改变后重新发送测试，已有其它通过项不重复", async () => {
  const f = await fixture(), api = new FakeApi();
  try {
    const setup = new AutomaticSetup(api, f.context, f.log, f.ui, async id => ["workbuddy", "qwenwork"].includes(id) ? "客户端.exe" : undefined);
    const first = await setup.run();
    assert.equal(api.messages.length, 2);
    api.bindingTimes[first.agents.workbuddy.aid!] = "新的关联时间";
    assert.equal((await setup.run()).completed, true);
    assert.equal(api.messages.length, 3);
    assert.equal(api.messages[2].record.peerAid, first.agents.workbuddy.aid);
  } finally { await f.close(); }
});

test("安装进度拒绝篡改的消息测试身份、话题和通过标记", () => {
  const valid = { schemaVersion: 1, bridgeAid: "bridge.agentid.cn", ownerAid: "bridge.agentid.cn", agents: { workbuddy: { aid: "wb12345.agentid.cn", status: "bound", messageTest: { selfAid: "bridge.agentid.cn", threadId: "thread-1795065289347-1234-abcd", token: "安装测试通过-123456abcdef", requestId: "task-one", reply: "安装测试通过-123456abcdef" } } } };
  assert.equal(isValidOnboardingProgress(valid), true);
  for (const patch of [{ selfAid: "other.agentid.cn" }, { threadId: "other-thread" }, { token: {} }, { reply: "随便一个回复" }, { requestId: undefined }]) {
    const state = structuredClone(valid);
    Object.assign(state.agents.workbuddy.messageTest, patch);
    assert.equal(isValidOnboardingProgress(state), false);
  }
});

test("安装进度只接受带时间的有限 operation_id 发送凭证", () => {
  const valid = { schemaVersion: 1, bridgeAid: "bridge.agentid.cn", ownerAid: "owner.agentid.cn", ownerRequest: { operationId: "bind-1", submittedAt: "2026-12-10T09:00:00.000Z" }, agents: {}, completed: false };
  assert.equal(isValidOnboardingProgress(valid), true);
  for (const patch of [{ operationId: " bad" }, { operationId: "x".repeat(257) }, { submittedAt: "不是时间" }, { submittedAt: 1 }]) {
    const state = structuredClone(valid);
    Object.assign(state.ownerRequest, patch);
    assert.equal(isValidOnboardingProgress(state), false);
  }
});

test("默认 Bridge 使用六位随机后缀", () => {
  for (let i = 0; i < 30; i++) assert.match(newAgentAid("bridge"), /^bridge-[a-z0-9]{6}\.agentid\.cn$/);
});

test("所有自动桌面身份与共享身份统一使用名称加六位字母数字", () => {
  for (const id of ["bridge", "workbuddy", "qwenwork", "doubao", "dsh", "chatgpt", "zcode", "hermes", "mobile"]) {
    const prefix = id + "-";
    const pattern = new RegExp(`^${prefix}[a-z0-9]{6}\\.agentid\\.cn$`);
    for (let index = 0; index < 30; index++) assert.match(newAgentAid(id), pattern);
  }
});

test("升级时保留 WorkBuddy 和千问的旧五位 AID 与 Owner", async () => {
  const f = await fixture(), api = new FakeApi();
  const bindings = { "wb12345.agentid.cn": "workbuddy", "qw54321.agentid.cn": "qwenwork" };
  Object.assign(api.bindings, bindings);
  for (const aid of Object.keys(bindings)) api.owners.set(aid, "existing-owner.agentid.cn");
  try {
    const state = await new AutomaticSetup(api, f.context, f.log, f.ui, async () => undefined).run();
    assert.equal(state.completed, true);
    assert.equal(api.created.length, 1);
    for (const [aid, id] of Object.entries(bindings)) {
      assert.equal(state.agents[id].aid, aid);
      assert.equal(state.agents[id].status, "preserved");
      assert.equal(api.bindings[aid], id);
      assert.equal(api.owners.get(aid), "existing-owner.agentid.cn");
    }
  } finally { await f.close(); }
});

test("安装升级重新申请不合规则的已关联身份，先确认新 Owner 再切换，重试复用新身份", async () => {
  const f = await fixture(), api = new FakeApi();
  const bridge = "bridge-a1b2c3.agentid.cn", old = "wb12345.agentid.cn";
  api.owners.set(bridge, bridge); api.owners.set(old, bridge);
  api.bindings[bridge] = "manager"; api.bindings[old] = "workbuddy";
  const progress = { schemaVersion: 1, bridgeAid: bridge, ownerAid: bridge, agents: { workbuddy: { aid: old, status: "bound" } }, completed: true };
  await saveJson(join(f.context.state, "installer-onboarding.json"), progress);
  try {
    const setup = new AutomaticSetup(api, f.context, f.log, f.ui, async () => undefined);
    await (setup as any).renewLegacyAids();
    const current = Object.keys(api.bindings).find(aid => api.bindings[aid] === "workbuddy")!;
    assert.match(current, /^workbuddy-[a-z0-9]{6}\.agentid\.cn$/);
    assert.equal(api.bindings[old], undefined);
    assert.equal(api.owners.get(old), bridge, "旧身份密钥和归属保留");
    assert.equal(api.owners.get(current), bridge);
    assert.equal(api.bindings[bridge], "manager");
    const saved = await readJson<any>(join(f.context.state, "installer-onboarding.json"));
    assert.equal(saved.agents.workbuddy.aid, current);
    await (setup as any).renewLegacyAids();
    assert.equal(api.created.length, 1);
    assert.ok(f.steps.some(step => step.id === "aid-renewal" && step.detail.includes(old) && step.detail.includes(current)));
  } finally { await f.close(); }
});

test("重新申请结果未知时保留旧绑定并复用原计划，不自动换名再申请", async () => {
  const f = await fixture(), api = new FakeApi();
  api.bindings["bridge-a1b2c3.agentid.cn"] = "manager";
  api.owners.set("bridge-a1b2c3.agentid.cn", "bridge-a1b2c3.agentid.cn");
  api.bindings["qw12345.agentid.cn"] = "qwenwork"; api.owners.set("qw12345.agentid.cn", "bridge-a1b2c3.agentid.cn");
  api.failure = "create";
  try {
    const setup = new AutomaticSetup(api, f.context, f.log, f.ui, async () => undefined);
    await assert.rejects((setup as any).renewLegacyAids(), /创建中断/);
    assert.equal(api.bindings["qw12345.agentid.cn"], "qwenwork");
    const target = api.created[0][1]; api.failure = undefined;
    await (setup as any).renewLegacyAids();
    assert.equal(api.bindings[target], "qwenwork");
    assert.equal(new Set(api.created.map(args => args[1])).size, 1);
  } finally { await f.close(); }
});

test("旧 Bridge 换新后仍由自己持有，其客户端重新申请身份且不冒用同 Owner 修复来转移归属", async () => {
  const f = await fixture(), api = new FakeApi();
  api.bindings["old-bridge.agentid.cn"] = "manager"; api.owners.set("old-bridge.agentid.cn", "old-bridge.agentid.cn");
  api.bindings["doubao-a1b2c3.agentid.cn"] = "doubao"; api.owners.set("doubao-a1b2c3.agentid.cn", "old-bridge.agentid.cn");
  const command = api.command.bind(api);
  api.command = async <T = any>(args: string[]): Promise<T> => {
    if (args[0] === "repair-owner") { assert.equal(api.owners.get(args[1]), args[3], "同 Owner 修复不能转移归属"); return { data: {} } as T; }
    return command<T>(args);
  };
  try {
    await new AutomaticSetup(api, f.context, f.log, f.ui, async () => undefined).renewLegacyAids();
    const bridge = Object.keys(api.bindings).find(aid => api.bindings[aid] === "manager")!;
    assert.match(bridge, /^bridge-[a-z0-9]{6}\.agentid\.cn$/);
    assert.equal(api.owners.get(bridge), bridge);
    const doubao = Object.keys(api.bindings).find(aid => api.bindings[aid] === "doubao")!;
    assert.match(doubao, /^doubao-[a-z0-9]{6}\.agentid\.cn$/);
    assert.notEqual(doubao, "doubao-a1b2c3.agentid.cn");
    assert.equal(api.owners.get(doubao), bridge);
    assert.equal(api.owners.get("doubao-a1b2c3.agentid.cn"), "old-bridge.agentid.cn");
    assert.equal(api.created.length, 2);
  } finally { await f.close(); }
});

test("生成的 Bridge AID 明确重名时换名重试且同步自身 Owner", async () => {
  const f = await fixture(), api = new FakeApi(); api.bridgeNameConflicts = 1;
  f.ui.identity = async initial => initial;
  try {
    const state = await new AutomaticSetup(api, f.context, f.log, f.ui, async () => undefined).run();
    const attempts = api.attemptedCreates.filter(args => args[1].startsWith("bridge-"));
    assert.equal(attempts.length, 2);
    assert.notEqual(attempts[0][1], attempts[1][1]);
    assert.equal(attempts[1][3], state.bridgeAid);
    assert.equal(state.ownerAid, state.bridgeAid);
    assert.match(state.bridgeAid, /^bridge-[a-z0-9]{6}\.agentid\.cn$/);
    assert.match(await readFile(f.log.file, "utf8"), /已重名.*第 1 次重试/);
  } finally { await f.close(); }
});

test("续装遇到已存在的生成 Bridge AID 时只在明确重名后换名", async () => {
  const f = await fixture(), api = new FakeApi(), existingAid = "bridge-a1b2c.agentid.cn";
  api.foreignBridgeAids.add(existingAid);
  await saveJson(join(f.context.state, "installer-onboarding.json"), { schemaVersion: 1, bridgeAid: existingAid, ownerAid: "owner.agentid.cn", generatedBridgeAid: true, agents: {}, completed: false });
  try {
    const state = await new AutomaticSetup(api, f.context, f.log, f.ui, async () => undefined).run();
    const attempts = api.attemptedCreates.filter(args => args[1].startsWith("bridge-"));
    assert.equal(attempts[0][1], existingAid, "首个请求应真实尝试已经存在的名称");
    assert.equal(attempts.length, 2);
    assert.notEqual(attempts[1][1], existingAid);
    assert.equal(state.ownerAid, "owner.agentid.cn");
    assert.equal(api.owners.has(existingAid), false, "重复 AID 不得被记作本次已创建");
  } finally { await f.close(); }
});

test("手填 Bridge 名称或未确认错误不触发重命名重试", async () => {
  for (const duplicate of [true, false]) {
    const f = await fixture(), api = new FakeApi();
    if (duplicate) api.bridgeNameConflicts = 1;
    else api.bridgeCreateFailure = true;
    Object.assign(f.ui, { async identity() { return { bridgeAid: "bridge-manual.agentid.cn", ownerAid: "owner.agentid.cn" }; } });
    try {
      await assert.rejects(new AutomaticSetup(api, f.context, f.log, f.ui, async () => undefined).run());
      assert.equal(api.attemptedCreates.length, 1);
      assert.equal(api.attemptedCreates[0][1], "bridge-manual.agentid.cn");
    } finally { await f.close(); }
  }
});

test("自动生成 Bridge 的网络异常不换名，明确重名重试保留外部 Owner", async () => {
  for (const conflict of [false, true]) {
    const f = await fixture(), api = new FakeApi();
    api.bridgeNameConflicts = conflict ? 1 : 0; api.bridgeCreateFailure = !conflict;
    try {
      const setup = new AutomaticSetup(api, f.context, f.log, f.ui, async () => undefined, { ownerAid: "owner.agentid.cn" });
      if (conflict) assert.equal((await setup.run()).ownerAid, "owner.agentid.cn");
      else await assert.rejects(setup.run(), /发送结果未确认/);
      const bridgeAttempts = api.attemptedCreates.filter(args => args[1].startsWith("bridge-"));
      assert.equal(bridgeAttempts.length, conflict ? 2 : 1);
      assert.ok(bridgeAttempts.every(args => args[3] === "owner.agentid.cn"));
    } finally { await f.close(); }
  }
});

test("Bridge 重名达到五次重试上限后停止且不进入 Owner 等待", async () => {
  const f = await fixture(), api = new FakeApi(); api.bridgeNameConflicts = 10;
  try {
    await assert.rejects(new AutomaticSetup(api, f.context, f.log, f.ui, async () => undefined).run(), /已达到 5 次重试上限/);
    assert.equal(api.attemptedCreates.filter(args => args[1].startsWith("bridge-")).length, 6, "初次请求后最多重试五次");
    assert.equal(api.ownerQueries, 0);
    const state = await readJson<any>(join(f.context.state, "installer-onboarding.json"));
    assert.equal(state.generatedBridgeAid, true);
    assert.match(state.bridgeAid, /^bridge-[a-z0-9]{6}\.agentid\.cn$/);
    assert.match(await readFile(f.log.file, "utf8"), /第 5 次重试/);
  } finally { await f.close(); }
});

test("旧安装或已经创建的冲突结果保留原 Bridge AID", async () => {
  for (const code of ["旧进度", "已创建", "错误阶段", "其他身份"]) {
    const f = await fixture(), api = new FakeApi(), bridgeAid = "bridge-123456abcdef.agentid.cn";
    const state = { schemaVersion: 1, bridgeAid, ownerAid: "owner.agentid.cn", ...(code === "旧进度" ? {} : { generatedBridgeAid: true }), agents: {}, completed: false };
    await saveJson(join(f.context.state, "installer-onboarding.json"), state);
    const command = api.command.bind(api); let attempts = 0;
    api.command = async <T = any>(args: string[]): Promise<T> => {
      if (args[0] !== "create") return command<T>(args);
      attempts++;
      throw new BridgeApiError("冲突", { code: "AID_NAME_TAKEN", stage: code === "错误阶段" ? "ownership" : "register", created: code === "已创建", aid: code === "其他身份" ? "other.agentid.cn" : args[1] });
    };
    try {
      await assert.rejects(new AutomaticSetup(api, f.context, f.log, f.ui, async () => undefined).run());
      assert.equal(attempts, 1);
      assert.equal((await readJson<any>(join(f.context.state, "installer-onboarding.json"))).bridgeAid, bridgeAid);
      assert.equal(api.ownerQueries, 0);
    } finally { await f.close(); }
  }
});

test("精简安装仅下载检测到的桌面插件，单项失败不阻断其它客户端", async () => {
  const f = await fixture();
  const installed = [{ id: "manager", displayName: "管理员", status: "ready" }];
  const api = new class extends FakeApi {
    async request<T = any>(path: string, method = "GET", body?: any): Promise<T> {
      if (path === "/api/plugins") return { plugins: installed } as T;
      if (path === "/api/agents/availability") return { agents: [] } as T;
      if (path === "/api/plugins/install") {
        this.calls.push([path, method, body]);
        if (body.packageName === "agent-bridge-qwenwork") throw new Error("下载暂时失败");
        const plugin = { id: "workbuddy", displayName: "WorkBuddy", status: "ready" };
        installed.push(plugin); return plugin as T;
      }
      return super.request<T>(path, method, body);
    }
  }();
  try {
    const setup = new AutomaticSetup(api, f.context, f.log, f.ui, async id => ["workbuddy", "qwenwork"].includes(id) ? "客户端.exe" : undefined);
    const result = await setup.run();
    assert.equal(result.completed, false);
    assert.equal(result.failures?.length, 1);
    assert.ok(Object.values(api.bindings).includes("workbuddy"));
    assert.deepEqual(api.calls.filter(([path]) => path === "/api/plugins/install").map(([, , body]: any) => body.packageName).sort(), ["agent-bridge-qwenwork", "agent-bridge-workbuddy"]);
    await setup.run();
    assert.equal(api.calls.filter(([path, , body]: any) => path === "/api/plugins/install" && body.packageName === "agent-bridge-workbuddy").length, 1);
  } finally { await f.close(); }
});

test("Node 安装器先批准 Bridge，办公 AID 使用 Bridge 为 Owner，重复执行不新增身份", async () => {
  const f = await fixture(), api = new FakeApi();
  try {
    const setup = new AutomaticSetup(api, f.context, f.log, f.ui, async id => ["workbuddy", "qwenwork"].includes(id) ? "客户端.exe" : undefined);
    const result = await setup.run();
    assert.equal(result.completed, true); assert.equal(api.created.length, 3);
    const saved = await readJson<any>(join(f.context.state, "installer-onboarding.json"));
    assert.equal(saved.ownerRequest.operationId, "owner-op-1");
    assert.match(await readFile(f.log.file, "utf8"), /Owner 请求已提交.*owner-op-1/);
    assert.equal(api.created[0][3], "owner.agentid.cn");
    assert.match(result.agents.workbuddy.aid!, /^workbuddy-[a-z0-9]{6}\.agentid\.cn$/);
    assert.match(result.agents.qwenwork.aid!, /^qwenwork-[a-z0-9]{6}\.agentid\.cn$/);
    for (const child of api.created.slice(1)) assert.equal(child[3], result.bridgeAid);
    assert.equal(api.bindings[result.bridgeAid], "manager");
    assert.equal(f.questions.length, 1);
    assert.equal(api.calls.some(([path]) => path.includes("restart-desktop")), false);
    await setup.run(); assert.equal(api.created.filter(a => !a[1].startsWith("bridge-")).length, 2);
    assert.ok(api.ownerQueries > 1);
    assert.match(await readFile(f.log.file, "utf8"), /恢复 Bridge 原身份连接.*operation_id=owner-op-1/);
  } finally { await f.close(); }
});

test("Bridge 创建回执没有 operation_id 时停止，不把 Owner 等待误报成已发送", async () => {
  const f = await fixture(), api = new FakeApi();
  const command = api.command.bind(api);
  api.command = async <T = any>(argv: string[]): Promise<T> => {
    const result: any = await command(argv);
    if (argv[0] === "create" && argv[1].startsWith("bridge-")) delete result.data.operationId;
    return result;
  };
  try {
    const setup = new AutomaticSetup(api, f.context, f.log, f.ui, async id => ["workbuddy", "qwenwork"].includes(id) ? "客户端.exe" : undefined);
    await assert.rejects(setup.run(), /Owner 请求发送结果未确认/);
    const saved = await readJson<any>(join(f.context.state, "installer-onboarding.json"));
    assert.equal(saved.ownerRequest, undefined);
    assert.match(await readFile(f.log.file, "utf8"), /Owner 请求发送结果未确认/);
    assert.equal(api.ownerQueries, 0);
  } finally { await f.close(); }
});

test("已有单边 Bridge 但没有发送凭证时不自动重发", async () => {
  const f = await fixture(), api = new FakeApi();
  api.owners.set("bridge.agentid.cn", "owner.agentid.cn");
  api.bindings["bridge.agentid.cn"] = "manager";
  await saveJson(join(f.context.state, "installer-onboarding.json"), { schemaVersion: 1, ownerAid: "owner.agentid.cn", bridgeAid: "bridge.agentid.cn", agents: {}, completed: false });
  const command = api.command.bind(api);
  api.command = async <T = any>(argv: string[]): Promise<T> => {
    if (argv[0] === "ownership") return { data: { type: "agent", declaredOwner: "owner.agentid.cn", ownership: { status: "single_sided", owner_aid: null, cached: false } } } as T;
    return command(argv);
  };
  try {
    const setup = new AutomaticSetup(api, f.context, f.log, f.ui, async () => undefined);
    await assert.rejects(setup.run(), /发送凭证缺失/);
    assert.deepEqual(api.created, [["create", "bridge.agentid.cn", "--owner", "owner.agentid.cn"]], "仅恢复原身份连接，不重注册或发送");
    assert.match(await readFile(f.log.file, "utf8"), /发送凭证缺失/);
  } finally { await f.close(); }
});

test("Owner 尚未批准时日志保留发送凭证并明确记录单边状态", async () => {
  const f = await fixture(), api = new FakeApi();
  api.command = async <T = any>(argv: string[]): Promise<T> => {
    if (argv[0] === "ownership") return { data: { type: "agent", declaredOwner: "owner.agentid.cn", ownership: { status: "single_sided", owner_aid: null, cached: false } } } as T;
    throw new Error(`测试中出现未约定的命令：${argv}`);
  };
  f.ui.status = message => { assert.match(message, /等待 Owner.*operation_id=bind-1/); throw new Error("等待审批"); };
  try {
    const setup = new AutomaticSetup(api, f.context, f.log, f.ui, async () => undefined);
    await assert.rejects(setup.owner("bridge.agentid.cn", "owner.agentid.cn", 0, { operationId: "bind-1", submittedAt: "2026-12-10T09:00:00.000Z" }), /等待审批/);
    const log = await readFile(f.log.file, "utf8");
    assert.match(log, /Owner 审批查询结果.*operation_id=bind-1.*归属状态=single_sided/);
    assert.match(log, /等待 Owner owner.agentid.cn 批准 bridge.agentid.cn，operation_id=bind-1/);
  } finally { await f.close(); }
});

test("安装器接受 AUN 已核验且仍有效的缓存归属档案", async () => {
  const f = await fixture(), api = new FakeApi();
  const command = api.command.bind(api);
  api.command = async <T = any>(argv: string[]): Promise<T> => {
    const value: any = await command(argv);
    if (argv[0] === "ownership") value.data.ownership.cached = true;
    return value;
  };
  api.owners.set("bridge.agentid.cn", "owner.agentid.cn");
  try {
    await new AutomaticSetup(api, f.context, f.log, f.ui, async () => undefined).owner("bridge.agentid.cn", "owner.agentid.cn", 1);
  } finally { await f.close(); }
});

test("自身 Owner 的安装等待默认两分钟超时，保留原身份并提示核对 AUN", async t => {
  const f = await fixture(), api = new FakeApi();
  let now = 0;
  t.mock.method(Date, "now", () => now);
  api.command = async <T = any>(): Promise<T> => {
    now = 120_001;
    return { data: { type: "agent", declaredOwner: "self.agentid.cn", ownership: { status: "single_sided" } } } as T;
  };
  f.ui.status = () => { throw new Error("未设置自身 Owner 等待上限"); };
  try {
    await assert.rejects(new AutomaticSetup(api, f.context, f.log, f.ui, async () => undefined).owner("self.agentid.cn", "self.agentid.cn"), /自身 Owner.*超时.*AUN/);
  } finally { await f.close(); }
});

test("外部 Owner 的安装审批仍默认持续等待用户确认", async t => {
  const f = await fixture(), api = new FakeApi();
  let now = 0;
  t.mock.method(Date, "now", () => now);
  api.command = async <T = any>(): Promise<T> => {
    now = 120_001;
    return { data: { type: "agent", declaredOwner: "owner.agentid.cn", ownership: { status: "single_sided" } } } as T;
  };
  f.ui.status = message => { assert.match(message, /等待 Owner.*批准/); throw new Error("仍在等待外部 Owner"); };
  try {
    await assert.rejects(new AutomaticSetup(api, f.context, f.log, f.ui, async () => undefined).owner("bridge.agentid.cn", "owner.agentid.cn"), /仍在等待外部 Owner/);
  } finally { await f.close(); }
});

test("自动安装不关联 DSH Chrome，续装也不恢复其旧计划", async () => {
  const f = await fixture();
  const api = new class extends FakeApi {
    async request<T = any>(path: string, method = "GET", body?: any): Promise<T> {
      const result: any = await super.request(path, method, body);
      if (path === "/api/plugins") result.plugins.push({ id: "dsh-chrome", displayName: "DSH Chrome", status: "ready" });
      if (path === "/api/agents/availability") result.agents.push({ id: "dsh-chrome", available: true });
      return result;
    }
  }();
  try {
    const setup = new AutomaticSetup(api, f.context, f.log, f.ui, async id => ["workbuddy", "qwenwork"].includes(id) ? "客户端.exe" : undefined);
    const result = await setup.run();
    assert.equal(result.completed, true);
    assert.equal(Object.values(api.bindings).includes("dsh-chrome"), false);
    assert.equal(Object.values(api.bindings).includes("workbuddy"), true);
    assert.equal(Object.values(api.bindings).includes("qwenwork"), true);
    result.agents["dsh-chrome"] = { aid: "old-dsh-chrome.agentid.cn", status: "planned" };
    await saveJson(join(f.context.state, "installer-onboarding.json"), result);
    await setup.run();
    assert.equal(api.created.some(argv => argv[1].includes("dsh-chrome")), false);
    assert.equal(api.calls.some(([path]) => path.startsWith("/api/plugins/dsh-chrome/")), false);
    assert.equal(f.steps.some(step => step.id === "dsh-chrome"), false);
  } finally { await f.close(); }
});

test("脚本安装在停止旧后台前核对用户指定 Owner 与原进度", async () => {
  const f = await fixture();
  try {
    const entry = join(process.cwd(), "dist", "installer", "node", "entry.js");
    const progress = join(f.context.state, "installer-onboarding.json");
    await saveJson(progress, { schemaVersion: 1, ownerAid: "owner.agentid.cn", bridgeAid: "bridge.agentid.cn", agents: {}, completed: true });
    const env = { ...process.env, USERPROFILE: f.context.home, LOCALAPPDATA: f.context.local, APPDATA: join(f.root, "Roaming") };
    await execute(process.execPath, [entry, "automatic-check", "--owner", "owner.agentid.cn"], { env });
    await assert.rejects(execute(process.execPath, [entry, "automatic-check", "--owner", "other.agentid.cn"], { env }), (error: any) => /输入的 Owner 与原安装进度不同/.test(error.stderr));
    assert.deepEqual(await readJson<any>(progress), { schemaVersion: 1, ownerAid: "owner.agentid.cn", bridgeAid: "bridge.agentid.cn", agents: {}, completed: true });
  } finally { await f.close(); }
});

test("无自启安装会核验并清理本工程任务，默认安装登记 aba 登录任务", async () => {
  const f = await fixture();
  const previousAppData = process.env.APPDATA;
  process.env.APPDATA = join(f.root, "Roaming");
  try {
    await mkdir(join(f.context.install, "app", "node_modules", "agent-bridge-aun", "dist", "src-ts"), { recursive: true });
    await mkdir(join(f.context.install, "runtime"), { recursive: true });
    await mkdir(join(f.context.install, "node"), { recursive: true });
    await writeFile(join(f.context.install, "bundle.json"), JSON.stringify({ version: "1.0.100" }));
    await writeFile(join(f.context.install, "app", "node_modules", "agent-bridge-aun", "package.json"), JSON.stringify({ name: "agent-bridge-aun", version: "1.0.100" }));
    await writeFile(f.context.node, "node fixture");
    await writeFile(f.context.host, "host fixture");

    class TestWindowsBridge extends WindowsBridge {
      taskQueries = 0;
      registrations = 0;
      denyTaskQuery = false;
      failStart = false;
      async taskXml(): Promise<string | undefined> { this.taskQueries++; if (this.denyTaskQuery) throw new Error("schtasks.exe 被测试策略拦截"); return undefined; }
      async processes(): Promise<Array<any>> { return []; }
      async address(): Promise<undefined> { return undefined; }
      async start(): Promise<BridgeApi> { if (this.failStart) throw new Error("模拟后台启动失败"); return {} as BridgeApi; }
      async registerTask(): Promise<void> { this.registrations++; }
      async addPath(): Promise<void> {}
    }

    const bridge = new TestWindowsBridge(f.context, f.log);
    await bridge.install(false);
    assert.equal(bridge.taskQueries, 4);
    assert.equal(bridge.registrations, 0);
    assert.match(await readFile(f.log.file, "utf8"), /跳过登录启动任务/);
    const pathsFile = join(f.context.user, "paths.json");
    const previousPaths = await readFile(pathsFile, "utf8");
    assert.equal(JSON.parse(previousPaths).autostart, false);
    await bridge.stop();
    await bridge.stop(true);
    assert.equal(bridge.taskQueries, 4);

    bridge.failStart = true;
    await assert.rejects(bridge.install(false), /模拟后台启动失败/);
    assert.equal(bridge.taskQueries, 8);
    assert.equal(await readFile(pathsFile, "utf8"), previousPaths);
    bridge.failStart = false;

    bridge.denyTaskQuery = true;
    await assert.rejects(bridge.install(), /schtasks.exe 被测试策略拦截/);
    assert.equal(bridge.taskQueries, 9);
    assert.equal(bridge.registrations, 0);

    bridge.denyTaskQuery = false;
    await bridge.install();
    assert.equal(bridge.taskQueries, 13);
    assert.equal(bridge.registrations, 1);
    assert.equal((await readJson<any>(pathsFile)).autostart, true);
  } finally {
    if (previousAppData === undefined) delete process.env.APPDATA; else process.env.APPDATA = previousAppData;
    await f.close();
  }
});

for (const changed of [false, true]) test(`安装取消授权后${changed ? "恢复已变化的" : "不重写未变化的"}登录任务`, async t => {
  const f = await fixture(), previousAppData = process.env.APPDATA;
  process.env.APPDATA = join(f.root, "Roaming");
  t.after(async () => { if (previousAppData === undefined) delete process.env.APPDATA; else process.env.APPDATA = previousAppData; await f.close(); });
  const original = `<Task><Exec><Command>${f.context.node}</Command><Arguments>"${join(f.context.install, "node", "entry.js")}" daemon</Arguments></Exec></Task>`;
  let actual = original, writes = 0;
  t.mock.method(common, "verifyPayload", async () => ({ version: "1.0.125", installerVersion: "1.0.183", sourceCommit: "a".repeat(40) }));
  class TaskBridge extends WindowsBridge {
    async taskXml(name = "aba") { return name === "aba" ? actual : undefined; }
    async stop() {}
    async start() { return {} as BridgeApi; }
    async registerTask() { if (changed) actual = original.replace("</Task>", "<Settings/></Task>"); throw new Error("UAC 授权取消"); }
    async changeTasks(commands: string[][]) {
      writes++;
      assert.equal(commands.length, 1);
      actual = (await readFile(commands[0][commands[0].indexOf("/XML") + 1], "utf16le")).replace(/^\uFEFF/, "");
    }
  }
  await assert.rejects(new TaskBridge(f.context, f.log).install(), /UAC 授权取消/);
  assert.equal(writes, changed ? 1 : 0, "没有实际变化时不能为回滚再次请求管理员授权");
  assert.equal(actual, original);
});

test("任务迁移仅接受原有 Bridge 命令入口", async () => {
  const f = await fixture();
  try {
    const bridge = new WindowsBridge(f.context, f.log);
    const xml = "<Task><Exec><Command>" + f.context.node + "</Command><Arguments>\"" + join(f.context.install, "node", "entry.js") + "\" daemon</Arguments></Exec></Task>";
    assert.doesNotThrow(() => bridge.assertTask(xml, "mab"));
    assert.doesNotThrow(() => bridge.assertTask(xml, "aba"));
    assert.throws(() => bridge.assertTask(xml.replace("entry.js", "other.js"), "mab"), /未修改或删除/);
  } finally { await f.close(); }
});

test("Windows 登录任务回读保留中文及空格目录，登记后身份核验通过", { skip: process.platform !== "win32" }, async () => {
  const f = await fixture();
  const context = paths(join(f.root, "中文 空格目录"), { USERPROFILE: f.context.home, LOCALAPPDATA: f.context.local, TMPDIR: f.root });
  const bridge = new WindowsBridge(context, f.log);
  const name = `AgentBridge-Test-${createHash("sha256").update(f.root).digest("hex").slice(0, 12)}`;
  const file = join(f.root, "中文任务.xml");
  try {
    await mkdir(context.install, { recursive: true });
    await copyFile(f.context.host, context.host);
    const sid = (await run(context.host, ["sid"])).trim();
    const entry = `run-hidden &quot;${context.node}&quot; &quot;${join(context.install, "node", "entry.js")}&quot; daemon`;
    await writeFile(file, `\uFEFF<?xml version="1.0" encoding="UTF-16"?><Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><Triggers/><Principals><Principal id="Author"><UserId>${sid}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals><Actions Context="Author"><Exec><Command>${context.host}</Command><Arguments>${entry}</Arguments></Exec></Actions></Task>`, "utf16le");
    await run(systemExe("schtasks.exe"), ["/Create", "/TN", name, "/XML", file, "/F"]);
    const actual = await bridge.taskXml(name);
    assert.ok(actual);
    assert.ok(actual.includes(context.host), "回读任务不得损坏中文安装路径");
    assert.doesNotThrow(() => bridge.assertTask(actual, name));
  } finally {
    await run(systemExe("schtasks.exe"), ["/Delete", "/TN", name, "/F"]).catch(() => undefined);
    await f.close();
  }
});

test("Node 安装器保留用户已有关联，并且中断重试复用原计划 AID", async () => {
  const f = await fixture(), api = new FakeApi(); api.bindings["existing.agentid.cn"] = "workbuddy"; api.failure = "create";
  try {
    const setup = new AutomaticSetup(api, f.context, f.log, f.ui, async id => ["workbuddy", "qwenwork"].includes(id) ? "客户端.exe" : undefined);
    const partial = await setup.run(); assert.equal(partial.completed, false); assert.equal(partial.failures?.length, 1);
    const state = await readJson<any>(join(f.context.state, "installer-onboarding.json"));
    assert.equal(state.agents.workbuddy.aid, "existing.agentid.cn"); assert.equal(state.agents.workbuddy.status, "preserved");
    assert.equal(state.agents.qwenwork.status, "planned");
    api.failure = undefined; await setup.run();
    const attempted = api.created.filter(argv => argv[1].startsWith("qwenwork-"));
    assert.equal(attempted.length, 2); assert.equal(attempted[0][1], attempted[1][1]);
    assert.equal(api.created.some(argv => argv[1].startsWith("workbuddy-")), false);
  } finally { await f.close(); }
});

test("Node 安装器检测到 Owner 变化时不扫描、不创建办公身份", async () => {
  const f = await fixture(), api = new FakeApi(); api.failure = "owner";
  try {
    await assert.rejects(new AutomaticSetup(api, f.context, f.log, f.ui, async id => ["workbuddy", "qwenwork"].includes(id) ? "客户端.exe" : undefined).run(), /Owner 声明已改变/);
    assert.equal(api.created.length, 1); assert.equal(api.calls.some(([path]) => path.includes("availability")), false);
  } finally { await f.close(); }
});

test("Node 关联写入前重新回读已有绑定，保留等待期间的用户改绑", async () => {
  const f = await fixture(), api = new FakeApi(); api.bindings["user.agentid.cn"] = "workbuddy";
  try {
    await assert.rejects(new AutomaticSetup(api, f.context, f.log, f.ui, async () => undefined).bind("wb12345.agentid.cn", "workbuddy"), /保留现状/);
    assert.equal(api.calls.some(([, method]) => method === "PATCH"), false);
  } finally { await f.close(); }
});

test("Node 安装器记录 AUN 身份接口的阶段和超时类型，不记录错误正文", async () => {
  const f = await fixture();
  const api = new class extends FakeApi {
    async request<T = any>(path: string, method = "GET", body?: any): Promise<T> {
      if (path === "/api/plugins/aun/identities") throw Object.assign(new Error("sensitive response body"), { name: "TimeoutError" });
      return super.request<T>(path, method, body);
    }
  }();
  try {
    await assert.rejects(new AutomaticSetup(api, f.context, f.log, f.ui, async () => undefined).bind("wb12345.agentid.cn", "workbuddy"), /sensitive response body/);
    const log = await readFile(f.log.file, "utf8");
    assert.match(log, /读取 AUN 身份关联开始：阶段=关联 workbuddy 前检查；接口=GET \/api\/plugins\/aun\/identities/);
    assert.match(log, /读取 AUN 身份关联失败：阶段=关联 workbuddy 前检查；耗时=\d+ms；错误类型=TimeoutError/);
    assert.doesNotMatch(log, /sensitive response body/);
  } finally { await f.close(); }
});

test("Node WorkBuddy 需要切换时默认重启，并且重启后不重复启动", async () => {
  const f = await fixture(), api = new FakeApi(); api.workbuddyTransport = "cli";
  try {
    await new AutomaticSetup(api, f.context, f.log, f.ui, async id => ["workbuddy", "qwenwork"].includes(id) ? "客户端.exe" : undefined).initialize("workbuddy");
    assert.equal(f.questions.length, 0);
    assert.equal(api.calls.filter(([path]) => path.endsWith("/restart-desktop")).length, 1);
    assert.equal(api.calls.some(([path]) => path.endsWith("/start")), false);
  } finally { await f.close(); }
});

for (const scenario of ["恢复", "已运行但无CDP", "禁止重启", "重启失败", "其它错误", "CDP配置错误", "未知结果", "路径未核验", "再次失败"] as const) test(`安装器跨调用方处理豆包 CDP：${scenario}`, async () => {
  const f = await fixture();
  let starts = 0, stops = 0, restarts = 0;
  const api: Api = {
    command: async () => { throw new Error("测试不应创建或发送消息"); },
    async request<T = any>(path: string, method = "GET"): Promise<T> {
      if (path === "/api/plugins") return { plugins: [{ id: "doubao", status: starts > 1 ? "ready" : "failed" }] } as T;
      if (path.endsWith("/config")) return { executablePath: "C:\\Doubao\\Doubao.exe" } as T;
      if (path.endsWith("/stop")) { stops++; return {} as T; }
      if (path.endsWith("/start")) {
        starts++;
        if (starts === 1 && scenario === "已运行但无CDP") throw new BridgeApiError("启动失败", undefined, { cause: new BridgeApiError("HTTP 400 Bad Request\n客户端已运行但 CDP 不可用，请关闭客户端后重试以开启 CDP", undefined) });
        if (starts === 1 || scenario === "再次失败") throw new BridgeApiError("启动失败", undefined, { cause: new BridgeApiError(scenario === "其它错误" ? "HTTP 400 Bad Request\n配置文件损坏" : scenario === "CDP配置错误" ? "HTTP 400 Bad Request\nstartupArgs 无效，CDP 地址和端口由插件配置管理" : scenario === "未知结果" ? "请求超时，结果未知" : "HTTP 400 Bad Request\nDOUBAO_CDP_UNAVAILABLE：连接豆包 CDP 失败：ECONNREFUSED", undefined) });
        return {} as T;
      }
      if (path === "/api/plugins/doubao/health") return { status: starts > 1 ? "ready" : "degraded" } as T;
      throw new Error(`未预期请求：${method} ${path}`);
    },
  };
  try {
    const setup = new AutomaticSetup(api, f.context, f.log, f.ui, async () => scenario === "路径未核验" ? undefined : "C:\\Doubao\\Doubao.exe", { noDesktopRestart: scenario === "禁止重启" }, async executable => {
      assert.equal(executable, "C:\\Doubao\\Doubao.exe"); restarts++;
      if (scenario === "重启失败") throw new Error("对应客户端停止失败");
    });
    if (scenario === "恢复" || scenario === "已运行但无CDP") {
      await setup.initialize("doubao");
      assert.equal(starts, 2); assert.equal(stops, 1); assert.equal(restarts, 1);
    } else {
      await assert.rejects(setup.initialize("doubao"), scenario === "重启失败" ? /对应客户端停止失败/ : /启动失败/);
      assert.equal(starts, scenario === "再次失败" ? 2 : 1);
      assert.equal(restarts, ["重启失败", "再次失败"].includes(scenario) ? 1 : 0);
    }
  } finally { await f.close(); }
});

test("ChatGPT SSH 远端 CDP 失败时不重启本机桌面", async () => {
  const f = await fixture(); let pluginStops = 0, desktopStops = 0;
  const api: Api = {
    command: async () => { throw new Error("测试不应发送消息"); },
    async request<T = any>(path: string, method = "GET"): Promise<T> {
      if (path === "/api/plugins") return { plugins: [{ id: "chatgpt", status: "failed" }] } as T;
      if (path === "/api/plugins/chatgpt/config") return { sshHost: "agent.example", sshUser: "tester", executablePath: "C:\\Codex\\ChatGPT.exe", autoStart: true } as T;
      if (path === "/api/plugins/chatgpt/start") throw new BridgeApiError("启动失败", undefined, { cause: new BridgeApiError("HTTP 400 Bad Request\nChatGPT CDP 连接超时；SSH CDP 隧道已关闭", undefined) });
      if (path === "/api/plugins/chatgpt/stop") { pluginStops++; return {} as T; }
      throw new Error(`未预期请求：${method} ${path}`);
    },
  };
  try {
    const setup = new AutomaticSetup(api, f.context, f.log, f.ui, async () => "C:\\Codex\\ChatGPT.exe", {}, async () => { desktopStops++; });
    await assert.rejects(setup.initialize("chatgpt"), (error: unknown) => {
      assert.match(f.log.error(error), /SSH CDP 隧道已关闭/); return true;
    });
    assert.equal(pluginStops, 0); assert.equal(desktopStops, 0);
  } finally { await f.close(); }
});

test("安装器显式禁止重启时不修改 WorkBuddy 传输或停止客户端", async () => {
  const f = await fixture(), api = new FakeApi(); api.workbuddyTransport = "cli";
  try {
    await assert.rejects(new AutomaticSetup(api, f.context, f.log, f.ui, async () => "WorkBuddy.exe", { noDesktopRestart: true }).initialize("workbuddy"), /禁止.*重启/);
    assert.equal(api.calls.some(([, method]) => method === "POST" || method === "PATCH"), false);
  } finally { await f.close(); }
});

test("Node 接口错误保存 HTTP、URL、正文及底层错误，浏览器可见并可下载日志", async () => {
  const f = await fixture();
  const apiServer = createServer((_req, res) => { res.writeHead(503, { "content-type": "application/json" }); res.end('{"error":"示例环境错误","code":"ENV_UNAVAILABLE"}'); });
  await new Promise<void>(done => apiServer.listen(0, "127.0.0.1", done));
  const address = apiServer.address(); assert.ok(address && typeof address !== "string");
  const ui = new InstallerUi(f.context, f.log);
  try {
    const url = new URL(await ui.start(async () => { f.log.step = "环境检查"; await new BridgeApi(address.port).request("/fixture"); }));
    const html = await (await fetch(url)).text();
    new Script(html.match(/<script>([\s\S]*)<\/script>/)![1]);
    assert.match(html, /下载诊断日志/); assert.match(html, /复制错误详情/); assert.match(html, /id="finish" autofocus>完成/); assert.doesNotMatch(html, /housekeeper|AI 管家/);
    const elements = new Map<string, any>();
    const element = () => ({ children: [] as any[], textContent: "", hidden: false, disabled: false, value: 0, max: 0, append(...nodes: any[]) { this.children.push(...nodes); }, replaceChildren() { this.children = []; }, removeAttribute() {}, focus() {} });
    const browser = createContext({ location: { hash: "#token" }, document: { getElementById(id: string) { if (!elements.has(id)) elements.set(id, element()); return elements.get(id); }, createElement: element }, fetch: () => new Promise(() => {}), setInterval: () => 1 });
    new Script(html.match(/<script>([\s\S]*)<\/script>/)![1]).runInContext(browser);
    const view = { status: "安装完成", completed: true, partial: true, canRetry: true, steps: [{ id: "chatgpt", label: "ChatGPT", status: "failed", detail: "尚未关联", error: "HTTP 400 CDP 超时" }, { id: "doubao", label: "豆包", status: "done", detail: "已关联" }] };
    browser.show(view);
    assert.equal(elements.get("result").textContent, "安装完成，部分关联或消息测试未完成");
    assert.match(elements.get("counts").textContent, /已处理 2 \/ 2 项.*失败 1 项/);
    assert.equal(elements.get("completed").hidden, false); assert.equal(elements.get("retry").hidden, false);
    const errorDetails = elements.get("steps").children[0].children[1]; errorDetails.open = true;
    browser.show(view); assert.equal(elements.get("steps").children[0].children[1], errorDetails);
    browser.show({ ...view, partial: false, canRetry: false, steps: view.steps.map(step => ({ ...step, status: "done", error: undefined })) });
    assert.equal(elements.get("result").textContent, "安装与自动配置已完成"); assert.equal(elements.get("retry").hidden, true);
    const headers = { "x-installer-token": url.hash.slice(1) };
    let state: any;
    for (let i = 0; i < 30; i++) { state = await (await fetch(new URL("/state", url), { headers })).json(); if (state.error) break; await pause(20); }
    for (const text of ["环境检查", "503", "/fixture", "ENV_UNAVAILABLE", "示例环境错误"]) assert.ok(state.error.includes(text), text);
    assert.match(await readFile(f.log.file, "utf8"), /ENV_UNAVAILABLE/);
  } finally { await ui.close(); await new Promise<void>(done => apiServer.close(() => done())); await f.close(); }
});

test("Node 进度支持中文路径和旧 PowerShell BOM，写入后无临时文件残留", async () => {
  const f = await fixture();
  try {
    const file = join(f.root, "中文目录", "progress.json"); await mkdir(join(f.root, "中文目录"));
    await writeFile(file, '\uFEFF{"schemaVersion":1}', "utf8"); assert.equal((await readJson<any>(file)).schemaVersion, 1);
    await saveJson(file, { aid: newAgentAid("workbuddy") }); assert.match((await readJson<any>(file)).aid, /^workbuddy-[a-z0-9]{6}\.agentid\.cn$/);
  } finally { await f.close(); }
});

test("ChatGPT 连接失败仍继续豆包，完成页保留成功项并允许沿用原 AID 重试", async () => {
  const f = await fixture();
  class OfficeApi extends FakeApi {
    chatgptFailed = true;
    async request<T = any>(path: string, method = "GET", body?: any): Promise<T> {
      if (path === "/api/plugins") return { plugins: ["manager", "chatgpt", "doubao"].map(id => ({ id, displayName: id, status: id === "chatgpt" && this.chatgptFailed ? "failed" : "ready" })) } as T;
      if (path === "/api/agents/availability") return { agents: ["chatgpt", "doubao"].map(id => ({ id, available: true })) } as T;
      if (path === "/api/plugins/chatgpt/start") throw new Error('HTTP 400 {"error":"ChatGPT CDP 连接超时：fetch failed"}');
      return super.request<T>(path, method, body);
    }
  }
  const api = new OfficeApi(), ui = new InstallerUi(f.context, f.log);
  let runs = 0, release: (() => void) | undefined;
  const configure = async () => {
    runs++;
    if (runs === 2) await new Promise<void>(done => { release = done; });
    const state = await new AutomaticSetup(api, f.context, f.log, ui, async id => ["chatgpt", "doubao"].includes(id) ? "ChatGPT.exe" : undefined, {}, async () => {}).run();
    ui.finish("http://127.0.0.1:26107/abweb/", !state.completed);
  };
  try {
    ui.allowRetry(configure);
    const url = new URL(await ui.start(configure)), headers = { "x-installer-token": url.hash.slice(1), "content-type": "application/json" };
    let state: any;
    const poll = async (condition: (value: any) => boolean) => {
      for (let i = 0; i < 100; i++) {
        state = await (await fetch(new URL("/state", url), { headers })).json();
        if (state.question) {
          const question = state.question;
          const value = question.kind === "identity" ? { bridgeAid: question.initial.bridgeAid, ownerAid: "owner.agentid.cn" } : question.kind === "desktop" ? { mode: "create", aid: question.initial.aid } : "owner.agentid.cn";
          await fetch(new URL("/answer", url), { method: "POST", headers, body: JSON.stringify({ id: question.id, value }) });
        }
        if (condition(state)) return;
        await pause(20);
      }
      assert.fail("向导未在期限内返回预期状态：" + JSON.stringify(state));
    };
    await poll(s => s.completed && !s.running);
    assert.equal(state.error, undefined); assert.equal(state.partial, true); assert.equal(state.canRetry, true);
    assert.match(state.status, /关联或测试失败 1 个/);
    const failed = state.steps.find((s: SetupStep) => s.id === "chatgpt");
    for (const detail of ["CDP", "后台健康接口", "HTTP 400", "fetch failed"]) assert.ok(failed.error.includes(detail), detail);
    assert.equal(state.steps.find((s: SetupStep) => s.id === "doubao").status, "done");
    const planned = (await readJson<any>(join(f.context.state, "installer-onboarding.json"))).agents.chatgpt.aid;
    const doubaoCreates = api.created.filter(args => args[1].startsWith("doubao-")); assert.equal(doubaoCreates.length, 1);
    api.chatgptFailed = false;
    assert.equal((await fetch(new URL("/retry", url), { method: "POST", headers, body: "{}" })).status, 200);
    assert.equal((await fetch(new URL("/retry", url), { method: "POST", headers, body: "{}" })).status, 409);
    release!();
    await poll(s => s.completed && !s.running);
    assert.equal(state.partial, false); assert.equal(state.canRetry, false); assert.equal(runs, 2);
    assert.equal(api.bindings[planned], "chatgpt"); assert.equal(api.created.filter(args => args[1].startsWith("doubao-")).length, 1);
    assert.equal(state.steps.find((s: SetupStep) => s.id === "doubao").status, "preserved");
    assert.equal((await fetch(new URL("/retry", url), { method: "POST", headers, body: "{}" })).status, 409);
  } finally { release?.(); await ui.close(); await f.close(); }
});

test("页面只展示本次日志，历史错误仍留在原文件中", async () => {
  const f = await fixture(); f.log.write("旧安装器报错：无法确认当前后台");
  const log = new Journal(f.context), ui = new InstallerUi(f.context, log);
  try {
    const url = new URL(await ui.start(async () => { ui.status("本次安装已完成"); ui.finish("http://127.0.0.1:26107/abweb/"); }));
    const headers = { "x-installer-token": url.hash.slice(1) };
    let state: any;
    for (let i = 0; i < 30; i++) { state = await (await fetch(new URL("/state", url), { headers })).json(); if (state.completed) break; await pause(20); }
    assert.equal(state.completed, true); assert.match(state.log, /本次安装已完成/); assert.doesNotMatch(state.log, /旧安装器报错/);
    assert.match(await readFile(log.file, "utf8"), /旧安装器报错/);
  } finally { await ui.close(); await f.close(); }
});

test("办公处理期间 Owner 变化仍中止，不作为可跳过的客户端失败", async () => {
  const f = await fixture(), api = new FakeApi();
  const original = api.command.bind(api);
  api.command = async (args: string[]) => {
    if (args[0] === "create" && args[1].startsWith("qwenwork-")) api.failure = "owner";
    return original(args);
  };
  try {
    await assert.rejects(new AutomaticSetup(api, f.context, f.log, f.ui, async id => ["workbuddy", "qwenwork"].includes(id) ? "客户端.exe" : undefined).run(), /Owner 声明已改变/);
    assert.equal(api.created.some(args => args[1].startsWith("workbuddy-")), false);
  } finally { await f.close(); }
});


test("管理员表单预填新 AID 和自身 Owner，提交时允许一起修改", async () => {
  const f = await fixture(), api = new FakeApi();
  let initial: any;
  Object.assign(f.ui, { async identity(value: any) { initial = value; return { bridgeAid: "custom-bridge.agentid.cn", ownerAid: "custom-bridge.agentid.cn" }; } });
  try {
    const state = await new AutomaticSetup(api, f.context, f.log, f.ui, async () => undefined).run();
    assert.match(initial.bridgeAid, /^bridge-[a-z0-9]{6}\.agentid\.cn$/);
    assert.equal(initial.ownerAid, initial.bridgeAid);
    assert.equal(state.bridgeAid, "custom-bridge.agentid.cn"); assert.equal(state.ownerAid, state.bridgeAid);
    assert.deepEqual(api.created[0], ["create", state.bridgeAid, "--owner", state.bridgeAid]);
    assert.equal(f.questions.length, 0);
  } finally { await f.close(); }
});

test("脚本直接指定管理员和外部 Owner，缺省 Owner 使用自身", async () => {
  for (const ownerAid of [undefined, "owner.agentid.cn"]) {
    const f = await fixture(), api = new FakeApi();
    f.ui.ask = async () => { assert.fail("直接指定身份时不应提问"); };
    try {
      const state = await new AutomaticSetup(api, f.context, f.log, f.ui, async () => undefined, { bridgeAid: "script.agentid.cn", ...(ownerAid ? { ownerAid } : {}) }).run();
      assert.equal(state.ownerAid, ownerAid ?? state.bridgeAid);
    } finally { await f.close(); }
  }
});

test("控制台身份默认自身 Owner，并默认新建桌面身份", async () => {
  const f = await fixture();
  try {
    const initial = { bridgeAid: "bridge.agentid.cn", ownerAid: "bridge.agentid.cn", locked: false };
    const wizard = new ConsoleWizard(f.log, undefined, false, () => {});
    assert.deepEqual(await wizard.identity(initial), { bridgeAid: initial.bridgeAid, ownerAid: initial.bridgeAid });
    const external = new ConsoleWizard(f.log, "owner.agentid.cn", false, () => {});
    assert.equal((await external.identity(initial)).ownerAid, "owner.agentid.cn");
    assert.deepEqual(await wizard.desktop({ id: "doubao", label: "豆包", aid: "doubao.agentid.cn", existingAids: [] }), { mode: "create", aid: "doubao.agentid.cn" });
  } finally { await f.close(); }
});

test("续装参数与原管理员或 Owner 冲突时在任何创建前拒绝", async () => {
  for (const options of [{ bridgeAid: "other.agentid.cn" }, { ownerAid: "other.agentid.cn" }]) {
    const f = await fixture(), api = new FakeApi();
    try {
      const original = { schemaVersion: 1, bridgeAid: "bridge.agentid.cn", ownerAid: "owner.agentid.cn", agents: {}, completed: true };
      await saveJson(join(f.context.state, "installer-onboarding.json"), original);
      await assert.rejects(new AutomaticSetup(api, f.context, f.log, f.ui, async () => undefined, options).run(), /原安装进度不同/);
      assert.equal(api.created.length, 0);
      assert.deepEqual(await readJson(join(f.context.state, "installer-onboarding.json")), original);
    } finally { await f.close(); }
  }
});

test("manager 已有关联时沿用原身份，显式不同管理员或 Owner 不得接管", async () => {
  for (const options of [{}, { bridgeAid: "other.agentid.cn" }, { ownerAid: "other.agentid.cn" }]) {
    const f = await fixture(), api = new FakeApi();
    api.bindings["manager.agentid.cn"] = "manager"; api.owners.set("manager.agentid.cn", "owner.agentid.cn");
    f.ui.ask = async () => { assert.fail("已有 manager 不应重新询问身份"); };
    try {
      const setup = new AutomaticSetup(api, f.context, f.log, f.ui, async () => undefined, options);
      if (Object.keys(options).length) { await assert.rejects(setup.run(), /已有 Bridge 不同/); assert.equal(api.created.length, 0); }
      else { const state = await setup.run(); assert.equal(state.bridgeAid, "manager.agentid.cn"); assert.equal(state.ownerAid, "owner.agentid.cn"); }
    } finally { await f.close(); }
  }
});

test("桌面表单默认预填新 AID，可绑定本地身份或持久跳过且续装不再提问", async () => {
  const f = await fixture(), api = new FakeApi();
  api.owners.set("local.agentid.cn", "another-owner.agentid.cn");
  const inputs: any[] = [];
  Object.assign(f.ui, { async desktop(input: any) { inputs.push(input); return input.id === "qwenwork" ? { mode: "bind", aid: "local.agentid.cn" } : { mode: "skip" }; } });
  try {
    const setup = new AutomaticSetup(api, f.context, f.log, f.ui, async id => ["workbuddy", "qwenwork"].includes(id) ? "客户端.exe" : undefined);
    const state = await setup.run();
    assert.equal(state.completed, true); assert.equal(inputs.length, 2);
    assert.ok(inputs.every(input => input.existingAids.includes("local.agentid.cn") || input.id === "workbuddy"));
    assert.match(inputs.find(input => input.id === "qwenwork").aid, /^qwenwork-[a-z0-9]{6}\.agentid\.cn$/);
    assert.equal(api.bindings["local.agentid.cn"], "qwenwork");
    assert.equal(api.created.some(args => args[1] === "local.agentid.cn" || args[1].startsWith("workbuddy-")), false);
    assert.equal(state.agents.workbuddy.status, "skipped");
    await setup.run(); assert.equal(inputs.length, 2);
    assert.equal((await readJson<any>(join(f.context.state, "installer-onboarding.json"))).agents.workbuddy.status, "skipped");
  } finally { await f.close(); }
});

test("绑定仅接受 list 中未占用的本地身份，不创建外部身份且其它客户端继续", async () => {
  for (const local of [false, true]) {
    const f = await fixture(), api = new FakeApi();
    if (local) { api.owners.set("chosen.agentid.cn", "owner.agentid.cn"); api.bindings["chosen.agentid.cn"] = "doubao"; }
    try {
      const state = await new AutomaticSetup(api, f.context, f.log, f.ui, async (id: string) => ["workbuddy", "qwenwork"].includes(id) ? "客户端.exe" : undefined, { agents: { qwenwork: { mode: "bind", aid: "chosen.agentid.cn" } } }).run();
      assert.equal(state.completed, false); assert.equal(state.failures?.length, 1);
      assert.equal(api.created.some(args => args[1] === "chosen.agentid.cn"), false);
      assert.ok(Object.values(api.bindings).includes("workbuddy"));
      assert.notEqual(api.bindings["chosen.agentid.cn"], "qwenwork");
    } finally { await f.close(); }
  }
});

test("新建桌面身份拒绝 manager、其它计划和已用 AID", async () => {
  for (const chosen of ["bridge.agentid.cn", "occupied.agentid.cn", "same.agentid.cn"]) {
    const f = await fixture(), api = new FakeApi();
    api.owners.set("occupied.agentid.cn", "owner.agentid.cn");
    try {
      const agents: any = { qwenwork: { mode: "create", aid: chosen } };
      if (chosen === "same.agentid.cn") agents.workbuddy = { mode: "create", aid: chosen };
      const state = await new AutomaticSetup(api, f.context, f.log, f.ui, async (id: string) => ["workbuddy", "qwenwork"].includes(id) ? "客户端.exe" : undefined, { bridgeAid: "bridge.agentid.cn", agents }).run();
      assert.equal(state.completed, false);
      assert.equal(api.created.filter(args => args[1] === chosen).length, chosen === "bridge.agentid.cn" ? 1 : chosen === "same.agentid.cn" ? 1 : 0);
    } finally { await f.close(); }
  }
});

test("桌面绑定完成后必须回读核验，回读失败记录单项失败", async () => {
  const f = await fixture();
  const api = new class extends FakeApi {
    async request<T = any>(path: string, method = "GET", body?: any): Promise<T> {
      if (path === "/api/plugins/qwenwork/aid") { this.calls.push([path, method, body]); return { ok: true } as T; }
      return super.request<T>(path, method, body);
    }
  }();
  try {
    const state = await new AutomaticSetup(api, f.context, f.log, f.ui, async id => ["workbuddy", "qwenwork"].includes(id) ? "客户端.exe" : undefined).run();
    assert.equal(state.completed, false); assert.match(state.failures![0], /关联回读不一致/);
    assert.ok(Object.values(api.bindings).includes("workbuddy"));
  } finally { await f.close(); }
});

test("管理员表单与桌面表单通过认证接口传输并校验，完成页直接完成", async () => {
  const f = await fixture(), ui = new InstallerUi(f.context, f.log);
  let selected: any, desktop: any;
  try {
    const url = new URL(await ui.start(async () => {
      selected = await ui.identity({ bridgeAid: "bridge.agentid.cn", ownerAid: "bridge.agentid.cn", locked: false });
      desktop = await ui.desktop({ id: "doubao", label: "豆包", aid: "doubao.agentid.cn", existingAids: ["local.agentid.cn"] });
      ui.finish("http://127.0.0.1:26107/abweb/");
    }));
    const html = await (await fetch(url)).text(); new Script(html.match(/<script>([\s\S]*)<\/script>/)![1]);
    assert.match(html, /以管理员自身作为 Owner/); assert.match(html, /无需另一个 AID 批准/);
    assert.doesNotMatch(html, /housekeeper|AI 管家/);
    const headers = { "x-installer-token": url.hash.slice(1), "content-type": "application/json" };
    const poll = async (kind: string) => {
      for (let i = 0; i < 60; i++) { const value: any = await (await fetch(new URL("/state", url), { headers })).json(); if (value.question?.kind === kind || kind === "completed" && value.completed) return value; await pause(10); }
      assert.fail("表单未出现：" + kind);
    };
    const identity = (await poll("identity")).question;
    const answer = (question: any, value: any) => fetch(new URL("/answer", url), { method: "POST", headers, body: JSON.stringify({ id: question.id, value }) });
    assert.equal((await answer(identity, { bridgeAid: "", ownerAid: "" })).status, 400);
    assert.equal((await answer(identity, { bridgeAid: "custom.agentid.cn", ownerAid: "custom.agentid.cn" })).status, 200);
    const question = (await poll("desktop")).question;
    assert.equal((await answer(question, { mode: "bind", aid: "absent.agentid.cn" })).status, 400);
    assert.equal((await answer(question, { mode: "bind", aid: "local.agentid.cn" })).status, 200);
    await poll("completed");
    assert.deepEqual(selected, { bridgeAid: "custom.agentid.cn", ownerAid: "custom.agentid.cn" });
    assert.deepEqual(desktop, { mode: "bind", aid: "local.agentid.cn" });
  } finally { await ui.close(); await f.close(); }
});

test("新建选择不能在续装时变成绑定原有本地身份", async () => {
  const f = await fixture(), api = new FakeApi();
  api.owners.set("local.agentid.cn", "bridge.agentid.cn");
  try {
    const setup = new AutomaticSetup(api, f.context, f.log, f.ui, async id => id === "qwenwork" ? "客户端.exe" : undefined, { bridgeAid: "bridge.agentid.cn", agents: { qwenwork: { mode: "create", aid: "local.agentid.cn" } } });
    assert.equal((await setup.run()).completed, false);
    assert.equal((await setup.run()).completed, false);
    assert.equal(api.created.some(args => args[1] === "local.agentid.cn"), false);
    assert.equal(api.bindings["local.agentid.cn"], undefined);
  } finally { await f.close(); }
});

test("绑定选择在单项失败后续装和后续重复执行都保留，不重复创建或询问", async () => {
  const f = await fixture();
  const api = new class extends FakeApi {
    failBinding = true;
    async request<T = any>(path: string, method = "GET", body?: any): Promise<T> {
      if (path === "/api/plugins/qwenwork/aid" && this.failBinding) throw new Error("本项连接暂时中断");
      return super.request<T>(path, method, body);
    }
  }();
  api.owners.set("local.agentid.cn", "owner.agentid.cn");
  try {
    const setup = new AutomaticSetup(api, f.context, f.log, f.ui, async () => undefined, { agents: { qwenwork: { mode: "bind", aid: "local.agentid.cn" } } });
    assert.equal((await setup.run()).completed, false);
    api.failBinding = false;
    for (let i = 0; i < 3; i++) assert.equal((await setup.run()).completed, true);
    assert.equal(api.created.some(args => args[1] === "local.agentid.cn"), false);
    assert.equal(api.bindings["local.agentid.cn"], "qwenwork");
  } finally { await f.close(); }
});

test("桌面表单等待期间出现的新关联在创建前再次检查并保留", async () => {
  const f = await fixture(), api = new FakeApi();
  Object.assign(f.ui, { async desktop(input: any) {
    if (input.id !== "qwenwork") return { mode: "skip" };
    api.owners.set("chosen.agentid.cn", "another.agentid.cn");
    api.bindings["chosen.agentid.cn"] = "doubao";
    return { mode: "create", aid: "chosen.agentid.cn" };
  } });
  try {
    const state = await new AutomaticSetup(api, f.context, f.log, f.ui, async () => undefined).run();
    assert.equal(state.completed, false);
    assert.equal(api.owners.get("chosen.agentid.cn"), "another.agentid.cn");
    assert.equal(api.created.some(args => args[1] === "chosen.agentid.cn"), false);
    assert.equal(api.bindings["chosen.agentid.cn"], "doubao");
  } finally { await f.close(); }
});

test("旧长 AID 半创建身份续装保留名称，先恢复原声明再等待共识", async () => {
  const f = await fixture(), api = new FakeApi();
  const aid = "qwenwork-123456abcdef.agentid.cn";
  api.owners.set("bridge.agentid.cn", "owner.agentid.cn"); api.bindings["bridge.agentid.cn"] = "manager";
  api.owners.set(aid, "bridge.agentid.cn");
  let repaired = false;
  const command = api.command.bind(api);
  api.command = async <T = any>(args: string[]): Promise<T> => {
    if (args[0] === "repair-owner" && args[1] === aid) { repaired = true; return { ok: true } as T; }
    const result: any = await command(args);
    if (args[1] === aid && !repaired) {
      if (args[0] === "create") result.data.status = "等待 Owner 确认";
      if (args[0] === "ownership") result.data.ownership.status = "single_sided";
    }
    return result;
  };
  let timeout: NodeJS.Timeout | undefined;
  try {
    await saveJson(join(f.context.state, "installer-onboarding.json"), { schemaVersion: 1, bridgeAid: "bridge.agentid.cn", ownerAid: "owner.agentid.cn", agents: { qwenwork: { mode: "create", aid, status: "planned" } }, completed: false });
    timeout = setTimeout(() => f.controller.abort(new Error("修复前不应等待共识")), 500);
    const state = await new AutomaticSetup(api, f.context, f.log, f.ui, async () => undefined).run();
    assert.equal(state.completed, true); assert.equal(repaired, true); assert.equal(api.bindings[aid], "qwenwork");
  } finally { if (timeout) clearTimeout(timeout); await f.close(); }
});


class DisconnectedApi extends FakeApi {
  connected = new Set<string>();
  interruptAid?: string;
  repairCalls: string[][] = [];
  ownershipCalls: string[] = [];
  async command<T = any>(args: string[]): Promise<T> {
    if (args[0] === "ownership") {
      this.ownershipCalls.push(args[1]);
      if (!this.connected.has(args[1])) throw new Error("HTTP 409：该 AID 尚未连接");
    }
    if (args[0] === "repair-owner") { this.repairCalls.push(args); return { ok: true } as T; }
    const result = await super.command<T>(args);
    if (args[0] === "create") {
      this.connected.add(args[1]);
      if (this.interruptAid === args[1]) { this.interruptAid = undefined; throw new Error("身份注册后安装中断"); }
    }
    return result;
  }
  async request<T = any>(path: string, method = "GET", body?: any): Promise<T> {
    const result = await super.request<T>(path, method, body);
    if (path.endsWith("/aid") && body?.aid) this.connected.add(body.aid);
    if (path === "/api/plugins/aun/unbind") this.connected.delete(body.aid);
    return result;
  }
  restart(): void { this.connected = new Set(Object.keys(this.bindings)); }
}

test("真实连接约束：注册后未绑定即中断，重启后先幂等 create 再验签可续装", async () => {
  const f = await fixture(), api = new DisconnectedApi(), aid = "qw12345.agentid.cn";
  api.interruptAid = aid;
  try {
    const setup = new AutomaticSetup(api, f.context, f.log, f.ui, async () => undefined, { agents: { qwenwork: { mode: "create", aid }, workbuddy: { mode: "skip" } } });
    assert.equal((await setup.run()).completed, false);
    assert.equal(api.owners.has(aid), true); assert.equal(api.bindings[aid], undefined);
    api.restart(); api.ownershipCalls = [];
    const state = await setup.run();
    assert.equal(state.completed, true); assert.equal(api.bindings[aid], "qwenwork");
    assert.equal(api.owners.get(aid), state.bridgeAid);
    assert.equal(api.created.filter(args => args[1] === aid).length, 2);
  } finally { await f.close(); }
});

test("真实连接约束：已有未绑定身份先绑定恢复连接再核验，保留原 Owner 且不注册", async () => {
  const f = await fixture(), api = new DisconnectedApi(), aid = "existing.agentid.cn";
  api.owners.set(aid, "original-owner.agentid.cn");
  try {
    const state = await new AutomaticSetup(api, f.context, f.log, f.ui, async () => undefined, { agents: { qwenwork: { mode: "bind", aid }, workbuddy: { mode: "skip" } } }).run();
    assert.equal(state.completed, true); assert.equal(api.bindings[aid], "qwenwork");
    assert.equal(api.owners.get(aid), "original-owner.agentid.cn");
    assert.equal(api.created.some(args => args[1] === aid), false); assert.equal(api.repairCalls.length, 0);
  } finally { await f.close(); }
});

test("绑定候选只包含本工程创建账本身份，普通本地密钥仍用于新建冲突检测", async () => {
  const f = await fixture(), api = new FakeApi(), inputs: any[] = [];
  api.owners.set("managed.agentid.cn", "owner.agentid.cn"); api.owners.set("local-only.agentid.cn", "owner.agentid.cn"); api.unmanagedAids.add("local-only.agentid.cn");
  Object.assign(f.ui, { async desktop(input: any) { inputs.push(input); return { mode: "skip" }; } });
  try {
    const state = await new AutomaticSetup(api, f.context, f.log, f.ui, async () => undefined).run();
    assert.equal(state.completed, true); assert.ok(inputs.every(input => input.existingAids.includes("managed.agentid.cn") && !input.existingAids.includes("local-only.agentid.cn")));
    for (const mode of ["bind", "create"] as const) {
      const result = await new AutomaticSetup(api, { ...f.context, state: join(f.context.state, mode) }, f.log, f.ui, async () => undefined, { agents: { qwenwork: { mode, aid: "local-only.agentid.cn" } } }).run();
      assert.equal(result.completed, false); assert.equal(api.bindings["local-only.agentid.cn"], undefined);
      assert.equal(api.created.some(args => args[1] === "local-only.agentid.cn"), false);
    }
  } finally { await f.close(); }
});

test("已有绑定核验失败时正常解绑回滚，不留下未经核验的新关联", async () => {
  const f = await fixture(), api = new DisconnectedApi(), aid = "existing.agentid.cn";
  api.owners.set(aid, "original-owner.agentid.cn");
  const command = api.command.bind(api);
  api.command = async <T = any>(args: string[]): Promise<T> => {
    const value: any = await command(args);
    if (args[0] === "ownership" && args[1] === aid) value.data.type = "owner";
    return value;
  };
  try {
    await assert.rejects(new AutomaticSetup(api, f.context, f.log, f.ui, async () => undefined, { agents: { qwenwork: { mode: "bind", aid }, workbuddy: { mode: "skip" } } }).run(), /Owner 声明已改变/);
    assert.equal(api.bindings[aid], undefined); assert.equal(api.owners.get(aid), "original-owner.agentid.cn");
    assert.equal(api.calls.filter(([path]) => path === "/api/plugins/aun/unbind").length, 1);
  } finally { await f.close(); }
});

test("绑定核验失败时保留用户后来更换的关联及同客户端的新绑定时间", async () => {
  for (const target of ["doubao", "qwenwork"]) {
    const f = await fixture(), api = new DisconnectedApi(), aid = "existing.agentid.cn";
    api.owners.set(aid, "original-owner.agentid.cn");
    const command = api.command.bind(api);
    api.command = async <T = any>(args: string[]): Promise<T> => {
      const value: any = await command(args);
      if (args[0] === "ownership" && args[1] === aid) { api.bindings[aid] = target; api.bindingTimes[aid] = "用户后来的关联"; value.data.type = "owner"; }
      return value;
    };
    try {
      await assert.rejects(new AutomaticSetup(api, f.context, f.log, f.ui, async () => undefined, { agents: { qwenwork: { mode: "bind", aid }, workbuddy: { mode: "skip" } } }).run(), /Owner 声明已改变/);
      assert.equal(api.bindings[aid], target); assert.equal(api.bindingTimes[aid], "用户后来的关联");
      assert.equal(api.calls.some(([path]) => path === "/api/plugins/aun/unbind"), false);
    } finally { await f.close(); }
  }
});

test("续装 create 恢复连接后在 repair 前核对原声明，不借修复改变 Owner", async () => {
  const f = await fixture(), api = new DisconnectedApi(), aid = "qw12345.agentid.cn";
  api.owners.set("bridge.agentid.cn", "owner.agentid.cn"); api.bindings["bridge.agentid.cn"] = "manager";
  api.owners.set(aid, "original-owner.agentid.cn"); api.restart();
  const command = api.command.bind(api);
  api.command = async <T = any>(args: string[]): Promise<T> => {
    const result: any = await command(args);
    if (args[0] === "create" && args[1] === aid) result.data.status = "等待 Owner 确认";
    return result;
  };
  try {
    await saveJson(join(f.context.state, "installer-onboarding.json"), { schemaVersion: 1, bridgeAid: "bridge.agentid.cn", ownerAid: "owner.agentid.cn", agents: { qwenwork: { mode: "create", aid, status: "planned" }, workbuddy: { mode: "skip", status: "skipped" } }, completed: false });
    await assert.rejects(new AutomaticSetup(api, f.context, f.log, f.ui, async () => undefined).run(), /Owner 声明已改变/);
    assert.equal(api.repairCalls.length, 0); assert.equal(api.owners.get(aid), "original-owner.agentid.cn");
    assert.equal(api.bindings[aid], undefined);
  } finally { await f.close(); }
});

test("已有绑定写入后核验尚未落盘的续装不会绕过归属验证", async () => {
  const f = await fixture(), api = new DisconnectedApi(), aid = "existing.agentid.cn";
  api.owners.set("bridge.agentid.cn", "owner.agentid.cn"); api.bindings["bridge.agentid.cn"] = "manager";
  api.owners.set(aid, "original-owner.agentid.cn"); api.bindings[aid] = "qwenwork"; api.restart();
  const command = api.command.bind(api);
  api.command = async <T = any>(args: string[]): Promise<T> => {
    const result: any = await command(args);
    if (args[0] === "ownership" && args[1] === aid) result.data.type = "owner";
    return result;
  };
  try {
    await saveJson(join(f.context.state, "installer-onboarding.json"), { schemaVersion: 1, bridgeAid: "bridge.agentid.cn", ownerAid: "owner.agentid.cn", agents: { qwenwork: { mode: "bind", aid, status: "planned" }, workbuddy: { mode: "skip", status: "skipped" } }, completed: false });
    await assert.rejects(new AutomaticSetup(api, f.context, f.log, f.ui, async () => undefined).run(), /Owner 声明已改变/);
    assert.equal((await readJson<any>(join(f.context.state, "installer-onboarding.json"))).agents.qwenwork.status, "planned");
    assert.equal(api.calls.some(([path]) => path === "/api/plugins/aun/unbind"), false);
  } finally { await f.close(); }
});

test("真实 AbortSignal 取消归属等待后仍用有界独立请求回滚本次绑定", async () => {
  const f = await fixture(), aid = "existing.agentid.cn", api = new FakeApi();
  api.owners.set(aid, "original-owner.agentid.cn");
  const server = createServer(async (req, res) => {
    try {
      let raw = ""; for await (const chunk of req) raw += chunk;
      const body = raw ? JSON.parse(raw) : undefined;
      if (req.url === "/api/plugins/aun/commands") {
        if (body.argv[0] === "ownership" && body.argv[1] === aid) {
          f.controller.abort(new Error("用户取消归属等待"));
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, data: { type: "agent", declaredOwner: "original-owner.agentid.cn", ownership: { status: "single_sided" } } }));
          return;
        }
        const result = await api.command(body.argv);
        res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, ...result })); return;
      }
      const result = await api.request(req.url!, req.method, body);
      res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(result));
    } catch (error) { res.writeHead(500); res.end(String(error)); }
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  try {
    const setup = new AutomaticSetup(new BridgeApi(address.port, f.controller.signal), f.context, f.log, f.ui, async () => undefined, { agents: { qwenwork: { mode: "bind", aid }, workbuddy: { mode: "skip" } } });
    await assert.rejects(setup.run());
    assert.equal(api.bindings[aid], undefined);
    assert.equal(api.calls.filter(([path]) => path === "/api/plugins/aun/unbind").length, 1);
    assert.equal(api.owners.get(aid), "original-owner.agentid.cn");
  } finally { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); await f.close(); }
});


test("绑定 PATCH 已写入但回读取消时保留待核验计划，续装必须验签", async () => {
  const f = await fixture(), aid = "existing.agentid.cn", api = new FakeApi();
  api.owners.set(aid, "original-owner.agentid.cn");
  const server = createServer(async (req, res) => {
    try {
      let raw = ""; for await (const chunk of req) raw += chunk;
      const body = raw ? JSON.parse(raw) : undefined;
      const result = req.url === "/api/plugins/aun/commands" ? { ok: true, ...await api.command(body.argv) } : await api.request(req.url!, req.method, body);
      if (req.url === "/api/plugins/qwenwork/aid") f.controller.abort(new Error("关联写入后用户取消"));
      res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(result));
    } catch (error) { res.writeHead(500); res.end(String(error)); }
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const options = { agents: { qwenwork: { mode: "bind" as const, aid }, workbuddy: { mode: "skip" as const } } };
  try {
    await assert.rejects(new AutomaticSetup(new BridgeApi(address.port, f.controller.signal), f.context, f.log, f.ui, async () => undefined, options).run());
    assert.equal(api.bindings[aid], "qwenwork");
    const state = await readJson<any>(join(f.context.state, "installer-onboarding.json"));
    assert.equal(state.agents.qwenwork.status, "planned"); assert.equal(state.agents.qwenwork.mode, "bind");
    assert.match(await readFile(f.log.file, "utf8"), /关联结果待核验.*续装将重新验签/);
    const command = api.command.bind(api); let checked = false;
    api.command = async <T = any>(args: string[]): Promise<T> => { if (args[0] === "ownership" && args[1] === aid) checked = true; return command<T>(args); };
    const ui = { ...f.ui, signal: new AbortController().signal };
    assert.equal((await new AutomaticSetup(api, f.context, f.log, ui, async () => undefined, options).run()).completed, true);
    assert.equal(checked, true); assert.equal(api.created.some(args => args[1] === aid), false);
    assert.equal(api.calls.some(([path]) => path === "/api/plugins/aun/unbind"), false);
  } finally { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); await f.close(); }
});

test("manager 断线时先拒绝冲突参数，再用原进度恢复连接并核对 Owner", async () => {
  const f = await fixture(), api = new DisconnectedApi();
  const bridgeAid = "bridge.agentid.cn", ownerAid = "owner.agentid.cn";
  api.owners.set(bridgeAid, ownerAid); api.bindings[bridgeAid] = "manager";
  const original = { schemaVersion: 1, bridgeAid, ownerAid, agents: { qwenwork: { mode: "skip", status: "skipped" }, workbuddy: { mode: "skip", status: "skipped" } }, completed: true };
  try {
    await saveJson(join(f.context.state, "installer-onboarding.json"), original);
    await assert.rejects(new AutomaticSetup(api, f.context, f.log, f.ui, async () => undefined, { ownerAid: "other.agentid.cn" }).run(), /原安装进度不同/);
    assert.equal(api.created.length, 0);
    assert.deepEqual(await readJson(join(f.context.state, "installer-onboarding.json")), original);
    const result = await new AutomaticSetup(api, f.context, f.log, f.ui, async () => undefined).run();
    assert.equal(result.completed, true); assert.equal(api.owners.get(bridgeAid), ownerAid);
    assert.deepEqual(api.created, [["create", bridgeAid, "--owner", ownerAid]]);
    assert.equal(api.connected.has(bridgeAid), true);
  } finally { await f.close(); }
});

test("旧 preserved 进度缺少 mode 时按 create 校验，不允许续装改为 bind", async () => {
  const f = await fixture(), api = new FakeApi();
  const original = { schemaVersion: 1, bridgeAid: "bridge.agentid.cn", ownerAid: "owner.agentid.cn", agents: { qwenwork: { aid: "original.agentid.cn", status: "preserved" } }, completed: true };
  try {
    await saveJson(join(f.context.state, "installer-onboarding.json"), original);
    await assert.rejects(new AutomaticSetup(api, f.context, f.log, f.ui, async () => undefined, { agents: { qwenwork: { mode: "bind", aid: "original.agentid.cn" } } }).run(), /选择与原安装进度不同/);
    assert.equal(api.created.length, 0);
    assert.deepEqual(await readJson(join(f.context.state, "installer-onboarding.json")), original);
  } finally { await f.close(); }
});
test("桌面显式选择可重新接入旧跳过项，成功身份仍禁止更改", async () => {
  const f = await fixture(), api = new FakeApi();
  try {
    const skipped = await new AutomaticSetup(api, f.context, f.log, f.ui, async () => "客户端.exe",
      { selectedAgentIds: ["qwenwork"], agents: { qwenwork: { mode: "skip" } } }).run();
    assert.equal(skipped.agents.qwenwork.status, "skipped");
    const selected = await new AutomaticSetup(api, f.context, f.log, f.ui, async () => "客户端.exe",
      { selectedAgentIds: ["qwenwork"], agents: { qwenwork: { mode: "create", aid: "chosen.agentid.cn" } } }).run();
    assert.equal(selected.completed, true); assert.equal(api.bindings["chosen.agentid.cn"], "qwenwork");
    await assert.rejects(new AutomaticSetup(api, f.context, f.log, f.ui, async () => "客户端.exe",
      { selectedAgentIds: ["qwenwork"], agents: { qwenwork: { mode: "create", aid: "changed.agentid.cn" } } }).run(), /选择与原安装进度不同/);
    assert.equal(api.created.some(args => args[1] === "changed.agentid.cn"), false);
  } finally { await f.close(); }
});
for (const savedStatus of ["bound", "preserved"] as const) test(`桌面续跑接受原新建身份的同 AID 绑定选择并复用测试凭证：${savedStatus}`, async t => {
  const f = await fixture(), api = new FakeApi(), aid = "qw12345.agentid.cn";
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  api.messageMode = "pending";
  const command = api.command.bind(api);
  api.command = async <T = any>(argv: string[]): Promise<T> => {
    const result = await command<T>(argv);
    if (argv[0] === "message" && argv[1] === "query") now += 180_001;
    return result;
  };
  try {
    const first = await new AutomaticSetup(api, f.context, f.log, f.ui, async () => "客户端.exe",
      { selectedAgentIds: ["qwenwork"], agents: { qwenwork: { mode: "create", aid } } }).run();
    assert.equal(first.completed, false);
    assert.equal(first.agents.qwenwork.status, "bound");
    assert.equal(api.bindings[aid], "qwenwork");
    const receipt = { ...first.agents.qwenwork.messageTest! };
    assert.ok(receipt.requestId);
    first.agents.qwenwork.status = savedStatus;
    await saveJson(join(f.context.state, "installer-onboarding.json"), first);
    api.messageMode = "correct";
    const queries = api.messageQueries;
    const resumed = await new AutomaticSetup(api, f.context, f.log, f.ui, async () => "客户端.exe",
      { selectedAgentIds: ["qwenwork"], agents: { qwenwork: { mode: "bind", aid } } }).run();
    assert.equal(resumed.completed, true);
    assert.equal(resumed.agents.qwenwork.mode, "create");
    assert.equal(resumed.agents.qwenwork.aid, aid);
    assert.equal(resumed.agents.qwenwork.messageTest?.requestId, receipt.requestId);
    assert.equal(resumed.agents.qwenwork.messageTest?.threadId, receipt.threadId);
    assert.equal(resumed.agents.qwenwork.messageTest?.token, receipt.token);
    assert.equal(api.messages.length, 1, "续跑不得重发原测试消息");
    assert.ok(api.messageQueries > queries);
    assert.equal(api.created.filter(args => args[1] === aid).length, 1, "续跑不得重建桌面身份");
  } finally { await f.close(); }
});

test("桌面续跑仍拒绝变更 AID、未绑定计划、失效关联和非显式范围", async () => {
  for (const scenario of ["changed-aid", "planned", "unbound", "other-client", "no-scope", "legacy-mode"]) {
    const f = await fixture(), api = new FakeApi(), aid = "qw12345.agentid.cn";
    const original = {
      schemaVersion: 1, bridgeAid: "bridge.agentid.cn", ownerAid: "owner.agentid.cn", completed: false,
      agents: { qwenwork: { ...(scenario === "legacy-mode" ? {} : { mode: "create" }), aid, status: scenario === "planned" ? "planned" : "preserved" } },
    };
    api.owners.set(original.bridgeAid, original.ownerAid); api.owners.set(aid, original.bridgeAid);
    api.bindings[original.bridgeAid] = "manager";
    if (scenario !== "unbound") api.bindings[aid] = scenario === "other-client" ? "workbuddy" : "qwenwork";
    try {
      await saveJson(join(f.context.state, "installer-onboarding.json"), original);
      await assert.rejects(new AutomaticSetup(api, f.context, f.log, f.ui, async () => "客户端.exe", {
        ...(scenario === "no-scope" ? {} : { selectedAgentIds: ["qwenwork"] }),
        agents: { qwenwork: { mode: "bind", aid: scenario === "changed-aid" ? "other.agentid.cn" : aid } },
      }).run(), /选择与原安装进度不同/, scenario);
      assert.equal(api.created.length, 0, scenario);
      assert.equal(api.messages.length, 0, scenario);
      assert.deepEqual(await readJson(join(f.context.state, "installer-onboarding.json")), original, scenario);
    } finally { await f.close(); }
  }
});


test("后台接口保留 HTTP 状态并区分临时故障、授权失败和无效响应", async () => {
  const server = createServer((request, response) => {
    const status = Number(request.url?.slice(1));
    if (status === 0) { response.writeHead(200); response.end("不是 JSON"); return; }
    response.writeHead(status); response.end(JSON.stringify({ error: "内部详情不得进入简短错误" }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address(); assert.ok(address && typeof address !== "string");
    const api = new BridgeApi(address.port);
    for (const status of [404, 503, 401, 403, 0]) {
      await assert.rejects(api.request("/" + status), (error: unknown) => {
        assert.ok(error instanceof BridgeApiError);
        assert.equal(error.retryable, status === 404 || status === 503);
        assert.doesNotMatch(error.message, /内部详情/);
        if (status) assert.match(error.message, new RegExp("HTTP " + status));
        return true;
      });
    }
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

test("后台读取连接中断后重试，写请求只发送一次", async () => {
  let reads = 0, writes = 0;
  const server = createServer((request, response) => {
    if (request.method === "POST") { writes++; request.socket.destroy(); return; }
    if (++reads === 1) { request.socket.destroy(); return; }
    response.end(JSON.stringify({ plugins: [] }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address(); assert.ok(address && typeof address !== "string");
    const api = new BridgeApi(address.port);
    assert.deepEqual(await api.request("/api/plugins"), { plugins: [] });
    assert.equal(reads, 2);
    await assert.rejects(api.request("/api/plugins/install", "POST", {}), BridgeApiError);
    assert.equal(writes, 1);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});


test("清除个人数据同时清除对应手机共享，普通卸载保留授权", async () => {
  const previous = process.env.APPDATA;
  try {
    for (const removeData of [false, true]) {
      const f = await fixture();
      process.env.APPDATA = join(f.root, "Roaming");
      try {
        const scope = createHash("sha256").update(resolve(f.context.state)).digest("hex").slice(0, 20);
        const sharing = join(f.context.user, "mobile-environment", scope);
        await saveJson(join(sharing, "bridge-identity.json"), { hostAid: "mobile-abc123.agentid.cn", creation: "ready" });
        await saveJson(join(f.context.user, "mobile-environment", "other-scope", "settings.json"), { preserve: true });
        class FixtureBridge extends WindowsBridge { async stop() {} async processes() { return []; } async address() { return undefined; } }
        await new FixtureBridge(f.context, f.log).uninstall(removeData, false);
        assert.equal(await readJson(join(sharing, "bridge-identity.json"), undefined) !== undefined, !removeData);
        assert.deepEqual(await readJson(join(f.context.user, "mobile-environment", "other-scope", "settings.json")), { preserve: true });
      } finally { await f.close(); }
    }
  } finally { if (previous === undefined) delete process.env.APPDATA; else process.env.APPDATA = previous; }
});

test("桌面共享状态查询取得后台接口以识别已删除身份", async () => {
  const f = await fixture();
  try {
    const service = new DesktopMaintenance(f.context, f.log);
    let queried = false;
    service.api = async () => { queried = true; return undefined; };
    await service.run("network-status", {});
    assert.equal(queried, true);
  } finally { await f.close(); }
});
