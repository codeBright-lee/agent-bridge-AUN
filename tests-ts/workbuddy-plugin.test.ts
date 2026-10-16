import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { WorkbuddyPlugin, workbuddyManifest, extractExpertQuery } from "../src-ts/plugins/workbuddy";
import { WorkbuddyCdpClient } from "../src-ts/plugins/workbuddy/cdp-client";

test("workbuddy CDP 拒绝连接其他应用的调试页面", async () => {
  const client = new WorkbuddyCdpClient({ fetchImpl: async () => new Response(JSON.stringify([{ type: "page", title: "Other App", webSocketDebuggerUrl: "ws://127.0.0.1:9229/devtools/page/1" }])) });
  await assert.rejects(() => client.connect(), /未找到 WorkBuddy 页面 target/);
});

test("workbuddy 插件通过已连接 CDP 返回桌面端回复", async () => {
  const calls: string[] = [];
  const plugin = new WorkbuddyPlugin({ client: { connect: async () => undefined, close() {}, connected: () => true, createTask: async () => undefined, direct: async (text) => { calls.push(text); return "WB_DESKTOP_REPLY"; } } });
  await plugin.activate({ config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } });
  assert.deepEqual(await plugin.handle({ task: "请回复固定文本", sessionId: "aun:peer.agentid.cn" }), { text: "WB_DESKTOP_REPLY", sessionId: "aun:peer.agentid.cn" });
  assert.deepEqual(calls, ["请回复固定文本"]);
  assert.equal((await plugin.health()).status, "ready");
  await plugin.deactivate("stop");
});

test("workbuddy 清单使用 CDP 插件能力", () => {
  assert.equal(workbuddyManifest.id, "workbuddy");
  assert.deepEqual(workbuddyManifest.capabilities, ["chat", "health"]);
});

