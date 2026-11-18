import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createServer } from "node:http";
import { Script } from "node:vm";
import test from "node:test";
import { AutomaticSetup, newAgentAid, Wizard } from "../installer/node/automatic";
import { Api, BridgeApi, Journal, paths, pause, readJson, saveJson } from "../installer/node/common";
import { InstallerUi } from "../installer/node/ui";

async function fixture() {
  assert.ok(process.env.TMPDIR, "测试必须使用会话 TMPDIR");
  const root = await mkdtemp(join(process.env.TMPDIR, "node-installer-"));
  const context = paths(join(root, "安装目录"), { USERPROFILE: root, LOCALAPPDATA: join(root, "Local"), APPDATA: join(root, "Roaming"), TMPDIR: root });
  const log = new Journal(context), controller = new AbortController();
  const questions: string[] = [], messages: string[] = [];
  const ui: Wizard = { signal: controller.signal, status: message => messages.push(message), async ask(message) { questions.push(message); return message.includes("WorkBuddy") ? "yes" : "owner.agentid.cn"; } };
  return { root, context, log, controller, ui, questions, messages, close: () => rm(root, { recursive: true, force: true }) };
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

test("Node 安装器先批准 Bridge，办公 AID 使用 Bridge 为 Owner，重复执行不新增身份", async () => {
  const f = await fixture(), api = new FakeApi();
  try {
    const setup = new AutomaticSetup(api, f.context, f.log, f.ui, async () => "客户端.exe");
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

test("Node 安装器保留用户已有关联，并且中断重试复用原计划 AID", async () => {
  const f = await fixture(), api = new FakeApi(); api.bindings["existing.agentid.cn"] = "workbuddy"; api.failure = "create";
  try {
    const setup = new AutomaticSetup(api, f.context, f.log, f.ui, async () => "客户端.exe");
    await assert.rejects(setup.run(), /部分办公 AI 尚未完成/);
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
    await assert.rejects(new AutomaticSetup(api, f.context, f.log, f.ui, async () => "客户端.exe").run(), /Owner 声明已改变/);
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

test("Node WorkBuddy 需要切换时保留确认，并且重启后不重复启动", async () => {
  const f = await fixture(), api = new FakeApi(); api.workbuddyTransport = "cli";
  try {
    await new AutomaticSetup(api, f.context, f.log, f.ui, async () => "客户端.exe").initialize("workbuddy");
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
