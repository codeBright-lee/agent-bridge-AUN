import assert from "node:assert/strict";
import test from "node:test";
import type { PluginAbilityDefinition, PluginContext } from "../src-ts/plugin";
import { AunNativeTopics } from "../src-ts/plugins/aun/native-topics";

const context = { agentPlugin: "chatgpt", providerAid: "bridge.agentid.cn", callerAid: "peer.agentid.cn", association: "binding-1" };
const paths = ["agent/task/recent", "agent/task/read", "agent/session/changes", "agent/task/switch", "agent/task/run"];
const definitions = (available: string[] = paths) => available.map(path => ({ path }) as PluginAbilityDefinition);

test("Codex 只读事件退避可由宿主撤销，且不继续读取", async () => {
  const stop = new AbortController();
  const f = fixture({ available: ["agent/session/events"], handle: async () => {
    setTimeout(() => stop.abort(new Error("宿主已撤销")), 20);
    throw Object.assign(new Error("请求 thread/read 超时"), { code: "CODEX_RPC_TIMEOUT" });
  } });
  await assert.rejects(f.topics.codexEvents({ ...context, agentPlugin: "codex-tunnel" }, "exact", "original:1", stop.signal, () => {}), /宿主已撤销|aborted/);
  assert.equal(f.calls.length, 1);
});

test("Codex 事件读取未完成时只允许宿主撤销，不重叠重试", async () => {
  const stop = new AbortController();
  let finish!: (value: unknown) => void;
  const f = fixture({ available: ["agent/session/events"], handle: async () => {
    setTimeout(() => stop.abort(new Error("宿主已撤销")), 20);
    return new Promise(resolve => { finish = resolve; });
  } });
  try {
    await assert.rejects(f.topics.codexEvents({ ...context, agentPlugin: "codex-tunnel" }, "exact", "original:1", stop.signal, () => {}), /宿主已撤销|aborted/);
    assert.equal(f.calls.length, 1);
  } finally { finish({ sessionId: "exact", cursor: "original:1", goalStatus: "none", running: false, events: [] }); }
});

for (const code of ["NOT_ALLOWED", "CODEX_RPC_-32600"]) test(`Codex 只读事件的 ${code} 不因嵌套超时而重试`, async () => {
  const f = fixture({ available: ["agent/session/events"], handle: async () => {
    throw Object.assign(new Error("权限不允许", { cause: Object.assign(new Error("旧超时"), { code: "CODEX_RPC_TIMEOUT" }) }), { code });
  } });
  await assert.rejects(f.topics.codexEvents({ ...context, agentPlugin: "codex-tunnel" }, "exact", "original:1", new AbortController().signal, () => {}), /权限不允许/);
  assert.equal(f.calls.length, 1);
});

test("Codex 事件读取退避后重新检查权限，拒绝继续消费", async () => {
  let allowed = true;
  const f = fixture({ available: ["agent/session/events"], handle: async () => {
    allowed = false;
    throw Object.assign(new Error("请求 thread/read 超时"), { code: "CODEX_RPC_TIMEOUT" });
  } });
  await assert.rejects(f.topics.codexEvents({ ...context, agentPlugin: "codex-tunnel" }, "exact", "original:1", new AbortController().signal, () => {
    if (!allowed) throw new Error("话题权限已变化");
  }), /话题权限已变化/);
  assert.equal(f.calls.length, 1);
});

test("Codex 文件交付复用精确线程并在返回后核验话题权限", async () => {
  let allowed = true;
  const f = fixture({ available: ["agent/session/files"], handle: async (_path, raw) => {
    const params = raw as any;
    allowed = false;
    return { sessionId: params.sessionId, text: params.text };
  } });
  const ctx = { ...context, agentPlugin: "codex-tunnel" };
  await assert.rejects(f.topics.codexFiles(ctx, "exact", "[报告](./report.md)", new AbortController().signal, () => {
    if (!allowed) throw new Error("话题权限已变化");
  }), /话题权限已变化/);
  assert.deepEqual(f.calls, [{ path: "agent/session/files", params: { sessionId: "exact", text: "[报告](./report.md)" } }]);
});

