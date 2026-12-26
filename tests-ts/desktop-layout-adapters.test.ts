import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { QwenworkPlugin } from "../src-ts/plugins/qwenwork";
import type { QwenClient } from "../src-ts/plugins/qwenwork/cdp-client";
import type { DesktopLayoutResolution } from "../src-ts/desktop-layouts/service";
import type { LayoutDiagnostic, LayoutIdentity, LayoutProfile, LayoutProbe } from "../src-ts/desktop-layouts/profile";
import { qwenRunningVersion } from "../src-ts/plugins/qwenwork/cdp-client";
import { WorkbuddyCdpClient } from "../src-ts/plugins/workbuddy/cdp-client";
import { WorkbuddyPlugin } from "../src-ts/plugins/workbuddy";
import { ChatgptPlugin } from "../src-ts/plugins/chatgpt";
import { DoubaoPlugin } from "../src-ts/plugins/doubao";
import { DshCdpClient } from "../src-ts/plugins/dsh/cdp-client";
import { builtinLayoutCandidates } from "../src-ts/desktop-layouts/builtin";

test("桌面内置候选失败不冒充已知版本回归，新版兼容成功产生诊断", async () => {
  for (const [pluginId, create] of [["chatgpt", () => new ChatgptPlugin()], ["doubao", () => new DoubaoPlugin()], ["dsh", () => new DshCdpClient()]] as const) {
    for (const compatible of [false, true]) {
      const adapter = create() as any, identity = { pluginId, desktopVersion: "9.0.0", platform: "win32" as const, channel: "stable", language: "zh-CN" };
      const reports: LayoutDiagnostic[] = [];
      const layouts = { resolve: async () => ({ status: "synced", candidates: builtinLayoutCandidates(identity), newVersion: compatible, latestVerifiedVersion: "8.0.0" }), report: async (value: LayoutDiagnostic) => { reports.push(value); } };
      const client = { desktopIdentity: async () => identity, probeLayout: async () => ({ ok: compatible }), setLayoutProfile() {} };
      if (pluginId === "dsh") { adapter.setDesktopLayouts(layouts); adapter.desktopIdentity = client.desktopIdentity; adapter.probeLayout = client.probeLayout; }
      else { adapter.client = client; adapter.layouts = layouts; }
      if (compatible) await adapter.prepareLayout("chat");
      else await assert.rejects(adapter.prepareLayout("chat"));
      assert.equal(reports.at(-1)?.kind, compatible ? "compatible-new-version" : "version-unknown", pluginId);
    }
  }
});

test("千问运行版本保留页面安装目录的完整构建号，并拒绝与 UA 不符的版本", () => {
  assert.equal(qwenRunningVersion("Windows NT QwenWorkCN/2.1.0", "file:///C:/Programs/QwenWorkCN/2.1.0-26111801/resources/app.asar/index.html"), "2.1.0-26111801");
  assert.equal(qwenRunningVersion("QwenWorkCN/2.0.2-26111211", "file:///index.html"), "2.0.2-26111211");
  assert.equal(qwenRunningVersion("QwenWorkCN/2.1.0", "https://app.example/index.html"), "2.1.0");
  assert.equal(qwenRunningVersion("Chrome/140", "file:///index.html"), undefined);
  assert.throws(() => qwenRunningVersion("QwenWorkCN/2.0.2", "file:///C:/QwenWorkCN/2.1.0-26111801/resources/app.asar/index.html"), /版本不一致/);
  assert.throws(() => qwenRunningVersion("QwenWorkCN/2.1.0-26111802", "file:///C:/QwenWorkCN/2.1.0-26111801/resources/app.asar/index.html"), /版本不一致/);
});

