import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import type { AgentRequest, AgentResponse } from "../src-ts/agent";
import type { PluginContext } from "../src-ts/plugin";
import { isDesktopAgent } from "../src-ts/desktop-agents";
import { FeishuDesktopClient, FeishuDesktopError, freshFeishuReply, validateFeishuSnapshot, type FeishuDriverResult } from "../src-ts/plugins/feishu-desktop/client";
import { FeishuDesktopPlugin, feishuDesktopManifest } from "../src-ts/plugins/feishu-desktop";

const sessionId = "38455902254743554";
const snapshot = (overrides: Partial<FeishuDriverResult> = {}): FeishuDriverResult => ({
  key: "window-1", sessionId, editorText: "", busy: false, nodes: [], ...overrides,
});

test("飞书桌面快照拒绝畸形会话和控件数据", () => {
  assert.equal(validateFeishuSnapshot(snapshot()).sessionId, sessionId);
  assert.throws(() => validateFeishuSnapshot(snapshot({ sessionId: "not-a-native-id" })), /快照无效/);
  assert.throws(() => validateFeishuSnapshot(snapshot({ nodes: [{ key: "1", kind: "image" as "text", text: "坏数据" }] })), /快照无效/);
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

function pluginContext(dataDir: string, routes: Map<string, (request: any, response: any) => Promise<void>>): PluginContext {
  return {
    dataDir, config: { timeoutMs: 2000 }, logger: { info() {}, warn() {}, error() {} },
    http: { register(route: any) { routes.set(`${route.method} ${route.path}`, route.handler); return () => routes.delete(`${route.method} ${route.path}`); }, unregister() {} },
    callPlugin: async (): Promise<AgentResponse> => ({ text: "" }), pluginStatus: () => "ready", managementActor: () => "local",
  } as unknown as PluginContext;
}

test("飞书桌面提交状态跨重启保留，明确核对后才允许下一次任务", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "mab-feishu-desktop-"));
  const routes = new Map<string, (request: any, response: any) => Promise<void>>();
  let submits = 0;
  const fake = {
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

test("飞书桌面插件声明以实际应用会话为目标", () => {
  assert.equal(feishuDesktopManifest.id, "feishu-desktop");
  assert.equal(feishuDesktopManifest.displayName, "飞书桌面豆包工作");
  assert.equal(feishuDesktopManifest.type, "agent");
  assert.equal(isDesktopAgent("feishu-desktop"), true);
});
