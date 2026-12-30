import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, realpath, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { QwenCollaborationTools, type QwenNativeRequest } from "../src-ts/plugins/qwenwork/collaboration-tools";
import type { DesktopCollaborationPort } from "../src-ts/plugin";

const scope = { identityKey: "本地身份", identityVersion: 1, activationId: "原生激活" };
async function fixture(overrides: Partial<DesktopCollaborationPort> = {}, nativeFiles?: (path: string, input: any) => unknown) {
  let config: any, name = "", revision = 1, registered = false;
  let states: any[] = [], currentScope = scope, metaOverride: any;
  let observeRequest: ((path: string, input: any) => void) | undefined;
  const requests: any[] = [], tools: any[] = [], sessions: any[] = [], invalidated: any[] = [];
  const native: QwenNativeRequest = async (path, type, input) => {
    requests.push({ path, type, input });
    observeRequest?.(path, input);
    let value: unknown;
    if (path === "mcp.createCustomMcpServer") { name = input.name as string; config = input.config; registered = true; value = { success: true }; }
    else if (path === "mcp.removeServer") { registered = false; value = { success: true }; }
    else if (path === "mcp.getCustomMcpEditConfig") value = { type: config.type, url: config.url };
    else if (path === "mcp.getAllMcpConfig") value = { groups: [{ groupName: "Custom", mcpServers: [
      { name: "用户已有服务", source: "custom", connectorId: "user", configRevision: 1, enabled: true },
      ...(registered ? [{ name, source: "custom", connectorId: "owned", configRevision: revision, enabled: true, hasCredentials: true }] : []),
    ] }] };
    else if (path === "mcp.getMcpStatusSnapshot") value = { servers: [{ name, status: "connected", tools: ["aun_self", "aun_catalog", "aun_discover", "aun_devices", "aun_call", "aun_result",
      "aun_friends", "aun_friend_invite", "aun_friend_status", "aun_friend_approve", "aun_friend_reject"] }], version: 1 };
    else if (path === "mcp.getToolMeta") value = metaOverride ?? { upstreamName: name, toolName: String(input.adaptorToolName).split("__").at(-1) };
    else if (path === "agent.getAllStreamingStates") value = states;
    else if (path === "agent.getStreamingState") value = states.find(state => state.subChatId === input.subChatId) ?? null;
    else if (nativeFiles) value = await nativeFiles(path, input);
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
    states: (value: any[]) => { states = value; }, observe: (value: typeof observeRequest) => { observeRequest = value; }, meta: (value: any) => { metaOverride = value; }, revision: () => { revision++; }, scope: () => { currentScope = { ...scope, activationId: "已切换" }; }, registered: () => registered };
}

test("千问重连只核对原连接器，保留工具去重且不重新登记", async () => {
  const f = await fixture();
  try {
    f.states([f.part()]);
    await f.call("tools/call", { name: "aun_self", arguments: {} });
    assert.equal(f.tools.length, 1);
    f.adapter.disconnected();
    await f.adapter.reconnect();
    await f.call("tools/call", { name: "aun_self", arguments: {} });
    assert.equal(f.tools.length, 1);
    assert.equal(f.requests.filter(item => item.type === "mutation").length, 1);
    f.adapter.disconnected();
    f.revision();
    await assert.rejects(f.adapter.reconnect(), /连接器已变化/);
  } finally { await f.adapter.stop(); }
});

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
    assert.deepEqual(tools.body.result.tools.map((item: any) => item.name), ["aun_self", "aun_catalog", "aun_discover", "aun_devices", "aun_call", "aun_result",
      "aun_friends", "aun_friend_invite", "aun_friend_status", "aun_friend_approve", "aun_friend_reject"]);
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
  const f = await fixture({ execute: async (_evidence, _input, current) => {
    signal = current;
    return new Promise(resolve => current!.addEventListener("abort", () => resolve({ ok: false, message: "已取消等待，请查询原请求", data: { request_id: "created-before-disconnect", provider_aid: "peer.agentid.cn" } }), { once: true }));
  } });
  f.states([f.part()]);
  const pending = f.call("tools/call", { name: "aun_self", arguments: {} });
  while (!signal) await new Promise(resolve => setImmediate(resolve));
  f.adapter.disconnected();
  assert.equal(signal.aborted, true);
  const cancelled = await pending;
  assert.equal(cancelled.body.result.isError, false);
  assert.equal(JSON.parse(cancelled.body.result.content[0].text).data.request_id, "created-before-disconnect");
  assert.ok(f.invalidated.length);
  f.revision(); await f.adapter.stop(); assert.equal(f.registered(), true);
  const changed = await fixture(); changed.states([changed.part()]); changed.scope();
  try { assert.equal((await changed.call("tools/call", { name: "aun_self", arguments: {} })).body.result.isError, true); assert.equal(changed.tools.length, 0); }
  finally { await assert.rejects(changed.adapter.stop(), /身份已变化/); }
});

