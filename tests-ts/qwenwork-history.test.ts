import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { QwenworkSessionHistoryProvider } from "../src-ts/plugins/qwenwork/session-history";
import { QwenCdpClient } from "../src-ts/plugins/qwenwork/cdp-client";

const now = "2026-10-21T03:48:50.000Z";

const identityScope = { identityKey: "本地测试身份", identityVersion: 3, activationId: "测试激活" };
const trpcData = (json: unknown) => ({ result: { type: "data", data: { json } } });
const trpcError = (message: string) => ({ error: { json: { message, code: -32009, data: { code: "CONFLICT", httpStatus: 409 } } } });

function nativeHistoryClient(query: (path: string, input: Record<string, unknown>) => unknown) {
  const client = new QwenCdpClient();
  const page = { globalThis: {} as Record<string, unknown> };
  (client as any).evaluate = async (expression: string) => runInNewContext(expression, page);
  const calls: Array<{ path: string; input: Record<string, unknown> }> = [];
  (client as any).trpc = async (path: string, type: string, input: Record<string, unknown>) => {
    assert.equal(type, "query");
    calls.push({ path, input });
    if (path === "auth.getLocalIdentityStatus") return trpcData({ state: "active", scope: identityScope, validUntil: Date.now() + 60_000 });
    if (path === "auth.checkLocalIdentityScope") return trpcData({ valid: true });
    return query(path, input);
  };
  return { client, calls, page };
}

test("千问原生共享启动模式不要求隔离身份 scope，目录和正文仍走原生接口", async () => {
  const { client, calls, page } = nativeHistoryClient((path, input) => {
    assert.equal(Object.hasOwn(input, "expectedScope"), false);
    return trpcData(path === "chats.get" ? { id: input.id } : []);
  });
  page.globalThis.__localIdentityStartup = { version: 2, mode: "shared" };
  assert.deepEqual(await client.queryHistory("chats.list", {}), []);
  assert.deepEqual(await client.queryHistory("chats.get", { id: "共享任务" }), { id: "共享任务" });
  assert.deepEqual(calls.map(call => call.path), ["chats.list", "chats.get"]);
});

test("千问共享模式查询期间切换或丢失启动上下文时丢弃结果，不改用另一身份重试", async () => {
  for (const startup of [undefined, { version: 2, mode: "identity" }, { version: 3, mode: "shared" }]) {
    const { client, calls, page } = nativeHistoryClient(() => {
      page.globalThis.__localIdentityStartup = startup;
      return trpcData([{ id: "不可返回的任务" }]);
    });
    page.globalThis.__localIdentityStartup = { version: 2, mode: "shared" };
    await assert.rejects(client.queryHistory("chats.list", {}), /共享.*变化|启动.*变化/);
    await assert.rejects(client.queryHistory("chats.list", {}), /共享.*变化|启动.*变化/);
    assert.deepEqual(calls.map(call => call.path), ["chats.list"]);
  }
});

test("千问未识别的启动模式不会因身份 unverified 降级为共享模式", async () => {
  for (const startup of [undefined, { version: 2, mode: "identity" }, { version: 3, mode: "shared" }, { mode: "shared" }]) {
    const { client, calls, page } = nativeHistoryClient(() => assert.fail("不能读取历史"));
    page.globalThis.__localIdentityStartup = startup;
    (client as any).trpc = async (path: string) => { calls.push({ path, input: {} }); return trpcData({ state: "unverified", scope: null, validUntil: null }); };
    await assert.rejects(client.queryHistory("chats.list", {}), /身份.*不可用|身份.*过期/);
    assert.deepEqual(calls.map(call => call.path), ["auth.getLocalIdentityStatus"]);
  }
});

