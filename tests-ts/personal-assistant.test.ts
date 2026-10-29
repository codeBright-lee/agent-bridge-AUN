import assert from "node:assert/strict";
import { test } from "node:test";
import { PersonalAssistantPlugin } from "../src-ts/plugins/personal-assistant";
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

test("拒绝超过八次的模型工具调用且不执行其中的操作", async () => {
  let executed = 0;
  const tools = Array.from({ length: 9 }, (_, index) => ({ id: `call-${index}`, type: "function", function: { name: "agents_list", arguments: "{}" } }));
  const plugin = new PersonalAssistantPlugin({ fetch: async () => new Response(JSON.stringify({ choices: [{ message: { role: "assistant", tool_calls: tools } }] }), { status: 200 }) });
  await plugin.activate({ dataDir: "/tmp", config: { endpoint: "https://example.test/v1/chat/completions", model: "test", apiKey: "secret", allowedPeers: [], allowedAgents: [] }, logger: { info() {}, warn() {}, error() {} }, http: { register: () => undefined, unregister() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready" });
  const result = await plugin.handle({ task: "查询能力", management: { ...management, listAgents: async () => { executed++; return []; } } } as never);
  assert.match(result.text, /暂时无法完成/);
  assert.equal(executed, 0);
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
  assert.match(result.text, /暂时无法完成/);
  assert.equal(round, 1);
  assert.equal(executed, 0);
});

test("未知工具和坏 JSON 只能产生安全错误结果", async () => {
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
      if (round === 2) toolOutput = payload.messages.at(-1)?.content ?? "";
      return new Response(JSON.stringify({ choices: [{ message: round === 1 ? { role: "assistant", tool_calls: [{ id: "bad", type: "function", function: tool }] } : { role: "assistant", content: "已拒绝" } }] }), { status: 200 });
    } });
    await plugin.activate({ dataDir: "/tmp", config: { endpoint: "https://example.test/v1/chat/completions", model: "test", apiKey: "secret", allowedPeers: [], allowedAgents: [] }, logger: { info() {}, warn() {}, error() {} }, http: { register: () => undefined, unregister() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready" });
    const result = await plugin.handle({ task: "查询 Agent", management: { ...management, listAgents: async () => { executed++; return []; }, createAunIdentity: async () => { executed++; return {}; } } } as never);
    assert.equal(result.text, "已拒绝");
    assert.match(toolOutput, /error/);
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
    assert.match(result.text, /暂时无法完成/);
    assert.doesNotMatch(result.text, /secret|Authorization/);
  }
});

test("工具调用循环最多请求六轮", async () => {
  let calls = 0;
  const plugin = new PersonalAssistantPlugin({ fetch: async () => {
    calls++;
    return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", tool_calls: [{ id: `call-${calls}`, type: "function", function: { name: "agents_list", arguments: "{}" } }] } }] }), { status: 200 });
  } });
  await plugin.activate({ dataDir: "/tmp", config: { endpoint: "https://example.test/v1/chat/completions", model: "test", apiKey: "secret", allowedPeers: [], allowedAgents: [] }, logger: { info() {}, warn() {}, error() {} }, http: { register: () => undefined, unregister() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready" });
  const result = await plugin.handle({ task: "列出 Agent", management } as never);
  assert.match(result.text, /暂时无法完成/);
  assert.equal(calls, 6);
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
    assert.match(result.text, /超时或已取消/);
  } finally {
    clearTimeout(timer);
    await plugin.deactivate("stop");
  }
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

test("个人助理保存同会话短期上下文，隔离其他会话并在重载后清空", async () => {
  const inputs: any[] = [];
  const plugin = new PersonalAssistantPlugin({ fetch: async (_url, init) => {
    inputs.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "已收到" } }] }));
  } });
  const ctx = { config: { endpoint: "https://example.test/v1/chat/completions", model: "test", apiKey: "secret", allowedPeers: [], allowedAgents: [] } } as never;
  await plugin.activate(ctx);
  await plugin.handle({ task: "画一位成年人", sessionId: "甲", management: management as never });
  await plugin.handle({ task: "风格要古装西域", sessionId: "甲", management: management as never });
  assert.deepEqual(inputs[1].messages.slice(1).map((m: any) => m.content), ["画一位成年人", "已收到", "风格要古装西域"]);
  await plugin.handle({ task: "另一个用户", sessionId: "乙", management: management as never });
  assert.equal(inputs[2].messages.length, 2);
  await plugin.deactivate("reload");
  await plugin.activate(ctx);
  await plugin.handle({ task: "重载后", sessionId: "甲", management: management as never });
  assert.equal(inputs[3].messages.length, 2);
});


test("个人助理的通配来源配置通过 Schema，未知通配形式仍拒绝", async () => {
  const { readFile } = await import("node:fs/promises");
  const schema = JSON.parse(await readFile("plugins/personal-assistant/config.schema.json", "utf8"));
  const pattern = new RegExp(schema.properties.allowedPeers.items.pattern);
  assert.equal(pattern.test("*"), true);
  assert.equal(pattern.test("owner.agentid.cn"), true);
  assert.equal(pattern.test("*.agentid.cn"), false);
});

test("个人助理短期上下文按整轮裁剪并限制会话数量", async () => {
  const inputs: any[] = [];
  const plugin = new PersonalAssistantPlugin({ fetch: async (_url, init) => {
    inputs.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "收到" } }] }));
  } });
  await plugin.activate({ config: { endpoint: "https://example.test/v1/chat/completions", model: "test", apiKey: "secret", allowedPeers: [], allowedAgents: [] } } as never);
  const send = (sessionId: string, task: string) => plugin.handle({ sessionId, task, management: management as never });
  for (let i = 0; i < 12; i++) await send("连续", String(i));
  assert.equal(inputs.at(-1).messages.length, 22);
  assert.equal(inputs.at(-1).messages[1].content, "1");
  await send("连续", "长".repeat(32_000));
  await send("连续", "边界");
  assert.equal(inputs.at(-1).messages.length, 2);
  for (let i = 0; i < 33; i++) await send(String(i), "独立会话");
  await send("0", "已淘汰");
  assert.equal(inputs.at(-1).messages.length, 2);
});
