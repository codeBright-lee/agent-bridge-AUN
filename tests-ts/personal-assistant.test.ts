import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelSessions } from "../src-ts/channel-sessions";
import { AgentOperationError } from "../src-ts/agent";
import { PersonalAssistantPlugin, personalAssistantManifest } from "../src-ts/plugins/personal-assistant";
import { cliModelCompletion } from "../src-ts/plugins/personal-assistant/claude-cli-model";
import { executeTool, parseToolArguments, toolDefinitions } from "../src-ts/plugins/personal-assistant/tools";

const management = {
  listAgents: async () => [{ id: "qwenwork", displayName: "千问办公", status: "ready", available: true, reason: "", capabilities: ["chat"], aids: ["qwen.agentid.cn"], callable: true }],
  callAgent: async (_id: string, task: string) => ({ text: `已处理：${task}` }),
  listAunIdentities: async () => ({ identities: [] }),
  createAunIdentity: async () => ({ status: "created" }),
  bindAunIdentity: async () => ({ status: "bound" }),
  runSessionCommand: async (command: string) => `执行：${command}`,
  summarizeToday: async () => ({ supported: true, text: "今天完成了任务。", sources: [], complete: true }),
};

test("个人助理历史只展示已完成用户与助理正文，默认十条并限制最多五十条", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "pa-session-history-"));
  const plugin = new PersonalAssistantPlugin();
  const key = createHash("sha256").update("personal-assistant\0openai\0one").digest("hex");
  const history = Array.from({ length: 15 }, (_, i) => [
    { role: "user", content: `用户消息-${i}` },
    { role: "assistant", content: "中间步骤不展示", tool_calls: [{ id: `call-${i}`, type: "function", function: { name: "agents_list", arguments: '{"内部参数":"不展示"}' } }] },
    { role: "tool", tool_call_id: `call-${i}`, name: "agents_list", content: "内部工具结果不展示" },
    { role: "assistant", content: `最终回复-${i}` },
  ]).flat();
  try {
    await writeFile(join(dataDir, "model-sessions.json"), JSON.stringify({ [key]: history }));
    await plugin.activate({ dataDir, config: { allowedPeers: ["*"], allowedAgents: [] } } as never);
    assert.deepEqual(plugin.sessionOperations, ["new", "history", "delete", "status"]);
    const recent = await plugin.controlSession({ operation: "history", sessionId: "one" });
    assert.match(recent.text, /仅.*本地.*保留.*已完成/);
    assert.match(recent.text, /用户消息-14/);
    assert.doesNotMatch(recent.text, /用户消息-9\b|最终回复-9\b|中间步骤|内部参数|内部工具结果|tool_calls|system/);
    assert.equal((recent.text.match(/(?:用户消息|最终回复)-\d+/g) ?? []).length, 10);
    const one = await plugin.controlSession({ operation: "history", sessionId: "one", limit: 1 });
    assert.match(one.text, /最终回复-14/);
    assert.doesNotMatch(one.text, /用户消息-/);
    const all = await plugin.controlSession({ operation: "history", sessionId: "one", limit: 999 });
    assert.equal((all.text.match(/(?:用户消息|最终回复)-\d+/g) ?? []).length, 20);
    assert.match(all.text, /最近 50 条/);
    assert.match((await plugin.controlSession({ operation: "history", sessionId: "other" })).text, /没有.*历史/);
  } finally { await plugin.deactivate("stop"); await rm(dataDir, { recursive: true, force: true }); }
});

test("个人助理控制接口删除与模型调用使用相同会话键，重载后不再带入旧上下文", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "pa-session-delete-"));
  const prompts: any[] = [];
  const plugin = new PersonalAssistantPlugin({ fetch: async (_input, init) => {
    prompts.push(JSON.parse(String(init?.body)).messages);
    return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "已处理" } }] }));
  } });
  const context = { dataDir, config: { endpoint: "https://example.test/v1/chat/completions", model: "test", allowedPeers: ["*"], allowedAgents: [] } };
  try {
    await plugin.activate(context as never);
    await plugin.handle({ task: "待删记号", sessionId: "one", management } as never);
    await plugin.handle({ task: "保留记号", sessionId: "two", management } as never);
    assert.match((await plugin.controlSession({ operation: "history", sessionId: "one" })).text, /待删记号/);
    await plugin.controlSession({ operation: "delete", sessionId: "one" });
    await plugin.deactivate("reload");
    await plugin.activate(context as never);
    await plugin.handle({ task: "删除后继续", sessionId: "one", management } as never);
    assert.doesNotMatch(JSON.stringify(prompts.at(-1)), /待删记号/);
    assert.match((await plugin.controlSession({ operation: "history", sessionId: "two" })).text, /保留记号/);
  } finally { await plugin.deactivate("stop"); await rm(dataDir, { recursive: true, force: true }); }
});

test("切换模型来源并重载后删除同会话全部本地历史且保留其它会话", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "pa-delete-all-providers-"));
  const plugin = new PersonalAssistantPlugin({ fetch: async () => new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "已处理" } }] })) });
  const providers = [
    { modelProvider: "openai", endpoint: "https://example.test/v1/chat/completions", model: "test" },
    { modelProvider: "codex-cli" },
    { modelProvider: "plugin", modelPlugin: "arbitrary-model-one" },
    { modelProvider: "plugin", modelPlugin: "arbitrary-model-two" },
  ];
  const activate = (config: typeof providers[number]) => plugin.activate({
    dataDir, config: { ...config, allowedPeers: ["*"], allowedAgents: [] }, modelInputGuard: true,
    callPlugin: async () => ({ text: JSON.stringify({ role: "assistant", content: "已处理", tool_calls: [] }) }),
    callModelProvider: async () => ({ text: "已处理" }),
  } as never);
  try {
    for (const [index, provider] of providers.entries()) {
      await activate(provider);
      await plugin.handle({ task: `待删除来源-${index}`, sessionId: "one", management } as never);
      await plugin.handle({ task: `保留来源-${index}`, sessionId: "two", management } as never);
      const history = await plugin.controlSession({ operation: "history", sessionId: "one" });
      assert.equal((history.text.match(/待删除来源-\d/g) ?? []).length, 1, "各模型来源历史仍独立");
      await plugin.deactivate("reload");
    }
    await activate(providers.at(-1)!);
    await plugin.controlSession({ operation: "delete", sessionId: "one" });
    await plugin.deactivate("reload");
    const persisted = await readFile(join(dataDir, "model-sessions.json"), "utf8");
    assert.doesNotMatch(persisted, /待删除来源-/);
    for (const [index, provider] of providers.entries()) {
      await activate(provider);
      assert.match((await plugin.controlSession({ operation: "history", sessionId: "one" })).text, /没有.*历史/);
      assert.match((await plugin.controlSession({ operation: "history", sessionId: "two" })).text, new RegExp(`保留来源-${index}`));
      await plugin.deactivate("reload");
    }
  } finally { await plugin.deactivate("stop"); await rm(dataDir, { recursive: true, force: true }); }
});

test("旧版不可归属历史仍可读取，无法确认全删时保留原文件并明确报错", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "pa-delete-legacy-owner-"));
  const plugin = new PersonalAssistantPlugin();
  const key = (provider: string, sessionId: string) => createHash("sha256").update(`personal-assistant\0${provider}\0${sessionId}`).digest("hex");
  const turn = (content: string) => [{ role: "user", content }, { role: "assistant", content: "旧回复" }];
  const raw = JSON.stringify({ [key("openai", "one")]: turn("当前旧记录"), [key("unknown-plugin", "one")]: turn("旧来源记录"), [key("unknown-plugin", "two")]: turn("别人旧记录") });
  try {
    const file = join(dataDir, "model-sessions.json");
    await writeFile(file, raw);
    await plugin.activate({ dataDir, config: { allowedPeers: ["*"], allowedAgents: [] } } as never);
    assert.match((await plugin.controlSession({ operation: "history", sessionId: "one" })).text, /当前旧记录/);
    await assert.rejects(() => plugin.controlSession({ operation: "delete", sessionId: "one" }), /旧版.*归属.*未删除/);
    assert.equal(await readFile(file, "utf8"), raw);
    assert.match((await plugin.controlSession({ operation: "history", sessionId: "one" })).text, /当前旧记录/);
  } finally { await plugin.deactivate("stop"); await rm(dataDir, { recursive: true, force: true }); }
});

test("旧版当前来源历史在成功续聊后迁移归属，随后换来源也能全删", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "pa-migrate-legacy-owner-"));
  const prompts: any[] = [];
  const plugin = new PersonalAssistantPlugin({ fetch: async (_input, init) => {
    prompts.push(JSON.parse(String(init?.body)).messages);
    return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "已处理" } }] }));
  } });
  const key = createHash("sha256").update("personal-assistant\0openai\0one").digest("hex");
  try {
    const file = join(dataDir, "model-sessions.json");
    await writeFile(file, JSON.stringify({ [key]: [{ role: "user", content: "迁移前旧记录" }, { role: "assistant", content: "旧回复" }] }));
    await plugin.activate({ dataDir, config: { endpoint: "https://example.test/v1/chat/completions", model: "test", allowedPeers: ["*"], allowedAgents: [] } } as never);
    await plugin.handle({ task: "继续旧会话", sessionId: "one", management } as never);
    assert.match(JSON.stringify(prompts[0]), /迁移前旧记录/);
    await plugin.deactivate("reload");
    await plugin.activate({ dataDir, config: { modelProvider: "plugin", modelPlugin: "new-arbitrary-provider", allowedPeers: ["*"], allowedAgents: [] }, callModelProvider: async () => ({ text: "已处理" }) } as never);
    await plugin.handle({ task: "新来源记录", sessionId: "one", management } as never);
    await plugin.controlSession({ operation: "delete", sessionId: "one" });
    assert.doesNotMatch(await readFile(file, "utf8"), /迁移前旧记录|继续旧会话|新来源记录/);
  } finally { await plugin.deactivate("stop"); await rm(dataDir, { recursive: true, force: true }); }
});

