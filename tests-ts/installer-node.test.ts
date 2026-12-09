import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { createServer } from "node:http";
import { createContext, Script } from "node:vm";
import test from "node:test";
import { AutomaticSetup, newAgentAid, SetupStep, Wizard } from "../installer/node/automatic";
import { Api, BridgeApi, Journal, paths, pause, readJson, saveJson } from "../installer/node/common";
import { InstallerUi } from "../installer/node/ui";
import { WindowsBridge } from "../installer/node/windows";
import { promisify } from "node:util";

const execute = promisify(execFile);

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
  const log = new Journal(context), controller = new AbortController();
  const questions: string[] = [], messages: string[] = [], steps: SetupStep[] = [];
  const ui: Wizard = { signal: controller.signal, status: message => messages.push(message), progress: step => steps.push(step), async ask(message) { questions.push(message); return message.includes("WorkBuddy") ? "yes" : "owner.agentid.cn"; } };
  return { root, context, log, controller, ui, questions, messages, steps, close: () => rm(root, { recursive: true, force: true }) };
}
class FakeApi implements Api {
  owners = new Map<string, string>();
  bindings: Record<string, string> = {};
  created: string[][] = [];
  calls: Array<[string, string, unknown]> = [];
  failure?: string;
  workbuddyTransport = "cdp";
  async command<T = any>(argv: string[]): Promise<T> {
    if (argv[0] === "list") return { data: { bindings: this.bindings } } as T;
    if (argv[0] === "default-owner") return { data: { owner_aid: "owner.agentid.cn" } } as T;
    if (argv[0] === "create") {
      this.owners.set(argv[1], argv[3]); this.created.push(argv);
      if (this.failure === "create" && argv[1].startsWith("qw")) throw new Error("模拟创建中断，保留 planned AID。");
      return { ok: true, data: { status: "existing" } } as T;
    }
    if (argv[0] === "ownership") return { data: { type: "agent", declaredOwner: this.failure === "owner" ? "changed.agentid.cn" : this.owners.get(argv[1]), ownership: { status: "consensus", owner_aid: this.owners.get(argv[1]), cached: false } } } as T;
    throw new Error(`测试中出现未约定的命令：${argv}`);
  }
  async request<T = any>(path: string, method = "GET", body?: any): Promise<T> {
    this.calls.push([path, method, body]);
    if (path === "/api/plugins/aun/identities") return { bindings: { ...this.bindings } } as T;
    if (path === "/api/plugins") return { plugins: ["manager", "workbuddy", "qwenwork"].map(id => ({ id, displayName: id, status: "ready" })) } as T;
    if (path === "/api/agents/availability") return { agents: ["workbuddy", "qwenwork"].map(id => ({ id, available: true })) } as T;
    if (path.endsWith("/health")) return { status: "ready", details: { transport: this.workbuddyTransport } } as T;
    if (path.endsWith("/config")) return { transport: this.workbuddyTransport, allowedPeers: [], allowedAgents: [] } as T;
    if (path.endsWith("/aid")) this.bindings[body.aid] = path.split("/")[3];
    return { ok: true } as T;
  }
}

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
    assert.equal(api.created[0][3], "owner.agentid.cn");
    assert.match(result.agents.workbuddy.aid, /^wb\d{5}\.agentid\.cn$/);
    assert.match(result.agents.qwenwork.aid, /^qw\d{5}\.agentid\.cn$/);
    for (const child of api.created.slice(1)) assert.equal(child[3], result.bridgeAid);
    assert.equal(api.bindings[result.bridgeAid], "manager");
    assert.equal(f.questions.length, 1);
    assert.equal(api.calls.some(([path]) => path.includes("restart-desktop")), false);
    await setup.run(); assert.equal(api.created.filter(a => !a[1].startsWith("bridge-")).length, 2);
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