test("千问历史只读查询携带原生身份 scope，正文与目录均复核身份后返回", async () => {
  const { client, calls } = nativeHistoryClient((path, input) => {
    assert.deepEqual(input.expectedScope, identityScope);
    return trpcData(path === "chats.get" ? { id: input.id } : []);
  });
  const input = { id: "原生任务" };
  assert.deepEqual(await client.queryHistory("chats.list", {}), []);
  assert.deepEqual(await client.queryHistory("chats.get", input), { id: input.id });
  assert.deepEqual(await client.queryHistory("chats.listBySubChat", { subChatId: "原生子任务", limit: 20 }), []);
  assert.deepEqual(input, { id: "原生任务" });
  assert.equal(calls.filter(call => call.path === "auth.getLocalIdentityStatus").length, 1);
  assert.equal(calls.filter(call => call.path === "auth.checkLocalIdentityScope").length, 3);
});

test("千问首次身份查询超时后释放失败缓存，下一条请求可恢复且仍固定成功身份", async () => {
  const { client, calls } = nativeHistoryClient((_path, input) => {
    assert.deepEqual(input.expectedScope, identityScope);
    return trpcData([]);
  });
  const trpc = (client as any).trpc;
  let attempts = 0;
  (client as any).trpc = async (path: string, type: string, input: Record<string, unknown>) => {
    if (path === "auth.getLocalIdentityStatus" && ++attempts === 1) throw new Error("tRPC auth.getLocalIdentityStatus 超时");
    return trpc(path, type, input);
  };
  await assert.rejects(client.queryHistory("chats.list", {}), /auth.getLocalIdentityStatus 超时/);
  assert.equal(calls.length, 0, "身份查询失败时不得读取任务");
  assert.deepEqual(await client.queryHistory("chats.list", {}), []);
  assert.deepEqual(await client.queryHistory("chats.get", { id: "原任务" }), []);
  assert.equal(attempts, 2, "成功绑定身份后不得重复拉取或切换身份");
  assert.equal(calls.filter(call => call.path === "auth.checkLocalIdentityScope").length, 2);
});

test("千问启动模式首次读取超时不会让后续请求永久失败", async () => {
  const { client, calls, page } = nativeHistoryClient(() => trpcData([]));
  const evaluate = (client as any).evaluate;
  let first = true;
  (client as any).evaluate = async (expression: string) => {
    if (first) { first = false; throw new Error("CDP Runtime.evaluate 超时"); }
    return evaluate(expression);
  };
  page.globalThis.__localIdentityStartup = { version: 2, mode: "shared" };
  await assert.rejects(client.queryHistory("chats.list", {}), /CDP Runtime.evaluate 超时/);
  assert.equal(calls.length, 0);
  assert.deepEqual(await client.queryHistory("chats.list", {}), []);
  assert.deepEqual(calls.map(call => call.path), ["chats.list"]);
});

test("千问历史顶层与旧嵌套错误保留具体原因，身份拒绝不降级或重试", async () => {
  for (const nested of [false, true]) {
    const error = trpcError("IDENTITY_SCOPE_STALE").error;
    const { client, calls } = nativeHistoryClient(() => nested ? { result: { error } } : { error });
    await assert.rejects(client.queryHistory("chats.list", {}), /IDENTITY_SCOPE_STALE.*身份|身份.*IDENTITY_SCOPE_STALE/);
    assert.equal(calls.filter(call => call.path === "chats.list").length, 1);
  }
});

test("千问本地身份未验证或过期时不查询历史，也不刷新登录状态", async () => {
  for (const status of [{ state: "unverified", scope: null, validUntil: null }, { state: "active", scope: identityScope, validUntil: Date.now() - 1000 }, { state: "active", scope: identityScope, validUntil: NaN }]) {
    const { client, calls } = nativeHistoryClient(() => assert.fail("无有效身份时不能读取历史"));
    (client as any).trpc = async (path: string, type: string) => { calls.push({ path, input: {} }); assert.equal(type, "query"); return trpcData(status); };
    await assert.rejects(client.queryHistory("chats.list", {}), /身份.*不可用|身份.*过期/);
    assert.deepEqual(calls.map(call => call.path), ["auth.getLocalIdentityStatus"]);
  }
});