test("存在不相关旧历史时新建会话仍能跨来源全删并保留旧文件记录", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "pa-new-delete-with-legacy-"));
  const plugin = new PersonalAssistantPlugin({ fetch: async () => new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "已处理" } }] })) });
  const oldKey = createHash("sha256").update("personal-assistant\0old-unknown-provider\0old-session").digest("hex");
  const oldHistory = [{ role: "user", content: "无关旧会话记录" }, { role: "assistant", content: "旧回复" }];
  const openai = { dataDir, config: { endpoint: "https://example.test/v1/chat/completions", model: "test", allowedPeers: ["*"], allowedAgents: [] } };
  const custom = { dataDir, config: { modelProvider: "plugin", modelPlugin: "another-custom-provider", allowedPeers: ["*"], allowedAgents: [] }, callModelProvider: async () => ({ text: "已处理" }) };
  try {
    const file = join(dataDir, "model-sessions.json");
    await writeFile(file, JSON.stringify({ [oldKey]: oldHistory }));
    await plugin.activate(openai as never);
    const created = await plugin.controlSession({ operation: "new", sessionId: "unused" });
    assert.ok(created.sessionId);
    await plugin.handle({ task: "新建来源一", sessionId: created.sessionId, newSession: true, management } as never);
    await plugin.deactivate("reload");
    await plugin.activate(custom as never);
    await plugin.handle({ task: "新建来源二", sessionId: created.sessionId, management } as never);
    await plugin.deactivate("reload");
    await plugin.activate(openai as never);
    await plugin.controlSession({ operation: "delete", sessionId: created.sessionId! });
    const persisted = await readFile(file, "utf8");
    assert.doesNotMatch(persisted, /新建来源[一二]/);
    assert.deepEqual(JSON.parse(persisted)[oldKey], oldHistory);
  } finally { await plugin.deactivate("stop"); await rm(dataDir, { recursive: true, force: true }); }
});

test("旧绑定的newSession标记不能把未知来源旧历史误认为完整归属", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "pa-legacy-new-flag-"));
  const plugin = new PersonalAssistantPlugin({ fetch: async () => new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "已处理" } }] })) });
  const key = (provider: string) => createHash("sha256").update(`personal-assistant\0${provider}\0one`).digest("hex");
  try {
    const file = join(dataDir, "model-sessions.json");
    await writeFile(file, JSON.stringify({ [key("openai")]: [{ role: "user", content: "旧记录" }, { role: "assistant", content: "旧答复" }], [key("unknown-provider")]: [{ role: "user", content: "未知来源旧记录" }, { role: "assistant", content: "旧答复" }] }));
    await plugin.activate({ dataDir, config: { endpoint: "https://example.test/v1/chat/completions", model: "test", allowedPeers: ["*"], allowedAgents: [] } } as never);
    await plugin.handle({ task: "继续旧绑定", sessionId: "one", newSession: true, management } as never);
    const before = await readFile(file, "utf8");
    await assert.rejects(() => plugin.controlSession({ operation: "delete", sessionId: "one" }), /旧版.*归属.*未删除/);
    assert.equal(await readFile(file, "utf8"), before);
  } finally { await plugin.deactivate("stop"); await rm(dataDir, { recursive: true, force: true }); }
});

test("个人助理状态只显示模型配置白名单，历史和删除无需已配置模型", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "pa-session-status-"));
  const plugin = new PersonalAssistantPlugin();
  try {
    await plugin.activate({ dataDir, config: { allowedPeers: ["*"], allowedAgents: [] } } as never);
    const unconfigured = await plugin.controlSession({ operation: "status", sessionId: "one" });
    assert.match(unconfigured.text, /模型.*未配置/);
    await plugin.controlSession({ operation: "delete", sessionId: "one" });
    await plugin.deactivate("reload");
    await plugin.activate({ dataDir, config: { modelProvider: "plugin", modelPlugin: "custom-model", model: "example-model", endpoint: "https://example.test/secret-path/chat/completions", apiKey: "private-key-never-show", allowedPeers: ["*"], allowedAgents: [] }, callModelProvider: async () => ({ text: "已处理" }) } as never);
    const configured = await plugin.controlSession({ operation: "status", sessionId: "one" });
    assert.match(configured.text, /custom-model/);
    assert.match(configured.text, /已配置/);
    assert.doesNotMatch(configured.text, /private-key-never-show|secret-path|https:\/\//);
  } finally { await plugin.deactivate("stop"); await rm(dataDir, { recursive: true, force: true }); }
});

test("模型完成后写历史期间取消不会留下本轮记录", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "pa-model-save-cancel-"));
  const plugin = new PersonalAssistantPlugin({ fetch: async () => new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "已处理" } }] })) });
  try {
    await plugin.activate({ dataDir, config: { endpoint: "https://example.test/v1/chat/completions", model: "test", allowedPeers: ["*"], allowedAgents: [] } } as never);
    await plugin.handle({ task: "已完成记号", sessionId: "one", management } as never);
    const file = join(dataDir, "model-sessions.json");
    const before = await readFile(file, "utf8");
    const controller = new AbortController();
    const original = fs.writeFile;
    t.mock.method(fs, "writeFile", async (...args: Parameters<typeof fs.writeFile>) => {
      await original(...args);
      if (String(args[0]).includes("model-sessions.json") && String(args[1]).includes("取消记号")) controller.abort(new Error("请求已停止"));
    });
    const result = await plugin.handle({ task: "取消记号", sessionId: "one", management, signal: controller.signal } as never);
    assert.match(result.text, /已取消/);
    assert.equal(await readFile(file, "utf8"), before);
    const history = await plugin.controlSession({ operation: "history", sessionId: "one" });
    assert.match(history.text, /已完成记号/);
    assert.doesNotMatch(history.text, /取消记号/);
  } finally { t.mock.restoreAll(); await plugin.deactivate("stop"); await rm(dataDir, { recursive: true, force: true }); }
});

test("个人助理 Agent 通配符贯通模型工具，不把全部允许误判为名单外", async () => {
  let round = 0;
  let listed = false;
  let called = false;
  const plugin = new PersonalAssistantPlugin({ fetch: async (_input, init) => {
    const messages = JSON.parse(String(init?.body)).messages;
    if (round++) {
      listed = messages.some((message: any) => message.role === "tool" && message.content.includes('"callable":true'));
      called = messages.some((message: any) => message.role === "tool" && message.content.includes("已处理：通配任务"));
    }
    return new Response(JSON.stringify({ choices: [{ message: round === 1 ? { role: "assistant", tool_calls: [
      { id: "list", type: "function", function: { name: "agents_list", arguments: "{}" } },
      { id: "call", type: "function", function: { name: "agents_call", arguments: JSON.stringify({ id: "qwenwork", task: "通配任务" }) } },
    ] } : { role: "assistant", content: "已完成" } }] }));
  } });
  try {
    await plugin.activate({ config: { endpoint: "https://example.test/v1/chat/completions", model: "test", allowedPeers: ["*"], allowedAgents: ["*"] } } as never);
    assert.equal((await plugin.health()).status, "ready");
    assert.equal((await plugin.handle({ task: "调用千问", management } as never)).text, "已完成");
    assert.ok(listed && called);
  } finally { await plugin.deactivate("stop"); }
});

test("个人助理经真实通道会话入口执行 /new 并隔离旧上下文", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "pa-channel-new-"));
  const prompts: any[] = [];
  const plugin = new PersonalAssistantPlugin({ fetch: async (_input, init) => {
    prompts.push(JSON.parse(String(init?.body)).messages);
    return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "已处理" } }] }));
  } });
  try {
    await plugin.activate({ dataDir, config: { endpoint: "https://example.test/v1/chat/completions", model: "test", allowedPeers: ["*"], allowedAgents: [] } } as never);
    const p = plugin as any;
    assert.ok(p.sessionOperations?.includes("new"));
    const sessions = new ChannelSessions(dataDir);
    const send = (text: string) => sessions.run({ channel: "aun", recipientId: "pa.agentid.cn", peerId: "devproj.agentid.cn", text, reply: async () => {} }, "personal-assistant", (sessionId, newSession) => plugin.handle({ task: text, sessionId, newSession, management } as never), request => p.controlSession(request));
    const first = await send("旧记号");
    assert.match((await send("/new")).text, /新会话/);
    const second = await send("新消息");
    assert.notEqual(first.logicalSessionId, second.logicalSessionId);
    assert.equal(prompts[1].length, 2);
    assert.doesNotMatch(JSON.stringify(prompts[1]), /旧记号/);
  } finally { await plugin.deactivate("stop"); await rm(dataDir, { recursive: true, force: true }); }
});