test("Codex 精确会话能力使不同话题独立执行且不用共享选择", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started: string[] = [];
  let selected = "";
  const f = fixture({ available: [...paths, "agent/task/new", "agent/session/run"], handle: async (path, value) => {
    const params = value as any;
    if (path === "agent/task/new") return { sessionId: "new-codex", title: "新话题" };
    if (path === "agent/task/switch") { selected = params.sessionId; return { sessionId: selected, title: selected }; }
    const sessionId = params.sessionId ?? selected;
    started.push(sessionId);
    if (sessionId === "busy-codex") await gate;
    return { sessionId, text: "已完成" };
  } });
  const ctx = { ...context, agentPlugin: "codex-tunnel" }, signal = new AbortController().signal;
  const busy = f.topics.run(ctx, "busy-codex", "慢任务", signal);
  let next: Promise<unknown> | undefined;
  try {
    await new Promise(resolve => setImmediate(resolve));
    next = f.topics.create(ctx, "新任务", signal, async () => {}, () => {});
    for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(started, ["busy-codex", "new-codex"]);
    assert.equal((await next as any).sessionId, "new-codex");
  } finally { release(); await Promise.allSettled([busy, ...(next ? [next] : [])]); }
});

function fixture(options: { available?: string[]; list?: () => Promise<string[]>; handle?: (path: string, params: unknown) => Promise<unknown>; awaitBeforeStart?: boolean; issue?: PluginContext["issueAunExecutionContext"] } = {}) {
  const calls: Array<{ path: string; params: unknown }> = [];
  const invocations: Array<{ expiresAt?: number; beforeStart?: () => void | Promise<void>; signal?: AbortSignal; aunExecution?: unknown }> = [];
  const listed: Array<[string, string | undefined]> = [];
  const plugin: PluginContext = {
    dataDir: "/tmp",
    ...(options.issue ? { issueAunExecutionContext: options.issue } : {}),
    logger: { info() {}, warn() {}, error() {} },
    config: {},
    http: { register() {}, unregister() {} },
    callPlugin: async () => ({ text: "" }),
    pluginStatus: () => "ready",
    listPluginAbilities: async (id, providerAid) => { listed.push([id, providerAid]); return definitions(options.list ? await options.list() : options.available); },
    callPluginAbility: async (_id, path, params, invocation) => {
      calls.push({ path, params });
      invocations.push(invocation ?? {});
      if (options.awaitBeforeStart) await invocation?.beforeStart?.();
      return options.handle ? options.handle(path, params) : defaultResult(path, params);
    },
  };
  return { topics: new AunNativeTopics(plugin), calls, listed, invocations };
}

function defaultResult(path: string, params: unknown): unknown {
  if (path === "agent/task/recent") return {
    sessions: [
      { id: "s1", title: "第一话题", updatedAt: "2026-11-18T01:00:00Z" },
      { id: "s1", title: "重复项", updatedAt: "2026-11-18T00:00:00Z" },
      { id: "s2", title: "第二话题" },
    ], scope: "all", complete: false, missingReasons: ["仅本地历史"], readAt: "2026-11-18T02:00:00Z",
  };
  if (path === "agent/task/switch") return { sessionId: (params as any).sessionId, title: "已选话题" };
  if (path === "agent/task/read") return { session: { id: (params as any).sessionId, title: "只读会话" }, turns: [{ id: "m1", role: "user", text: "电脑输入" }, { id: "m2", role: "assistant", text: "回答" }], nextCursor: "next-page", scope: "project:abc", complete: false, missingReasons: [], readAt: "2026-11-19T00:00:00Z" };
  if (path === "agent/session/changes") return { session: { id: (params as any).sessionId, title: "只读会话" }, changes: [{ sourceId: "m1", blockIndex: 2, role: "user", text: "电脑输入" }], cursor: "cursor-out", hasMore: false, resetRequired: false, truncatedBefore: false, scope: "project:abc", complete: true, missingReasons: [], readAt: "2026-11-19T00:00:00Z" };
  if (path === "agent/task/run") return { sessionId: "s1", text: "已完成" };
  throw new Error(`unexpected path ${path}`);
}

test("recent 校验所需能力、目录范围和会话结构，并按 ID 去重", async () => {
  const f = fixture();
  const page = await f.topics.recent(context, 50, new AbortController().signal);
  assert.deepEqual(page, {
    agentPlugin: "chatgpt", association: "binding-1",
    sessions: [
      { id: "s1", title: "第一话题", updatedAt: "2026-11-18T01:00:00Z" },
      { id: "s2", title: "第二话题" },
    ],
    complete: false, missingReasons: ["仅本地历史"], readAt: "2026-11-18T02:00:00Z",
  });
  assert.deepEqual(f.listed, [["chatgpt", "bridge.agentid.cn"]]);
});