test("workbuddy CLI 保留普通调用但拒绝未经核验的会话隔离", async () => {
  const root = await mkdtemp(join(tmpdir(), "wb-cli-"));
  const cliPath = join(root, "codebuddy.cjs");
  const plugin = new WorkbuddyPlugin();
  try {
    await writeFile(cliPath, "const a=process.argv;console.log(a[a.indexOf('--session-id')+1])");
    await plugin.activate({ config: { transport: "cli", cliPath }, logger: { info() {}, warn() {}, error() {} } });
    assert.equal((await plugin.handle({ task: "你好" })).text, "local-test");
    assert.deepEqual(plugin.sessionOperations, []);
    await assert.rejects(() => plugin.handle({ task: "你好", sessionId: "aun:peer.agentid.cn" }), /会话隔离未验证/);
    await assert.rejects(() => plugin.controlSession({ operation: "new", sessionId: "new-session" }), /不支持新建会话/);
    await plugin.deactivate("stop");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("workbuddy auto 不会在 CLI 未登录时切换到 CDP", async () => {
  const root = await mkdtemp(join(tmpdir(), "wb-cli-auth-"));
  const cliPath = join(root, "codebuddy.cjs");
  let cdpCalls = 0;
  const plugin = new WorkbuddyPlugin({ client: { connect: async () => undefined, close() {}, connected: () => true, direct: async () => { cdpCalls++; return "桌面端回复"; } } });
  try {
    await writeFile(cliPath, "console.error('Authentication required. Please use /login command to sign in to your account')");
    await plugin.activate({ config: { transport: "auto", cliPath }, logger: { info() {}, warn() {}, error() {} } });
    await assert.rejects(() => plugin.handle({ task: "你好" }), /CodeBuddy CLI 尚未登录/);
    assert.equal(cdpCalls, 0);
    await plugin.deactivate("stop");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("workbuddy 从用户提示识别专家名称", () => {
  assert.equal(extractExpertQuery("只要ＡＩ短剧剧本专家，帮我写开场"), "AI短剧剧本专家");
  assert.equal(extractExpertQuery("请调用视频生成专家制作分镜"), "视频生成专家");
  assert.equal(extractExpertQuery("请解释什么是专家技能"), undefined);
});

test("workbuddy 专家请求使用 CDP，普通请求保留 CLI", async () => {
  const root = await mkdtemp(join(tmpdir(), "wb-expert-"));
  const cliPath = join(root, "codebuddy.cjs");
  const calls: Array<{ task: string; expert?: string }> = [];
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    direct: async (task: string, _timeout?: number, expert?: string) => { calls.push({ task, expert }); return "专家回复"; },
  } });
  try {
    await writeFile(cliPath, "console.log('CLI_REPLY')");
    await plugin.activate({ config: { transport: "auto", cliPath }, logger: { info() {}, warn() {}, error() {} } });
    const task = "只要AI短剧剧本专家，帮我写开场";
    assert.equal((await plugin.handle({ task })).text, "专家回复");
    assert.deepEqual(calls, [{ task, expert: "AI短剧剧本专家" }]);
    assert.equal((await plugin.handle({ task: "你好" })).text, "CLI_REPLY");
    await plugin.deactivate("stop");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("workbuddy CDP 为新会话创建任务并复用同会话", async () => {
  const created: string[] = [];
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async (name?: string) => { created.push(name ?? ""); },
    direct: async (task: string) => `回复:${task}`,
  } });
  await plugin.activate({ config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } });
  assert.deepEqual(plugin.sessionOperations, ["new"]);
  await plugin.handle({ task: "第一轮", sessionId: "session-a" });
  await plugin.handle({ task: "第二轮", sessionId: "session-a" });
  await plugin.handle({ task: "新会话", sessionId: "session-b" });
  assert.deepEqual(created, ["", ""]);
});

test("workbuddy 新建失败后拒绝在未知桌面状态续聊，旧会话不支持恢复", async () => {
  let shouldFail = false;
  let creates = 0;
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async () => { creates++; if (shouldFail) throw new Error("创建失败"); },
    direct: async (task: string) => task,
  } });
  await plugin.activate({ config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } });
  await plugin.handle({ task: "a", sessionId: "session-a" });
  shouldFail = true;
  await assert.rejects(() => plugin.handle({ task: "b", sessionId: "session-b" }), /创建失败/);
  await assert.rejects(() => plugin.handle({ task: "继续", sessionId: "session-a" }), /不支持恢复旧 WorkBuddy 会话/);
  shouldFail = false;
  await assert.rejects(() => plugin.handle({ task: "重试", sessionId: "session-b" }), /不支持恢复旧 WorkBuddy 会话/);
  await plugin.handle({ task: "切换", sessionId: "session-c" });
  assert.equal(creates, 3);
  await assert.rejects(() => plugin.handle({ task: "旧会话", sessionId: "session-a" }), /不支持恢复旧 WorkBuddy 会话/);
});

test("workbuddy 执行中拒绝会话控制", async () => {
  let release!: () => void;
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async () => undefined,
    direct: async () => new Promise<string>((resolve) => { release = () => resolve("完成"); }),
  } });
  await plugin.activate({ config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } });
  const running = plugin.handle({ task: "执行", sessionId: "session-a" });
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(() => plugin.controlSession({ operation: "new", sessionId: "session-b" }), /忙/);
  release();
  await running;
});

test("workbuddy 控制成功后首轮直接续用，控制失败保留绑定", async () => {
  let creates = 0;
  let fail = false;
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async () => { creates++; if (fail) throw new Error("校验失败"); },
    direct: async (text) => text,
  } });
  await plugin.activate({ config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } });
  assert.equal((await plugin.controlSession({ operation: "new", sessionId: "new-session", name: "新名称" })).sessionId, "new-session");
  await plugin.handle({ task: "首轮", sessionId: "new-session" });
  assert.equal(creates, 1);
  fail = true;
  await assert.rejects(() => plugin.controlSession({ operation: "new", sessionId: "failed-session" }), /校验失败/);
  await assert.rejects(() => plugin.handle({ task: "续聊", sessionId: "new-session" }), /不支持恢复旧 WorkBuddy 会话/);
  assert.equal(creates, 2);
});