test("千问历史查询后原生身份已变化时丢弃结果，后续仍绑定原 scope", async () => {
  const { client, calls } = nativeHistoryClient(() => trpcData([{ id: "不能返回的目录" }]));
  const trpc = (client as any).trpc;
  (client as any).trpc = async (path: string, type: string, input: Record<string, unknown>) => path === "auth.checkLocalIdentityScope" ? trpcError("IDENTITY_SCOPE_STALE") : trpc(path, type, input);
  await assert.rejects(client.queryHistory("chats.list", {}), /IDENTITY_SCOPE_STALE/);
  await assert.rejects(client.queryHistory("chats.get", { id: "原任务" }), /IDENTITY_SCOPE_STALE/);
  assert.equal(calls.filter(call => call.path === "auth.getLocalIdentityStatus").length, 1);
  assert.deepEqual(calls.filter(call => call.path.startsWith("chats.")).map(call => call.input.expectedScope), [identityScope, identityScope]);
});

test("千问目录与正文将具体身份拒绝作为不可用原因返回", async () => {
  const message = "千问本地身份已变化，请重载插件后重新选择任务（IDENTITY_SCOPE_STALE）";
  const { history } = provider({ "chats.list": new Error(message), "chats.get": new Error(message) });
  const listing = await history.listSessions({ limit: 10 });
  const read = await history.readSession({ sessionId: "原任务", limit: 10 });
  assert.equal(listing.supported, false); assert.equal(read.supported, false);
  if (!listing.supported) assert.match(listing.reason, /IDENTITY_SCOPE_STALE/);
  if (!read.supported) assert.match(read.reason, /IDENTITY_SCOPE_STALE/);
});

function provider(responses: Record<string, unknown>) {
  const calls: Array<{ path: string; input: Record<string, unknown> }> = [];
  const history = new QwenworkSessionHistoryProvider({
    scope: "qwenwork:cdp:9228",
    unavailableReason: () => "",
    query: async (path, input) => {
      calls.push({ path, input });
      const key = path === "chats.listBySubChat" ? `${path}:${String(input.beforeSequence ?? "latest")}` : path;
      const value = responses[key] ?? responses[path];
      if (value instanceof Error) throw value;
      return value;
    },
  });
  return { history, calls };
}

test("千问列出全部活跃、归档和删除会话并分页返回", async () => {
  const { history, calls } = provider({
    "chats.list": [{ id: "today", name: "今日任务", updatedAt: now }],
    "chats.listArchived": [{ id: "archived", name: "归档任务", updatedAt: "2026-10-20T03:00:00.000Z", archivedAt: now }],
    "chats.listDeleted": [{ id: "deleted", name: "已删除任务", updatedAt: "2026-10-19T03:00:00.000Z", deletedAt: now }],
  });
  const first = await history.listSessions({ limit: 2 });
  assert.equal(first.supported, true);
  if (!first.supported) return;
  assert.deepEqual(first.sessions.map(session => session.id), ["today", "archived"]);
  assert.ok(first.nextCursor);
  assert.equal(first.complete, true);
  const second = await history.listSessions({ limit: 2, cursor: first.nextCursor });
  assert.equal(second.supported, true);
  if (!second.supported) return;
  assert.equal(second.sessions[0]?.id, "deleted");
  assert.equal(second.nextCursor, undefined);
  assert.equal(calls.filter(call => call.path === "chats.list").length, 2);
});