test("read 只读取精确会话并校验消息角色、范围与分页游标", async () => {
  const f = fixture();
  const result = await f.topics.read(context, "native-session", 2, "cursor-in", new AbortController().signal);
  assert.deepEqual(result, {
    sessionId: "native-session", session: { id: "native-session", title: "只读会话" },
    turns: [{ id: "m1", role: "user", text: "电脑输入" }, { id: "m2", role: "assistant", text: "回答" }],
    nextCursor: "next-page", complete: false, missingReasons: [], readAt: "2026-11-19T00:00:00Z",
  });
  assert.deepEqual(f.calls[0], { path: "agent/task/read", params: { sessionId: "native-session", limit: 2, cursor: "cursor-in" } });

  const wrongId = fixture({ handle: async () => ({ session: { id: "other", title: "另一个会话" }, turns: [], scope: "scope", complete: true, missingReasons: [], readAt: "now" }) });
  await assert.rejects(wrongId.topics.read(context, "native-session", 2, undefined, new AbortController().signal), /身份|结构/);
  const invalidRole = fixture({ handle: async () => ({ session: { id: "native-session", title: "会话" }, turns: [{ role: "system", text: "内容" }], scope: "scope", complete: true, missingReasons: [], readAt: "now" }) });
  await assert.rejects(invalidRole.topics.read(context, "native-session", 2, undefined, new AbortController().signal), /消息结构/);
});

test("changes 按原生消息锚点读取，并严格校验重建状态与分片键", async () => {
  const f = fixture();
  const result = await f.topics.changes(context, "native-session", 5, "cursor-in", new AbortController().signal);
  assert.deepEqual(result.changes, [{ sourceId: "m1", blockIndex: 2, role: "user", text: "电脑输入" }]);
  assert.equal(result.cursor, "cursor-out");
  assert.deepEqual(f.calls[0], { path: "agent/session/changes", params: { sessionId: "native-session", limit: 5, cursor: "cursor-in" } });

  const reset = fixture({ handle: async () => ({ session: { id: "native-session", title: "会话" }, changes: [], cursor: "", hasMore: false, resetRequired: true, truncatedBefore: false, scope: "scope", complete: false, missingReasons: ["需重建"], readAt: "now" }) });
  assert.equal((await reset.topics.changes(context, "native-session", 5, "cursor-in", new AbortController().signal)).resetRequired, true);
  const invalid = fixture({ handle: async () => ({ session: { id: "native-session", title: "会话" }, changes: [{ sourceId: "m1", blockIndex: -1, role: "user", text: "输入" }], cursor: "cursor", hasMore: false, resetRequired: false, truncatedBefore: false, scope: "scope", complete: true, missingReasons: [], readAt: "now" }) });
  await assert.rejects(invalid.topics.changes(context, "native-session", 5, undefined, new AbortController().signal), /增量消息结构/);
});

test("recent 拒绝缺少范围或超过请求数量的目录", async () => {
  const withoutScope = fixture({ handle: async () => ({ sessions: [], complete: true, missingReasons: [], readAt: "now" }) });
  await assert.rejects(withoutScope.topics.recent(context, 1, new AbortController().signal), /范围|结构/);
  const tooMany = fixture({ handle: async () => ({
    sessions: [{ id: "one", title: "一" }, { id: "two", title: "二" }], scope: "all", complete: true, missingReasons: [], readAt: "now",
  }) });
  await assert.rejects(tooMany.topics.recent(context, 1, new AbortController().signal), /数量|结构/);
});

test("Codex 话题目录读取全部分页，保留全部已加载线程", async () => {
  const cursors: unknown[] = [];
  const f = fixture({ handle: async (_path, params) => {
    const cursor = (params as any).cursor; cursors.push(cursor);
    return { sessions: [{ id: cursor ? "thread-2" : "thread-1", title: cursor ? "二" : "一" }], scope: "loaded", complete: Boolean(cursor),
      missingReasons: [], readAt: "2026-11-23T01:00:00Z", ...(cursor ? {} : { nextCursor: "page-2" }) };
  } });
  const page = await f.topics.recent({ ...context, agentPlugin: "codex-tunnel" }, 1, new AbortController().signal);
  assert.deepEqual(page.sessions.map(item => item.id), ["thread-1", "thread-2"]);
  assert.deepEqual(cursors, [undefined, "page-2"]);
  assert.equal(page.complete, true);
});