function assertInvalidatedResult(response: any, requestId: string, sent: boolean | null = null) {
  const result = JSON.parse(response.body.result.content[0].text);
  assert.equal(result.ok, false);
  assert.deepEqual(result.data, { code: "COLLABORATION_CONTEXT_EXPIRED", sent, may_have_executed: sent !== false, request_id: requestId,
    next_action: { action: "result", requestId, resend_allowed: false } });
  assert.equal(response.body.result.structuredContent, undefined);
  assert.equal(JSON.stringify(response).includes("仅原身份可见"), false);
  assert.equal(JSON.stringify(response).includes("private-directory"), false);
}

test("千问业务执行后原身份或唯一调用失效只回安全原号，撤销上下文且不重派", async () => {
  for (const change of ["identity", "cancelled", "turn", "assistant", "tool", "session", "ambiguous"]) {
    let executions = 0, f!: Awaited<ReturnType<typeof fixture>>;
    f = await fixture({ execute: async () => {
      executions++;
      if (change === "identity") f.scope();
      else if (change === "cancelled") f.states([]);
      else if (change === "ambiguous") f.states([f.part({ requestId: "original-one" }, "aun_result"), f.part({ requestId: "original-one" }, "aun_result", { subChatId: "other-sub" })]);
      else {
        const current = f.part({ requestId: "original-one" }, "aun_result", change === "turn" ? { turnId: "other-turn" } : change === "assistant" ? { assistantMessageId: "other-assistant" } : change === "session" ? { subChatId: "other-sub" } : {});
        if (change === "tool") current.parts[0].toolCallId = "other-tool";
        f.states([current]);
      }
      return { ok: true, message: "仅原身份可见正文", data: { request_id: "original-one", provider_aid: "peer.agentid.cn", result: { text: "仅原身份可见结果", path: "private-directory" } } };
    } });
    try {
      f.states([f.part({ requestId: "original-one" }, "aun_result")]);
      assertInvalidatedResult(await f.call("tools/call", { name: "aun_result", arguments: { requestId: "original-one" } }), "original-one");
      assert.ok(f.invalidated.length > 0);
      assert.equal(executions, 1);
    } finally { await f.adapter.stop().catch(() => undefined); }
  }
});

function nativeFileQueries(root: string, override?: (path: string, input: any) => unknown, executionEnv = "local") {
  return async (path: string, input: any) => {
    const changed = await override?.(path, input);
    if (changed !== undefined) return changed;
    if (path === "files.taskBrowserContext") {
      assert.deepEqual(input, { chatId: "chat-a", subChatId: "sub-a" });
      return { scopeId: "files-scope", backend: "host", executionEnv, roots: [{ id: "project", type: "project", path: root }], changes: "directory-observation-and-agent-events" };
    }
    if (path === "files.taskBrowserResolve") return { scopeId: "files-scope", backend: "host", executionEnv, rootId: "project", relativePath: relative(root, input.target.filePath).split("\\").join("/"), filePath: await realpath(input.target.filePath), fileName: basename(input.target.filePath), identity: createHash("sha256").update(`files-scope:${input.target.filePath}`).digest("hex"), revision: "native-file-revision" };
    if (path === "files.inspectFile") return { state: "ready", isFile: true, sizeBytes: (await stat(input.filePath)).size };
    if (path === "files.resolveLocalArtifactOpen") return executionEnv === "local" ? { success: true, filePath: await realpath(input.filePath), outsideAllowedRoots: false, allowSystemDefaultFallback: false } : { success: false, reason: "not-supported" };
    if (path === "files.getArtifactNavigation") return { success: true, filePath: input.filePath, canonicalFilePath: await realpath(input.filePath), rootPath: root, isWorktreeRoot: true, relativeSegments: relative(root, input.filePath).split(/[\\/]/) };
    if (path === "chats.listBySubChat") return { messages: [], hasMoreBefore: false };
    throw new Error(`未预期文件接口：${path}`);
  };
}