test("千问读取所有 sub-chat，保留真实消息时间并支持正文分页", async () => {
  const { history, calls } = provider({
    "chats.get": { id: "today", name: "今日任务", updatedAt: now, subChats: [
      { id: "sub-a", name: "主任务", createdAt: now, updatedAt: now },
      { id: "sub-b", name: "子任务", createdAt: now, updatedAt: now },
    ] },
    "chats.listBySubChat": {
      messages: [
        { id: "m3", role: "assistant", parts: [{ type: "tool-Thinking", text: "隐藏推理" }, { type: "text", text: "处理完成" }], createdAt: "2026-10-21T04:00:00.000Z", sequence: 3 },
        { id: "m2", role: "user", parts: [{ type: "text", text: "请处理这个问题" }], createdAt: "2026-10-21T03:50:00.000Z", sequence: 2 },
      ], hasMoreBefore: true, hasMoreAfter: false, oldestSequence: 2, newestSequence: 3,
    },
    "chats.listBySubChat:2": {
      messages: [{ id: "m1", role: "assistant", parts: [{ type: "text", text: "旧子任务结果" }], createdAt: "2026-10-21T03:40:00.000Z", sequence: 1 }],
      hasMoreBefore: false, hasMoreAfter: true, oldestSequence: 1, newestSequence: 1,
    },
  });
  const first = await history.readSession({ sessionId: "today", limit: 2 });
  assert.equal(first.supported, true);
  if (!first.supported) return;
  assert.deepEqual(first.turns.map(turn => [turn.id, turn.time, turn.text]), [
    ["m1", "2026-10-21T03:40:00.000Z", "旧子任务结果"],
    ["m2", "2026-10-21T03:50:00.000Z", "请处理这个问题"],
  ]);
  assert.ok(first.nextCursor);
  assert.equal(first.complete, true);
  const second = await history.readSession({ sessionId: "today", limit: 2, cursor: first.nextCursor });
  assert.equal(second.supported, true);
  if (!second.supported) return;
  assert.deepEqual(second.turns.map(turn => turn.id), ["m3"]);
  assert.equal(second.nextCursor, undefined);
  assert.equal(calls.filter(call => call.path === "chats.listBySubChat").length, 8);
});

test("千问未知可见正文块会标记不完整，思考块仍被排除", async () => {
  const { history } = provider({
    "chats.get": { id: "mixed", name: "混合正文", subChats: [{ id: "sub" }] },
    "chats.listBySubChat": { messages: [
      { id: "m1", role: "user", parts: [{ type: "text", text: "可见问题" }, { type: "file", uri: "private" }], createdAt: now },
      { id: "m2", role: "assistant", parts: [{ type: "tool-Thinking", text: "不返回" }, { type: "text", text: "可见回答" }], createdAt: now },
    ], hasMoreBefore: false },
  });
  const result = await history.readSession({ sessionId: "mixed", limit: 10 });
  assert.equal(result.supported, true);
  if (result.supported) {
    assert.equal(result.complete, false);
    assert.deepEqual(result.turns.map(turn => turn.text), ["可见问题", "可见回答"]);
    assert.ok(result.missingReasons.some(reason => reason.includes("parts")));
    assert.ok(!JSON.stringify(result).includes("不返回"));
  }
});

test("千问会话或消息时间缺失时明确标记不完整", async () => {
  const { history } = provider({
    "chats.list": [{ id: "no-time", name: "未知时间" }],
    "chats.listArchived": [],
    "chats.listDeleted": [],
    "chats.get": { id: "no-time", name: "未知时间", updatedAt: now, subChats: [{ id: "sub" }] },
    "chats.listBySubChat": { messages: [{ id: "m", role: "user", parts: [{ type: "text", text: "问题" }] }], hasMoreBefore: false },
  });
  const listing = await history.listSessions({ limit: 10 });
  assert.equal(listing.supported, true);
  if (!listing.supported) return;
  assert.equal(listing.complete, false);
  assert.match(listing.missingReasons.join(" "), /更新时间/);
  const read = await history.readSession({ sessionId: "no-time", limit: 10 });
  assert.equal(read.supported, true);
  if (!read.supported) return;
  assert.equal(read.complete, false);
  assert.match(read.missingReasons.join(" "), /创建时间/);
  assert.deepEqual(read.turns, [{ id: "m", role: "user", text: "问题" }]);
});