test("Claude 话题目录读取全部分页并拦截重复游标", async () => {
  const cursors: unknown[] = [];
  const f = fixture({ handle: async (_path, params) => {
    const cursor = (params as any).cursor; cursors.push(cursor);
    return { sessions: [{ id: cursor ? "thread-2" : "thread-1", title: cursor ? "二" : "一" }], scope: "loaded", complete: Boolean(cursor),
      missingReasons: [], readAt: "2026-11-23T01:00:00Z", ...(cursor ? {} : { nextCursor: "page-2" }) };
  } });
  const page = await f.topics.recent({ ...context, agentPlugin: "cc-tunnel" }, 1, new AbortController().signal);
  assert.deepEqual(page.sessions.map(item => item.id), ["thread-1", "thread-2"]);
  assert.deepEqual(cursors, [undefined, "page-2"]);
  assert.equal(page.complete, true);
  const repeated = fixture({ handle: async () => ({ sessions: [], scope: "loaded", complete: false, missingReasons: [], readAt: "now", nextCursor: "same" }) });
  await assert.rejects(repeated.topics.recent({ ...context, agentPlugin: "cc-tunnel" }, 1, new AbortController().signal), /重复/);
});

test("run 为每个话题连续切换和发送，其它 Ability 调用不能插入两步之间", async () => {
  let releaseFirst!: () => void;
  const firstRun = new Promise<void>(resolve => { releaseFirst = resolve; });
  const order: string[] = [];
  let active = "";
  const f = fixture({ handle: async (path, params) => {
    const target = (params as any).sessionId ?? (params as any).task;
    order.push(`${path}:${target}`);
    if (path === "agent/task/run" && (params as any).task === "A") await firstRun;
    if (path === "agent/task/switch") { active = String(target); return { sessionId: active, title: active }; }
    return { sessionId: active, text: "完成" };
  } });
  const runA = f.topics.run(context, "topic-a", "A", new AbortController().signal);
  await new Promise<void>(resolve => setImmediate(resolve));
  const runB = f.topics.run(context, "topic-b", "B", new AbortController().signal);
  const callC = f.topics.call(context, "agent/task/switch", { sessionId: "topic-c" }, new AbortController().signal);
  releaseFirst();
  await Promise.all([runA, runB, callC]);
  assert.deepEqual(order, [
    "agent/task/switch:topic-a", "agent/task/run:A",
    "agent/task/switch:topic-b", "agent/task/run:B",
    "agent/task/switch:topic-c",
  ]);
});

test("create 连续新建和首轮执行，允许临时句柄转换但拒绝永久 ID 串线", async () => {
  for (const temporary of [true, false]) {
    const f = fixture({ available: [...paths, "agent/task/new"], handle: async path => path.endsWith("/new")
      ? { sessionId: temporary ? "workbuddy-pending:first" : "real-first", title: "新任务" }
      : { sessionId: "real-first", text: "首轮完成" } });
    const result = await f.topics.create(context, "首轮", new AbortController().signal, () => {}, () => {});
    assert.equal(result.sessionId, "real-first");
    assert.deepEqual(f.calls.map(item => item.path), ["agent/task/new", "agent/task/run"]);
  }
  const mismatched = fixture({ available: [...paths, "agent/task/new"], handle: async path => path.endsWith("/new")
    ? { sessionId: "real-first", title: "新任务" } : { sessionId: "other", text: "错误结果" } });
  await assert.rejects(mismatched.topics.create(context, "首轮", new AbortController().signal, () => {}, () => {}), /身份/);
});

test("豆包新建因草稿明确拒绝时保留未启动错误码，首轮错误仍按结果未知处理", async () => {
  for (const path of ["agent/task/new", "agent/task/run"]) {
    const f = fixture({ available: [...paths, "agent/task/new"], handle: async current => {
      if (current === path) throw new Error("豆包输入框含有未发送内容，不能新建会话");
      return { sessionId: "native-first", title: "新任务" };
    } });
    await assert.rejects(f.topics.create({ ...context, agentPlugin: "doubao" }, "首轮", new AbortController().signal, () => {}, () => {}), error => {
      assert.equal((error as { code?: string }).code, path.endsWith("/new") ? "NATIVE_TASK_NOT_STARTED" : undefined);
      return true;
    });
    assert.equal(f.calls.filter(call => call.path === "agent/task/run").length, path.endsWith("/new") ? 0 : 1);
  }
});