test("后续模型请求保留上轮管理工具调用及结果且失败轮次不写入历史", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "pa-tool-continuity-"));
  const prompts: any[] = [];
  let fail = false;
  const plugin = new PersonalAssistantPlugin({ fetch: async (_input, init) => {
    prompts.push(JSON.parse(String(init?.body)).messages);
    if (fail) throw new Error("请求失败");
    const message = prompts.length === 1
      ? { role: "assistant", content: null, tool_calls: [{ id: "call-1", type: "function", function: { name: "agents_call", arguments: '{"id":"workbuddy","task":"记住 PA_TOOL"}' } }] }
      : { role: "assistant", content: "已完成" };
    return new Response(JSON.stringify({ choices: [{ message }] }));
  } });
  try {
    await plugin.activate({ dataDir, config: { endpoint: "https://example.test/v1/chat/completions", model: "test", allowedPeers: ["*"], allowedAgents: ["workbuddy"] } } as never);
    await plugin.handle({ task: "调用 WorkBuddy 记住 PA_TOOL", sessionId: "one", management } as never);
    await plugin.handle({ task: "接着做", sessionId: "one", management } as never);
    assert.deepEqual(prompts[2].map((m: any) => m.role), ["system", "user", "assistant", "tool", "assistant", "user"]);
    assert.match(prompts[2][3].content, /PA_TOOL/);
    fail = true;
    await plugin.handle({ task: "失败输入", sessionId: "one", management } as never);
    fail = false;
    await plugin.handle({ task: "再次续聊", sessionId: "one", management } as never);
    assert.doesNotMatch(JSON.stringify(prompts.at(-1)), /失败输入/);
  } finally { await plugin.deactivate("stop"); await rm(dataDir, { recursive: true, force: true }); }
});

test("Claude 临时模型调用沿用个人助理历史，不依赖 CLI 持久会话", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "pa-claude-continuity-"));
  const prompts: any[] = [];
  const plugin = new PersonalAssistantPlugin();
  try {
    await plugin.activate({ dataDir, config: { modelProvider: "claude-cli", allowedPeers: ["*"], allowedAgents: [] }, modelInputGuard: true, callPlugin: async (_id: string, request: any) => {
      prompts.push(JSON.parse(request.task).messages);
      return { text: JSON.stringify({ role: "assistant", content: "记号 PA_CLAUDE", tool_calls: [] }) };
    } } as never);
    await plugin.handle({ task: "记住 PA_CLAUDE", sessionId: "one", management } as never);
    await plugin.handle({ task: "继续", sessionId: "one", management } as never);
    assert.deepEqual(prompts[1].map((m: any) => m.role), ["system", "user", "assistant", "user"]);
    assert.equal(prompts[1][1].content, "记住 PA_CLAUDE");
    await plugin.handle({ task: "另一位 Peer", sessionId: "two", management } as never);
    assert.equal(prompts[2].length, 2);
  } finally { await plugin.deactivate("stop"); await rm(dataDir, { recursive: true, force: true }); }
});

test("个人助理在同一 AUN 会话中恢复模型历史并隔离新会话", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "pa-session-memory-"));
  const requests: Array<{ messages: Array<{ role: string; content?: unknown }> }> = [];
  let answer = 0;
  const fetcher: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content?: unknown }> };
    requests.push(body);
    answer++;
    return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: answer === 1 ? "第一条记号 PA_FIRST" : answer === 2 ? "第二条已记住 PA_FIRST" : "新会话没有旧记号", tool_calls: [] } }] }), { status: 200 });
  };
  const context = { dataDir, config: { endpoint: "https://example.test/v1/chat/completions", model: "test", allowedPeers: [], allowedAgents: [] }, logger: { info() {}, warn() {}, error() {} }, http: { register: () => undefined, unregister() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready" };
  try {
    const first = new PersonalAssistantPlugin({ fetch: fetcher });
    await first.activate(context as never);
    assert.equal((await first.handle({ task: "记住 PA_FIRST", sessionId: "peer-thread", management } as never)).text, "第一条记号 PA_FIRST");
    await first.deactivate("reload");

    const resumed = new PersonalAssistantPlugin({ fetch: fetcher });
    await resumed.activate(context as never);
    assert.equal((await resumed.handle({ task: "请引用刚才的记号", sessionId: "peer-thread", management } as never)).text, "第二条已记住 PA_FIRST");
    assert.deepEqual(requests[1].messages.slice(-3).map(message => [message.role, message.content]), [["user", "记住 PA_FIRST"], ["assistant", "第一条记号 PA_FIRST"], ["user", "请引用刚才的记号"]]);
    assert.equal((await resumed.handle({ task: "新会话测试", sessionId: "peer-thread-new", management } as never)).text, "新会话没有旧记号");
    assert.deepEqual(requests[2].messages.slice(-2).map(message => [message.role, message.content]), [["system", requests[2].messages[0].content], ["user", "新会话测试"]]);
    await resumed.deactivate("stop");
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("个人助理保留工具调用历史并返回最终文本", async () => {
  const requests: unknown[] = [];
  const fetcher: typeof fetch = async (_input, init) => {
    requests.push(JSON.parse(String(init?.body)));
    const round = requests.length;
    const body = round === 1
      ? { choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "call-1", type: "function", function: { name: "agents_list", arguments: "{}" } }] }, finish_reason: "tool_calls" }] }
      : { choices: [{ message: { role: "assistant", content: "可用 Agent：千问办公" }, finish_reason: "stop" }] };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
  const plugin = new PersonalAssistantPlugin({ fetch: fetcher });
  await plugin.activate({ dataDir: "/tmp", config: { endpoint: "https://example.test/v1/chat/completions", model: "test", apiKey: "secret", allowedPeers: [], allowedAgents: [] }, logger: { info() {}, warn() {}, error() {} }, http: { register: () => undefined, unregister() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready" });
  const result = await plugin.handle({ task: "列出 Agent", management } as never);
  assert.equal(result.text, "可用 Agent：千问办公");
  assert.equal(requests.length, 2);
  const second = requests[1] as { messages: Array<{ role: string; tool_call_id?: string }> };
  assert.deepEqual(second.messages.slice(-2).map((message) => message.role), ["assistant", "tool"]);
  assert.equal(second.messages.at(-1)?.tool_call_id, "call-1");
});

test("个人助理复用 Claude CLI 默认模型并由管理接口执行自然语言工具调用", async () => {
  const plugin = new PersonalAssistantPlugin({ fetch: async () => { throw new Error("不应请求 HTTP 模型"); } });
  const requests: any[] = [];
  let executed = 0;
  await plugin.activate({ modelInputGuard: true, config: { modelProvider: "claude-cli", allowedPeers: ["devproj.agentid.cn"], allowedAgents: ["workbuddy"] }, logger: { info() {}, warn() {}, error() {} }, callPlugin: async (id: string, request: any) => {
    assert.equal(id, "claude-cli");
    assert.ok(request.modelResponseSchema);
    assert.equal(request.management, undefined);
    assert.equal(request.signal.aborted, false);
    const input = JSON.parse(request.task);
    requests.push(input);
    return { text: JSON.stringify(requests.length === 1
      ? { role: "assistant", content: null, tool_calls: [{ id: "claude-1", type: "function", function: { name: "agents_call", arguments: '{"id":"workbuddy","task":"测试任务"}' } }] }
      : { role: "assistant", content: "WorkBuddy 已完成测试任务", tool_calls: [] }) };
  } } as never);
  assert.equal((await plugin.health()).status, "ready");
  assert.equal((await plugin.health()).details?.modelConfigured, true);
  const result = await plugin.handle({ task: "请调用 WorkBuddy 处理测试任务", management: { ...management, callAgent: async (id: string, task: string) => { executed++; assert.equal(id, "workbuddy"); assert.equal(task, "测试任务"); return { text: "真实执行结果" }; } } } as never);
  assert.equal(result.text, "WorkBuddy 已完成测试任务");
  assert.equal(executed, 1);
  assert.equal(requests.length, 2);
  assert.match(requests[1].messages.at(-1).content, /真实执行结果/);
  assert.equal(requests[0].tools.find((tool: any) => tool.function.name === "aun_identity_create"), undefined);
  await plugin.deactivate("stop");
});

test("个人助理通过显式桌面模型来源生成并校验管理决策", async () => {
  const calls: Array<{ id: string; request: any }> = [];
  const plugin = new PersonalAssistantPlugin();
  await plugin.activate({ config: { modelProvider: "plugin", modelPlugin: "qwenwork", allowedPeers: [], allowedAgents: [] }, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => { throw new Error("不得退回普通 Agent 调用"); }, callModelProvider: async (id: string, request: any) => {
    calls.push({ id, request });
    return { text: JSON.stringify({ role: "assistant", content: "来自千问的模型回复", tool_calls: [] }) };
  } } as never);
  const result = await plugin.handle({ task: "只回答测试", sessionId: "aun-peer-thread" , management } as never);
  assert.equal(result.text, "来自千问的模型回复");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].id, "qwenwork");
  const firstPrompt = JSON.parse(calls[0].request.prompt);
  assert.equal(calls[0].request.prompt.includes("agents_call"), true);
  assert.match(firstPrompt.instructions, /只决定 content/);
  assert.match(firstPrompt.instructions, /responseSchema/);
  assert.match(firstPrompt.instructions, /不是.*原生工具/);
  assert.match(firstPrompt.instructions, /禁止直接调用/);
  assert.match(calls[0].request.sessionId, /^[a-f0-9]{64}$/);
  assert.equal(firstPrompt.responseSchema.required.includes("tool_calls"), true);
  assert.equal(firstPrompt.messages.at(-1).content, "只回答测试");
  assert.equal("management" in calls[0].request, false);
  assert.equal("onMessage" in calls[0].request, false);
});

test("个人助理可使用 Codex CLI 作为默认模型来源", async () => {
  let providerId = "";
  const plugin = new PersonalAssistantPlugin();
  await plugin.activate({ modelInputGuard: true, config: { modelProvider: "codex-cli", allowedPeers: [], allowedAgents: [] }, callPlugin: async (id: string, request: any) => {
    providerId = id;
    assert.ok(request.modelResponseSchema);
    return { text: JSON.stringify({ role: "assistant", content: "来自 Codex 的模型回复", tool_calls: [] }) };
  } } as never);
  assert.equal((await plugin.handle({ task: "只回答测试", management } as never)).text, "来自 Codex 的模型回复");
  assert.equal(providerId, "codex-cli");
  await plugin.deactivate("stop");
});