test("Node 安装器保留用户已有关联，并且中断重试复用原计划 AID", async () => {
  const f = await fixture(), api = new FakeApi(); api.bindings["existing.agentid.cn"] = "workbuddy"; api.failure = "create";
  try {
    const setup = new AutomaticSetup(api, f.context, f.log, f.ui, async id => ["workbuddy", "qwenwork"].includes(id) ? "客户端.exe" : undefined);
    const partial = await setup.run(); assert.equal(partial.completed, false); assert.equal(partial.failures?.length, 1);
    const state = await readJson<any>(join(f.context.state, "installer-onboarding.json"));
    assert.equal(state.agents.workbuddy.aid, "existing.agentid.cn"); assert.equal(state.agents.workbuddy.status, "preserved");
    assert.equal(state.agents.qwenwork.status, "planned");
    api.failure = undefined; await setup.run();
    const attempted = api.created.filter(argv => argv[1].startsWith("qw"));
    assert.equal(attempted.length, 2); assert.equal(attempted[0][1], attempted[1][1]);
    assert.equal(api.created.some(argv => argv[1].startsWith("wb")), false);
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

test("Node WorkBuddy 需要切换时保留确认，并且重启后不重复启动", async () => {
  const f = await fixture(), api = new FakeApi(); api.workbuddyTransport = "cli";
  try {
    await new AutomaticSetup(api, f.context, f.log, f.ui, async id => ["workbuddy", "qwenwork"].includes(id) ? "客户端.exe" : undefined).initialize("workbuddy");
    assert.equal(f.questions.length, 1);
    assert.equal(api.calls.filter(([path]) => path.endsWith("/restart-desktop")).length, 1);
    assert.equal(api.calls.some(([path]) => path.endsWith("/start")), false);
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
    assert.match(html, /下载诊断日志/); assert.match(html, /复制错误详情/); assert.match(html, /跳过并完成/);
    const elements = new Map<string, any>();
    const element = () => ({ children: [] as any[], textContent: "", hidden: false, disabled: false, value: 0, max: 0, append(...nodes: any[]) { this.children.push(...nodes); }, replaceChildren() { this.children = []; }, removeAttribute() {}, focus() {} });
    const browser = createContext({ location: { hash: "#token" }, document: { getElementById(id: string) { if (!elements.has(id)) elements.set(id, element()); return elements.get(id); }, createElement: element }, fetch: () => new Promise(() => {}), setInterval: () => 1 });
    new Script(html.match(/<script>([\s\S]*)<\/script>/)![1]).runInContext(browser);
    const view = { status: "安装完成", completed: true, partial: true, canRetry: true, steps: [{ id: "chatgpt", label: "ChatGPT", status: "failed", detail: "尚未关联", error: "HTTP 400 CDP 超时" }, { id: "doubao", label: "豆包", status: "done", detail: "已关联" }] };
    browser.show(view);
    assert.equal(elements.get("result").textContent, "安装完成，部分关联未完成");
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
    await saveJson(file, { aid: newAgentAid("workbuddy") }); assert.match((await readJson<any>(file)).aid, /^wb\d{5}/);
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
    const state = await new AutomaticSetup(api, f.context, f.log, ui, async id => ["chatgpt", "doubao"].includes(id) ? "ChatGPT.exe" : undefined).run();
    ui.finish("http://127.0.0.1:26107/abweb/", !state.completed);
  };
  try {
    ui.allowRetry(configure);
    const url = new URL(await ui.start(configure)), headers = { "x-installer-token": url.hash.slice(1), "content-type": "application/json" };
    let state: any;
    const poll = async (condition: (value: any) => boolean) => {
      for (let i = 0; i < 100; i++) {
        state = await (await fetch(new URL("/state", url), { headers })).json();
        if (state.question) await fetch(new URL("/answer", url), { method: "POST", headers, body: JSON.stringify({ id: state.question.id, value: "owner.agentid.cn" }) });
        if (condition(state)) return;
        await pause(20);
      }
      assert.fail("向导未在期限内返回预期状态：" + JSON.stringify(state));
    };
    await poll(s => s.completed && !s.running);
    assert.equal(state.error, undefined); assert.equal(state.partial, true); assert.equal(state.canRetry, true);
    assert.match(state.status, /关联失败 1 个/);
    const failed = state.steps.find((s: SetupStep) => s.id === "chatgpt");
    for (const detail of ["CDP", "9230", "HTTP 400", "fetch failed"]) assert.ok(failed.error.includes(detail), detail);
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
    if (args[0] === "create" && args[1].startsWith("qw")) api.failure = "owner";
    return original(args);
  };
  try {
    await assert.rejects(new AutomaticSetup(api, f.context, f.log, f.ui, async id => ["workbuddy", "qwenwork"].includes(id) ? "客户端.exe" : undefined).run(), /Owner 声明已改变/);
    assert.equal(api.created.some(args => args[1].startsWith("wb")), false);
  } finally { await f.close(); }
});