test("豆包新版草稿错误码只在新建前恢复，首轮和其它插件不会重置", async () => {
  for (const agentPlugin of ["doubao", "chatgpt"]) for (const path of ["agent/task/new", "agent/task/run"]) {
    const f = fixture({ available: [...paths, "agent/task/new"], handle: async current => {
      if (current === path) throw Object.assign(new Error("豆包草稿备份或清理未完成，尚未新建或发送：本地备份失败"), { code: "DOUBAO_DRAFT_PENDING" });
      return { sessionId: "native-first", title: "新任务" };
    } });
    await assert.rejects(f.topics.create({ ...context, agentPlugin }, "首轮", new AbortController().signal, () => {}, () => {}), error => {
      assert.equal((error as { code?: string }).code, agentPlugin === "doubao" && path.endsWith("/new") ? "NATIVE_TASK_NOT_STARTED" : "DOUBAO_DRAFT_PENDING");
      return true;
    });
    assert.equal(f.calls.filter(call => call.path === "agent/task/run").length, path.endsWith("/new") ? 0 : 1);
  }
});

test("create 对无效句柄、无原生 ID 和取消不重复新建，也不误发首轮", async () => {
  const invalid = fixture({ available: [...paths, "agent/task/new"], handle: async () => ({ sessionId: "", title: "空句柄" }) });
  await assert.rejects(invalid.topics.create(context, "首轮", new AbortController().signal, () => {}, () => {}), /有效会话句柄/);
  assert.equal(invalid.calls.length, 1);
  const temporary = fixture({ available: [...paths, "agent/task/new"], handle: async path => path.endsWith("/new")
    ? { sessionId: "doubao-pending:first", title: "新任务" } : { sessionId: "doubao-pending:first", text: "无真实 ID" } });
  await assert.rejects(temporary.topics.create(context, "首轮", new AbortController().signal, () => {}, () => {}), /真实原生/);
  const controller = new AbortController();
  const cancelled = fixture({ available: [...paths, "agent/task/new"], handle: async () => { controller.abort(); return { sessionId: "real", title: "新任务" }; } });
  await assert.rejects(cancelled.topics.create(context, "首轮", controller.signal, () => {}, () => {}));
  assert.equal(cancelled.calls.length, 1);
});

test("call 共享队列并保留宿主确认回调和过期时间", async () => {
  const f = fixture({ awaitBeforeStart: true });
  let beforeStart = 0;
  await f.topics.call(context, "agent/task/switch", { sessionId: "topic-a" }, new AbortController().signal, undefined, () => { beforeStart++; }, 1234567890);
  assert.equal(f.invocations[0].expiresAt, 1234567890);
  assert.equal(beforeStart, 1);
});

test("call 等待异步宿主启动前校验后再调用 Agent", async () => {
  let release!: () => void, enter!: () => void, handled = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const f = fixture({ awaitBeforeStart: true, handle: async () => { handled = true; return {}; } });
  try {
    const pending = f.topics.call(context, "agent/task/switch", { sessionId: "topic-a" }, new AbortController().signal, undefined, async () => { enter(); await gate; });
    await entered;
    assert.equal(handled, false);
    release();
    await pending;
    assert.equal(handled, true);
  } finally { release(); }
});

test("call 保留宿主启动前拒绝的错误码", async () => {
  const f = fixture({ handle: async () => { await f.invocations.at(-1)?.beforeStart?.(); return {}; } });
  await assert.rejects(f.topics.call(context, "agent/task/switch", { sessionId: "topic-a" }, new AbortController().signal,
    undefined, () => { throw Object.assign(new Error("管理会话已失效"), { code: "confirmation_unavailable" }); }),
  error => (error as { code?: string }).code === "confirmation_unavailable");
});

test("原生调用在宿主排队期间取消后，启动前回调拒绝实际执行", async () => {
  let release!: () => void, enter!: () => void, finish!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const finished = new Promise<void>(resolve => { finish = resolve; });
  let executed = false;
  const f = fixture({ handle: async (path, params) => {
    enter();
    await blocked;
    try {
      await f.invocations.at(-1)?.beforeStart?.();
      executed = true;
      return defaultResult(path, params);
    } finally { finish(); }
  } });
  const controller = new AbortController();
  const running = f.topics.run(context, "s1", "执行", controller.signal);
  void running.catch(() => undefined);
  await entered;
  controller.abort();
  release();
  await finished;
  await assert.rejects(running);
  assert.equal(executed, false);
});

test("能力发现期间授权变化时，不执行原生切换", async () => {
  let release!: () => void, started!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { started = resolve; });
  let authorized = true;
  const f = fixture({ list: async () => { started(); await blocked; return paths; } });
  const running = f.topics.run(context, "s1", "执行", new AbortController().signal, () => {
    if (!authorized) throw new Error("Owner 已变化");
  });
  await entered;
  authorized = false;
  release();
  await assert.rejects(running, /Owner 已变化/);
  assert.deepEqual(f.calls, []);
});

