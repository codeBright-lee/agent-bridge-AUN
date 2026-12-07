import assert from "node:assert/strict";
import test from "node:test";
import { QwenCollaborationTools, type QwenNativeRequest } from "../src-ts/plugins/qwenwork/collaboration-tools";
import type { DesktopCollaborationPort } from "../src-ts/plugin";

const scope = { identityKey: "本地身份", identityVersion: 1, activationId: "原生激活" };
async function fixture(overrides: Partial<DesktopCollaborationPort> = {}) {
  let config: any, name = "", revision = 1, registered = false;
  let states: any[] = [], currentScope = scope, metaOverride: any;
  const requests: any[] = [], tools: any[] = [], sessions: any[] = [], invalidated: any[] = [];
  const native: QwenNativeRequest = async (path, type, input) => {
    requests.push({ path, type, input });
    let value: unknown;
    if (path === "mcp.createCustomMcpServer") { name = input.name as string; config = input.config; registered = true; value = { success: true }; }
    else if (path === "mcp.removeServer") { registered = false; value = { success: true }; }
    else if (path === "mcp.getCustomMcpEditConfig") value = { type: config.type, url: config.url };
    else if (path === "mcp.getAllMcpConfig") value = { groups: [{ groupName: "Custom", mcpServers: [
      { name: "用户已有服务", source: "custom", connectorId: "user", configRevision: 1, enabled: true },
      ...(registered ? [{ name, source: "custom", connectorId: "owned", configRevision: revision, enabled: true, hasCredentials: true }] : []),
    ] }] };
    else if (path === "mcp.getMcpStatusSnapshot") value = { servers: [{ name, status: "connected", tools: ["aun_self", "aun_catalog", "aun_discover", "aun_devices", "aun_call", "aun_result"] }], version: 1 };
    else if (path === "mcp.getToolMeta") value = metaOverride ?? { upstreamName: name, toolName: String(input.adaptorToolName).split("__").at(-1) };
    else if (path === "agent.getAllStreamingStates") value = states;
    else if (path === "agent.getStreamingState") value = states.find(state => state.subChatId === input.subChatId) ?? null;
    else throw new Error(`未预期接口：${path}`);
    return { value, identityScope: currentScope };
  };
  const adapter = new QwenCollaborationTools(native, {
    bind: async (...args) => { sessions.push(args); },
    execute: async (...args) => { tools.push(args); return { ok: true, message: "成功", data: { value: "原生结果" } }; },
    invalidate: id => { invalidated.push(id); }, ...overrides,
  });
  await adapter.start();
  const call = async (method: string, params: unknown = {}, id: unknown = 1, authorization = config.headers.Authorization) => {
    const response = await fetch(config.url, { method: "POST", headers: { authorization, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
    return { status: response.status, body: response.status === 202 ? undefined : await response.json() as any };
  };
  const part = (args: unknown = {}, tool = "aun_self", extra: any = {}) => ({ identityScope: scope, chatId: "chat-a", subChatId: "sub-a", turnId: "turn-a", assistantMessageId: "assistant-a", status: "streaming", parts: [
    { type: `tool-mcp__${name}__${tool}`, toolName: `mcp__${name}__${tool}`, toolCallId: "tool-a", input: args, state: "call" },
  ], ...extra });
  return { adapter, requests, tools, sessions, invalidated, call, part, config: () => config, name: () => name,
    states: (value: any[]) => { states = value; }, meta: (value: any) => { metaOverride = value; }, revision: () => { revision++; }, scope: () => { currentScope = { ...scope, activationId: "已切换" }; }, registered: () => registered };
}

test("千问原生目录的服务名或工具名错配均拒绝，失败 claimed 调用不可重放", async () => {
  for (const field of ["upstreamName", "toolName"]) {
    const f = await fixture();
    try {
      f.states([f.part()]);
      f.meta({ upstreamName: f.name(), toolName: "aun_self", [field]: "不匹配" });
      const failed = await f.call("tools/call", { name: "aun_self", arguments: {} });
      assert.equal(failed.body.result.isError, true);
      assert.match(failed.body.result.content[0].text, /目录.*不一致/);
      f.meta(undefined);
      const replay = await f.call("tools/call", { name: "aun_self", arguments: {} });
      assert.equal(replay.body.result.isError, true);
      assert.match(replay.body.result.content[0].text, /已处理/);
      assert.equal(f.sessions.length, 0); assert.equal(f.tools.length, 0);
    } finally { await f.adapter.stop(); }
  }
});

test("千问绑定宿主期间原生调用变化时不执行，失败调用仍不可重放", async () => {
  let f!: Awaited<ReturnType<typeof fixture>>;
  f = await fixture({ bind: async () => { f.states([f.part({}, "aun_self", { turnId: "changed-turn" })]); } });
  try {
    f.states([f.part()]);
    const failed = await f.call("tools/call", { name: "aun_self", arguments: {} });
    assert.equal(failed.body.result.isError, true);
    assert.match(failed.body.result.content[0].text, /绑定.*调用已变化/);
    assert.equal(f.tools.length, 0);
    f.states([f.part()]);
    const replay = await f.call("tools/call", { name: "aun_self", arguments: {} });
    assert.match(replay.body.result.content[0].text, /已处理/);
    assert.equal(f.tools.length, 0);
  } finally { await f.adapter.stop(); }
});

test("千问只注册本地专属 MCP 并声明六工具，停用保留用户配置", async () => {
  const f = await fixture();
  try {
    assert.match(f.config().url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    assert.match(f.config().headers.Authorization, /^Bearer \S{32,}$/);
    assert.equal(f.config().lazyLoadable, false);
    const init = await f.call("initialize", { protocolVersion: "2025-03-26" });
    assert.equal(init.body.result.protocolVersion, "2025-03-26");
    const tools = await f.call("tools/list");
    assert.deepEqual(tools.body.result.tools.map((item: any) => item.name), ["aun_self", "aun_catalog", "aun_discover", "aun_devices", "aun_call", "aun_result"]);
    assert.equal(JSON.stringify(tools).includes(f.config().headers.Authorization), false);
  } finally { await f.adapter.stop(); }
  assert.equal(f.registered(), false);
  assert.deepEqual(f.requests.filter(item => item.path === "mcp.removeServer").map(item => item.input.serverName), [f.name()]);
});

test("千问用活跃原生工具唯一关联，不信 HTTP 编号，重复请求只执行一次", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let executions = 0;
  const f = await fixture({ execute: async () => { executions++; await gate; return { ok: true, message: "成功", data: { value: "原生结果" } }; } });
  try {
    f.states([f.part()]);
    const pending = [f.call("tools/call", { name: "aun_self", arguments: {} }, "http-a"), f.call("tools/call", { name: "aun_self", arguments: {} }, "http-b")];
    while (f.requests.filter(item => item.path === "agent.getAllStreamingStates").length < 2) await new Promise(resolve => setImmediate(resolve));
    release();
    const [one, two] = await Promise.all(pending);
    assert.equal(one.body.result.isError, false, JSON.stringify(one.body)); assert.equal(two.body.result.isError, false, JSON.stringify(two.body));
    assert.equal(executions, 1);
    assert.equal(one.body.id, "http-a"); assert.equal(two.body.id, "http-b");
    assert.equal(JSON.parse(one.body.result.content[0].text).data.value, "原生结果");
    assert.equal((await f.call("tools/call", { name: "aun_self", arguments: {} }, "http-replay")).body.result.isError, true);
    assert.equal(executions, 1);
  } finally { release(); await f.adapter.stop(); }
});

test("千问真机 lazy 流式投影仅在完整 JSON 与业务参数一致时关联", async () => {
  const f = await fixture();
  try {
    const toolName = "mcp__qw-builtin__qwenwork_mcp_tool_call", input = { arguments: {}, toolName: `mcp__${f.name()}__aun_self` };
    const part = { type: `tool-${toolName}`, toolName, toolCallId: "lazy-native", state: "input-streaming", input, _accumulatedInputJson: JSON.stringify(input) };
    for (const changed of [{ ...part, _accumulatedInputJson: undefined }, { ...part, _accumulatedInputJson: "{" }, { ...part, input: { ...input, arguments: { extra: true } } }, { ...part, state: "output-available" }, { ...part, toolName: "qwenwork_mcp_tool_call", type: "tool-qwenwork_mcp_tool_call" }]) {
      f.states([f.part({}, "aun_self", { parts: [changed] })]);
      assert.equal((await f.call("tools/call", { name: "aun_self", arguments: {} })).body.result.isError, true);
    }
    assert.equal(f.tools.length, 0);
    f.states([f.part({}, "aun_self", { parts: [part] })]);
    assert.equal((await f.call("tools/call", { name: "aun_self", arguments: {} })).body.result.isError, false);
    assert.deepEqual(f.tools[0].slice(0, 2), [{ nativeSessionId: "sub-a", toolCallId: "lazy-native" }, { action: "self" }]);
  } finally { await f.adapter.stop(); }
});

test("千问缺失、未完整、已完成、错误参数及多候选均不进入协作业务", async () => {
  const f = await fixture();
  try {
    const good = f.part();
    for (const states of [[], [f.part({}, "aun_self", { parts: [{ ...good.parts[0], state: "input-streaming" }] })], [f.part({}, "aun_self", { parts: [{ ...good.parts[0], state: "output-available" }] })], [f.part({ unrelated: true })], [good, f.part({}, "aun_self", { subChatId: "sub-b" })]]) {
      f.states(states);
      const result = await f.call("tools/call", { name: "aun_self", arguments: {} });
      assert.equal(result.body.result.isError, true);
    }
    assert.equal(f.tools.length, 0);
    assert.equal((await f.call("tools/call", { name: "aun_self", arguments: { sessionId: "模型提供" } })).body.result.isError, true);
    assert.equal((await f.call("tools/call", { name: "other", arguments: {} })).body.result.isError, true);
    assert.equal((await f.call("tools/list", {}, 1, "Bearer invalid")).status, 401);
  } finally { await f.adapter.stop(); }
});

test("千问完整业务参数按对象语义匹配，拒绝未经核实的 lazy 工具包装", async () => {
  const f = await fixture();
  try {
    const args = { providerAid: "peer.agentid.cn", abilityPath: "agent/task/run", discoveryId: "discovery-a", params: { text: "任务", count: 1 } };
    f.states([f.part(args, "aun_call")]);
    const response = await f.call("tools/call", { name: "aun_call", arguments: { ...args, params: { count: 1, text: "任务" } } });
    assert.equal(response.body.result.isError, false, JSON.stringify(response.body));
    assert.equal(f.tools[0][0].toolCallId, "tool-a");
    f.states([f.part({}, "aun_call", { parts: [{ type: "tool-qwenwork_mcp_tool_call", toolName: "qwenwork_mcp_tool_call", toolCallId: "lazy-a", state: "call", input: { toolName: `mcp__${f.name()}__aun_call`, arguments: args } }] })]);
    assert.equal((await f.call("tools/call", { name: "aun_call", arguments: args })).body.result.isError, true);
  } finally { await f.adapter.stop(); }
});

test("千问身份变化和断开撤销会话、取消处理中请求，修改后的原生配置不删除", async () => {
  let signal: AbortSignal | undefined;
  const f = await fixture({ execute: async (_evidence, _input, current) => { signal = current; return new Promise(() => {}); } });
  f.states([f.part()]);
  const pending = f.call("tools/call", { name: "aun_self", arguments: {} });
  while (!signal) await new Promise(resolve => setImmediate(resolve));
  f.adapter.disconnected();
  assert.equal(signal.aborted, true);
  assert.equal((await pending).body.result.isError, true);
  assert.ok(f.invalidated.length);
  f.revision(); await f.adapter.stop(); assert.equal(f.registered(), true);
  const changed = await fixture(); changed.states([changed.part()]); changed.scope();
  try { assert.equal((await changed.call("tools/call", { name: "aun_self", arguments: {} })).body.result.isError, true); assert.equal(changed.tools.length, 0); }
  finally { await assert.rejects(changed.adapter.stop(), /身份已变化/); }
});

test("千问 MCP 附件不会进入模型正文，原请求结果明确标为交付不支持", async () => {
  const f = await fixture({ execute: async () => ({ ok: true, message: "文件已生成", data: { request_id: "request-a" }, attachments: [{ filename: "结果.txt", data: new Uint8Array([1, 2, 3]) }] }) });
  try {
    f.states([f.part()]);
    const response = await f.call("tools/call", { name: "aun_self", arguments: {} });
    const result = JSON.parse(response.body.result.content[0].text);
    assert.equal(result.data.attachment_delivery, "unsupported");
    assert.match(result.message, /不支持附件/);
    assert.equal(Object.hasOwn(result, "attachments"), false);
    assert.equal(result.data.request_id, "request-a");
  } finally { await f.adapter.stop(); }
});