test("WorkBuddy 动态布局保持原生会话校验，歧义、草稿或身份不符时只读拒绝", async () => {
  const candidate: LayoutProfile = { ...profile, identity: { ...identity, pluginId: "workbuddy", desktopVersion: "5.11.3" }, controls: {
    input: { attributes: { "data-slate-editor": "true", contenteditable: "true" } }, send: { tag: "button", attributes: { "aria-label": "发送" } },
  } };
  for (const issue of ["ok", "draft", "ambiguous", "identity"] as const) {
    const client = new WorkbuddyCdpClient() as any, expressions: string[] = [];
    client.connected = () => true;
    client.historyAvailability = async () => ({ conversationId: "task-1", waiting: false, draft: issue === "draft", generating: false });
    client.evaluate = async (expression: string) => {
      expressions.push(expression);
      return expression.includes("const matches") ? { matches: issue === "ambiguous" ? 2 : 1, visible: true, blocked: false } : issue !== "identity";
    };
    assert.equal((await client.probeLayout(candidate, "chat")).ok, issue === "ok");
    assert.ok(expressions.every(value => !/\.click\(|dispatchEvent|Input\.insertText/.test(value)));
    if (issue !== "draft") assert.ok(expressions.some(value => value.includes("viewConversationId")));
    assert.throws(() => client.setLayoutProfile(profile), /其他插件/);
  }
});

test("WorkBuddy 布局拒绝保留候选探测原因和控件证据，且不发送正文", async () => {
  const identity: LayoutIdentity = { pluginId: "workbuddy", desktopVersion: "5.13.2", platform: "win32", channel: "stable", language: "zh-CN" };
  const candidate = builtinLayoutCandidates(identity)[0];
  const warnings: Array<{ message: string; fields: unknown }> = [];
  const controls = { input: { matches: 1, visible: true, blocked: false }, send: { matches: 0, visible: false, blocked: false } };
  let sends = 0;
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => {}, close() {}, connected: () => true,
    direct: async () => { sends++; return "不应发送"; },
    desktopIdentity: async () => identity,
    probeLayout: async () => ({ ok: false, reason: "WorkBuddy 控件缺失、不可见、歧义或输入被禁用", controls }),
  } });
  await plugin.activate({ config: { transport: "cdp", dailyPoints: false }, logger: { info() {}, error() {}, warn(message, fields) { warnings.push({ message, fields }); } }, desktopLayouts: {
    resolve: async () => ({ status: "cached", candidates: [{ ...candidate, sha256: "a".repeat(64), source: "local" }, { ...candidate, sha256: "b".repeat(64), source: "builtin" }] }),
    report: async () => {},
  } });
  try {
    await assert.rejects(plugin.handle({ task: "不应写入诊断的私有正文" }), /控件缺失、不可见、歧义或输入被禁用/);
    assert.deepEqual(warnings.at(-1), { message: "WorkBuddy 布局只读检查失败", fields: {
      identity, operation: "chat", resolutionStatus: "cached", resolutionError: undefined,
      probes: ["a", "b"].map((hash, index) => ({ sha256: hash.repeat(64), source: index ? "builtin" : "local", reason: "WorkBuddy 控件缺失、不可见、歧义或输入被禁用", controls })),
    } });
    assert.equal(JSON.stringify(warnings).includes("私有正文"), false);
    assert.equal(sends, 0);
  } finally { await plugin.deactivate("reload"); }
});

test("WorkBuddy 只读布局检查分别指出草稿、生成、待确认及会话不符", async () => {
  const { profile } = builtinLayoutCandidates({ pluginId: "workbuddy", desktopVersion: "5.13.2", platform: "win32", channel: "stable", language: "zh-CN" })[0];
  for (const [state, expected] of [[{ draft: true }, "草稿"], [{ generating: true }, "正在生成"], [{ waiting: true }, "待确认"], [{}, "输入组件与当前原生会话不一致"]] as const) {
    const client = new WorkbuddyCdpClient() as any;
    client.connected = () => true;
    client.historyAvailability = async () => ({ waiting: false, ...state });
    client.evaluate = async (expression: string) => expression.includes("const matches") ? { matches: 1, visible: true, blocked: false } : false;
    const probe = await client.probeLayout(profile, "chat");
    assert.equal(probe.ok, false);
    assert.match(probe.reason, new RegExp(expected));
  }
});

const identity: LayoutIdentity = {
  pluginId: "qwenwork",
  desktopVersion: "2.1.0-26111801",
  platform: "win32",
  channel: "stable",
  language: "zh-CN",
};

const profile: LayoutProfile = {
  schema: "agent-bridge.desktop-layout.v1",
  publisher_aid: "lihui7.agentid.cn",
  identity,
  revision: 1,
  min_plugin_version: "1.0.0",
  controls: {
    input: { attributes: { "data-testid": "dynamic-qwen-editor", contenteditable: "true" } },
    send: { tag: "button", attributes: { "data-testid": "dynamic-qwen-send" } },
    stop: { tag: "button", attributes: { "aria-label": "停止生成" } },
    message: { attributes: { "data-part-type": "text" } },
    composer: { attributes: { "data-slot": "composer", "data-appearance": "hero" } },
  },
};