test("千问 MCP 将完整附件发布到原工具消息，正文只返回状态与引用", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "qwen-publication-"))), bytes = Buffer.from("完整文件正文。".repeat(6000));
  let history: any[] = [];
  const output = { ok: true, message: "文件已生成", data: { request_id: "request-a", provider_aid: "peer.agentid.cn" }, attachments: [{ kind: "file", contentType: "text/plain", filename: "结果.txt", data: bytes }] };
  const f = await fixture({ execute: async () => output }, nativeFileQueries(root, path => path === "chats.listBySubChat" ? { messages: history } : undefined));
  try {
    const args = { requestId: "request-a" };
    f.states([f.part(args, "aun_result")]);
    const response = await f.call("tools/call", { name: "aun_result", arguments: args });
    const result = JSON.parse(response.body.result.content[0].text);
    assert.equal(result.data.attachment_delivery, "publication_pending");
    assert.equal(Object.hasOwn(result, "attachments"), false);
    assert.equal(result.data.request_id, "request-a");
    const publication = response.body.result.structuredContent.artifactPublication;
    assert.equal(publication.version, 1); assert.equal(publication.artifacts.length, 1);
    const artifact = publication.artifacts[0];
    assert.deepEqual(await readFile(artifact.uri), bytes);
    assert.equal(artifact.fileName, "结果.txt"); assert.equal(artifact.mediaType, "file"); assert.equal(artifact.mimeType, "text/plain");
    assert.deepEqual(artifact.metadata, { request_id: "request-a", provider_aid: "peer.agentid.cn", native_session_id: "sub-a", tool_call_id: "tool-a", assistant_message_id: "assistant-a", sizeBytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
    assert.equal(JSON.stringify(response).includes(bytes.toString("base64")), false);
    assert.equal(JSON.stringify(response).includes(bytes.toString("utf8").slice(0, 100)), false);
    const next = f.part(args, "aun_result", { turnId: "next-turn", assistantMessageId: "next-assistant" });
    next.parts[0].toolCallId = "next-tool"; f.states([next]);
    history = [{ id: "wrong-assistant", role: "assistant", parts: [{ type: "artifact", disposition: "published", state: "output-available", sourceToolCallId: "tool-a", path: artifact.uri }] }];
    const unconfirmed = await f.call("tools/call", { name: "aun_result", arguments: args });
    assert.equal(JSON.parse(unconfirmed.body.result.content[0].text).data.attachment_delivery, "publication_pending");
    assert.equal(unconfirmed.body.result.structuredContent, undefined);
    next.turnId = "third-turn"; next.parts[0].toolCallId = "third-tool";
    history = [{ id: "assistant-a", role: "assistant", parts: [{ type: "tool-native", toolCallId: "tool-a", state: "output-available" }, { type: "artifact", disposition: "published", state: "output-available", sourceToolCallId: "tool-a", path: artifact.uri, artifactId: "tool-a:artifact:0", mediaType: "file", mimeType: "text/plain", fileName: "结果.txt", metadata: artifact.metadata }] }];
    const confirmed = await f.call("tools/call", { name: "aun_result", arguments: args });
    assert.equal(JSON.parse(confirmed.body.result.content[0].text).data.attachment_delivery, "delivered");
    assert.equal(confirmed.body.result.structuredContent, undefined);
    assert.equal((await readdir(root)).length, 1);
  } finally { await f.adapter.stop(); await rm(root, { recursive: true, force: true }); }
});

