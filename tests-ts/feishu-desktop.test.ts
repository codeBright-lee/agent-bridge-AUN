import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import type { AgentRequest, AgentResponse } from "../src-ts/agent";
import type { PluginContext } from "../src-ts/plugin";
import { isDesktopAgent } from "../src-ts/desktop-agents";
import { FeishuDesktopClient, FeishuDesktopError, freshFeishuProgress, freshFeishuReply, validateFeishuSnapshot, type FeishuDriverResult } from "../src-ts/plugins/feishu-desktop/client";
import { FeishuDesktopPlugin, feishuDesktopManifest } from "../src-ts/plugins/feishu-desktop";

const sessionId = "38455902254743554";
const snapshot = (overrides: Partial<FeishuDriverResult> = {}): FeishuDriverResult => ({
  key: "window-1", sessionId, editorText: "", busy: false, nodes: [], ...overrides,
});

test("飞书辅助功能驱动识别实际首页、查询参数及数字任务地址", async () => {
  const driver = await readFile("src-ts/plugins/feishu-desktop/ui-driver.ps1", "utf8");
  const pattern = driver.match(/Current\.Value -match '([^']+)'/);
  assert.ok(pattern, "必须从实际驱动读取页面匹配规则");
  assert.match(driver, /Current\.Name -eq '飞书'/, "必须排除飞书进程创建的无标题辅助窗口");
  const submitStart = driver.indexOf("if ($request.operation -ne 'submit')");
  const focusCall = driver.indexOf("[MabFeishuNative]::RequireForeground", submitStart);
  const setFocus = driver.indexOf("$editor.SetFocus()", submitStart);
  assert.ok(submitStart >= 0 && focusCall > submitStart && setFocus > focusCall, "确认主窗口在前台后才能聚焦输入框");
  const match = new RegExp(pattern[1]);
  for (const suffix of ["", "/", "?open_in=tab&from=main_chat_qa&click_type=navigation", "#home", `/${sessionId}?open_in=tab`]) {
    assert.equal(match.test(`ahalet://doubao-chat/feishu-main${suffix}`), true, suffix);
  }
  for (const url of ["ahalet://doubao-chat/other", "https://www.feishu.cn/"]) assert.equal(match.test(url), false, url);
  assert.match(driver, /子 Text 控件/);
  assert.match(driver, /Children \$editor/);
  assert.match(driver, /ControlType\]::ListItem/);
  assert.match(driver, /UIA 树在 Unicode 输入后可能延迟/);
  assert.match(driver, /for \(\$i = 0; \$i -lt 20; \$i\+\+\)/);
});

test("飞书桌面快照拒绝畸形会话和控件数据", () => {
  assert.equal(validateFeishuSnapshot(snapshot()).sessionId, sessionId);
  assert.throws(() => validateFeishuSnapshot(snapshot({ sessionId: "not-a-native-id" })), /快照无效/);
  assert.throws(() => validateFeishuSnapshot(snapshot({ nodes: [{ key: "1", kind: "image" as "text", text: "坏数据" }] })), /快照无效/);
});

test("飞书驱动保留编号列表正文", { skip: process.platform !== "win32" }, async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const driver = await readFile("src-ts/plugins/feishu-desktop/ui-driver.ps1", "utf8");
  const definitions = driver.slice(0, driver.lastIndexOf("\ntry {"));
  const script = definitions + `
function Children($root) {
  if ($root -eq 'document') { return @([pscustomobject]@{Current=@{ControlType=[System.Windows.Automation.ControlType]::Group;Name='doc_editor';AutomationId='messages'}}) }
  return @([pscustomobject]@{Current=@{ControlType=[System.Windows.Automation.ControlType]::ListItem;Name='列表中的正文';AutomationId=''}})
}
function Get-Document($window) { return 'document' }
function Get-Editor($doc) { return 'editor' }
function Editor-Text($editor) { return '' }
function Get-Process { throw '测试中不读取进程信息' }
Update-TypeData -TypeName System.String -MemberType ScriptMethod -MemberName GetCurrentPattern -Value { return @{Current=@{Value='ahalet://doubao-chat/feishu-main/123'}} } -Force
Update-TypeData -TypeName System.String -MemberType ScriptMethod -MemberName GetRuntimeId -Value { return @(42,0) } -Force
Update-TypeData -TypeName System.Management.Automation.PSCustomObject -MemberType ScriptMethod -MemberName GetRuntimeId -Value { return @(42,1) } -Force
[Console]::Out.WriteLine((Snapshot ([pscustomobject]@{Current=@{ProcessId=0}})|ConvertTo-Json -Depth 6 -Compress))
`;
  const result = await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")]);
  const state = validateFeishuSnapshot(JSON.parse(result.stdout.trim().replace(/^\uFEFF/, "")));
  assert.deepEqual(state.nodes.map(node => ({ kind: node.kind, text: node.text })), [{ kind: "text", text: "列表中的正文" }]);
});