test("宿主排队后绑定变化时，启动前同步 guard 拒绝原生任务", async () => {
  let release!: () => void, entered!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  let bound = true, executed = false;
  const f = fixture({ handle: async (path, params) => {
    entered();
    await blocked;
    await f.invocations.at(-1)?.beforeStart?.();
    executed = true;
    return defaultResult(path, params);
  } });
  const running = f.topics.run(context, "s1", "执行", new AbortController().signal, undefined, () => {
    if (!bound) throw Object.assign(new Error("Agent 绑定已变化"), { code: "provider_invalidated" });
  });
  await started;
  bound = false;
  release();
  await assert.rejects(running, /绑定已变化/);
  assert.equal(executed, false);
});

test("run 在切换结果 ID 不匹配时拒绝发送任务", async () => {
  const f = fixture({ handle: async path => path === "agent/task/switch" ? { sessionId: "other", title: "其他话题" } : { sessionId: "topic-a", text: "不应执行" } });
  await assert.rejects(f.topics.run(context, "topic-a", "执行", new AbortController().signal), /身份|话题/);
  assert.deepEqual(f.calls.map(item => item.path), ["agent/task/switch"]);
});

test("run 校验任务返回 ID、正文及附件结构", async () => {
  const f = fixture({ handle: async (path, params) => path === "agent/task/switch"
    ? { sessionId: (params as any).sessionId, title: "话题" }
    : { sessionId: "other", text: "错误会话的结果" } });
  await assert.rejects(f.topics.run(context, "topic-a", "执行", new AbortController().signal), /身份|话题/);
});

test("run 接受契约内附件并拒绝超长正文、超量附件和未知字段", async () => {
  const attachment = { owner_aid: "owner.agentid.cn", object_key: "docs/result.txt", filename: "result.txt", content_type: "text/plain", size_bytes: 1, sha256: "a".repeat(64) };
  const success = fixture({ handle: async (path, params) => path === "agent/task/switch"
    ? { sessionId: (params as any).sessionId, title: "话题" }
    : { sessionId: "topic-a", text: "完成", attachments: [attachment] } });
  const result = await success.topics.run(context, "topic-a", "执行", new AbortController().signal);
  assert.deepEqual(result, { sessionId: "topic-a", text: "完成", attachments: [attachment] });
  assert.deepEqual(success.calls[1].params, { task: "执行" });

  for (const [invalid, message] of [
    [{ sessionId: "topic-a", text: "x".repeat(60_001) }, /任务结果|大小/],
    [{ sessionId: "topic-a", text: "完成", attachments: Array.from({ length: 9 }, () => attachment) }, /结构|大小|附件/],
    [{ sessionId: "topic-a", text: "完成", attachments: [{ ...attachment, secret: "未知" }] }, /结构|大小|附件/],
    [{ sessionId: "topic-a", text: "完成", extra: "未知" }, /结构|大小|附件/],
  ]) {
    const f = fixture({ handle: async (path, params) => path === "agent/task/switch"
      ? { sessionId: (params as any).sessionId, title: "话题" } : invalid });
    await assert.rejects(f.topics.run(context, "topic-a", "执行", new AbortController().signal), message as RegExp);
  }
});

test("缺少 recent、switch 或 run 能力时用中文错误拒绝", async () => {
  const f = fixture({ available: ["agent/task/recent", "agent/task/switch"] });
  await assert.rejects(f.topics.recent(context, 50, new AbortController().signal), /缺少.*能力/);
  assert.deepEqual(await f.topics.capabilities(context, new AbortController().signal), { create: false, recent: true, read: false, changes: false, switch: true, run: false });
});

test("调用拒绝不完整上下文，guard 发现绑定变化后不发送任务", async () => {
  const f = fixture();
  await assert.rejects(f.topics.recent({ ...context, callerAid: undefined }, 50, new AbortController().signal), /Peer|调用者|对端/);
  let checks = 0;
  await assert.rejects(f.topics.run(context, "topic-a", "执行", new AbortController().signal, () => {
    if (++checks === 3) throw new Error("绑定已变化");
  }), /绑定已变化/);
  assert.deepEqual(f.calls.map(item => item.path), ["agent/task/switch"]);
});