test("workbuddy auto 选择 CLI 时不会创建无关桌面任务", async () => {
  const root = await mkdtemp(join(tmpdir(), "wb-cli-session-"));
  const cliPath = join(root, "codebuddy.cjs");
  let creates = 0;
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async () => { creates++; }, direct: async () => "桌面回复",
  } });
  try {
    await writeFile(cliPath, "console.log('CLI_REPLY')");
    await plugin.activate({ config: { transport: "auto", cliPath }, logger: { info() {}, warn() {}, error() {} } });
    assert.deepEqual(plugin.sessionOperations, []);
    await assert.rejects(() => plugin.controlSession({ operation: "new", sessionId: "new-session" }), /不支持新建会话/);
    await assert.rejects(() => plugin.handle({ task: "你好", sessionId: "new-session" }), /会话隔离未验证/);
    assert.equal(creates, 0);
  } finally { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); }
});

test("workbuddy CDP 新建必须同时核验新任务身份和空白界面", async () => {
  for (const [clearsMessages, changesIdentity] of [[true, true], [false, true], [true, false]]) {
    let messages = 1;
    let conversationId = "old-conversation";
    const button = { textContent: "新建任务", disabled: false, getAttribute: () => null, click: () => { if (clearsMessages) messages = 0; if (changesIdentity) conversationId = "new-conversation"; } };
    const document = {
      querySelectorAll: (selector: string) => selector === '.cr-agent[data-message-id]' ? Array(messages).fill({}) : selector === '[data-conversation-id]' ? [{ className: "_selected_old", getAttribute: () => conversationId }] : [button],
      querySelector: () => ({ innerText: "" }),
    };
    const client = new WorkbuddyCdpClient({ timeoutMs: 1 });
    const evaluator = client as unknown as { evaluate(expression: string): Promise<unknown> };
    evaluator.evaluate = async (expression) => runInNewContext(expression, { document, location: { href: "app://workbuddy/task/old" } });
    if (clearsMessages && changesIdentity) await client.createTask();
    else await assert.rejects(() => client.createTask(), /新任务状态校验失败/);
  }
});

test("workbuddy 专家切换后的新逻辑会话不重复创建任务", async () => {
  let creates = 0;
  const calls: Array<{ expert?: string; reset?: boolean }> = [];
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async () => { creates++; },
    direct: async (_task, _timeout, expert, reset) => { calls.push({ expert, reset }); return "回复"; },
  } });
  await plugin.activate({ config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } });
  await plugin.handle({ task: "调用视频生成专家制作分镜", sessionId: "expert-session" });
  await plugin.handle({ task: "普通任务", sessionId: "new-session" });
  assert.equal(creates, 2);
  assert.deepEqual(calls, [{ expert: "视频生成专家", reset: undefined }, { expert: undefined, reset: false }]);
});

test("workbuddy 无会话身份时保留专家回普通任务且失败后阻止误发", async () => {
  let calls = 0;
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async () => undefined,
    direct: async (_task, _timeout, _expert, reset) => { calls++; if (reset) throw new Error("新任务校验失败"); return "回复"; },
  } });
  await plugin.activate({ config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } });
  await plugin.handle({ task: "调用视频生成专家制作分镜" });
  await assert.rejects(() => plugin.handle({ task: "普通任务" }), /新任务校验失败/);
  await assert.rejects(() => plugin.handle({ task: "继续" }), /桌面任务状态未知/);
  assert.equal(calls, 2);
});

test("workbuddy 同一会话专家续聊不重选专家或新建任务", async () => {
  let creates = 0;
  let selections = 0;
  let resets = 0;
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async () => { creates++; },
    direct: async (_task, _timeout, expert, reset) => { if (expert) selections++; if (reset) resets++; return "回复"; },
  } });
  await plugin.activate({ config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } });
  await plugin.handle({ task: "调用视频生成专家制作分镜", sessionId: "session-a" });
  await plugin.handle({ task: "继续分镜", sessionId: "session-a" });
  await plugin.handle({ task: "调用视频生成专家继续分镜", sessionId: "session-a" });
  assert.equal(creates, 1);
  assert.equal(selections, 1);
  assert.equal(resets, 0);
  await assert.rejects(() => plugin.handle({ task: "调用文案写作专家改写", sessionId: "session-a" }), /先.*\/new/);
  assert.equal(selections, 1);
});