test("CLI 模型提示将宿主工具声明与原生工具隔离，并显式携带响应格式", async () => {
  const messages = [
    { role: "assistant", content: "No such tool available: ability_discover" },
    { role: "user", content: "请重新发现 209530905.agentid.cn 的能力" },
  ];
  for (const provider of ["claude-cli", "codex-cli"] as const) {
    const completion = cliModelCompletion(async (id, request) => {
      assert.equal(id, provider);
      const prompt = JSON.parse(request.task);
      assert.deepEqual(prompt.responseSchema, request.modelResponseSchema);
      assert.deepEqual(prompt.messages, messages);
      assert.match(prompt.instructions, /不是.*原生工具/);
      assert.match(prompt.instructions, /禁止直接调用/);
      assert.match(prompt.instructions, /宿主.*实际执行/);
      assert.match(prompt.instructions, /历史 assistant.*不是.*证据/);
      assert.ok(prompt.tools.some((tool: any) => tool.function.name === "ability_discover"));
      return { text: JSON.stringify({ role: "assistant", content: null, tool_calls: [{ id: "discover", type: "function", function: { name: "ability_discover", arguments: '{"providerAid":"209530905.agentid.cn"}' } }] }) };
    }, provider, 120_000);
    const decision = JSON.parse(await completion(messages, new AbortController().signal));
    assert.equal(decision.tool_calls[0].function.name, "ability_discover");
  }
});

test("通用模型来源返回纯文本时作为最终回复，不执行管理工具", async () => {
  const plugin = new PersonalAssistantPlugin();
  let executed = 0;
  await plugin.activate({ config: { modelProvider: "plugin", modelPlugin: "workbuddy", allowedPeers: [], allowedAgents: [] }, callModelProvider: async () => ({ text: "桌面模型的普通回答" }) } as never);
  const result = await plugin.handle({ task: "只回答测试", management: { ...management, listAgents: async () => { executed++; return []; } } } as never);
  assert.equal(result.text, "桌面模型的普通回答");
  assert.equal(executed, 0);
});

test("CLI 模型请求格式失败在回复和日志中说明具体原因", async () => {
  for (const provider of ["claude-cli", "codex-cli"]) {
    const reason = `${provider === "claude-cli" ? "Claude" : "Codex"} CLI 模型请求必须是包含 responseSchema 的 JSON 对象`;
    const logs: unknown[] = [];
    const plugin = new PersonalAssistantPlugin();
    await plugin.activate({ config: { modelProvider: "plugin", modelPlugin: provider, allowedPeers: [], allowedAgents: [] }, logger: { info() {}, warn: (_message: string, fields: unknown) => logs.push(fields), error() {} }, callModelProvider: async () => { throw new Error(reason); } } as never);
    try {
      const result = await plugin.handle({ task: "测试", management } as never);
      assert.ok(result.text.includes(reason));
      assert.ok(JSON.stringify(logs).includes(reason));
    } finally { await plugin.deactivate("stop"); }
  }
});

test("本机 OpenAI 兼容模型允许无密钥调用", async () => {
  let authorization: string | null = "未检查";
  const plugin = new PersonalAssistantPlugin({ fetch: async (_input, init) => {
    authorization = new Headers(init?.headers).get("authorization");
    return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "本地模型已回复" } }] }), { status: 200 });
  } });
  await plugin.activate({ config: { endpoint: "http://127.0.0.1:11434/v1/chat/completions", model: "local", allowedPeers: [], allowedAgents: [] }, logger: { info() {}, warn() {}, error() {} } } as never);
  assert.equal((await plugin.handle({ task: "测试", management } as never)).text, "本地模型已回复");
  assert.equal(authorization, null);
});

test("插件模型失败显示来源、阶段和底层错误码，日志不包含提示和凭据", async () => {
  const records: unknown[] = [];
  const plugin = new PersonalAssistantPlugin();
  await plugin.activate({ config: { modelProvider: "plugin", modelPlugin: "qwenwork", allowedPeers: [], allowedAgents: [] }, logger: { info: (_message: string, fields: unknown) => records.push(fields), warn: (_message: string, fields: unknown) => records.push(fields), error() {} }, callModelProvider: async (_id: string, request: any) => {
    throw new Error(`连接失败 token=secret-value ${request.prompt}`, { cause: Object.assign(new Error("连接被拒绝"), { code: "ECONNREFUSED" }) });
  } } as never);
  try {
    const result = await plugin.handle({ task: "此处是不能写入日志的用户任务", sessionId: "private-peer-thread", management } as never);
    assert.match(result.text, /qwenwork/);
    assert.match(result.text, /模型调用/);
    assert.match(result.text, /ECONNREFUSED/);
    assert.doesNotMatch(result.text, /secret-value|此处是不能写入日志的用户任务|private-peer-thread/);
    const log = JSON.stringify(records);
    assert.match(log, /requestId/);
    assert.match(log, /durationMs/);
    assert.doesNotMatch(log, /secret-value|此处是不能写入日志的用户任务|private-peer-thread/);
  } finally { await plugin.deactivate("stop"); }
});

test("插件模型的无效 JSON 决策在执行任一工具前被拒绝", async () => {
  let executed = 0;
  for (const raw of [JSON.stringify({ role: "assistant", content: {}, tool_calls: [] }), JSON.stringify({ role: "assistant", content: null, tool_calls: [
    { id: "good", type: "function", function: { name: "agents_list", arguments: "{}" } },
    { id: "bad", type: "function", function: { name: "agents_list", arguments: "{bad" } },
  ] })]) {
    const plugin = new PersonalAssistantPlugin();
    await plugin.activate({ config: { modelProvider: "plugin", modelPlugin: "doubao", allowedPeers: [], allowedAgents: [] }, callModelProvider: async () => ({ text: raw }) } as never);
    try {
      const result = await plugin.handle({ task: "查询", management: { ...management, listAgents: async () => { executed++; return []; } } } as never);
      assert.match(result.text, /doubao/);
      assert.match(result.text, /决策结构校验|工具参数校验/);
    } finally { await plugin.deactivate("stop"); }
  }
  assert.equal(executed, 0);
});

test("插件模型重复误报宿主工具不存在时停止纠正并返回具体阶段", async () => {
  let rounds = 0, executed = 0;
  const plugin = new PersonalAssistantPlugin();
  await plugin.activate({ config: { modelProvider: "plugin", modelPlugin: "claude-cli", allowedPeers: [], allowedAgents: [] }, callModelProvider: async () => ({ text: JSON.stringify(++rounds === 1
    ? { role: "assistant", content: null, tool_calls: [{ id: "list", type: "function", function: { name: "agents_list", arguments: "{}" } }] }
    : { role: "assistant", content: "Error: No such tool available: ability_request_get", tool_calls: [] }) }) } as never);
  try {
    const result = await plugin.handle({ task: "查询", management: { ...management, listAgents: async () => { executed++; return []; } } } as never);
    assert.match(result.text, /PA_MODEL_TOOL_ROUTING_FAILED/);
    assert.match(result.text, /模型工具路由/);
    assert.equal(rounds, 3);
    assert.equal(executed, 1);
  } finally { await plugin.deactivate("stop"); }
});

test("插件模型纠正后更换调用 ID 也不能再次派发业务", async () => {
  let rounds = 0, executed = 0;
  const plugin = new PersonalAssistantPlugin();
  await plugin.activate({ config: { modelProvider: "plugin", modelPlugin: "claude-cli", allowedPeers: [], allowedAgents: [] }, callModelProvider: async () => {
    rounds++;
    return { text: JSON.stringify(rounds === 2 ? { role: "assistant", content: "Error: No such tool available: ability_request_get", tool_calls: [] }
      : rounds <= 3 ? { role: "assistant", content: null, tool_calls: [{ id: `execute-${rounds}`, type: "function", function: { name: "agents_call", arguments: JSON.stringify({ id: "workbuddy", task: "生成文件" }) } }] }
      : { role: "assistant", content: "完成", tool_calls: [] }) };
  } } as never);
  try {
    const result = await plugin.handle({ task: "生成文件", management: { ...management, callAgent: async () => { executed++; return { text: "已发送" }; } } } as never);
    assert.match(result.text, /PA_MODEL_TOOL_ROUTING_FAILED/);
    assert.equal(rounds, 3);
    assert.equal(executed, 1);
  } finally { await plugin.deactivate("stop"); }
});

test("来源异常不能借任意错误文字回显用户正文，保留底层错误码", async () => {
  const logs: unknown[] = [];
  const plugin = new PersonalAssistantPlugin();
  await plugin.activate({ config: { modelProvider: "plugin", modelPlugin: "doubao", allowedPeers: [], allowedAgents: [] }, logger: { info() {}, warn: (_message: string, fields: unknown) => logs.push(fields), error() {} }, callModelProvider: async () => {
    throw new Error("今天的私密正文", { cause: Object.assign(new Error("连接失败"), { code: "ETIMEDOUT" }) });
  } } as never);
  const result = await plugin.handle({ task: "今天的私密正文", management } as never);
  assert.match(result.text, /ETIMEDOUT/);
  assert.doesNotMatch(JSON.stringify([result, logs]), /今天的私密正文/);
});