test("千问 qxc 本机附件经原生导航授权后发布完整文件", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "qwen-qxc-publication-"))), bytes = Buffer.from("完整修订需求与已采纳建议");
  const f = await fixture({ execute: async () => ({ ok: true, message: "文档已生成", data: { request_id: "qxc-original", provider_aid: "peer.agentid.cn" }, attachments: [{ kind: "file", contentType: "text/plain", filename: "需求.md", data: bytes }] }) }, nativeFileQueries(root, undefined, "qxc"));
  try {
    f.states([f.part({ requestId: "qxc-original" }, "aun_result")]);
    const response = await f.call("tools/call", { name: "aun_result", arguments: { requestId: "qxc-original" } });
    const result = JSON.parse(response.body.result.content[0].text);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.data.attachment_delivery, "publication_pending");
    const artifact = response.body.result.structuredContent.artifactPublication.artifacts[0];
    assert.deepEqual(await readFile(artifact.uri), bytes);
    assert.equal(artifact.metadata.request_id, "qxc-original");
    assert.equal(artifact.metadata.sha256, createHash("sha256").update(bytes).digest("hex"));
    assert.deepEqual(f.requests.filter(item => item.path.startsWith("files.")).map(item => item.path), ["files.taskBrowserContext", "files.taskBrowserResolve", "files.inspectFile", "files.getArtifactNavigation", "files.taskBrowserContext"]);
    assert.deepEqual(f.requests.find(item => item.path === "files.getArtifactNavigation").input, { subChatId: "sub-a", filePath: artifact.uri });
  } finally { await f.adapter.stop(); await rm(root, { recursive: true, force: true }); }
});

test("千问 qxc 附件拒绝路径、环境或原生导航不一致并清理未发布文件", async () => {
  for (const failure of ["resolved-environment", "resolved-root", "resolved-path", "inspect", "navigation-denied", "navigation-path", "navigation-canonical", "navigation-root", "context-changed"]) {
    const root = await realpath(await mkdtemp(join(tmpdir(), "qwen-qxc-rejected-")));
    let contexts = 0;
    const f = await fixture({ execute: async () => ({ ok: true, message: "原文档已完成", data: { request_id: "qxc-original", provider_aid: "peer.agentid.cn", sent: true }, attachments: [{ kind: "file", contentType: "text/plain", filename: "需求.md", data: Buffer.from("原文件") }] }) }, nativeFileQueries(root, async (path, input) => {
      if (path === "files.taskBrowserContext" && ++contexts > 1 && failure === "context-changed") return { scopeId: "changed", backend: "host", executionEnv: "qxc", roots: [{ id: "project", type: "project", path: root }], changes: "directory-observation-and-agent-events" };
      if (path === "files.taskBrowserResolve" && failure.startsWith("resolved-")) return { scopeId: "files-scope", backend: "host", executionEnv: failure === "resolved-environment" ? "local" : "qxc", rootId: failure === "resolved-root" ? "other" : "project", filePath: failure === "resolved-path" ? join(root, "other.md") : input.target.filePath };
      if (path === "files.inspectFile" && failure === "inspect") return { state: "failed", reason: "access-denied" };
      if (path === "files.getArtifactNavigation") {
        if (failure === "navigation-denied") return { success: false, reason: "access-denied" };
        return { success: true, filePath: failure === "navigation-path" ? join(root, "other.md") : input.filePath, canonicalFilePath: failure === "navigation-canonical" ? join(root, "other.md") : await realpath(input.filePath), rootPath: failure === "navigation-root" ? join(root, "other") : root };
      }
      return undefined;
    }, "qxc"));
    try {
      f.states([f.part({ requestId: "qxc-original" }, "aun_result")]);
      const response = await f.call("tools/call", { name: "aun_result", arguments: { requestId: "qxc-original" } });
      const result = JSON.parse(response.body.result.content[0].text);
      assert.equal(result.ok, false, failure);
      assert.equal(result.data.business_ok, true, failure);
      assert.equal(result.data.code, "QWEN_ATTACHMENT_DELIVERY_FAILED", failure);
      assert.equal(result.data.request_id, "qxc-original", failure);
      assert.deepEqual(result.data.next_action, { action: "result", requestId: "qxc-original", resend_allowed: false }, failure);
      assert.equal(response.body.result.structuredContent, undefined, failure);
      assert.equal(f.requests.some(item => item.path === "files.resolveLocalArtifactOpen"), false, failure);
      assert.deepEqual(await readdir(root), [], failure);
    } finally { await f.adapter.stop(); await rm(root, { recursive: true, force: true }); }
  }
});

