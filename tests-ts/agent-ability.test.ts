import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import type { Plugin, PluginAbility } from "../src-ts/plugin";
import { WorkbuddyPlugin } from "../src-ts/plugins/workbuddy";
import { QwenworkPlugin } from "../src-ts/plugins/qwenwork";
import { DoubaoPlugin } from "../src-ts/plugins/doubao";
import { ZcodePlugin } from "../src-ts/plugins/zcode";
import { DshPlugin } from "../src-ts/plugins/dsh";
import { DshChromePlugin } from "../src-ts/plugins/dsh-chrome";
import { ChatgptPlugin } from "../src-ts/plugins/chatgpt";
import { ClaudeCliPlugin } from "../src-ts/plugins/claude-cli";
import { CodexCliPlugin } from "../src-ts/plugins/codex-cli";
import { HermesPlugin } from "../src-ts/plugins/hermes";
import type { AgentRequest } from "../src-ts/agent";
import { createTaskAbility } from "../src-ts/plugins/agent-task-ability";

const agents = [
  ["workbuddy", "WorkBuddy", () => new WorkbuddyPlugin()],
  ["qwenwork", "千问办公", () => new QwenworkPlugin()],
  ["doubao", "豆包", () => new DoubaoPlugin()],
  ["zcode", "ZCode", () => new ZcodePlugin()],
  ["dsh", "DSH", () => new DshPlugin()],
  ["dsh-chrome", "DSH Chrome", () => new DshChromePlugin()],
  ["chatgpt", "ChatGPT", () => new ChatgptPlugin()],
  ["hermes", "Hermes Desktop", () => new HermesPlugin()],
] as const;

// 任务管理及具体入口按插件逐项声明，避免把名称前缀当成能力契约。
const taskManagementAbilities: Readonly<Record<string, readonly string[]>> = {
  workbuddy: ["agent/task/recent", "agent/task/read", "agent/task/switch", "agent/task/new", "agent/chat/run", "agent/image/generate", "agent/document/generate", "agent/session/interaction/respond"],
  qwenwork: ["agent/task/recent", "agent/task/read", "agent/task/switch", "agent/task/new", "agent/chat/run", "agent/image/generate", "agent/document/generate", "agent/skill/open", "agent/session/interaction/respond"],
  doubao: ["agent/task/recent", "agent/task/read", "agent/task/switch", "agent/task/new", "agent/chat/run", "agent/image/generate", "agent/video/generate", "agent/document/generate", "agent/task/interrupt", "agent/session/interaction/respond"],
  zcode: ["agent/task/recent", "agent/task/read", "agent/task/switch", "agent/task/new", "agent/chat/run", "agent/image/generate", "agent/document/generate"],
  dsh: ["agent/task/recent", "agent/task/read", "agent/task/switch", "agent/task/new", "agent/chat/run", "agent/document/generate"],
  "dsh-chrome": ["agent/task/recent", "agent/task/read", "agent/task/switch", "agent/task/new", "agent/chat/run"],
  chatgpt: ["agent/task/recent", "agent/task/read", "agent/task/switch", "agent/task/new", "agent/chat/run", "agent/image/generate", "agent/document/generate"],
  hermes: ["agent/task/recent", "agent/task/read", "agent/task/switch", "agent/task/new", "agent/chat/run"],
};