test("飞书桌面只接受本轮新消息后的稳定完整回复", () => {
  const before = snapshot({ nodes: [
    { key: "old-question", kind: "text", text: "旧问题" },
    { key: "old-answer", kind: "text", text: "旧回答" },
    { key: "old-read", kind: "button", text: "朗读" },
  ] });
  const after = snapshot({ nodes: [
    ...before.nodes,
    { key: "new-question", kind: "text", text: "请答复新的任务" },
    { key: "new-answer-a", kind: "text", text: "新的" },
    { key: "new-answer-b", kind: "text", text: "答复" },
    { key: "new-read", kind: "button", text: "朗读" },
  ] });
  assert.equal(freshFeishuReply(before, after, "请答复新的任务"), "新的\n答复");
  assert.equal(freshFeishuReply(before, snapshot({ busy: true, nodes: after.nodes }), "请答复新的任务"), undefined);
  assert.equal(freshFeishuReply(before, snapshot({ nodes: [...after.nodes, { key: "dup-question", kind: "text", text: "请答复新的任务" }] }), "请答复新的任务"), undefined);
});

test("飞书桌面没有本轮完成控件时只回传正文增量，不提前确认完成", () => {
  const before = snapshot({ nodes: [{ key: "old", kind: "text", text: "旧消息" }] });
  const after = snapshot({ nodes: [
    ...before.nodes,
    { key: "prompt", kind: "text", text: "没有标记" },
    { key: "answer", kind: "text", text: "正文" },
    { key: "time", kind: "text", text: "今天 17:44" },
  ] });
  assert.equal(freshFeishuProgress(before, snapshot({ busy: true, nodes: after.nodes }), "没有标记"), "正文");
  assert.equal(freshFeishuReply(before, after, "没有标记"), undefined);
  assert.equal(freshFeishuReply(before, snapshot({ nodes: [...after.nodes, { key: "read", kind: "button", text: "朗读" }] }), "没有标记"), "正文");
});

test("飞书桌面思考占位文字不作为正文增量或最终回复", () => {
  const before = snapshot();
  const thinking = snapshot({ nodes: [
    { key: "prompt", kind: "text", text: "等待长回复" },
    { key: "status", kind: "text", text: "正在思考" },
  ] });
  assert.equal(freshFeishuProgress(before, thinking, "等待长回复"), undefined);
  assert.equal(freshFeishuReply(before, thinking, "等待长回复"), undefined);
  // 有完成控件时，相同文字也可以是用户请求的真实答复。
  const finished = snapshot({ nodes: [...thinking.nodes, { key: "read", kind: "button", text: "朗读" }] });
  assert.equal(freshFeishuProgress(before, finished, "等待长回复"), "正在思考");
  assert.equal(freshFeishuReply(before, finished, "等待长回复"), "正在思考");
});