test("千问 CDP 布局 probe 只读取 profile 控件，不执行页面动作", async () => {
  const client = new (await import("../src-ts/plugins/qwenwork/cdp-client")).QwenCdpClient() as any;
  const expressions: string[] = [];
  client.connected = () => true;
  client.readTaskStateFor = async (expression: string) => { expressions.push(expression); return { editor: 1, input: "", generating: false, messages: 0 }; };
  client.evaluate = async (expression: string) => {
    expressions.push(expression);
    if (expression.includes("const registry")) return { editor: 1 };
    return { matches: 1, visible: true, blocked: false };
  };
  const result = await client.probeLayout(profile, "chat");
  assert.equal(result.ok, true);
  assert.equal(result.controls.input.matches, 1);
  assert.match(expressions[0], /dynamic-qwen-editor/);
  assert.ok(expressions.some(expression => expression.includes("dynamic-qwen-editor")));
  assert.ok(expressions.some(expression => expression.includes("dynamic-qwen-send")));
  assert.ok(expressions.every(expression => !/\.click\(|dispatchEvent|Input\.insertText/.test(expression)));
});

test("千问候选 probe 拒绝缺少发送描述、草稿、控件歧义和原生身份不符", async () => {
  const { QwenCdpClient } = await import("../src-ts/plugins/qwenwork/cdp-client");
  for (const problem of ["missing-send", "draft", "ambiguous", "native-mismatch"] as const) {
    const client = new QwenCdpClient() as any;
    client.connected = () => true;
    const editor = { innerText: problem === "draft" ? "用户草稿" : "", getClientRects: () => [1], closest: () => null,
      __reactFiberTest: { memoizedProps: { chatId: "chat-1", subChatId: "sub-1" }, return: null } };
    const button = { getClientRects: () => [1], closest: () => null };
    const context = { location: { href: "file:///index.html" }, globalThis: {}, getComputedStyle: () => ({ visibility: "visible" }),
      document: { querySelector: () => null, querySelectorAll: (selector: string) => selector.includes("dynamic-qwen-editor") ? problem === "ambiguous" ? [editor, editor] : [editor]
        : selector.includes("dynamic-qwen-send") ? [button] : [] } };
    client.evaluate = async (expression: string) => runInNewContext(expression, context);
    client.queryHistory = async () => ({ id: "chat-1", subChats: [{ id: "sub-1", chatId: problem === "native-mismatch" ? "other-chat" : "chat-1" }] });
    const candidate = structuredClone(profile);
    if (problem === "missing-send") delete candidate.controls.send;
    const result = await client.probeLayout(candidate, "chat");
    assert.equal(result.ok, false, problem);
    assert.match(result.reason, /缺少必要控件|草稿|不唯一|原生任务或子会话关联不符/);
    assert.equal(editor.innerText, problem === "draft" ? "用户草稿" : "");
  }
});

test("千问空白输入导致发送按钮禁用时可只读探测，提交仍由本地代码复查", async () => {
  const { QwenCdpClient } = await import("../src-ts/plugins/qwenwork/cdp-client");
  const client = new QwenCdpClient() as any;
  client.connected = () => true;
  client.readTaskStateFor = async () => ({ editor: 1, input: "", generating: false, messages: 0 });
  client.evaluate = async (expression: string) => ({ matches: expression.includes("停止生成") || expression.includes("data-part-type") || expression.includes("data-appearance") ? 0 : 1,
    visible: true, blocked: expression.includes("dynamic-qwen-send") });
  assert.equal((await client.probeLayout(profile, "chat")).ok, true);
  client.readTaskStateFor = async () => ({ editor: 1, input: "", generating: true, messages: 0 });
  assert.equal((await client.probeLayout(profile, "chat")).ok, false);
});

test("千问插件在提交前解析并绑定当前版本的布局快照", async () => {
  const selected: Array<LayoutProfile | undefined> = [];
  const probed: string[] = [];
  const client: QwenClient = {
    connect: async () => undefined,
    close: () => undefined,
    connected: () => true,
    send: async () => undefined,
    direct: async () => "回复",
    desktopIdentity: async () => identity,
    probeLayout: async (candidate, operation) => {
      probed.push(operation);
      return { ok: true, reason: "通过", controls: { input: { matches: 1, visible: true, blocked: false } } } satisfies LayoutProbe;
    },
    setLayoutProfile: candidate => selected.push(candidate),
    complete: async task => ({ text: `收到：${task}`, sessionId: "chat-1" }),
  };
  const resolution: DesktopLayoutResolution = { status: "synced", candidates: [{ entry: {
    identity, path: "/qwenwork/2.1.0-26111801/r1/layout.json", revision: 1, sha256: "a".repeat(64), size_bytes: 10,
    min_plugin_version: "1.0.0", status: "published", compatible_versions: [],
  }, profile, sha256: "a".repeat(64), source: "network" }] };
  const reports: unknown[] = [];
  const plugin = new QwenworkPlugin({ client, healthIntervalMs: 60_000 });
  await plugin.activate({
    dataDir: ".", config: {}, logger: { info() {}, error() {} },
    desktopLayouts: { resolve: async () => resolution, report: async (diagnostic: LayoutDiagnostic) => { reports.push(diagnostic); } },
  } as any);
  try {
    const response = await plugin.handle({ task: "动态布局任务" });
    assert.equal(response.text, "收到：动态布局任务");
    assert.deepEqual(probed, ["chat"]);
    assert.equal(selected.at(-1), profile);
    assert.equal(reports.length, 0);
  } finally {
    await plugin.deactivate("stop");
  }
});

test("布局来源未启用时千问保持原路径，不读取运行版本或远端布局", async () => {
  let completed = false;
  const client: QwenClient = {
    connect: async () => undefined, close() {}, connected: () => true, send: async () => undefined, direct: async () => "回复",
    desktopIdentity: async () => { throw new Error("不应读取版本"); },
    complete: async () => { completed = true; return { text: "原路径回复" }; },
  };
  const plugin = new QwenworkPlugin({ client, healthIntervalMs: 60_000 });
  await plugin.activate({ config: {}, logger: { info() {}, error() {} }, desktopLayouts: {
    enabled: async () => false, resolve: async () => { throw new Error("不应同步"); }, report: async () => undefined,
  } } as any);
  try { assert.equal((await plugin.handle({ task: "继续原路径" })).text, "原路径回复"); assert.equal(completed, true); }
  finally { await plugin.deactivate("stop"); }
});

test("千问新建后重新检查同一布局，页面身份变化时不提交任务", async () => {
  let probes = 0, sends = 0, creates = 0;
  const client: QwenClient = {
    connect: async () => {}, close() {}, connected: () => true, send: async () => {}, direct: async () => "回复",
    desktopIdentity: async () => identity, setLayoutProfile() {},
    createSession: async () => { creates++; return undefined; },
    probeLayout: async () => ({ ok: ++probes === 1, reason: "新页面原生身份不符", controls: {} }),
    complete: async () => { sends++; return { text: "不应提交" }; },
  };
  const plugin = new QwenworkPlugin({ client, healthIntervalMs: 60_000 });
  await plugin.activate({ config: {}, logger: { info() {}, error() {} }, desktopLayouts: { resolve: async () => ({ status: "cached", candidates: [{ profile, sha256: "a".repeat(64), source: "cache", entry: { identity } }] }), report: async () => {} } } as any);
  try {
    await assert.rejects(plugin.handle({ task: "新建任务", newSession: true }), /新页面原生身份不符/);
    assert.equal(creates, 1); assert.equal(probes, 2); assert.equal(sends, 0);
  } finally { await plugin.deactivate("stop"); }
});
test("宿主空闲 probe 与千问业务请求共用同一队列锁", async () => {
  let releaseProbe!: () => void;
  let markProbeStarted!: () => void;
  const probeGate = new Promise<void>(resolve => { releaseProbe = resolve; });
  const probeStarted = new Promise<void>(resolve => { markProbeStarted = resolve; });
  let active = 0;
  let maximumActive = 0;
  let completeCalls = 0;
  const enter = () => { active += 1; maximumActive = Math.max(maximumActive, active); };
  const leave = () => { active -= 1; };
  const client: QwenClient = {
    connect: async () => undefined,
    close: () => undefined,
    connected: () => true,
    send: async () => undefined,
    direct: async () => "回复",
    probeLayout: async () => {
      enter();
      markProbeStarted();
      await probeGate;
      leave();
      return { ok: true, reason: "通过", controls: {} };
    },
    complete: async task => {
      enter();
      completeCalls += 1;
      leave();
      return { text: `收到：${task}` };
    },
  };
  const plugin = new QwenworkPlugin({ client, healthIntervalMs: 60_000 });
  await plugin.activate({ dataDir: ".", config: {}, logger: { info() {}, error() {} } } as any);
  try {
    const probe = plugin.desktopLayoutAdapter.probe(profile, "chat");
    await probeStarted;
    const request = plugin.handle({ task: "排队消息" });
    assert.equal(completeCalls, 0);
    releaseProbe();
    assert.equal((await probe).ok, true);
    assert.equal((await request).text, "收到：排队消息");
    assert.equal(maximumActive, 1);
  } finally {
    releaseProbe();
    await plugin.deactivate("stop");
  }
});


test("全部窗口适配器由后台统一识别，命令行和进程通道不进入布局身份", async () => {
  const { LAYOUT_PLUGIN_IDS } = await import("../src-ts/desktop-layouts/profile");
  const { WorkbuddyPlugin } = await import("../src-ts/plugins/workbuddy");
  const { DshPlugin } = await import("../src-ts/plugins/dsh");
  const { DshChromePlugin } = await import("../src-ts/plugins/dsh-chrome");
  const { ZcodePlugin } = await import("../src-ts/plugins/zcode");
  const { FeishuDesktopPlugin } = await import("../src-ts/plugins/feishu-desktop");
  const plugins = [new QwenworkPlugin(), new WorkbuddyPlugin(), new DoubaoPlugin(), new ChatgptPlugin(), new DshPlugin(), new DshChromePlugin(), new ZcodePlugin(), new FeishuDesktopPlugin()];
  assert.deepEqual(plugins.map(plugin => plugin.manifest.id).sort(), [...LAYOUT_PLUGIN_IDS].sort());
  for (const plugin of plugins) assert.ok(plugin.desktopLayoutAdapter.operations.length, plugin.manifest.id);
  for (const id of ["codex-cli", "claude-cli", "cc-tunnel", "codex-tunnel"]) assert.ok(!(LAYOUT_PLUGIN_IDS as readonly string[]).includes(id));
});

for (const pluginId of ["workbuddy", "qwenwork"] as const) test(`${pluginId} 冷启动先连接，再按候选布局等待挂载且探测保持只读`, async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const original = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  globalThis.WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    onopen?: () => void;
    constructor() { queueMicrotask(() => this.onopen?.()); }
    close() { this.readyState = 3; }
  } as unknown as typeof WebSocket;
  const { QwenCdpClient } = await import("../src-ts/plugins/qwenwork/cdp-client");
  const Client = pluginId === "workbuddy" ? WorkbuddyCdpClient : QwenCdpClient;
  const client = new Client({ timeoutMs: 5000, fetchImpl: async () => new Response(JSON.stringify([{ type: "page", title: "WorkBuddy", url: "file:///index.html#windowId=main", webSocketDebuggerUrl: "ws://localhost/page" }])) }) as any;
  let mounted = false, synchronized = false, probing = false, finished = false;
  const candidate = { ...profile, identity: { ...identity, pluginId } };
  client.historyAvailability = async () => ({ conversationId: "original", waiting: false });
  client.readTaskStateFor = async (expression: string) => { assert.match(expression, /dynamic-qwen-editor/); return { editor: 1, input: "", generating: false, messages: 0 }; };
  client.evaluate = async (expression: string) => {
    assert.ok(!/\.click\(|dispatchEvent|Input\.insertText/.test(expression));
    if (!probing) return true;
    if (expression.includes("const matches")) return { matches: mounted ? 1 : 0, visible: mounted, blocked: false };
    return synchronized;
  };
  try {
    await client.connect();
    probing = true;
    const result = client.probeLayout(candidate, "chat").then((value: LayoutProbe) => { finished = true; return value; });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(finished, false, "页面未挂载时不能提前报告布局失败");
    mounted = true;
    t.mock.timers.tick(200);
    await new Promise<void>(resolve => setImmediate(resolve));
    if (pluginId === "workbuddy") assert.equal(finished, false, "输入组件尚未同步时不能使用旧会话");
    synchronized = true;
    t.mock.timers.tick(200);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal((await result).ok, true);
  } finally { client.close(); }
});