test("千问畸形会话目录结构不会被当作完整空目录", async () => {
  const malformed = provider({
    "chats.list": [{ id: "valid", name: "有效会话", updatedAt: now }, null, { name: "缺少 ID" }],
    "chats.listArchived": [],
    "chats.listDeleted": [],
  });
  const partial = await malformed.history.listSessions({ limit: 10 });
  assert.equal(partial.supported, true);
  if (!partial.supported) return;
  assert.deepEqual(partial.sessions.map(session => session.id), ["valid"]);
  assert.equal(partial.complete, false);
  assert.match(partial.missingReasons.join(" "), /无法识别的条目/);

  const invalid = provider({ "chats.list": "unexpected", "chats.listArchived": [], "chats.listDeleted": [] });
  const unsupported = await invalid.history.listSessions({ limit: 10 });
  assert.equal(unsupported.supported, false);
  if (!unsupported.supported) assert.match(unsupported.reason, /无法识别的结构/);
});

test("千问畸形 sub-chat 条目标记正文不完整，仍保留有效 sub-chat", async () => {
  const { history } = provider({
    "chats.get": { id: "chat", name: "任务", updatedAt: now, subChats: [null, { name: "缺少 ID" }, { id: "valid-sub" }] },
    "chats.listBySubChat": { messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "消息" }], createdAt: now }], hasMoreBefore: false },
  });
  const result = await history.readSession({ sessionId: "chat", limit: 10 });
  assert.equal(result.supported, true);
  if (!result.supported) return;
  assert.equal(result.complete, false);
  assert.match(result.missingReasons.join(" "), /sub-chat 目录缺失或含有无法识别的条目/);
  assert.deepEqual(result.turns.map(turn => turn.id), ["m1"]);
});

test("千问正文游标可覆盖超过1000条消息", async () => {
  const messages = Array.from({ length: 1002 }, (_, index) => ({
    id: `m${index}`, role: "user", parts: [{ type: "text", text: `消息 ${index}` }],
    createdAt: new Date(Date.parse(now) + index * 1000).toISOString(), sequence: 1002 - index,
  }));
  const { history } = provider({
    "chats.get": { id: "chat", name: "任务", updatedAt: now, subChats: [{ id: "sub" }] },
    "chats.listBySubChat": { messages, hasMoreBefore: false },
  });
  let result = await history.readSession({ sessionId: "chat", limit: 200 });
  for (let page = 0; page < 5; page++) {
    assert.equal(result.supported, true);
    if (!result.supported || !result.nextCursor) return;
    result = await history.readSession({ sessionId: "chat", limit: 200, cursor: result.nextCursor });
  }
  assert.equal(result.supported, true);
  if (!result.supported) return;
  assert.deepEqual(result.turns.map(turn => turn.id), ["m1000", "m1001"]);
});

test("千问 user/assistant 畸形 parts 标记不完整，纯 thinking 消息仍忽略", async () => {
  const { history } = provider({
    "chats.get": { id: "chat", name: "任务", updatedAt: now, subChats: [{ id: "sub" }] },
    "chats.listBySubChat": { messages: [
      { id: "bad-parts", role: "user", parts: "错误结构", createdAt: now },
      { id: "bad-entry", role: "assistant", parts: [{ type: "text", text: "可见回复" }, null], createdAt: now },
      { id: "thinking-only", role: "assistant", parts: [{ type: "tool-Thinking", text: "隐藏思考" }], createdAt: now },
    ], hasMoreBefore: false },
  });
  const result = await history.readSession({ sessionId: "chat", limit: 10 });
  assert.equal(result.supported, true);
  if (!result.supported) return;
  assert.equal(result.complete, false);
  assert.match(result.missingReasons.join(" "), /parts 格式无效/);
  assert.match(result.missingReasons.join(" "), /无法识别的 parts/);
  assert.deepEqual(result.turns.map(turn => [turn.id, turn.text]), [["bad-entry", "可见回复"]]);
});