test("模型来源未就绪时保留端口或缺失接口原因并隐藏任意附加内容", async () => {
  const cases = [
    ["模型来源插件“千问办公”未就绪：无法连接千问办公 CDP 端口 9228；token=private-value", /无法连接千问办公 CDP 端口 9228/],
    ["模型来源插件“千问办公”未就绪：插件未实现模型来源接口", /插件未实现模型来源接口/],
    ["模型来源插件 qwenwork 未安装", /qwenwork 未安装/],
  ] as const;
  for (const [reason, expected] of cases) {
    const plugin = new PersonalAssistantPlugin();
    await plugin.activate({ config: { modelProvider: "plugin", modelPlugin: "qwenwork", allowedPeers: [], allowedAgents: [] }, callModelProvider: async () => { throw new Error(reason); } } as never);
    try {
      const result = await plugin.handle({ task: "测试", management } as never);
      assert.match(result.text, expected);
      assert.doesNotMatch(result.text, /private-value/);
    } finally { await plugin.deactivate("stop"); }
  }
});

test("CLI 插件自检失败和模型超时在助理回复中给出具体阶段", async () => {
  const cases = [
    ['插件“Claude Code CLI”无法调用，插件未就绪：启动错误：Error: CLI 调用超时（10000ms），请检查登录、网络或权限审批', /Claude CLI 插件未就绪：启动自检超时（10000ms）/],
    ['插件“Claude Code CLI”无法调用，插件未就绪：启动错误：Claude Code CLI 启动失败（功能检查）：Error: CLI 调用超时（60000ms）', /Claude CLI 插件未就绪：功能检查超时（60000ms）/],
    ['Claude Code CLI：CLI 模型调用超时，请检查登录、网络或权限审批', /Claude CLI 模型调用超时/],
    ['Codex CLI：CLI 退出码 1：请检查 CLI 登录、权限和网络', /Codex CLI 模型调用失败：CLI 退出码 1/],
  ] as const;
  for (const [reason, expected] of cases) {
    const logs: unknown[] = [];
    const plugin = new PersonalAssistantPlugin();
    await plugin.activate({ config: { modelProvider: "claude-cli", allowedPeers: [], allowedAgents: [] }, modelInputGuard: true,
      logger: { info() {}, warn: (_message: string, fields: unknown) => logs.push(fields), error() {} },
      callPlugin: async () => { throw new Error(`${reason}；token=private-value；C:\\private\\prompt`); },
    } as never);
    try {
      const result = await plugin.handle({ task: "测试", management } as never);
      assert.match(result.text, expected);
      assert.doesNotMatch(JSON.stringify([result, logs]), /private-value|private\\\\prompt/);
    } finally { await plugin.deactivate("stop"); }
  }
});

test("CLI 模型结果错误在助理回复中给出固定具体原因，不回显模型正文", async () => {
  for (const native of [false, true]) for (const [code, expected] of [
    ["CLI_MODEL_STRUCTURE_MISSING", /缺少结构化结果/],
    ["CLI_MODEL_SCHEMA_RETRIES", /结构化结果校验重试已耗尽/],
    ["CLI_MODEL_RESULT_MISSING", /缺少最终 result 事件/],
    ["CLI_MODEL_STREAM_INVALID", /含无效 JSON 事件/],
    ["CLI_MODEL_RESULT_FAILED", /最终 result 事件报告失败/],
  ] as const) {
    const plugin = new PersonalAssistantPlugin();
    const logs: unknown[] = [];
    await plugin.activate({ config: { modelProvider: "plugin", modelPlugin: "claude-cli", allowedPeers: [], allowedAgents: [] },
      logger: { info() {}, warn: (_message: string, fields: unknown) => logs.push(fields), error() {} },
      callModelProvider: async () => { throw native ? new AgentOperationError(code, "读取 CLI 模型结果", new Error("私密模型正文 token=private-model-secret C:/private/prompt")) : Object.assign(new Error("私密模型正文 token=private-model-secret C:/private/prompt"), { code }); },
    } as never);
    try {
      const result = await plugin.handle({ task: "测试", management } as never);
      assert.match(result.text, expected);
      assert.ok(result.text.includes(code));
      assert.doesNotMatch(JSON.stringify([result, logs]), /私密模型正文|private-model-secret|private\/prompt/);
    } finally { await plugin.deactivate("stop"); }
  }
});

test("桌面模型提交失败显示固定按钮原因，不回显附加提示或路径", async () => {
  const plugin = new PersonalAssistantPlugin();
  await plugin.activate({ config: { modelProvider: "plugin", modelPlugin: "workbuddy", allowedPeers: [], allowedAgents: [] }, callModelProvider: async () => {
    throw new AgentOperationError("WORKBUDDY_TASK_FAILED", "向 WorkBuddy 提交任务", new Error("WorkBuddy 发送按钮未就绪；token=private-value；/home/private/prompt"));
  } } as never);
  try {
    const result = await plugin.handle({ task: "测试", management } as never);
    assert.match(result.text, /WORKBUDDY_TASK_FAILED/);
    assert.match(result.text, /WorkBuddy 发送按钮未就绪/);
    assert.doesNotMatch(result.text, /private-value|private\/prompt/);
  } finally { await plugin.deactivate("stop"); }
});

test("旧核心缺少模型隔离保证时不调用 Claude CLI", async () => {
  const plugin = new PersonalAssistantPlugin();
  let calls = 0;
  await plugin.activate({ config: { modelProvider: "claude-cli", allowedPeers: [], allowedAgents: [] }, callPlugin: async () => { calls++; return { text: "不应执行" }; } } as never);
  assert.equal((await plugin.health()).status, "degraded");
  assert.match((await plugin.health()).message!, /升级核心/);
  assert.equal((await plugin.health()).details?.modelConfigured, false);
  await plugin.handle({ task: "调用 WorkBuddy", management } as never);
  assert.equal(calls, 0);
});

test("AUN 上游取消会停止仍在运行的 Claude 模型请求", async () => {
  const plugin = new PersonalAssistantPlugin();
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  let cliCancelled = false;
  await plugin.activate({ modelInputGuard: true, config: { modelProvider: "claude-cli", allowedPeers: [], allowedAgents: [] }, logger: { info() {}, warn() {}, error() {} }, callPlugin: async (_id: string, request: any) => new Promise<never>((_resolve, reject) => {
    request.signal.addEventListener("abort", () => { cliCancelled = true; reject(new Error("取消")); }, { once: true });
    started();
  }) } as never);
  const upstream = new AbortController();
  const pending = plugin.handle({ task: "调用 Agent", management, signal: upstream.signal } as never);
  await ready;
  upstream.abort();
  assert.match((await pending).text, /取消/);
  assert.equal(cliCancelled, true);
  await plugin.deactivate("stop");
});

test("停用个人助理会取消 Claude 模型请求，未知模型来源不能就绪", async () => {
  const plugin = new PersonalAssistantPlugin();
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const context = { modelInputGuard: true, config: { modelProvider: "claude-cli", allowedPeers: [], allowedAgents: [] }, logger: { info() {}, warn() {}, error() {} }, callPlugin: async (_id: string, request: any) => new Promise<never>((_resolve, reject) => { request.signal.addEventListener("abort", () => reject(new Error("取消")), { once: true }); started(); }) };
  await plugin.activate(context as never);
  const pending = plugin.handle({ task: "查询状态", management } as never);
  await ready;
  assert.equal((await plugin.health()).details?.modelConfigured, true);
  await plugin.deactivate("stop");
  assert.match((await pending).text, /取消/);
  await plugin.activate({ ...context, config: { ...context.config, modelProvider: "unknown" } } as never);
  assert.equal((await plugin.health()).status, "degraded");
});

test("没有可信管理上下文时不调用模型", async () => {
  let calls = 0;
  const plugin = new PersonalAssistantPlugin({ fetch: async () => { calls++; return new Response("{}", { status: 500 }); } });
  const result = await plugin.handle({ task: "列出 Agent" });
  assert.match(result.text, /授权的 AUN/);
  assert.equal(calls, 0);
});