test("千问附件拒绝未支持执行环境，local 仍使用原生本地打开校验", async () => {
  for (const executionEnv of ["local", "vm", "unknown"]) {
    const root = await realpath(await mkdtemp(join(tmpdir(), "qwen-environment-")));
    const f = await fixture({ execute: async () => ({ ok: true, message: "已生成", data: { request_id: "environment-original", provider_aid: "peer.agentid.cn" }, attachments: [{ kind: "file", contentType: "text/plain", filename: "需求.md", data: Buffer.from("完整文件") }] }) }, nativeFileQueries(root, undefined, executionEnv));
    try {
      f.states([f.part()]);
      const response = await f.call("tools/call", { name: "aun_self", arguments: {} });
      const result = JSON.parse(response.body.result.content[0].text);
      if (executionEnv === "local") {
        assert.equal(result.ok, true);
        assert.ok(response.body.result.structuredContent);
        assert.equal(f.requests.some(item => item.path === "files.resolveLocalArtifactOpen"), true);
      } else {
        assert.equal(result.ok, false);
        assert.equal(result.data.code, "QWEN_ATTACHMENT_DELIVERY_FAILED");
        assert.equal(response.body.result.structuredContent, undefined);
        assert.deepEqual(await readdir(root), []);
      }
      assert.equal(f.requests.some(item => item.path === "files.getArtifactNavigation"), false);
    } finally { await f.adapter.stop(); await rm(root, { recursive: true, force: true }); }
  }
});

test("千问附件目录、长度或打开校验失败保留原请求，不重新派发业务", async () => {
  for (const failure of ["environment", "size", "open", "bytes", "live"]) {
    const root = await realpath(await mkdtemp(join(tmpdir(), "qwen-publication-fail-")));
    let executions = 0;
    let f!: Awaited<ReturnType<typeof fixture>>;
    f = await fixture({ execute: async () => { executions++; return { ok: true, message: "原业务已完成", data: { request_id: "original-request", provider_aid: "peer.agentid.cn" }, attachments: [{ kind: "file", contentType: "text/plain", filename: "结果.txt", data: Buffer.from("完整内容") }] }; } }, nativeFileQueries(root, async (path, input) => {
      if (failure === "environment" && path === "files.taskBrowserContext") return { scopeId: "files-scope", backend: "host", executionEnv: "vm", roots: [{ id: "output", path: root }] };
      if (failure === "size" && path === "files.inspectFile") return { state: "ready", isFile: true, sizeBytes: 1 };
      if (failure === "open" && path === "files.resolveLocalArtifactOpen") return { success: false, reason: "access-denied" };
      if (failure === "bytes" && path === "files.resolveLocalArtifactOpen") { await writeFile(input.filePath, "错误内容"); return { success: true, filePath: input.filePath, outsideAllowedRoots: false }; }
      if (failure === "live" && path === "files.resolveLocalArtifactOpen") f.states([f.part({}, "aun_self", { turnId: "其他轮次" })]);
      return undefined;
    }));
    try {
      f.states([f.part()]);
      const response = await f.call("tools/call", { name: "aun_self", arguments: {} });
      const result = JSON.parse(response.body.result.content[0].text);
      assert.equal(result.ok, false);
      if (failure === "live") assertInvalidatedResult(response, "original-request");
      else { assert.equal(result.data.business_ok, true); assert.equal(result.data.attachment_delivery, "failed"); }
      assert.equal(result.data.request_id, "original-request");
      assert.deepEqual(result.data.next_action, { action: "result", requestId: "original-request", resend_allowed: false });
      assert.equal(response.body.result.structuredContent, undefined);
      assert.equal((await readdir(root)).length, 0);
      f.states([f.part()]);
      assert.equal((await f.call("tools/call", { name: "aun_self", arguments: {} })).body.result.isError, true);
      assert.equal(executions, 1);
    } finally { await f.adapter.stop(); await rm(root, { recursive: true, force: true }); }
  }
});