test("取消中的调用等原 Ability 完成后释放队列", async () => {
  let finishSwitch!: () => void;
  let switchStarted!: () => void;
  const started = new Promise<void>(resolve => { switchStarted = resolve; });
  const blocked = new Promise<void>(resolve => { finishSwitch = resolve; });
  const order: string[] = [];
  const f = fixture({ handle: async (path, params) => {
    order.push(path);
    if (path === "agent/task/switch" && (params as any).sessionId === "topic-a") {
      switchStarted();
      await blocked;
    }
    if (path === "agent/task/switch") return { sessionId: (params as any).sessionId, title: "话题" };
    return { sessionId: "topic-a", text: "完成" };
  } });
  const controller = new AbortController();
  const run = f.topics.run(context, "topic-a", "执行", controller.signal);
  void run.catch(() => undefined);
  await started;
  controller.abort();
  const queued = f.topics.call(context, "agent/task/switch", { sessionId: "topic-b" }, new AbortController().signal);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(order, ["agent/task/switch"]);
  finishSwitch();
  await assert.rejects(run);
  await queued;
  assert.deepEqual(order, ["agent/task/switch", "agent/task/switch"]);
});


test("原生能力转发同一执行上下文和取消信号，并拒绝等待期间替换上下文", async () => {
  const aunExecution = Object.freeze({ providerAid: context.providerAid, callerAid: context.callerAid, requestId: "native-call" });
  const ctx: any = { ...context, aunExecution };
  const stop = new AbortController();
  const f = fixture();
  await f.topics.call(ctx, "agent/task/switch", { sessionId: "s1" }, stop.signal);
  assert.equal(f.invocations[0].signal, stop.signal);
  assert.equal(f.invocations[0].aunExecution, aunExecution);
  const changed = fixture({ list: async () => { ctx.aunExecution = Object.freeze({ ...aunExecution, requestId: "changed" }); return paths; } });
  await assert.rejects(changed.topics.call(ctx, "agent/task/switch", { sessionId: "s1" }, stop.signal), /上下文或绑定关联已变化/);
  assert.equal(changed.calls.length, 0);
});

test("WorkBuddy 等待确认后释放原话题队列，确认沿用原会话", async () => {
  let selected = "";
  const f = fixture({ handle: async (path, value) => {
    const params = value as Record<string, string>;
    if (path === "agent/task/switch") {
      selected = params.sessionId!;
      return { sessionId: selected, title: "原话题" };
    }
    assert.equal(path, "agent/task/run");
    return { sessionId: selected, text: params.task === "生成视频" ? "确认消费积分？\n1. 确认\n2. 拒绝" : "视频已生成" };
  } });
  const ctx = { ...context, agentPlugin: "workbuddy" };
  const signal = new AbortController().signal;
  const first = f.topics.run(ctx, "member-topic", "生成视频", signal);
  const continued = f.topics.run(ctx, "member-topic", "1", signal);
  assert.match((await first).text, /确认消费积分/);
  assert.equal((await continued).text, "视频已生成");
  assert.deepEqual(f.calls, [
    { path: "agent/task/switch", params: { sessionId: "member-topic" } },
    { path: "agent/task/run", params: { task: "生成视频" } },
    { path: "agent/task/switch", params: { sessionId: "member-topic" } },
    { path: "agent/task/run", params: { task: "1" } },
  ]);
});

for (const agentPlugin of ["workbuddy", "qwenwork", "doubao"]) test(`${agentPlugin} 结构化交互继续原调用且保持桌面 FIFO，普通后续任务等到续传完成`, async () => {
  let resolveChoice!: (value: any) => void, entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const interaction = { interactionId: "interaction-one", revision: "revision-one", sessionId: "native-one", prompt: "确认？", options: [{ optionId: "native-yes", label: "确认" }] };
  const f = fixture({ available: [...paths, "agent/session/interaction/respond"], handle: async (path, raw) => {
    const params = raw as any;
    if (path === "agent/task/switch") return { sessionId: params.sessionId, title: "任务" };
    if (path === "agent/session/interaction/respond") return { sessionId: "native-one", text: "原任务已继续" };
    return { sessionId: params.task === "原任务" ? "native-one" : "native-two", text: "待确认", ...(params.task === "原任务" ? { interaction } : {}) };
  } });
  const ctx = { ...context, agentPlugin, onInteraction: async (result: any) => {
    assert.deepEqual(result.interaction, interaction); entered();
    return new Promise<any>(resolve => { resolveChoice = resolve; });
  } };
  const signal = new AbortController().signal;
  const first = f.topics.run(ctx, "native-one", "原任务", signal);
  await waiting;
  const second = f.topics.run({ ...context, agentPlugin }, "native-two", "后续任务", signal);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.calls.filter(call => call.path === "agent/task/run").length, 1);
  resolveChoice({ requestId: "original", interactionId: "interaction-one", revision: "revision-one", sessionId: "native-one", optionId: "native-yes", responseId: "response-one" });
  assert.equal((await first).text, "原任务已继续");
  await second;
  assert.deepEqual(f.calls.map(call => call.path), ["agent/task/switch", "agent/task/run", "agent/session/interaction/respond", "agent/task/switch", "agent/task/run"]);
  assert.equal((f.calls[1].params as any).interactionMode, "task-bound");
});