test("未配置模型时仍可启动并执行显式管理转发", async () => {
  const plugin = new PersonalAssistantPlugin();
  const context = { dataDir: "/tmp", config: { allowedPeers: ["devproj.agentid.cn"], allowedAgents: ["workbuddy"] }, logger: { info() {}, warn() {}, error() {} }, http: { register: () => undefined, unregister() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready" };
  await plugin.activate(context as never);
  assert.equal((await plugin.health()).status, "ready");
  assert.deepEqual((await plugin.health()).details, { modelConfigured: false });
  const result = await plugin.handle({ task: "/assistant agent call workbuddy 请仅回复 WORKBUDDY_LINK_OK", management: { ...management, callAgent: async () => ({ text: "WORKBUDDY_LINK_OK" }) } } as never);
  assert.equal(result.text, "WORKBUDDY_LINK_OK");
  await plugin.deactivate("stop");
});

test("允许模型累计执行超过八次工具调用", async () => {
  let executed = 0;
  let round = 0;
  const plugin = new PersonalAssistantPlugin({ fetch: async () => {
    round++;
    const message = round <= 2
      ? { role: "assistant", tool_calls: Array.from({ length: round === 1 ? 5 : 4 }, (_, index) => ({ id: `call-${round}-${index}`, type: "function", function: { name: "agents_list", arguments: "{}" } })) }
      : { role: "assistant", content: "查询完成", tool_calls: [] };
    return new Response(JSON.stringify({ choices: [{ message }] }), { status: 200 });
  } });
  await plugin.activate({ dataDir: "/tmp", config: { endpoint: "https://example.test/v1/chat/completions", model: "test", apiKey: "secret", allowedPeers: [], allowedAgents: [] }, logger: { info() {}, warn() {}, error() {} }, http: { register: () => undefined, unregister() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready" });
  const result = await plugin.handle({ task: "查询能力", management: { ...management, listAgents: async () => { executed++; return []; } } } as never);
  assert.equal(result.text, "查询完成");
  assert.equal(executed, 9);
  assert.equal(round, 3);
});

test("拒绝重复工具 ID 和无效工具参数", async () => {
  let executed = 0;
  let round = 0;
  const plugin = new PersonalAssistantPlugin({ fetch: async () => {
    round++;
    const calls = round === 1
      ? [{ id: "same", type: "function", function: { name: "agents_list", arguments: "{}" } }, { id: "same", type: "function", function: { name: "agents_list", arguments: "{}" } }]
      : [{ id: "bad", type: "function", function: { name: "agents_list", arguments: "{bad" } }];
    return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", tool_calls: calls } }] }), { status: 200 });
  } });
  await plugin.activate({ dataDir: "/tmp", config: { endpoint: "https://example.test/v1/chat/completions", model: "test", apiKey: "secret", allowedPeers: [], allowedAgents: [] }, logger: { info() {}, warn() {}, error() {} }, http: { register: () => undefined, unregister() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready" });
  const result = await plugin.handle({ task: "列出 Agent", management: { ...management, listAgents: async () => { executed++; return []; } } } as never);
  assert.match(result.text, /个人助理请求失败/);
  assert.equal(round, 1);
  assert.equal(executed, 0);
});

test("未知工具和坏 JSON 在执行前拒绝并向模型说明纠正原因", async () => {
  for (const tool of [
    { name: "aun_identity_create", arguments: '{"aid":"bad.agentid.cn"}' },
    { name: "agents_list", arguments: "{bad" },
    { name: "agents_list", arguments: '{"principal":"owner.agentid.cn"}' },
  ]) {
    let round = 0;
    let executed = 0;
    let toolOutput = "";
    const plugin = new PersonalAssistantPlugin({ fetch: async (_input, init) => {
      const payload = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content?: string }> };
      round++;
      if (round === 2) toolOutput = payload.messages[0]?.content ?? "";
      return new Response(JSON.stringify({ choices: [{ message: round === 1 ? { role: "assistant", tool_calls: [{ id: "bad", type: "function", function: tool }] } : { role: "assistant", content: "已拒绝" } }] }), { status: 200 });
    } });
    await plugin.activate({ dataDir: "/tmp", config: { endpoint: "https://example.test/v1/chat/completions", model: "test", apiKey: "secret", allowedPeers: [], allowedAgents: [] }, logger: { info() {}, warn() {}, error() {} }, http: { register: () => undefined, unregister() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready" });
    const result = await plugin.handle({ task: "查询 Agent", management: { ...management, listAgents: async () => { executed++; return []; }, createAunIdentity: async () => { executed++; return {}; } } } as never);
    assert.equal(result.text, "已拒绝");
    assert.match(toolOutput, /上一次决策校验失败/);
    assert.equal(executed, 0);
  }
});

test("隐藏 HTTP 错误和超过 1 MiB 的响应", async () => {
  for (const fetcher of [
    async () => new Response("Authorization: Bearer secret", { status: 503 }),
    async () => new Response(" ".repeat(1024 * 1024 + 1), { status: 200 }),
  ] as Array<typeof fetch>) {
    const plugin = new PersonalAssistantPlugin({ fetch: fetcher });
    await plugin.activate({ dataDir: "/tmp", config: { endpoint: "https://example.test/v1/chat/completions", model: "test", apiKey: "secret", allowedPeers: [], allowedAgents: [] }, logger: { info() {}, warn() {}, error() {} }, http: { register: () => undefined, unregister() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready" });
    const result = await plugin.handle({ task: "列出 Agent", management } as never);
    assert.match(result.text, /个人助理请求失败/);
    assert.doesNotMatch(result.text, /secret|Authorization/);
  }
});

test("模型工具调用超过六轮后仍继续直到返回最终文本", async () => {
  let calls = 0;
  const plugin = new PersonalAssistantPlugin({ fetch: async () => {
    calls++;
    if (calls === 8) return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "查询完成", tool_calls: [] } }] }), { status: 200 });
    return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", tool_calls: [{ id: `call-${calls}`, type: "function", function: { name: "agents_list", arguments: "{}" } }] } }] }), { status: 200 });
  } });
  await plugin.activate({ dataDir: "/tmp", config: { endpoint: "https://example.test/v1/chat/completions", model: "test", apiKey: "secret", allowedPeers: [], allowedAgents: [] }, logger: { info() {}, warn() {}, error() {} }, http: { register: () => undefined, unregister() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready" });
  const result = await plugin.handle({ task: "列出 Agent", management } as never);
  assert.equal(result.text, "查询完成");
  assert.equal(calls, 8);
});

test("模型请求超时后不再继续", async () => {
  let calls = 0;
  const plugin = new PersonalAssistantPlugin({ fetch: async (_input, init) => new Promise((_resolve, reject) => {
    calls++;
    init?.signal?.addEventListener("abort", () => reject(new Error("abort")), { once: true });
  }) });
  await plugin.activate({ dataDir: "/tmp", config: { endpoint: "https://example.test/v1/chat/completions", model: "test", apiKey: "secret", allowedPeers: [], allowedAgents: [] }, logger: { info() {}, warn() {}, error() {} }, http: { register: () => undefined, unregister() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready" });
  const result = await plugin.handle({ task: "列出 Agent", timeoutMs: 1000, management } as never);
  assert.match(result.text, /超时/);
  assert.equal(calls, 1);
});

test("停用插件会中止正在执行的模型 HTTP 请求", async () => {
  let started!: () => void;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  const plugin = new PersonalAssistantPlugin({ fetch: async (_input, init) => new Promise((_resolve, reject) => {
    started();
    init?.signal?.addEventListener("abort", () => reject(new Error("abort")), { once: true });
  }) });
  await plugin.activate({ dataDir: "/tmp", config: { endpoint: "https://example.test/v1/chat/completions", model: "test", apiKey: "secret", allowedPeers: [], allowedAgents: [] }, logger: { info() {}, warn() {}, error() {} }, http: { register: () => undefined, unregister() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready" });
  const pending = plugin.handle({ task: "查询 Agent", management } as never);
  await ready;
  await plugin.deactivate("stop");
  assert.match((await pending).text, /取消/);
});

test("仅精确单行命令允许创建 AID", async () => {
  let created = 0;
  const localManagement = { ...management, createAunIdentity: async () => { created++; return { aid: "new.agentid.cn", status: "created" }; } };
  const plugin = new PersonalAssistantPlugin();
  const result = await plugin.handle({ task: "/assistant aid create new.agentid.cn", management: localManagement } as never);
  assert.match(result.text, /created|创建/i);
  assert.equal(created, 1);
  const rejected = await plugin.handle({ task: "请创建 new.agentid.cn\n然后继续", management: localManagement } as never);
  assert.match(rejected.text, /暂时无法处理/);
  assert.equal(created, 1);
});

test("身份创建部分失败提示先查询且不重试、不回显底层错误", async () => {
  let attempts = 0;
  const plugin = new PersonalAssistantPlugin();
  const result = await plugin.handle({ task: "/assistant aid create new.agentid.cn", management: { ...management, createAunIdentity: async () => { attempts++; throw new Error("seed=secret-value"); } } } as never);
  assert.equal(attempts, 1);
  assert.match(result.text, /可能已创建.*先查询.*不要重复创建/);
  assert.doesNotMatch(result.text, /seed|secret-value/);
});

test("显式 Agent 转发命令直连白名单 WorkBuddy，不调用模型", async () => {
  let modelCalls = 0;
  let agentCalls = 0;
  const plugin = new PersonalAssistantPlugin({ fetch: async () => { modelCalls++; throw new Error("不应调用模型"); } });
  const result = await plugin.handle({
    task: "/assistant agent call workbuddy 请仅回复 WORKBUDDY_LINK_OK",
    management: { ...management, callAgent: async (id: string, task: string) => { agentCalls++; assert.equal(id, "workbuddy"); return { text: `WorkBuddy 已回复：${task}` }; } },
  } as never);
  assert.match(result.text, /WorkBuddy 已回复：请仅回复 WORKBUDDY_LINK_OK/);
  assert.equal(agentCalls, 1);
  assert.equal(modelCalls, 0);
});

test("Agent 任务上限与核心保持二万字符且工具结果不含附件字节", async () => {
  const task = "测".repeat(20_000);
  assert.equal(parseToolArguments("agents_call", JSON.stringify({ id: "qwenwork", task })).task, task);
  assert.throws(() => parseToolArguments("agents_call", JSON.stringify({ id: "qwenwork", task: `${task}试` })), /参数不符合/);
  const definition = toolDefinitions().find((tool) => tool.function.name === "agents_call")!;
  assert.equal((definition.function.parameters.properties as { task: { maxLength: number } }).task.maxLength, 20_000);
  const result = await executeTool("agents_call", { id: "qwenwork", task: "处理任务" }, { ...management, callAgent: async () => ({ text: "完成", sessionId: "session-1", attachments: [{ data: new Uint8Array([1, 2, 3]), filename: "secret.txt", contentType: "text/plain", kind: "file" }], images: [{ data: new Uint8Array([4, 5]), filename: "image.png", contentType: "image/png" }] }) } as never, ["qwenwork"]);
  assert.deepEqual(result, { text: "完成", sessionId: "session-1", attachments: [{ filename: "secret.txt", contentType: "text/plain" }], attachmentDelivery: "附件将随最终回复自动回传，由通道确认发送结果，无需模型另行读取或发送。" });
});

test("上游小于一秒的超时仍会中止请求", async () => {
  const plugin = new PersonalAssistantPlugin({ fetch: async (_input, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new Error("abort")), { once: true });
  }) });
  await plugin.activate({ dataDir: "/tmp", config: { endpoint: "https://example.test/v1/chat/completions", model: "test", apiKey: "secret", allowedPeers: [], allowedAgents: [] }, logger: { info() {}, warn() {}, error() {} }, http: { register: () => undefined, unregister() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready" });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([plugin.handle({ task: "查询 Agent", timeoutMs: 10, management } as never), new Promise<{ text: string }>((resolve) => { timer = setTimeout(() => resolve({ text: "未尊重上游超时" }), 200); })]);
    assert.match(result.text, /请求超时/);
  } finally {
    clearTimeout(timer);
    await plugin.deactivate("stop");
  }
});

test("CLI 流式模型不受个人助理请求总时限提前中止", async () => {
  const plugin = new PersonalAssistantPlugin();
  await plugin.activate({ modelInputGuard: true, config: { modelProvider: "claude-cli", timeoutMs: 120_000, allowedPeers: [], allowedAgents: [] }, callPlugin: async () => new Promise(resolve => {
    setTimeout(() => resolve({ text: JSON.stringify({ role: "assistant", content: "延迟完成", tool_calls: [] }) }), 1_100);
  }) } as never);
  try {
    const result = await plugin.handle({ task: "等待流式模型", timeoutMs: 1_000, management } as never);
    assert.equal(result.text, "延迟完成");
  } finally { await plugin.deactivate("stop"); }
});

test("模型异常日志不回显密钥或任意错误文字", async () => {
  const logs: unknown[] = [];
  const plugin = new PersonalAssistantPlugin({ fetch: async () => { throw new Error("request failed apiKey=secret-value arbitrary-provider-error"); } });
  await plugin.activate({ dataDir: "/tmp", config: { endpoint: "https://example.test/v1/chat/completions", model: "test", apiKey: "secret-value", allowedPeers: [], allowedAgents: [] }, logger: { info() {}, warn(message, fields) { logs.push({ message, fields }); }, error() {} }, http: { register: () => undefined, unregister() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready" });
  await plugin.handle({ task: "查询 Agent", management } as never);
  assert.equal(logs.length, 1);
  assert.doesNotMatch(JSON.stringify(logs), /secret-value|arbitrary-provider-error/);
});


test("个人助理显式调用保留目标图片且不替换助理会话", async () => {
  const plugin = new PersonalAssistantPlugin();
  const images = [{ data: new Uint8Array([137,80,78,71,13,10,26,10]), filename: "画像.png", contentType: "image/png" }];
  const result = await plugin.handle({ task: "/assistant agent call workbuddy 生成人像", sessionId: "助理会话", management: { ...management, callAgent: async () => ({ text: "完成", sessionId: "目标会话", images }) } as never });
  assert.deepEqual(result.images, images);
  assert.notEqual(result.sessionId, "目标会话");
});

test("个人助理自然语言调用回传真实附件，模型只接收附件信息且后续请求不复用附件", async () => {
  const inputs: any[] = [];
  const plugin = new PersonalAssistantPlugin({ fetch: async (_url, init) => {
    inputs.push(JSON.parse(String(init?.body)));
    const message = inputs.length === 1
      ? { role: "assistant", tool_calls: [{ id: "图片调用", type: "function", function: { name: "agents_call", arguments: '{"id":"workbuddy","task":"生成画像"}' } }] }
      : { role: "assistant", content: "完成" };
    return new Response(JSON.stringify({ choices: [{ message }] }));
  } });
  await plugin.activate({ config: { endpoint: "https://example.test/v1/chat/completions", model: "test", apiKey: "secret", allowedPeers: ["*"], allowedAgents: ["workbuddy"] } } as never);
  assert.equal((await plugin.health()).status, "ready");
  const attachments = [{ kind: "file" as const, data: new TextEncoder().encode("仅回传给通道的文件正文"), filename: "结果.txt", contentType: "text/plain" }];
  const mg = { ...management, callAgent: async () => ({ text: "已生成", attachments }) };
  const result = await plugin.handle({ task: "调用 WorkBuddy", sessionId: "原会话", management: mg as never });
  assert.deepEqual(result.attachments, attachments);
  assert.match(inputs[1].messages.at(-1).content, /结果.txt/);
  assert.match(inputs[1].messages.at(-1).content, /附件将随最终回复自动回传/);
  assert.match(inputs[0].messages[0].content, /不能读取附件字节不代表不能回传/);
  assert.doesNotMatch(JSON.stringify(inputs), /仅回传给通道的文件正文|\"data\"/);
  const next = await plugin.handle({ task: "谢谢", sessionId: "原会话", management: mg as never });
  assert.equal(next.attachments, undefined);
});

test("个人助理保存同会话上下文，隔离其他会话并在重载后保留", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "pa-context-reload-"));
  const inputs: any[] = [];
  const plugin = new PersonalAssistantPlugin({ fetch: async (_url, init) => {
    inputs.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "已收到" } }] }));
  } });
  t.after(async () => { await plugin.deactivate("stop"); await rm(dataDir, { recursive: true, force: true }); });
  const ctx = { dataDir, config: { endpoint: "https://example.test/v1/chat/completions", model: "test", apiKey: "secret", allowedPeers: [], allowedAgents: [] } } as never;
  await plugin.activate(ctx);
  await plugin.handle({ task: "画一位成年人", sessionId: "甲", management: management as never });
  await plugin.handle({ task: "风格要古装西域", sessionId: "甲", management: management as never });
  assert.deepEqual(inputs[1].messages.slice(1).map((m: any) => m.content), ["画一位成年人", "已收到", "风格要古装西域"]);
  await plugin.handle({ task: "另一个用户", sessionId: "乙", management: management as never });
  assert.equal(inputs[2].messages.length, 2);
  await plugin.deactivate("reload");
  await plugin.activate(ctx);
  await plugin.handle({ task: "重载后", sessionId: "甲", management: management as never });
  assert.deepEqual(inputs[3].messages.slice(1).map((m: any) => m.content), ["画一位成年人", "已收到", "风格要古装西域", "已收到", "重载后"]);
});


test("个人助理的通配来源配置通过 Schema，未知通配形式仍拒绝", async () => {
  const { readFile } = await import("node:fs/promises");
  const schema = JSON.parse(await readFile("plugins/personal-assistant/config.schema.json", "utf8"));
  const pattern = new RegExp(schema.properties.allowedPeers.items.pattern);
  assert.equal(pattern.test("*"), true);
  assert.equal(pattern.test("owner.agentid.cn"), true);
  assert.equal(pattern.test("*.agentid.cn"), false);
});

test("个人助理持久上下文按整轮裁剪并限制会话数量", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "pa-context-limits-"));
  const inputs: any[] = [];
  const plugin = new PersonalAssistantPlugin({ fetch: async (_url, init) => {
    inputs.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "收到" } }] }));
  } });
  t.after(async () => { await plugin.deactivate("stop"); await rm(dataDir, { recursive: true, force: true }); });
  await plugin.activate({ dataDir, config: { endpoint: "https://example.test/v1/chat/completions", model: "test", apiKey: "secret", allowedPeers: [], allowedAgents: [] } } as never);
  const send = (sessionId: string, task: string) => plugin.handle({ sessionId, task, management: management as never });
  for (let i = 0; i < 22; i++) await send("连续", String(i));
  assert.equal(inputs.at(-1).messages.length, 42);
  assert.equal(inputs.at(-1).messages[1].content, "1");
  await send("连续", "长".repeat(120_000));
  await send("连续", "边界");
  assert.equal(inputs.at(-1).messages.length, 2);
  for (let i = 0; i < 129; i++) await send(String(i), "独立会话");
  await send("0", "已淘汰");
  assert.equal(inputs.at(-1).messages.length, 2);
});