test("千问纯 thinking 消息不产生正文，也不造成错误的不完整标记", async () => {
  const { history } = provider({
    "chats.get": { id: "chat", name: "任务", updatedAt: now, subChats: [{ id: "sub" }] },
    "chats.listBySubChat": { messages: [
      { id: "thinking-only", role: "assistant", parts: [{ type: "tool-Thinking", input: { text: "隐藏思考" } }], createdAt: now },
    ], hasMoreBefore: false },
  });
  const result = await history.readSession({ sessionId: "chat", limit: 10 });
  assert.equal(result.supported, true);
  if (!result.supported) return;
  assert.equal(result.complete, true);
  assert.deepEqual(result.turns, []);
  assert.deepEqual(result.missingReasons, []);
});

test("since 过滤正文前仍参与快照校验，旧消息畸形 parts 不影响今日完整性", async () => {
  const { history } = provider({
    "chats.get": { id: "chat", name: "任务", updatedAt: now, subChats: [{ id: "sub" }] },
    "chats.listBySubChat": { messages: [
      { id: "old", role: "assistant", parts: [{ unknownOldShape: true }], createdAt: "2026-10-20T23:59:59.000Z", sequence: 1 },
      { id: "today", role: "assistant", parts: [{ type: "text", text: "今天完成" }], createdAt: "2026-10-21T00:00:00.000Z", sequence: 2 },
    ], hasMoreBefore: false, oldestSequence: 1, newestSequence: 2 },
  });
  const result = await history.readSession({ sessionId: "chat", limit: 10, since: "2026-10-21T00:00:00+00:00" });
  assert.equal(result.supported, true);
  if (!result.supported) return;
  assert.equal(result.complete, true);
  assert.deepEqual(result.turns.map(turn => [turn.id, turn.time, turn.text]), [["today", "2026-10-21T00:00:00.000Z", "今天完成"]]);
});

test("since 无效时拒绝；分页游标绑定规范化 since", async () => {
  const { history } = provider({
    "chats.get": { id: "chat", name: "任务", updatedAt: now, subChats: [{ id: "sub" }] },
    "chats.listBySubChat": { messages: [
      { id: "m1", role: "user", parts: [{ type: "text", text: "一" }], createdAt: "2026-10-21T01:00:00.000Z" },
      { id: "m2", role: "assistant", parts: [{ type: "text", text: "二" }], createdAt: "2026-10-21T02:00:00.000Z" },
    ], hasMoreBefore: false },
  });
  const invalid = await history.readSession({ sessionId: "chat", limit: 10, since: "今天" });
  assert.equal(invalid.supported, false);
  if (!invalid.supported) assert.match(invalid.reason, /since 时间格式无效/);

  const first = await history.readSession({ sessionId: "chat", limit: 1, since: "2026-10-21T00:00:00Z" });
  assert.equal(first.supported, true);
  if (!first.supported || !first.nextCursor) return;
  const same = await history.readSession({ sessionId: "chat", limit: 1, since: "2026-10-21T00:00:00+00:00", cursor: first.nextCursor });
  assert.equal(same.supported, true);
  const changed = await history.readSession({ sessionId: "chat", limit: 1, since: "2026-10-21T00:01:00Z", cursor: first.nextCursor });
  assert.equal(changed.supported, false);
  if (!changed.supported) assert.match(changed.reason, /游标无效/);
});

test("缺少创建时间的消息即使带 since 也标记不完整", async () => {
  const { history } = provider({
    "chats.get": { id: "chat", name: "任务", updatedAt: now, subChats: [{ id: "sub" }] },
    "chats.listBySubChat": { messages: [{ id: "missing-time", role: "user", parts: [{ type: "text", text: "未知时间内容" }] }], hasMoreBefore: false },
  });
  const result = await history.readSession({ sessionId: "chat", limit: 10, since: "2026-10-21T00:00:00.000Z" });
  assert.equal(result.supported, true);
  if (!result.supported) return;
  assert.equal(result.complete, false);
  assert.match(result.missingReasons.join(" "), /缺少有效创建时间/);
});