for (const [id, name, create] of agents) {
  test(`${name} 的任务能力保留文字契约、逐次确认和参数校验`, async t => {
    let plugin = create();
    if (plugin instanceof ZcodePlugin) {
      const inactive = plugin.abilities.find(item => item.definition.path === "agent/task/run")!;
      await assert.rejects(inactive.handler({ task: "不能执行" }, { providerAid: "test.agentid.cn", path: "agent/task/run", signal: new AbortController().signal }), /ZCode 插件尚未激活/);
      const active = new ZcodePlugin({ client: { connect: async () => undefined, close() {}, connected: () => true, direct: async () => { throw new Error("参数校验不应执行任务"); } } });
      const { mkdtemp, rm } = await import("node:fs/promises");
      const { join } = await import("node:path");
      const { tmpdir } = await import("node:os");
      const dataDir = await mkdtemp(join(tmpdir(), "ability-zcode-contract-"));
      t.after(async () => { await active.deactivate("stop"); await rm(dataDir, { recursive: true, force: true }); });
      await active.activate({ config: { autoStart: false }, dataDir, logger: { info() {}, warn() {}, error() {} }, http: { register() {}, unregister() {} }, callPlugin: async () => { throw new Error("参数校验不应转交任务"); }, pluginStatus: () => "ready" });
      plugin = active;
    }
    const ability = plugin.abilities.find(item => item.definition.path === "agent/task/run");
    assert.ok(ability, `${name} 缺少任务能力`);
    assert.equal(ability.definition.contract_revision, ["workbuddy", "zcode", "qwenwork", "doubao"].includes(id) ? "5" : "3");
    assert.equal(ability.definition.auth_required, true);
    assert.equal(ability.definition.require_confirm, true);
    assert.ok(ability.definition.effects.includes("code.execute"));
    assert.ok(ability.definition.effects.includes("data.egress"));
    assert.deepEqual(ability.definition.result_schema.required, ["text", "sessionId"]);
    const context = { providerAid: "test.agentid.cn", path: ability.definition.path, signal: new AbortController().signal };
    for (const params of [{}, { task: " " }, { task: 1 }, { task: "任务", sessionId: "本机旧会话" }, { task: "x".repeat(20_001) }]) {
      await assert.rejects(ability.handler(params, context), /任务参数/);
    }
    const cancelled = new AbortController(); cancelled.abort(new Error("调用取消"));
    await assert.rejects(ability.handler({ task: "不能执行" }, { ...context, signal: cancelled.signal }), /调用取消/);
  });
}

for (const [name, create] of [["Claude CLI", () => new ClaudeCliPlugin()], ["Codex CLI", () => new CodexCliPlugin()]] as const) {
  test(`${name} 的任务能力调用真实入口并隔离会话`, async () => {
    const plugin: Pick<Plugin, "handle" | "abilities"> = create();
    assert.deepEqual(plugin.abilities?.map(ability => ability.definition.path), ["agent/task/run"]);
    const ability = plugin.abilities?.find(item => item.definition.path === "agent/task/run");
    assert.ok(ability, `${name} 缺少任务能力`);
    const requests: AgentRequest[] = [];
    plugin.handle = async request => { requests.push(request); return { text: "真实回复", sessionId: "后端内部 ID" }; };
    const context = { providerAid: "test.agentid.cn", path: ability.definition.path, signal: new AbortController().signal };
    assert.deepEqual(await ability.handler({ task: "查询上海天气" }, context), { text: "真实回复" });
    await ability.handler({ task: "第二次调用" }, context);
    assert.notEqual(requests[0].sessionId, requests[1].sessionId);
    assert.equal(requests[0].newSession, true);
    assert.equal(requests[0].signal, context.signal);
    assert.equal(requests[0].management, undefined);
    assert.equal(ability.definition.auth_required, true);
    assert.equal(ability.definition.require_confirm, true);
    assert.ok(ability.definition.effects.includes("code.execute"));
    assert.ok(ability.definition.effects.includes("data.egress"));
    for (const params of [{}, { task: " " }, { task: 1 }, { task: "任务", sessionId: "本机旧会话" }, { task: "x".repeat(20_001) }]) {
      await assert.rejects(ability.handler(params, context), /任务参数/);
    }
    assert.equal(requests.length, 2);
    const cancelled = new AbortController(); cancelled.abort(new Error("调用取消"));
    await assert.rejects(ability.handler({ task: "不能执行" }, { ...context, signal: cancelled.signal }), /调用取消/);
    assert.equal(requests.length, 2);
    plugin.handle = async () => { throw new Error("后端执行失败"); };
    await assert.rejects(ability.handler({ task: "任务" }, context), /后端执行失败/);
    plugin.handle = async () => ({ text: "" });
    await assert.rejects(ability.handler({ task: "任务" }, context), /未返回文字或附件/);
    plugin.handle = async () => ({ text: "已生成", images: [{ data: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), filename: "图.png", contentType: "image/png" }] });
    await assert.rejects(ability.handler({ task: "生成图片" }, context), /附件上传/);
    const reference = { owner_aid: context.providerAid, object_key: "shared/image.png", filename: "图.png", content_type: "image/png", size_bytes: 8, sha256: "a".repeat(64) };
    const result = await ability.handler({ task: "生成图片" }, { ...context, uploadAttachments: async () => [reference] }) as { text: string; attachments: unknown[] };
    assert.deepEqual(result.attachments, [reference]);
    assert.equal(result.text, "已生成");
  });
}