test("千问业务执行后没有安全原号时不把未知发送状态降为未发送", async () => {
  for (const sent of [undefined, true, false]) {
    let f!: Awaited<ReturnType<typeof fixture>>;
    f = await fixture({ execute: async () => { f.states([]); return { ok: true, message: "仅原身份可见正文", data: { ...(sent === undefined ? {} : { sent }), private: "private-directory" } }; } });
    try {
      f.states([f.part()]);
      const response = await f.call("tools/call", { name: "aun_self", arguments: {} });
      const result = JSON.parse(response.body.result.content[0].text);
      assert.equal(result.ok, false);
      assert.equal(result.data.sent, sent === false ? false : null);
      assert.equal(result.data.may_have_executed, sent !== false);
      assert.equal(result.data.next_action.resend_allowed, false);
      assert.equal(JSON.stringify(response).includes("仅原身份可见"), false);
      assert.equal(JSON.stringify(response).includes("private-directory"), false);
    } finally { await f.adapter.stop(); }
  }
});

test("千问原结果查询取消后宿主抛错仍保留已核验查询原号，不回失效错误正文", async () => {
  let f!: Awaited<ReturnType<typeof fixture>>;
  f = await fixture({ execute: async () => { f.states([]); throw new Error("仅原身份可见错误：private-directory"); } });
  try {
    f.states([f.part({ requestId: "known-query-original" }, "aun_result")]);
    assertInvalidatedResult(await f.call("tools/call", { name: "aun_result", arguments: { requestId: "known-query-original" } }), "known-query-original");
    assert.ok(f.invalidated.length > 0);
  } finally { await f.adapter.stop(); }
});

test("千问附件准备成功后最后复核失效清理未发布产物，只回原号", async () => {
  for (const change of ["identity", "cancelled", "disconnect"]) {
    const root = await realpath(await mkdtemp(join(tmpdir(), "qwen-final-publication-")));
    let signal: AbortSignal | undefined;
    const f = await fixture({ execute: async (_evidence, _input, current) => { signal = current; return { ok: true, message: "仅原身份可见正文", data: { request_id: "final-publication", provider_aid: "peer.agentid.cn", sent: true }, attachments: [{ kind: "file", contentType: "text/plain", filename: "仅原身份可见.txt", data: Buffer.from("完整原文件") }] }; } }, nativeFileQueries(root));
    f.observe(path => {
      if (path === "agent.getAllStreamingStates" && f.requests.filter(item => item.path === path).length === 2) {
        if (change === "identity") f.scope(); else if (change === "cancelled") f.states([]); else f.adapter.disconnected();
      }
    });
    try {
      f.states([f.part()]);
      assertInvalidatedResult(await f.call("tools/call", { name: "aun_self", arguments: {} }), "final-publication", true);
      if (change === "disconnect") assert.equal(signal?.aborted, true);
      assert.ok(f.invalidated.length > 0);
      assert.equal((await readdir(root)).length, 0);
    } finally { await f.adapter.stop().catch(() => undefined); await rm(root, { recursive: true, force: true }); }
  }
});

