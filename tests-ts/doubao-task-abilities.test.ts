import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import type { PluginAbilityInvocation } from "../src-ts/plugin";
import { DoubaoPlugin } from "../src-ts/plugins/doubao";
import { DoubaoCdpClient } from "../src-ts/plugins/doubao/cdp-client";

async function fixture() {
  let blank = "", sequence = 0, changedResponse = false;
  const sessions = [{ id: "101", title: "历史任务", messages: [], truncated: false }, { id: "102", title: "另一个任务", messages: [], truncated: false }];
  const sent: Array<{ task: string; id: string }> = [];
  const changes: string[] = [];
  const client = {
    connect: async () => undefined, close: async () => undefined, connected: () => true,
    direct: async () => "不应使用旧入口",
    createSession: async () => { blank = `blank-${++sequence}`; changes.push("new"); },
    blankTaskToken: async (_create = false) => blank || undefined,
    listHistory: async (_cursor: string | undefined, limit: number) => ({ conversations: sessions.slice(0, limit), complete: true, missingReasons: [] }),
    readHistory: async (id: string) => ({ conversationId: id, messages: [{ id: "message-1", role: "assistant" as const, text: "真实正文", time: "2026-11-10T10:00:00Z" }], hasMore: false, complete: true, missingReasons: [] }),
    complete: async (task: string, signal?: AbortSignal, _attachments?: unknown[], conversationId = "", expectedBlankToken?: string, onMessage?: PluginAbilityInvocation["onMessage"]) => {
      signal?.throwIfAborted();
      if (expectedBlankToken && blank !== expectedBlankToken) throw new Error("豆包空白任务绑定失效");
      const id = conversationId || String(200 + sequence);
      if (!conversationId) { sessions.push({ id, title: "新任务", messages: [], truncated: false }); blank = ""; }
      sent.push({ task, id });
      await onMessage?.("真实", { delta: true });
      await onMessage?.("回复", { delta: true });
      return { text: "真实回复", sessionId: changedResponse ? "999" : id };
    },
  };
  const plugin = new DoubaoPlugin(client);
  const context = { config: {} };
  await plugin.activate(context);
  return { plugin, context, client, sessions, sent, changes, invalidate: () => { blank = ""; }, changedResponse: () => { changedResponse = true; },
    call: async (action: string, params: unknown = {}, callerAid = "peer.agentid.cn", providerAid = "doubao.agentid.cn", signal = new AbortController().signal) => {
      const ability = plugin.abilities.find(ability => ability.definition.path === `agent/task/${action}`);
      assert.ok(ability, `缺少 ${action} 能力`);
      return await ability.handler(params, { providerAid, callerAid, path: ability.definition.path, signal } as PluginAbilityInvocation) as any;
    },
    close: () => plugin.deactivate(),
  };
}

test("豆包原生能力首轮和原会话续聊均透传流式差量回调", async () => {
  const f = await fixture();
  try {
    const ability = f.plugin.abilities.find(item => item.definition.path === "agent/task/run")!;
    const chunks: Array<{ text: string; delta?: boolean }> = [];
    const context: PluginAbilityInvocation = {
      providerAid: "doubao.agentid.cn", callerAid: "peer.agentid.cn", path: ability.definition.path,
      signal: new AbortController().signal,
      onMessage: async (text, options) => { chunks.push({ text, delta: options?.delta }); },
    };
    await f.call("new");
    for (const task of ["首轮", "原会话续聊"]) {
      assert.equal((await ability.handler({ task }, context) as { sessionId: string }).sessionId, "201");
      assert.deepEqual(chunks.splice(0), [{ text: "真实", delta: true }, { text: "回复", delta: true }]);
    }
    assert.deepEqual(f.sent.map(item => item.id), ["201", "201"]);
  } finally { await f.close(); }
});

test("豆包 recent/read 读取原生历史且不切换或发送", async () => {
  const f = await fixture();
  try {
    assert.deepEqual(f.plugin.abilities.map(ability => ability.definition.path), ["agent/status/readiness", ...["run", "recent", "read", "switch", "new"].map(action => `agent/task/${action}`), "agent/chat/run", "agent/image/generate", "agent/video/generate", "agent/document/generate", "agent/task/interrupt", "agent/session/interaction/respond"]);
    assert.equal((await f.call("recent", { limit: 1 })).sessions[0].id, "101");
    const body = await f.call("read", { sessionId: "101" });
    assert.equal(body.turns[0].text, "真实正文");
    assert.equal(body.scope, "persisted");
    assert.deepEqual(f.sent, []);
    assert.deepEqual(f.changes, []);
  } finally { await f.close(); }
});