test("千问任务能力逐次新建会话，排队期间取消的任务不触及桌面", async () => {
  const calls: string[] = [];
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const plugin = new QwenworkPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true, send: async () => ({ text: "不用" }),
    createSession: async () => { calls.push("new"); },
    direct: async (task: string) => { calls.push(task); if (task === "first") await gate; return "实际回复"; },
  } });
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dataDir = await mkdtemp(join(tmpdir(), "ability-qwen-"));
  await plugin.activate({ config: { autoStart: false }, dataDir, logger: { info() {}, error() {} } });
  const ability = plugin.abilities.find(item => item.definition.path === "agent/task/run")!;
  const controller = new AbortController();
  const context = { providerAid: "test.agentid.cn", path: "agent/task/run", signal: new AbortController().signal };
  try {
    const first = ability.handler({ task: "first" }, context);
    while (!calls.includes("first")) await new Promise(resolve => setImmediate(resolve));
    const cancelled = ability.handler({ task: "cancelled" }, { ...context, signal: controller.signal });
    controller.abort(new Error("排队取消"));
    await assert.rejects(cancelled, /排队取消/);
    finish(); await first;
    await ability.handler({ task: "second" }, context);
    assert.deepEqual(calls, ["new", "first", "new", "second"]);
  } finally { finish(); await plugin.deactivate("stop"); await rm(dataDir, { recursive: true, force: true }); }
});

test("ChatGPT 任务能力新建隔离会话，任务内容不会触发历史快捷命令", async () => {
  const calls: string[] = [];
  let id = 0;
  let active = { id: "用户旧会话", host: "h", title: "私有历史" };
  const plugin = new ChatgptPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    listSessions: async () => [active], activeSession: async () => active,
    switchSession: async session => { active = session; },
    createSession: async () => { active = { id: `new-${++id}`, host: "h", title: "独立任务" }; return active; },
    direct: async task => { calls.push(`${active.id}:${task}`); return "模型实际回复"; },
  } });
  await plugin.activate({ config: {}, logger: { info() {}, warn() {}, error() {} } });
  const ability = plugin.abilities.find(item => item.definition.path === "agent/task/run")!;
  const context = { providerAid: "test.agentid.cn", path: "agent/task/run", signal: new AbortController().signal };
  try {
    assert.deepEqual(await ability.handler({ task: "最近任务" }, context), { text: "模型实际回复", sessionId: JSON.stringify(["h", "new-1"]) });
    await ability.handler({ task: "切换会话：私有历史" }, context);
    assert.deepEqual(calls, ["new-1:最近任务", "new-2:切换会话：私有历史"]);
  } finally { await plugin.deactivate(); }
});

test("豆包任务能力隔离服务端会话，旧传输不退回当前桌面对话", async () => {
  const calls: unknown[] = [];
  const client = {
    connect: async () => undefined, close: async () => undefined, connected: () => true,
    createSession: async () => { calls.push("new"); }, direct: async () => "不应调用",
    complete: async (_task: string, _signal?: AbortSignal, _attachments?: unknown, conversationId?: string) => { calls.push(conversationId); return { text: "新会话回复", sessionId: "12345" }; },
  };
  const plugin = new DoubaoPlugin(client);
  await plugin.activate({ config: {} });
  const context = { providerAid: "test.agentid.cn", path: "agent/task/run", signal: new AbortController().signal };
  try {
    await plugin.abilities.find(item => item.definition.path === "agent/task/run")!.handler({ task: "任务" }, context);
    assert.deepEqual(calls, ["new", ""]);
  } finally { await plugin.deactivate(); }
  const legacy = new DoubaoPlugin({ ...client, complete: undefined });
  await legacy.activate({ config: {} });
  try {
    await assert.rejects(legacy.abilities.find(item => item.definition.path === "agent/task/run")!.handler({ task: "任务" }, context), /不支持可验证原生任务执行/);
    assert.deepEqual(calls, ["new", ""]);
  } finally { await legacy.deactivate(); }
});