test("飞书桌面在生成中回传正文增量，完成后仍返回完整正文", async () => {
  const before = snapshot({ nodes: [{ key: "old", kind: "text", text: "旧消息" }] });
  const partial = snapshot({ busy: true, nodes: [
    ...before.nodes,
    { key: "prompt", kind: "text", text: "流式任务" },
    { key: "answer-a", kind: "text", text: "第一段" },
    { key: "stop", kind: "button", text: "停止生成" },
  ] });
  const complete = snapshot({ nodes: [
    ...before.nodes,
    { key: "prompt", kind: "text", text: "流式任务" },
    { key: "answer-a", kind: "text", text: "第一段" },
    { key: "answer-b", kind: "text", text: "第二段" },
    { key: "read", kind: "button", text: "朗读" },
  ] });
  assert.equal(freshFeishuProgress(before, partial, "流式任务"), "第一段");
  const messages: Array<{ text: string; delta?: boolean }> = [];
  let reads = 0;
  const client = new FeishuDesktopClient(async operation => {
    if (operation === "new") return before;
    if (operation === "submit") return partial;
    return ++reads === 1 ? partial : complete;
  });
  const result = await client.complete("流式任务", undefined, 5000, undefined, undefined, async (text, options) => { messages.push({ text, ...options }); });
  assert.deepEqual(result, { text: "第一段\n第二段", sessionId });
  assert.deepEqual(messages, [{ text: "第一段", delta: true }, { text: "\n第二段", delta: true }]);
});

test("飞书桌面新建并轮询到真实回复，返回原生会话 ID", async () => {
  const calls: string[] = [];
  const before = snapshot({ sessionId: "", nodes: [{ key: "old", kind: "text", text: "已有记录" }] });
  const after = snapshot({ nodes: [
    ...before.nodes,
    { key: "prompt", kind: "text", text: "只回复固定文本" },
    { key: "answer", kind: "text", text: "DESKTOP_REPLY_OK" },
    { key: "read", kind: "button", text: "朗读" },
  ] });
  let reads = 0;
  const client = new FeishuDesktopClient(async (operation, _params) => {
    calls.push(operation);
    if (operation === "new") return before;
    if (operation === "submit") return after;
    reads++;
    return after;
  });
  assert.deepEqual(await client.complete("只回复固定文本", undefined, 5000), { text: "DESKTOP_REPLY_OK", sessionId });
  assert.deepEqual(calls, ["new", "submit", "snapshot", "snapshot"]);
  assert.equal(reads, 2);
});

test("飞书桌面会话不匹配或结果超时后不会重复提交", async () => {
  const calls: string[] = [];
  const mismatch = new FeishuDesktopClient(async (operation, params) => {
    calls.push(operation);
    if (operation === "switch") return snapshot({ sessionId: "999999" });
    return snapshot({ submitted: true });
  });
  await assert.rejects(mismatch.complete("任务", sessionId, 1000), /与请求不一致/);
  assert.deepEqual(calls, ["switch"]);

  const after = snapshot({ nodes: [{ key: "old", kind: "text", text: "旧消息" }] });
  calls.length = 0;
  const timeout = new FeishuDesktopClient(async operation => {
    calls.push(operation);
    if (operation === "new") return snapshot({ nodes: [{ key: "old", kind: "text", text: "旧消息" }] });
    return after;
  });
  await assert.rejects(timeout.complete("任务", undefined, 1000), (error: unknown) => error instanceof FeishuDesktopError && error.submitted && /超时/.test(error.message));
  assert.equal(calls.filter(call => call === "submit").length, 1);
});

test("飞书空白任务等待提交后的原生 ID，切换会话时不返回其他结果", async () => {
  const before = snapshot({ sessionId: "" });
  const after = snapshot({ nodes: [
    { key: "prompt", kind: "text", text: "校验任务" },
    { key: "reply", kind: "text", text: "校验回复" },
    { key: "read", kind: "button", text: "朗读" },
  ] });
  let reads = 0;
  const client = new FeishuDesktopClient(async operation => {
    if (operation === "new" || operation === "submit") return before;
    return ++reads === 1 ? snapshot({ ...after, sessionId: "" }) : after;
  });
  assert.deepEqual(await client.complete("校验任务", undefined, 5000), { text: "校验回复", sessionId });
  reads = 0;
  const switched = new FeishuDesktopClient(async operation => {
    if (operation === "switch" || operation === "submit") return snapshot();
    return ++reads === 1 ? after : snapshot({ ...after, sessionId: "888888" });
  });
  await assert.rejects(switched.complete("校验任务", sessionId, 5000), (error: unknown) => error instanceof FeishuDesktopError && error.submitted && /切换会话/.test(error.message));
});