test("workbuddy 已开始普通聊天的会话切换专家要求先新建", async () => {
  let selections = 0;
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async () => undefined,
    direct: async (_task, _timeout, expert) => { if (expert) selections++; return "回复"; },
  } });
  await plugin.activate({ config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } });
  await plugin.handle({ task: "你好", sessionId: "session-a" });
  await assert.rejects(() => plugin.handle({ task: "调用视频生成专家制作分镜", sessionId: "session-a" }), /先.*\/new/);
  assert.equal(selections, 0);
});

test("workbuddy 绑定带 ID 会话后拒绝无 ID 普通请求和专家请求", async () => {
  let calls = 0;
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async () => undefined,
    direct: async () => { calls++; return "回复"; },
  } });
  await plugin.activate({ config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } });
  await plugin.handle({ task: "调用视频生成专家制作分镜", sessionId: "session-a" });
  await assert.rejects(() => plugin.handle({ task: "普通任务" }), /sessionId|会话/);
  await assert.rejects(() => plugin.handle({ task: "调用文案写作专家改写" }), /sessionId|会话/);
  assert.equal(calls, 1);
});

test("workbuddy 跨插件重启持久化已使用的会话 ID", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "wb-sessions-"));
  let creates = 0;
  const client = {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async () => { creates++; }, direct: async (task: string) => task,
  };
  const context = { dataDir, config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } };
  const first = new WorkbuddyPlugin({ client });
  try {
    await first.activate(context);
    await first.handle({ task: "首次", sessionId: "session-a" });
    await first.deactivate("reload");
    const second = new WorkbuddyPlugin({ client });
    await second.activate(context);
    await assert.rejects(() => second.handle({ task: "恢复旧会话", sessionId: "session-a" }), /不支持恢复旧 WorkBuddy 会话/);
    assert.equal(creates, 1);
    await second.deactivate("stop");
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("workbuddy 新建失败的会话 ID 重启后仍禁止重试", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "wb-failed-session-"));
  let creates = 0;
  let fail = true;
  const client = {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async () => {
      const stored = JSON.parse(await readFile(join(dataDir, "known-sessions.json"), "utf8"));
      assert.deepEqual(stored.sessionIds, ["failed-session"]);
      creates++;
      if (fail) throw new Error("创建失败");
    },
    direct: async (task: string) => task,
  };
  const context = { dataDir, config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } };
  try {
    const first = new WorkbuddyPlugin({ client });
    await first.activate(context);
    await assert.rejects(() => first.handle({ task: "尝试", sessionId: "failed-session" }), /创建失败/);
    await first.deactivate("reload");
    fail = false;
    const second = new WorkbuddyPlugin({ client });
    await second.activate(context);
    await assert.rejects(() => second.handle({ task: "重试", sessionId: "failed-session" }), /不支持恢复旧 WorkBuddy 会话/);
    assert.equal(creates, 1);
    await second.deactivate("stop");
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("workbuddy 会话记录损坏时激活失败且不触碰桌面", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "wb-invalid-sessions-"));
  let connects = 0;
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => { connects++; }, close() {}, connected: () => true, direct: async () => "回复",
  } });
  try {
    await writeFile(join(dataDir, "known-sessions.json"), '{"sessionIds":[42]}');
    await assert.rejects(() => plugin.activate({ dataDir, config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } }), /已知会话记录无效/);
    assert.equal(connects, 0);
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("workbuddy 无法保存会话记录时不点击新建任务", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "wb-unwritable-sessions-"));
  let creates = 0;
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async () => { creates++; }, direct: async () => "回复",
  } });
  try {
    await plugin.activate({ dataDir, config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } });
    await mkdir(join(dataDir, "known-sessions.json.tmp"));
    await assert.rejects(() => plugin.handle({ task: "新建", sessionId: "session-a" }), /EISDIR/);
    assert.equal(creates, 0);
    await assert.rejects(() => plugin.handle({ task: "无身份续聊" }), /桌面任务状态未知/);
  } finally { await plugin.deactivate("stop"); await rm(dataDir, { recursive: true, force: true }); }
});