test("千问附件和文件产物转换成可供总结使用的提示文本", async () => {
  const { history } = provider({
    "chats.get": { id: "chat", name: "任务", updatedAt: now, subChats: [{ id: "sub" }] },
    "chats.listBySubChat": { messages: [
      { id: "input", role: "user", parts: [{ type: "data-file", filename: "输入.txt", mediaType: "text/plain" }], createdAt: now },
      { id: "output", role: "assistant", parts: [{ type: "artifact", fileName: "结果.txt", mediaType: "file" }], createdAt: now },
    ], hasMoreBefore: false },
  });
  const result = await history.readSession({ sessionId: "chat", limit: 10, since: "2026-10-21T00:00:00Z" });
  assert.equal(result.supported, true);
  if (!result.supported) return;
  assert.equal(result.complete, true);
  assert.deepEqual(result.turns.map(turn => turn.text), ["[附件：输入.txt]", "[文件产物：结果.txt]"]);
});

test("千问列表分页发现目录变化时要求重新列举", async () => {
  let changed = false;
  const history = new QwenworkSessionHistoryProvider({
    scope: "qwenwork:cdp:9228", unavailableReason: () => "",
    query: async path => {
      if (path === "chats.list") return changed
        ? [{ id: "new", name: "新会话", updatedAt: now }, { id: "a", name: "A", updatedAt: now }, { id: "b", name: "B", updatedAt: now }]
        : [{ id: "a", name: "A", updatedAt: now }, { id: "b", name: "B", updatedAt: now }, { id: "c", name: "C", updatedAt: now }];
      if (path === "chats.listArchived" || path === "chats.listDeleted") return [];
      throw new Error("unexpected");
    },
  });
  const first = await history.listSessions({ limit: 2 });
  assert.equal(first.supported, true);
  if (!first.supported || !first.nextCursor) return;
  changed = true;
  const next = await history.listSessions({ limit: 2, cursor: first.nextCursor });
  assert.equal(next.supported, false);
  if (!next.supported) assert.match(next.reason, /发生变化，请重新列举/);
});

test("千问正文分页发现消息变化时要求重新读取", async () => {
  let changed = false;
  const history = new QwenworkSessionHistoryProvider({
    scope: "qwenwork:cdp:9228", unavailableReason: () => "",
    query: async (path, input) => {
      if (path === "chats.get") return { id: "chat", name: "任务", updatedAt: now, subChats: [{ id: "sub" }] };
      if (path === "chats.listBySubChat") {
        const messages = changed
          ? [{ id: "new", role: "assistant", parts: [{ type: "text", text: "新" }], createdAt: now }]
          : [
            { id: "m1", role: "user", parts: [{ type: "text", text: "一" }], createdAt: "2026-10-21T03:00:00Z" },
            { id: "m2", role: "assistant", parts: [{ type: "text", text: "二" }], createdAt: "2026-10-21T04:00:00Z" },
          ];
        return { messages, hasMoreBefore: false, oldestSequence: input.beforeSequence ? 1 : 2, newestSequence: 2 };
      }
      throw new Error("unexpected");
    },
  });
  const first = await history.readSession({ sessionId: "chat", limit: 1 });
  assert.equal(first.supported, true);
  if (!first.supported || !first.nextCursor) return;
  changed = true;
  const next = await history.readSession({ sessionId: "chat", limit: 1, cursor: first.nextCursor });
  assert.equal(next.supported, false);
  if (!next.supported) assert.match(next.reason, /发生变化，请重新读取/);
});

test("千问无效游标和不可用状态不会访问客户端", async () => {
  let requests = 0;
  const history = new QwenworkSessionHistoryProvider({
    scope: "qwenwork:cdp:9228", unavailableReason: () => "千问当前忙",
    query: async () => { requests++; return []; },
  });
  const result = await history.listSessions({ limit: 10, cursor: "tampered" });
  assert.equal(result.supported, false);
  assert.match(result.reason, /当前忙/);
  assert.equal(requests, 0);
  const available = provider({});
  const invalid = await available.history.readSession({ sessionId: "x", limit: 10, cursor: "tampered" });
  assert.equal(invalid.supported, false);
  assert.equal(available.calls.length, 0);
});