test("飞书空白任务绑定失效时不输入、不提交", async () => {
  for (const changed of [snapshot({ key: "other-window", sessionId: "" }), snapshot(), snapshot({ sessionId: "", nodes: [{ key: "q", kind: "text", text: "另一条任务" }] })]) {
    const calls: string[] = [];
    const client = new FeishuDesktopClient(async operation => { calls.push(operation); return changed; });
    await assert.rejects(client.complete("任务", undefined, 1000, undefined, "window-1"), /空白任务已变化/);
    assert.deepEqual(calls, ["snapshot"]);
  }
});

function pluginContext(dataDir: string, routes: Map<string, (request: any, response: any) => Promise<void>>): PluginContext {
  return {
    dataDir, config: { timeoutMs: 2000 }, logger: { info() {}, warn() {}, error() {} },
    http: { register(route: any) { routes.set(`${route.method} ${route.path}`, route.handler); return () => routes.delete(`${route.method} ${route.path}`); }, unregister() {} },
    callPlugin: async (): Promise<AgentResponse> => ({ text: "" }), pluginStatus: () => "ready", managementActor: () => "local",
  } as unknown as PluginContext;
}

test("飞书新建命令返回临时标识，首轮更新原生 ID，重载后拒绝旧空白绑定", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "mab-feishu-blank-"));
  const calls: string[] = [];
  let submitted = false;
  const client = new FeishuDesktopClient(async (operation, params) => {
    calls.push(operation);
    if (operation === "submit") { assert.equal(params.sessionId, ""); submitted = true; }
    return submitted ? snapshot({ nodes: [
      { key: "prompt", kind: "text", text: "首条任务" },
      { key: "reply", kind: "text", text: "任务完成" },
      { key: "read", kind: "button", text: "朗读" },
    ] }) : snapshot({ sessionId: "" });
  });
  const plugin = new FeishuDesktopPlugin(client);
  const context = pluginContext(dataDir, new Map());
  try {
    await plugin.activate(context);
    const blank = await plugin.controlSession({ operation: "new", sessionId: "logical-1" });
    assert.match(blank.sessionId!, /^feishu-pending:/);
    assert.deepEqual(await plugin.handle({ task: "首条任务", sessionId: blank.sessionId, newSession: true }), { text: "任务完成", sessionId });
    assert.deepEqual(calls, ["open", "new", "snapshot", "submit", "snapshot", "snapshot"]);
    submitted = false;
    const abandoned = await plugin.controlSession({ operation: "new", sessionId: "logical-2" });
    await plugin.deactivate();
    await plugin.activate(context);
    calls.length = 0;
    await assert.rejects(plugin.handle({ task: "不能复用", sessionId: abandoned.sessionId, newSession: true }), /空白任务绑定已失效/);
    assert.deepEqual(calls, []);
  } finally { await plugin.deactivate(); await rm(dataDir, { recursive: true, force: true }); }
});