test("桌面 Agent 以同一最小契约声明 readiness，且只公开健康状态", async () => {
  for (const [id, name, create] of agents) {
    const plugin = create();
    const readiness = plugin.abilities?.find(ability => ability.definition.path === "agent/status/readiness");
    assert.ok(readiness, `${name} 缺少 readiness ability`);
    const paths = ["agent/status/readiness", "agent/task/run", ...taskManagementAbilities[id]];
    assert.deepEqual(plugin.abilities?.map(ability => ability.definition.path), paths, `${name} 禁用草稿不得进入能力列表`);

    const definition = readiness.definition;
    assert.equal(definition.name, "Agent 就绪状态");
    assert.equal(definition.contract_revision, "1");
    assert.deepEqual(definition.effects, ["state.read"]);
    assert.equal(definition.auth_required, true);
    assert.equal(definition.require_confirm, true);
    assert.equal(definition.idempotency, "keyed");
    assert.deepEqual(definition.allowed_modes, ["explicit"]);
    assert.equal(definition.aggregation, "none");
    assert.equal(definition.dedupe_retention_seconds, 3600);
    assert.deepEqual(definition.params_schema, {
      type: "object",
      properties: {},
      additionalProperties: false,
    });
    assert.deepEqual(definition.result_schema, {
      type: "object",
      required: ["status"],
      properties: { status: { type: "string", enum: ["ready", "degraded", "failed"] } },
      additionalProperties: false,
    });

    const context = { providerAid: "test.agentid.cn", path: definition.path, signal: new AbortController().signal };
    for (const status of ["ready", "degraded", "failed"] as const) {
      plugin.health = async () => ({
        status,
        message: "CDP 127.0.0.1:9228 C:\\private\\profile",
        details: { port: 9228, token: "secret", path: "C:\\private\\profile" },
      });
      assert.deepEqual(await readiness.handler({}, context), { status });
    }
    await assert.rejects(readiness.handler({ unexpected: true }, context), /参数必须为空对象/);
  }
});

for (const [id, create] of [
  ["doubao", () => new DoubaoPlugin()],
  ["qwenwork", () => new QwenworkPlugin()],
  ["dsh", () => new DshPlugin()],
  ["dsh-chrome", () => new DshChromePlugin()],
  ["zcode", () => new ZcodePlugin()],
  ["chatgpt", () => new ChatgptPlugin()],
] as const) {
  test(`${id} 的实际插件实例装配自身已启用的扩展能力`, async t => {
    const load = createRequire(__filename);
    const registry = load(`../src-ts/plugins/${id}/ability/generated/index.js`);
    const extension: PluginAbility = {
      definition: { ...create().abilities[0].definition, path: "agent/example/read" },
      handler: async () => ({}),
    };
    t.mock.method(registry, "createGeneratedAbilities", () => [extension]);
    if (id === "dsh-chrome") {
      const parentRegistry = load("../src-ts/plugins/dsh/ability/generated/index.js");
      t.mock.method(parentRegistry, "createGeneratedAbilities", () => [{ ...extension, definition: { ...extension.definition, path: "dsh/only/read" } }]);
    }
    const plugin = create();
    assert.deepEqual(plugin.abilities.map(ability => ability.definition.path), ["agent/status/readiness", "agent/example/read", "agent/task/run", ...taskManagementAbilities[id]]);
    assert.equal(plugin.abilities[1], extension);
    assert.deepEqual(await plugin.abilities[1].handler({}, { providerAid: "test.agentid.cn", path: extension.definition.path, signal: new AbortController().signal }), {});
  });
}
test("任务能力保留流式回调和正文空白，最终结果可以按已发送前缀去重", async () => {
  const chunks: string[] = [];
  const ability = createTaskAbility(async request => {
    await request.onMessage!("\n第一段", { delta: true });
    return { text: "\n第一段\n最终结果\n" };
  });
  const result = await ability.handler({ task: "分阶段输出" }, {
    providerAid: "test.agentid.cn", path: "agent/task/run", signal: new AbortController().signal,
    onMessage: async (text, options) => { assert.equal(options?.delta, true); chunks.push(text); },
  });
  assert.deepEqual(chunks, ["\n第一段"]);
  assert.deepEqual(result, { text: "\n第一段\n最终结果\n" });
});


test("任务能力保留宿主签发的 AUN 执行上下文引用", async () => {
  const aunExecution = Object.freeze({ providerAid: "desktop.agentid.cn", callerAid: "peer.agentid.cn", requestId: "current-call" });
  let forwarded: AgentRequest | undefined;
  const ability = createTaskAbility(async request => { forwarded = request; return { text: "完成" }; });
  await ability.handler({ task: "协作任务" }, { providerAid: aunExecution.providerAid, path: ability.definition.path, signal: new AbortController().signal, aunExecution } as any);
  assert.equal((forwarded as any).aunExecution, aunExecution);
});