test("豆包授权响应校验认证调用者，沿用原会话并交付后续附件", async () => {
  const f = await fixture();
  const interaction = { interactionId: "ask-one", revision: "version-one", sessionId: "201", prompt: "创建豆包虚拟桌面", options: [{ optionId: "allow", label: "允许本次" }] };
  let continued = 0, waiting = false;
  try {
    f.client.complete = async (...args: any[]) => {
      assert.deepEqual(args[6], { mode: "task-bound" });
      return { text: "等待授权", sessionId: "201", interaction };
    };
    Object.assign(f.client, { pendingInteractionSessionId: () => waiting ? "201" : undefined, respondInteraction: async () => {
      continued++;
      return { text: "文档已生成", sessionId: "201", attachments: [{ kind: "file", filename: "result.docx", contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", data: new Uint8Array([1, 2]) }] };
    } });
    await f.call("new");
    assert.deepEqual((await f.call("run", { task: "生成文档", interactionMode: "task-bound" })).interaction, interaction);
    waiting = true;
    const ability = f.plugin.abilities.find(item => item.definition.path === "agent/session/interaction/respond")!;
    assert.ok(ability);
    const response = { requestId: "original", interactionId: interaction.interactionId, revision: interaction.revision, sessionId: interaction.sessionId, optionId: "allow", responseId: "answer-one" };
    const context: PluginAbilityInvocation = { providerAid: "doubao.agentid.cn", callerAid: "peer.agentid.cn", path: ability.definition.path, signal: new AbortController().signal,
      uploadAttachments: async items => items.map(item => ({ owner_aid: "doubao.agentid.cn", object_key: "document-one", filename: item.filename, content_type: item.contentType, size_bytes: item.data.length, sha256: "a".repeat(64) })) };
    for (const changes of [{ callerAid: "other.agentid.cn" }, { providerAid: "other.agentid.cn" }]) await assert.rejects(ability.handler(response, { ...context, ...changes }), /调用者/);
    assert.equal(continued, 0);
    const result = await ability.handler(response, context) as any;
    assert.equal(result.sessionId, "201");
    assert.equal(result.attachments[0].filename, "result.docx");
    await assert.rejects(ability.handler(response, context), /失效|调用者/);
    assert.equal(continued, 1);
  } finally { await f.close(); }
});

test("豆包 switch 只选择精确原生历史供 run 续聊并隔离 Provider 与 Peer", async () => {
  const f = await fixture();
  try {
    assert.deepEqual(await f.call("switch", { sessionId: "101" }), { sessionId: "101", title: "历史任务" });
    assert.equal((await f.call("run", { task: "继续历史" })).sessionId, "101");
    await f.call("run", { task: "其他 Peer" }, "other.agentid.cn");
    await f.call("run", { task: "其他 Provider" }, "peer.agentid.cn", "other.agentid.cn");
    assert.equal((await f.call("run", { task: "原 Peer 继续" })).sessionId, "101");
    assert.deepEqual(f.sent.map(item => item.id), ["101", "201", "202", "101"]);
    assert.deepEqual(f.changes, ["new", "new"]);
    const definition = f.plugin.abilities.find(ability => ability.definition.path === "agent/task/switch")!.definition;
    assert.match(definition.summary, /不改变桌面/);
  } finally { await f.close(); }
});

test("豆包 new 返回空白临时句柄且首轮 run 更新为原生 ID", async () => {
  const f = await fixture();
  try {
    const created = await f.call("new");
    assert.match(created.sessionId, /^doubao-pending:/);
    assert.match(created.title, /临时|尚未/);
    assert.equal(f.sent.length, 0);
    const first = await f.call("run", { task: "首条任务" });
    assert.equal(first.sessionId, "201");
    assert.equal((await f.call("run", { task: "继续任务" })).sessionId, "201");
    assert.deepEqual(f.changes, ["new"]);
  } finally { await f.close(); }
});

test("豆包有效空白任务拒绝 switch 且保留原 Peer 的首轮选择", async () => {
  const f = await fixture();
  try {
    await f.call("switch", { sessionId: "102" }, "other.agentid.cn");
    await f.call("new");
    await assert.rejects(f.call("switch", { sessionId: "101" }), /空白.*绑定/);
    await assert.rejects(f.call("switch", { sessionId: "102" }, "other.agentid.cn"), /空白.*绑定/);
    await assert.rejects(f.call("run", { task: "其他选择不能绕过占用" }, "other.agentid.cn"), /空白.*绑定/);
    assert.equal((await f.call("run", { task: "仍在原空白任务首轮" })).sessionId, "201");
    assert.deepEqual(f.sent.map(item => item.id), ["201"]);
    await f.call("switch", { sessionId: "101" });
    assert.equal((await f.call("run", { task: "首轮后可选择历史" })).sessionId, "101");
  } finally { await f.close(); }
});

test("豆包新建结果交回共享契约时取消也会释放无主占用", async () => {
  const f = await fixture();
  try {
    const controller = new AbortController();
    const adapter = (f.plugin as any).taskAbilities.adapter;
    const select = adapter.select;
    adapter.select = async (...args: any[]) => { const result = await select(...args); controller.abort(new Error("选择保存前取消")); return result; };
    await assert.rejects(f.call("new", {}, "peer.agentid.cn", "doubao.agentid.cn", controller.signal), /选择保存前取消/);
    adapter.select = select;
    assert.equal((await f.call("run", { task: "取消后恢复独立执行" })).sessionId, "202");
  } finally { await f.close(); }
});

test("豆包读取空白令牌期间取消不会留下无主占用", async () => {
  const f = await fixture();
  try {
    const controller = new AbortController();
    const blankTaskToken = f.client.blankTaskToken;
    f.client.blankTaskToken = async create => { const token = await blankTaskToken(create); controller.abort(new Error("取消新建")); return token; };
    await assert.rejects(f.call("new", {}, "peer.agentid.cn", "doubao.agentid.cn", controller.signal), /取消新建/);
    f.client.blankTaskToken = blankTaskToken;
    assert.equal((await f.call("run", { task: "取消后独立执行" })).sessionId, "202");
    assert.deepEqual(f.sent.map(item => item.id), ["202"]);
  } finally { await f.close(); }
});

test("豆包无选择的首轮失败不会留下 pending 占用", async () => {
  const f = await fixture();
  try {
    const complete = f.client.complete;
    f.client.complete = async () => { throw new Error("提交前失败"); };
    await assert.rejects(f.call("run", { task: "本轮失败" }), /提交前失败/);
    f.client.complete = complete;
    assert.match((await f.call("new")).sessionId, /^doubao-pending:/);
    assert.equal((await f.call("run", { task: "下一轮可以执行" })).sessionId, "202");
  } finally { await f.close(); }
});

test("豆包失效空白令牌拒绝旧选择且允许其他 Peer 新建", async () => {
  const f = await fixture();
  try {
    const previous = await f.call("new");
    f.invalidate();
    const replacement = await f.call("new", {}, "other.agentid.cn");
    assert.notEqual(replacement.sessionId, previous.sessionId);
    await assert.rejects(f.call("run", { task: "旧句柄不能接管新空白页" }), /空白|失效/);
    assert.equal((await f.call("run", { task: "新所有者执行" }, "other.agentid.cn")).sessionId, "202");
    assert.deepEqual(f.sent.map(item => item.id), ["202"]);
  } finally { await f.close(); }
});

test("豆包空白页失效、任务消失和回复身份变化均明确拒绝", async () => {
  const f = await fixture();
  try {
    await f.call("new");
    f.invalidate();
    await assert.rejects(f.call("run", { task: "不能发到变更后的页面" }), /空白|失效/);
    assert.equal(f.sent.length, 0);
    await f.call("switch", { sessionId: "101" });
    f.sessions.shift();
    await assert.rejects(f.call("run", { task: "不能重建消失任务" }), /不存在|无法确认/);
    assert.equal(f.sent.length, 0);
    await f.call("switch", { sessionId: "102" });
    f.changedResponse();
    await assert.rejects(f.call("run", { task: "不能交付其他会话结果" }), /身份|标识/);
  } finally { await f.close(); }
});

test("豆包任务重载清除选择且缺少可靠空白守卫时拒绝 new", async () => {
  const f = await fixture();
  try {
    await f.call("switch", { sessionId: "101" });
    await f.plugin.deactivate();
    await f.plugin.activate(f.context);
    assert.notEqual((await f.call("run", { task: "重载后独立运行" })).sessionId, "101");
    delete (f.client as any).blankTaskToken;
    const before = f.changes.length;
    await assert.rejects(f.call("new"), /安全|空白|不支持/);
    assert.equal(f.changes.length, before);
  } finally { await f.close(); }
});

test("豆包客户端空白令牌检测同一页面及用户交互且不因恢复空白而复活", async () => {
  const client = new DoubaoCdpClient() as any;
  const handlers = new Map<string, () => void>();
  const input = { innerText: "" };
  const page: any = { window: {}, location: { pathname: "/chat" }, document: {
    querySelector: () => input,
    querySelectorAll: () => [],
    addEventListener: (event: string, handler: () => void) => handlers.set(event, handler),
    removeEventListener: (event: string) => handlers.delete(event),
  }, MutationObserver: class { observe() {} disconnect() {} }, crypto: { randomUUID: () => "native-blank-token" } };
  client.connect = async () => undefined;
  client.evaluate = async (expression: string) => runInNewContext(expression, page);
  await client.createSession();
  const token = await client.blankTaskToken(true);
  assert.equal(typeof token, "string");
  assert.equal(await client.blankTaskToken(), token);
  input.innerText = "暂存草稿";
  assert.equal(await client.blankTaskToken(), undefined);
  input.innerText = "";
  assert.equal(await client.blankTaskToken(), undefined);
  await client.blankTaskToken(true);
  handlers.get("pointerdown")?.();
  assert.equal(await client.blankTaskToken(), undefined);
  assert.equal(await client.blankTaskToken(), undefined);
  const nextToken = await client.blankTaskToken(true);
  const evaluate = client.evaluate;
  client.evaluate = async (expression: string) => {
    if (expression.includes("const guard = window.__mab_doubao_blank_task")) handlers.get("pointerdown")?.();
    return evaluate(expression);
  };
  await assert.rejects(client.complete("不能发送到已变更页面", undefined, undefined, "", nextToken), /空白任务绑定失效/);
  assert.equal(page.window.__mab_doubao_request_id, undefined);
});

test("豆包中断能力只接收原运行任务的认证请求，完成后不能再取消", async () => {
  const f = await fixture();
  let started!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  let cancelled = 0;
  const run = f.plugin.abilities.find(item => item.definition.path === "agent/task/run")!;
  const context = { providerAid: "doubao.agentid.cn", callerAid: "peer.agentid.cn", path: run.definition.path, signal: new AbortController().signal,
    aunExecution: { providerAid: "doubao.agentid.cn", callerAid: "peer.agentid.cn", requestId: "original" } } as PluginAbilityInvocation;
  f.client.complete = async () => { started(); await gate; return { text: "中断前的正文", sessionId: "201" }; };
  Object.assign(f.client, { interrupt: async () => { cancelled++; release(); return { sessionId: "201", interrupted: true }; } });
  const running = run.handler({ task: "原任务" }, context);
  try {
    await entered;
    await assert.rejects(f.call("interrupt", { requestId: "other-request" }), /原请求|调用者/);
    await assert.rejects(f.call("interrupt", { requestId: "original" }, "other.agentid.cn"), /原请求|调用者/);
    await assert.rejects(f.call("interrupt", { requestId: "original" }, "peer.agentid.cn", "other.agentid.cn"), /原请求|调用者/);
    assert.equal(cancelled, 0);
    assert.deepEqual(await f.call("interrupt", { requestId: "original" }), { sessionId: "201", interrupted: true });
    await running;
    await assert.rejects(f.call("interrupt", { requestId: "original" }), /原请求|调用者/);
    assert.equal(cancelled, 1);
  } finally { release(); await running; await f.close(); }
});