test("飞书桌面提交状态跨重启保留，明确核对后才允许下一次任务", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "mab-feishu-desktop-"));
  const routes = new Map<string, (request: any, response: any) => Promise<void>>();
  let submits = 0;
  const fake = {
    setDesktopLayouts() {},
    async connect() { return snapshot(); },
    async snapshot() { return snapshot(); },
    async complete(): Promise<never> { submits++; throw new FeishuDesktopError("回复超时", true); },
  } as unknown as FeishuDesktopClient;
  try {
    const first = new FeishuDesktopPlugin(fake);
    await first.activate(pluginContext(dataDir, routes));
    await assert.rejects(first.handle({ task: "先发一次" } as AgentRequest), /回复超时/);
    assert.deepEqual(JSON.parse(await readFile(join(dataDir, "submission-state.json"), "utf8")), { unresolved: true });
    await first.deactivate();

    const second = new FeishuDesktopPlugin(fake);
    await second.activate(pluginContext(dataDir, routes));
    assert.equal((await second.health()).status, "degraded");
    await assert.rejects(second.handle({ task: "不能自动重发" } as AgentRequest), /不会重复提交/);
    assert.equal(submits, 1);

    const handler = routes.get("POST /api/plugins/feishu-desktop/acknowledge");
    assert.ok(handler);
    const request = new PassThrough();
    const output = { statusCode: 200, headers: {} as Record<string, string>, body: "", setHeader(name: string, value: string) { this.headers[name] = value; }, end(value: string) { this.body = value; } };
    const handled = handler(request, output);
    request.end('{"acknowledgeUnknown":true}');
    await handled;
    assert.equal(output.body, '{"ok":true}');
    assert.deepEqual(JSON.parse(await readFile(join(dataDir, "submission-state.json"), "utf8")), { unresolved: false });
    assert.equal((await second.health()).status, "ready");
    await second.deactivate();
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("飞书桌面健康状态暴露草稿存在性并阻止忙碌或草稿状态报 ready", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "mab-feishu-health-"));
  try {
    for (const state of [snapshot({ editorText: "用户草稿" }), snapshot({ busy: true })]) {
      const client = {
        setDesktopLayouts() {},
        async connect() { return state; },
        async snapshot() { return state; },
      } as unknown as FeishuDesktopClient;
      const plugin = new FeishuDesktopPlugin(client);
      await plugin.activate(pluginContext(dataDir, new Map()));
      const health = await plugin.health();
      assert.equal(health.status, "degraded");
      assert.equal(health.details?.draftPresent, Boolean(state.editorText));
      assert.equal(health.details?.busy, state.busy);
      assert.equal(health.details?.editorText, undefined);
      await plugin.deactivate();
    }
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("飞书桌面插件声明以实际应用会话为目标", () => {
  assert.equal(feishuDesktopManifest.id, "feishu-desktop");
  assert.equal(feishuDesktopManifest.displayName, "飞书桌面豆包工作");
  assert.equal(feishuDesktopManifest.type, "agent");
  assert.equal(isDesktopAgent("feishu-desktop"), true);
});


test("飞书桌面向后台提供只读布局采集，普通新建使用后台选中的 UIA 映射", async () => {
  const controls = { input: { attributes: { "uia-class-name": "ProseMirror", "uia-control-type": "Edit" } }, "new-session": { attributes: { "uia-automation-id": "new-work", "uia-control-type": "Button" } } };
  const profile = { schema: "agent-bridge.desktop-layout.v1", publisher_aid: "local.agentid.cn", identity: { pluginId: "feishu-desktop", desktopVersion: "8.6.0", platform: "win32", channel: "stable", language: "zh-CN" }, revision: 1, min_plugin_version: "0.1.3", controls };
  const calls: Array<{ operation: string; params: Record<string, unknown> }> = [];
  const client = new FeishuDesktopClient(async (operation, params) => {
    calls.push({ operation, params });
    return { ...snapshot({ clientVersion: "8.6.0" }), layoutControls: controls, layoutProbe: { ok: true, reason: "通过", controls: {} } };
  });
  const plugin = new FeishuDesktopPlugin(client);
  const root = await mkdtemp(join(tmpdir(), "feishu-layout-"));
  try {
    const context = pluginContext(root, new Map());
    (context as any).desktopLayouts = { enabled: async () => true, resolve: async () => ({ status: "cached", candidates: [{ profile, sha256: "a".repeat(64), source: "local" }] } as any), report: async () => {} };
    await plugin.activate(context);
    const adapter = (plugin as any).desktopLayoutAdapter;
    assert.ok(adapter, "飞书缺少本机布局适配器");
    calls.length = 0;
    const inspected = await adapter.inspect();
    assert.equal(inspected.state, "idle");
    assert.deepEqual(inspected.controls, controls);
    assert.ok(calls.every(call => call.operation === "inspect-layout"), "采集不能打开入口或新建");
    assert.equal((await adapter.probe(profile, "chat")).ok, true);
    await client.newSession();
    assert.deepEqual(calls.find(call => call.operation === "new")?.params.layoutControls, controls);
  } finally { await plugin.deactivate(); await rm(root, { recursive: true, force: true }); }
});