test("豆包声明交互回复能力时，AUN 将授权选择绑定回原任务", async () => {
  const interaction = { interactionId: "doubao-ask-one", revision: "revision-one", sessionId: "native-one", prompt: "创建豆包虚拟桌面需要授权，是否继续？", options: [
    { optionId: "allow", label: "允许本次" }, { optionId: "reject", label: "拒绝" },
  ] };
  const f = fixture({ available: [...paths, "agent/session/interaction/respond"], handle: async (path, raw) => {
    const params = raw as any;
    if (path === "agent/task/switch") return { sessionId: params.sessionId, title: "原话题" };
    if (path === "agent/session/interaction/respond") return { sessionId: "native-one", text: "授权后原任务已继续" };
    return { sessionId: "native-one", text: "等待授权", interaction };
  } });
  const result = await f.topics.run({ ...context, agentPlugin: "doubao", onInteraction: async value => {
    assert.deepEqual(value.interaction, interaction);
    return { requestId: "original", interactionId: interaction.interactionId, revision: interaction.revision,
      sessionId: interaction.sessionId, optionId: "allow", responseId: "response-one" };
  } }, "native-one", "生成文档", new AbortController().signal);
  assert.equal(result.text, "授权后原任务已继续");
  assert.equal((f.calls[1].params as any).interactionMode, "task-bound");
  assert.deepEqual(f.calls.map(call => call.path), ["agent/task/switch", "agent/task/run", "agent/session/interaction/respond"]);
});


test("原请求中断越过普通任务队列，但仍核验能力、权限和结果", async () => {
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { started = resolve; });
  const f = fixture({ available: [...paths, "agent/task/interrupt"], handle: async path => {
    if (path === "agent/task/switch") return { sessionId: "native-one", title: "原话题" };
    if (path === "agent/task/run") { started(); await gate; return { sessionId: "native-one", text: "已中断" }; }
    assert.equal(path, "agent/task/interrupt");
    release();
    return { sessionId: "native-one", interrupted: true };
  } });
  const signal = new AbortController().signal;
  const running = f.topics.run(context, "native-one", "慢任务", signal);
  try {
    await entered;
    assert.deepEqual(await f.topics.interrupt(context, "original", signal, () => {}), { sessionId: "native-one", interrupted: true });
    assert.deepEqual(f.calls.map(call => call.path), ["agent/task/switch", "agent/task/run", "agent/task/interrupt"]);
    await assert.rejects(f.topics.interrupt(context, "original", signal, () => { throw new Error("权限撤销"); }), /权限撤销/);
    await assert.rejects(fixture().topics.interrupt(context, "original", signal, () => {}), /缺少所需能力/);
    await assert.rejects(fixture({ available: ["agent/task/interrupt"], handle: async () => ({ sessionId: "", interrupted: true }) }).topics.interrupt(context, "original", signal, () => {}), /未返回/);
  } finally { release(); await running; }
});

test("原生任务的每次执行独立签发请求上下文，不在选择阶段消费", async () => {
  const issued: unknown[] = [];
  const f = fixture({ issue: (_id, input) => {
    const execution = Object.freeze({ ...input }); issued.push(execution);
    return execution as import("../src-ts/agent").AunExecutionContext;
  } });
  const ctx = { ...context, requestId: "original" };
  for (const text of ["原任务", "补充"]) await f.topics.run(ctx, "s1", text, new AbortController().signal);
  assert.equal(issued.length, 2);
  assert.equal(f.invocations[0].aunExecution, undefined);
  assert.equal(f.invocations[1].aunExecution, issued[0]);
  assert.equal(f.invocations[2].aunExecution, undefined);
  assert.equal(f.invocations[3].aunExecution, issued[1]);
  assert.notEqual(issued[0], issued[1]);
});