test("千问同一请求的不同原生调用并发查询时只准备并发布一次附件", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "qwen-publication-parallel-")));
  let release!: () => void, entered = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const f = await fixture({ execute: async () => ({ ok: true, message: "原结果", data: { request_id: "parallel-request", provider_aid: "peer.agentid.cn" }, attachments: [{ kind: "file", contentType: "text/plain", filename: "并发结果.txt", data: Buffer.from("并发结果") }] }) }, nativeFileQueries(root, async path => {
    if (path === "files.taskBrowserContext" && !entered) { entered = true; await gate; }
    return undefined;
  }));
  try {
    f.states([f.part()]);
    const first = f.call("tools/call", { name: "aun_self", arguments: {} });
    while (!entered) await new Promise(resolve => setImmediate(resolve));
    const secondPart = f.part({ requestId: "parallel-request" }, "aun_result");
    secondPart.parts[0].toolCallId = "second-tool";
    const combined = f.part(); combined.parts.push(secondPart.parts[0]); f.states([combined]);
    const second = f.call("tools/call", { name: "aun_result", arguments: { requestId: "parallel-request" } });
    while (f.requests.filter(item => item.path === "mcp.getToolMeta").length < 2) await new Promise(resolve => setImmediate(resolve));
    release();
    const responses = await Promise.all([first, second]);
    assert.equal(responses.filter(item => item.body.result.structuredContent).length, 1);
    assert.equal(responses.every(item => JSON.parse(item.body.result.content[0].text).data.attachment_delivery === "publication_pending"), true);
    assert.equal((await readdir(root)).length, 1);
  } finally { release(); await f.adapter.stop(); await rm(root, { recursive: true, force: true }); }
});

test("千问附件准备期间身份或原调用失效不回正文、目录或附件，只保留安全原号", async () => {
  for (const change of ["identity", "cancelled"]) {
    const root = await realpath(await mkdtemp(join(tmpdir(), "qwen-expired-publication-")));
    let f!: Awaited<ReturnType<typeof fixture>>;
    f = await fixture({ execute: async () => ({ ok: true, message: "仅原身份可见正文", data: { request_id: "file-original", provider_aid: "peer.agentid.cn", sent: true, private: "private-directory" }, attachments: [{ kind: "file", contentType: "text/plain", filename: "仅原身份可见.txt", data: Buffer.from("仅原身份可见字节") }] }) }, nativeFileQueries(root, path => {
      if (path === "files.taskBrowserContext") { if (change === "identity") f.scope(); else f.states([]); }
      return undefined;
    }));
    try {
      f.states([f.part()]);
      assertInvalidatedResult(await f.call("tools/call", { name: "aun_self", arguments: {} }), "file-original", true);
      assert.ok(f.invalidated.length > 0);
      assert.equal((await readdir(root)).length, 0);
    } finally { await f.adapter.stop().catch(() => undefined); await rm(root, { recursive: true, force: true }); }
  }
});

test("千问复用原附件后仍核验当前工具，身份或调用失效不透出旧产物", async () => {
  for (const change of ["identity", "cancelled"]) {
    const root = await realpath(await mkdtemp(join(tmpdir(), "qwen-expired-reuse-")));
    let f!: Awaited<ReturnType<typeof fixture>>, expire = false;
    f = await fixture({ execute: async () => ({ ok: true, message: "仅原身份可见正文", data: { request_id: "reused-original", provider_aid: "peer.agentid.cn", private: "private-directory" }, attachments: [{ kind: "file", contentType: "text/plain", filename: "仅原身份可见.txt", data: Buffer.from("完整原文件") }] }) }, nativeFileQueries(root, path => {
      if (path === "chats.listBySubChat" && expire) { if (change === "identity") f.scope(); else f.states([]); }
      return undefined;
    }));
    try {
      f.states([f.part()]);
      const initial = await f.call("tools/call", { name: "aun_self", arguments: {} });
      assert.ok(initial.body.result.structuredContent);
      const next = f.part({ requestId: "reused-original" }, "aun_result", { turnId: "next-turn", assistantMessageId: "next-assistant" });
      next.parts[0].toolCallId = "next-tool"; f.states([next]); expire = true;
      assertInvalidatedResult(await f.call("tools/call", { name: "aun_result", arguments: { requestId: "reused-original" } }), "reused-original");
      assert.ok(f.invalidated.length > 0);
      assert.equal((await readdir(root)).length, 1);
    } finally { await f.adapter.stop().catch(() => undefined); await rm(root, { recursive: true, force: true }); }
  }
});