test("个人助理插件显示名改为桌面AI管理，插件 ID 保持不变", () => {
  assert.equal(personalAssistantManifest.displayName, "桌面AI管理");
  assert.equal(personalAssistantManifest.id, "personal-assistant");
  assert.equal(new PersonalAssistantPlugin().manifest.displayName, "桌面AI管理");
});

test("模型决策结构错误只纠正一次并保留脱敏字段诊断", async () => {
  const prompts: string[] = [], records: unknown[] = [];
  const plugin = new PersonalAssistantPlugin();
  await plugin.activate({ modelInputGuard: true, config: { modelProvider: "claude-cli", allowedPeers: [], allowedAgents: [] },
    logger: { info() {}, warn: (_message: string, fields: unknown) => records.push(fields), error() {} },
    callPlugin: async (_id: string, request: any) => { prompts.push(request.task); return { text: JSON.stringify({ role: "assistant", content: { private: "私密正文" }, tool_calls: [] }) }; },
  } as never);
  try {
    const result = await plugin.handle({ task: "查询", management } as never);
    assert.equal(prompts.length, 2);
    assert.match(prompts[1], /纠正/);
    assert.match(result.text, /PA_MODEL_DECISION_INVALID/);
    assert.match(result.text, /content.*type/);
    assert.doesNotMatch(JSON.stringify(records) + result.text, /私密正文/);
  } finally { await plugin.deactivate("stop"); }
});

test("工具参数错误在整批执行前纠正且返回具体字段规则", async () => {
  let rounds = 0, executed = 0;
  const plugin = new PersonalAssistantPlugin();
  await plugin.activate({ modelInputGuard: true, config: { modelProvider: "claude-cli", allowedPeers: [], allowedAgents: [] }, callPlugin: async () => ({ text: JSON.stringify(++rounds === 1
    ? { role: "assistant", content: null, tool_calls: [
      { id: "good", type: "function", function: { name: "agents_list", arguments: "{}" } },
      { id: "bad", type: "function", function: { name: "agents_call", arguments: '{"id":"qwenwork","task":42}' } },
    ] }
    : { role: "assistant", content: "已纠正", tool_calls: [] }) }) } as never);
  try {
    assert.equal((await plugin.handle({ task: "查询", management: { ...management, listAgents: async () => { executed++; return []; } } } as never)).text, "已纠正");
    assert.equal(rounds, 2);
    assert.equal(executed, 0);
  } finally { await plugin.deactivate("stop"); }
});

test("工具参数连续错误显示工具和字段且不泄露参数值", async () => {
  let rounds = 0;
  for (const args of ['{"id":"qwenwork","task":42}', '不是JSON的私密正文']) {
    const plugin = new PersonalAssistantPlugin();
    await plugin.activate({ modelInputGuard: true, config: { modelProvider: "claude-cli", allowedPeers: [], allowedAgents: [] }, callPlugin: async () => {
      rounds++; return { text: JSON.stringify({ role: "assistant", content: null, tool_calls: [{ id: "bad", type: "function", function: { name: "agents_call", arguments: args } }] }) };
    } } as never);
    try {
      const result = await plugin.handle({ task: "查询", management } as never);
      assert.match(result.text, /PA_MODEL_TOOL_ARGS_INVALID/);
      assert.match(result.text, /agents_call/);
      assert.match(result.text, args.startsWith("{") ? /task.*type/ : /JSON/);
      assert.doesNotMatch(result.text, /私密正文/);
    } finally { await plugin.deactivate("stop"); }
  }
  assert.equal(rounds, 4);
});

test("业务操作后纠正决策保留原结果并阻止换调用号重复派发", async () => {
  for (const replay of [false, true]) {
    let rounds = 0, executed = 0;
    const plugin = new PersonalAssistantPlugin();
    await plugin.activate({ modelInputGuard: true, config: { modelProvider: "claude-cli", allowedPeers: [], allowedAgents: [] }, callPlugin: async (_id: string, request: any) => {
      rounds++;
      if (rounds === 3) assert.match(request.task, /原任务结果/);
      return { text: JSON.stringify(rounds === 2 ? { role: "assistant", content: {}, tool_calls: [] }
        : rounds === 1 || replay ? { role: "assistant", content: null, tool_calls: [{ id: `call-${rounds}`, type: "function", function: { name: "agents_call", arguments: '{"id":"qwenwork","task":"执行"}' } }] }
        : { role: "assistant", content: "原任务已完成", tool_calls: [] }) };
    } } as never);
    try {
      const result = await plugin.handle({ task: "执行", management: { ...management, callAgent: async () => { executed++; return { text: "原任务结果" }; } } } as never);
      assert.equal(executed, 1);
      assert.equal(rounds, 3);
      assert.match(result.text, replay ? /PA_MODEL_RECOVERY_READ_ONLY/ : /原任务已完成/);
    } finally { await plugin.deactivate("stop"); }
  }
});

test("决策诊断区分缺少字段、额外字段和调用数超限且不回显额外字段名", async () => {
  const call = { id: "list", type: "function", function: { name: "agents_list", arguments: "{}" } };
  for (const [decision, expected] of [
    [{ role: "assistant", tool_calls: [] }, /content.*缺少必填字段/],
    [{ role: "assistant", content: "完成", tool_calls: [], "私密额外字段": "私密正文" }, /额外字段/],
    [{ role: "assistant", content: null, tool_calls: Array(9).fill(call) }, /tool_calls.*不能超过 8/],
  ] as const) {
    const plugin = new PersonalAssistantPlugin();
    await plugin.activate({ modelInputGuard: true, config: { modelProvider: "claude-cli", allowedPeers: [], allowedAgents: [] }, callPlugin: async () => ({ text: JSON.stringify(decision) }) } as never);
    try {
      const result = await plugin.handle({ task: "查询", management } as never);
      assert.match(result.text, expected);
      assert.match(result.text, /已自动纠正一次/);
      assert.doesNotMatch(result.text, /私密额外字段|私密正文/);
    } finally { await plugin.deactivate("stop"); }
  }
});

test("模型调用的网络错误不触发决策纠正", async () => {
  let rounds = 0;
  const plugin = new PersonalAssistantPlugin();
  await plugin.activate({ modelInputGuard: true, config: { modelProvider: "claude-cli", allowedPeers: [], allowedAgents: [] }, callPlugin: async () => { rounds++; throw new Error("连接失败"); } } as never);
  try {
    await plugin.handle({ task: "查询", management } as never);
    assert.equal(rounds, 1);
  } finally { await plugin.deactivate("stop"); }
});

test("插件任意异常不能冒充决策诊断回显私密正文", async () => {
  const records: unknown[] = [];
  const plugin = new PersonalAssistantPlugin();
  await plugin.activate({ modelInputGuard: true, config: { modelProvider: "claude-cli", allowedPeers: [], allowedAgents: [] }, logger: { info() {}, warn: (_message: string, fields: unknown) => records.push(fields), error() {} }, callPlugin: async () => { throw new Error("模型工具参数错误：私密正文"); } } as never);
  try {
    const result = await plugin.handle({ task: "查询", management } as never);
    assert.doesNotMatch(result.text + JSON.stringify(records), /私密正文/);
  } finally { await plugin.deactivate("stop"); }
});

test("HTTP 模型同样在整批执行前纠正工具参数错误", async () => {
  let rounds = 0, executed = 0;
  const plugin = new PersonalAssistantPlugin({ fetch: async () => new Response(JSON.stringify({ choices: [{ message: ++rounds === 1
    ? { role: "assistant", content: null, tool_calls: [
      { id: "good", type: "function", function: { name: "agents_call", arguments: '{"id":"qwenwork","task":"普通验收任务"}' } },
      { id: "bad", type: "function", function: { name: "agents_call", arguments: '{"id":"qwenwork","task":42}' } },
    ] }
    : { role: "assistant", content: "已纠正" } }] })) });
  await plugin.activate({ config: { endpoint: "https://example.test/v1/chat/completions", model: "test", allowedPeers: [], allowedAgents: [] } } as never);
  try {
    const result = await plugin.handle({ task: "查询", management: { ...management, callAgent: async () => { executed++; return { text: "已执行" }; } } } as never);
    assert.equal(result.text, "已纠正");
    assert.equal(rounds, 2);
    assert.equal(executed, 0);
  } finally { await plugin.deactivate("stop"); }
});

test("多字节技能参数超过字节限制时整批拒绝并给出明确大小规则", async () => {
  let executed = 0, rounds = 0;
  const plugin = new PersonalAssistantPlugin();
  const args = JSON.stringify({ name: "普通技能", content: "文".repeat(16000), references: { notes: "注".repeat(6000) } });
  assert.ok(args.length < 64000 && Buffer.byteLength(args) > 64000);
  await plugin.activate({ modelInputGuard: true, config: { modelProvider: "claude-cli", allowedPeers: [], allowedAgents: [] }, callPlugin: async () => {
    rounds++; return { text: JSON.stringify({ role: "assistant", content: null, tool_calls: [
      { id: "good", type: "function", function: { name: "agents_call", arguments: '{"id":"qwenwork","task":"普通验收任务"}' } },
      { id: "large", type: "function", function: { name: "skill_save", arguments: args } },
    ] }) };
  } } as never);
  try {
    const result = await plugin.handle({ task: "查询", management: { ...management, callAgent: async () => { executed++; return { text: "已执行" }; } } } as never);
    assert.equal(executed, 0);
    assert.equal(rounds, 2);
    assert.match(result.text, /skill_save.*64000.*字节/);
  } finally { await plugin.deactivate("stop"); }
});

test("HTTP 模型响应无法解析时明确指出响应 JSON 错误且不回显正文", async () => {
  let rounds = 0;
  const plugin = new PersonalAssistantPlugin({ fetch: async () => { rounds++; return new Response("私密模型正文"); } });
  await plugin.activate({ config: { endpoint: "https://example.test/v1/chat/completions", model: "test", allowedPeers: [], allowedAgents: [] } } as never);
  try {
    const result = await plugin.handle({ task: "查询", management } as never);
    assert.equal(rounds, 2);
    assert.match(result.text, /PA_MODEL_RESPONSE_JSON.*模型服务响应不是合法 JSON/);
    assert.doesNotMatch(result.text, /私密模型正文/);
  } finally { await plugin.deactivate("stop"); }
});

test("纯查询后纠正决策仍可执行首个业务操作", async () => {
  let rounds = 0, actions = 0;
  const plugin = new PersonalAssistantPlugin();
  await plugin.activate({ modelInputGuard: true, config: { modelProvider: "claude-cli", allowedPeers: [], allowedAgents: [] }, callPlugin: async () => {
    rounds++;
    return { text: JSON.stringify(rounds === 1 ? { role: "assistant", content: null, tool_calls: [{ id: "read", type: "function", function: { name: "aun_identity_list", arguments: "{}" } }] }
      : rounds === 2 ? { role: "assistant", content: {}, tool_calls: [] }
      : rounds === 3 ? { role: "assistant", content: null, tool_calls: [{ id: "action", type: "function", function: { name: "agents_call", arguments: '{"id":"qwenwork","task":"普通验收任务"}' } }] }
      : { role: "assistant", content: "已完成", tool_calls: [] }) };
  } } as never);
  try {
    const result = await plugin.handle({ task: "执行", management: { ...management, callAgent: async () => { actions++; return { text: "执行成功" }; } } } as never);
    assert.equal(result.text, "已完成");
    assert.equal(actions, 1);
    assert.equal(rounds, 4);
  } finally { await plugin.deactivate("stop"); }
});
