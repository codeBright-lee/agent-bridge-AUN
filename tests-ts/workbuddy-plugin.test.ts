import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentAttachment } from "../src-ts/agent";
import test from "node:test";

test("WorkBuddy 缺少积分存储目录时不创建无法执行的领取计时器", async () => {
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => {}, close() {}, connected: () => true,
    direct: async () => "回复", claimDailyPoints: async () => ({ clicked: [], skipped: 0 }),
  } });
  try {
    await plugin.activate({ config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } });
    assert.equal((plugin as any).dailyPointsTimer, undefined);
  } finally { await plugin.deactivate("stop"); }
});

test("WorkBuddy 恢复会话跳过同 ID 的外层容器，点击内部任务按钮", async () => {
  const client = new WorkbuddyCdpClient() as any;
  let clicked = false;
  const wrapper = { getAttribute: () => "saved", matches: () => false, closest: () => null, querySelector: () => button };
  const button = { getAttribute: (name: string) => name === "data-conversation-id" ? "saved" : null, matches: () => true, click: () => { clicked = true; } };
  client.evaluate = async (expression: string) => runInNewContext(expression, { document: { querySelectorAll: () => [wrapper, button] } });
  client.waitFor = async () => { assert.equal(clicked, true); };
  await client.activateConversation("saved");
  assert.equal(clicked, true);
});

test("WorkBuddy 恢复折叠在查看更多中的历史会话", async () => {
  const client = new WorkbuddyCdpClient() as any;
  let expanded = false;
  let selected = "current";
  let expandClicks = 0;
  let targetClicks = 0;
  let loaded = false;
  let waits = 0;
  const targetId = "a65060cc-aa04-4773-9348-f8c21a6c005d";
  const showMore = { textContent: "查看更多 (19)", disabled: false, getAttribute: () => null, click() { expanded = true; expandClicks++; } };
  const targetButton = {
    disabled: false,
    getAttribute: (name: string) => name === "data-conversation-id" ? targetId : null,
    matches: () => true,
    click() { selected = targetId; targetClicks++; },
  };
  const targetContainer = { getAttribute: () => targetId, matches: () => false, closest: () => null, querySelector: () => targetButton, get className() { return selected === targetId ? "_selected_" : ""; } };
  const currentButton = { getAttribute: (name: string) => name === "data-conversation-id" ? "current" : null, matches: () => true, get className() { return selected === "current" ? "_selected_" : ""; } };
  const document = {
    querySelectorAll: (selector: string) => selector === "[data-conversation-id]"
      ? [currentButton, ...(loaded ? [targetContainer, targetButton] : [])]
      : selector === "button.conversation-show-more-button" && !expanded ? [showMore] : [],
    querySelector: () => ({}),
  };
  client.evaluate = async (expression: string) => runInNewContext(expression, { document });
  client.waitFor = async (expression: string) => {
    waits++;
    if (waits === 1) { assert.equal(expanded, true); assert.equal(selected, "current"); loaded = true; }
    assert.equal(await client.evaluate(expression), true);
  };
  await client.activateConversation(targetId);
  assert.equal(expandClicks, 1);
  assert.equal(targetClicks, 1);
  assert.equal(waits, 2);
});

test("WorkBuddy 恢复不存在的会话不会收起列表或点击其他任务", async () => {
  const client = new WorkbuddyCdpClient() as any;
  let clicks = 0;
  const collapse = { textContent: "收起", disabled: false, getAttribute: () => null, click() { clicks++; } };
  client.evaluate = async (expression: string) => runInNewContext(expression, { document: {
    querySelectorAll: (selector: string) => selector === "button.conversation-show-more-button" ? [collapse] : [],
  } });
  await assert.rejects(client.activateConversation("missing"), /未找到会话 missing/);
  assert.equal(clicks, 0);
});

test("WorkBuddy 展开历史列表后新增草稿不阻止切换任务", async () => {
  const client = new WorkbuddyCdpClient() as any;
  let expanded = false;
  let draft = "";
  let targetClicks = 0;
  const target = { getAttribute: (name: string) => name === "data-conversation-id" ? "saved" : null, matches: () => true, click() { targetClicks++; } };
  const more = { textContent: "查看更多 (1)", getAttribute: () => null, click() { expanded = true; } };
  const editor = { cloneNode: () => ({ textContent: draft, querySelectorAll: () => [] }) };
  client.evaluate = async (expression: string) => runInNewContext(expression, { document: {
    querySelectorAll: (selector: string) => selector === "[data-conversation-id]" ? expanded ? [target] : [] : selector === "button.conversation-show-more-button" && !expanded ? [more] : [],
    querySelector: (selector: string) => selector.includes("contenteditable") ? editor : null,
  } });
  client.waitFor = async () => { draft = "展开期间输入的草稿"; };
  await client.activateConversation("saved", true);
  assert.equal(expanded, true);
  assert.equal(targetClicks, 1);
  assert.equal(draft, "展开期间输入的草稿");
});

test("WorkBuddy 登录页阻止新建验证任务并提示先登录", async () => {
  const client = new WorkbuddyCdpClient();
  let calls = 0;
  (client as any).evaluate = async () => { calls++; return { loginRequired: true }; };
  await assert.rejects(() => client.createTask(), /尚未登录.*桌面端登录/);
  assert.equal(calls, 1);
});

test("WorkBuddy 恢复会话等待输入组件切换，不只检查侧栏选中", async () => {
  const client = new WorkbuddyCdpClient() as any;
  let clicked = false;
  let checks = 0;
  const button = { className: "_selected_", matches: () => true, getAttribute: () => "saved", click() { clicked = true; } };
  const editor = { __reactFiberTest: { memoizedProps: { get viewConversationId() { return checks >= 3 ? "saved" : "previous"; } } } };
  client.evaluate = async (expression: string) => runInNewContext(expression, { document: { querySelectorAll: () => [button], querySelector: () => editor } });
  client.waitFor = async (expression: string) => {
    assert.equal(clicked, true);
    for (checks = 1; checks <= 3; checks++) if (await client.evaluate(expression)) break;
  };
  await client.activateConversation("saved");
  assert.equal(checks, 3);
});

test("WorkBuddy 旧版输入组件没有会话属性时仍能恢复侧栏任务", async () => {
  const client = new WorkbuddyCdpClient() as any;
  const button = { className: "_selected_", matches: () => true, getAttribute: () => "saved", click() {} };
  client.evaluate = async (expression: string) => runInNewContext(expression, { document: { querySelectorAll: () => [button], querySelector: () => ({}) } });
  client.waitFor = async (expression: string) => { assert.equal(await client.evaluate(expression), true); };
  await client.activateConversation("saved");
});

test("WorkBuddy 按 React 当前树确认会话，不被输入框残留的旧 Fiber 误导", async () => {
  for (const [selected, current, expected, state] of [
    ['new', 'new', 'new', 'match'], ['new', 'old', 'new', 'unknown'], ['other', 'other', 'new', 'mismatch'],
  ]) {
    const editor: any = {};
    const root: any = { stateNode: {} };
    const stale = { memoizedProps: { viewConversationId: null }, return: root };
    editor.__reactFiberTest = { return: stale };
    root.stateNode.current = { child: { memoizedProps: { viewConversationId: current }, child: { stateNode: editor } } };
    const client = new WorkbuddyCdpClient() as any;
    client.evaluate = async (expression: string) => runInNewContext(expression, { document: {
      querySelector: () => editor,
      querySelectorAll: () => [{ className: '_selected_', getAttribute: () => selected }],
    } });
    assert.equal(await client.conversationState(expected), state);
  }
});

test("WorkBuddy 当前原生会话可在侧栏未渲染时确认", async () => {
  const editor: any = { cloneNode: () => ({ textContent: "", querySelectorAll: () => [] }) };
  const root: any = { stateNode: {} };
  editor.__reactFiberTest = { return: root };
  root.stateNode.current = { child: { memoizedProps: { viewConversationId: "native-current" }, child: { stateNode: editor } } };
  const client = new WorkbuddyCdpClient() as any;
  client.evaluate = async (expression: string) => runInNewContext(expression, { wb: { conversations: { currentId: "native-current" } }, document: {
    querySelector: (selector: string) => selector.includes("contenteditable") ? editor : null,
    querySelectorAll: () => [],
  } });
  assert.equal(await client.conversationState("native-current"), "match");
  assert.equal(await client.conversationId(), "native-current");
  assert.equal((await client.historyAvailability()).conversationId, "native-current");
  assert.equal((await client.readHistorySnapshot()).conversationId, "native-current");
});

test("WorkBuddy 原生当前会话与输入框未同步时继续等待，原生首页不借用侧栏旧 ID", async () => {
  for (const [nativeId, viewId, expected, state] of [["new", "old", "new", "unknown"], ["other", "other", "new", "mismatch"], [null, null, null, "match"]] as const) {
    const client = new WorkbuddyCdpClient() as any;
    const editor = { __reactFiberTest: { memoizedProps: { viewConversationId: viewId } } };
    client.evaluate = async (expression: string) => runInNewContext(expression, { wb: { conversations: { currentId: nativeId } }, document: {
      querySelector: () => editor, querySelectorAll: () => [{ className: "_selected_", getAttribute: () => "old" }],
    } });
    assert.equal(await client.conversationState(expected), state);
    assert.equal(await client.conversationId(), nativeId ?? undefined);
  }
});

test("WorkBuddy 缺少绑定时遇到生成中或待确认任务不抢占桌面", async () => {
  for (const state of [{ generating: true, waiting: false }, { generating: false, waiting: true }]) {
    let creates = 0;
    const client = { connect: async () => undefined, close() {}, connected: () => true,
      createTask: async () => { creates++; }, direct: async () => '首轮完成', historyAvailability: async () => state };
    const plugin = new WorkbuddyPlugin({ client });
    await plugin.activate({ config: { transport: 'cdp', dailyPoints: false }, logger: { info() {}, warn() {}, error() {} } });
    (plugin as any).knownSessions.add('missing');
    await assert.rejects(plugin.handle({ task: '本次新消息', sessionId: 'missing' }), /仍在生成或等待确认/);
    assert.equal(creates, 0);
  }
});

test("WorkBuddy 历史消息视口加载不误判生成，真实停止按钮仍视为忙碌", async () => {
  for (const mode of ["历史视口", "停止按钮", "其他忙碌组件"]) {
    const client = new WorkbuddyCdpClient() as any;
    const busy = { matches: () => mode === "历史视口", closest: () => null };
    client.evaluate = async (expression: string) => runInNewContext(expression, { document: {
      querySelectorAll: (selector: string) => selector === '[aria-busy="true"]' ? [busy] : [],
      querySelector: (selector: string) => selector.includes('aria-label="停止"') && mode === "停止按钮" ? {} : null,
    } });
    assert.equal((await client.historyAvailability()).generating, mode !== "历史视口");
  }
});

test("WorkBuddy 预期会话与侧栏或输入组件不符时拒绝输入", async () => {
  for (const [expected, selected, input] of [["saved", "other", "saved"], ["saved", "saved", "other"], [null, "other", "other"]]) {
    const client = new WorkbuddyCdpClient({ timeoutMs: 1 }) as any;
    let inputs = 0;
    const editor = { __reactFiberTest: { memoizedProps: { viewConversationId: input } } };
    client.evaluate = async (expression: string) => expression.includes("_selected_")
      ? runInNewContext(expression, { document: { querySelectorAll: () => [{ className: "_selected_", getAttribute: () => selected }], querySelector: () => editor } })
      : expression.includes("JSON.stringify") ? "[]" : true;
    client.cdp = async () => { inputs++; };
    client.readInteraction = async () => undefined;
    client.waitForReply = async () => ({ text: "不应发送" });
    await assert.rejects(client.complete({ task: "在线不？", sessionId: "logical" }, undefined, false, expected), /桌面任务|会话/);
    assert.equal(inputs, 0);
  }
});

test("WorkBuddy 输入后会话切换时不点击发送", async () => {
  const client = new WorkbuddyCdpClient() as any;
  let selected = "saved";
  let clicks = 0;
  const editor = { innerText: "在线不？", focus() {}, __reactFiberTest: { memoizedProps: { get viewConversationId() { return selected; } } } };
  const button = { disabled: false, click() { clicks++; } };
  client.evaluate = async (expression: string) => {
    if (expression.includes("_selected_") || expression.includes('button[aria-label="发送"]')) return runInNewContext(expression, { window: { getSelection() {} }, document: {
      querySelectorAll: () => [{ className: "_selected_", getAttribute: () => selected }],
      querySelector: (selector: string) => selector.includes("contenteditable") ? editor : button,
      createRange: () => ({ selectNodeContents() {} }),
    } });
    return expression.includes("JSON.stringify") ? "[]" : true;
  };
  client.cdp = async (method: string) => { if (method === "Input.insertText") selected = "other"; };
  client.readInteraction = async () => undefined;
  client.waitForReply = async () => ({ text: "不应发送" });
  await assert.rejects(client.complete({ task: "在线不？", sessionId: "logical" }, undefined, false, "saved"), /桌面任务|会话|未发送/);
  assert.equal(clicks, 0);
});

test("WorkBuddy 续接选项点击前再次核对桌面会话", async () => {
  const client = new WorkbuddyCdpClient() as any;
  let selected = "saved";
  let clicks = 0;
  const editor = { __reactFiberTest: { memoizedProps: { get viewConversationId() { return selected; } } } };
  const option = { disabled: false, getAttribute: () => null, click() { clicks++; } };
  client.pendingInteraction = { prompt: "确认？", options: ["确认"], sessionId: "logical" };
  client.evaluate = async (expression: string) => {
    if (expression.includes("option.click()")) selected = "other";
    if (expression.includes("_selected_") || expression.includes("option.click()")) return runInNewContext(expression, { document: {
      querySelectorAll: (selector: string) => selector === "[data-conversation-id]" ? [{ className: "_selected_", getAttribute: () => selected }] : [option],
      querySelector: () => editor,
    } });
    return "[]";
  };
  client.waitForReply = async () => ({ text: "不应确认" });
  await assert.rejects(client.complete({ task: "1", sessionId: "logical" }, undefined, false, "saved"), /桌面任务|会话|未确认/);
  assert.equal(clicks, 0);
});
import { createContext, runInContext, runInNewContext } from "node:vm";
import { WorkbuddyPlugin, workbuddyManifest, extractExpertQuery } from "../src-ts/plugins/workbuddy";

test("WorkBuddy 普通聊天复用原生编辑器输入，不依赖桌面按键焦点", async () => {
  const received: string[] = [];
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    direct: async () => { throw new Error("不应绕过结构化发送"); },
    complete: async (request, _expert, _newTask, _expectedId, _blankToken, nativeInput) => {
      assert.equal(nativeInput, true, "普通聊天也必须使用已经验证的 Slate 输入路径");
      received.push(request.task);
      return { text: "已收到" };
    },
  } });
  await plugin.activate({ config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } });
  try {
    assert.equal((await plugin.handle({ task: "连接验收" })).text, "已收到");
    assert.deepEqual(received, ["连接验收"]);
  } finally { await plugin.deactivate("reload"); }
});
import { WorkbuddyCdpClient, chineseLocaleScript } from "../src-ts/plugins/workbuddy/cdp-client";

test("WorkBuddy 连接只保存中文语言偏好，不重载或导航桌面任务", () => {
  assert.match(chineseLocaleScript, /CODEBUDDY_IDE_STORAGE_LANG/);
  assert.match(chineseLocaleScript, /workbuddy-language/);
  assert.match(chineseLocaleScript, /zh-CN/);
  const values = new Map<string, string>();
  runInNewContext(chineseLocaleScript, { localStorage: { getItem: (key: string) => values.get(key), setItem: (key: string, value: string) => values.set(key, value) } });
  assert.equal(values.get("CODEBUDDY_IDE_STORAGE_LANG"), "zh-CN");
  assert.equal(values.get("workbuddy-language"), "zh-CN");
});

test("workbuddy CDP 拒绝连接其他应用的调试页面", async () => {
  const client = new WorkbuddyCdpClient({ fetchImpl: async () => new Response(JSON.stringify([{ type: "page", title: "Other App", webSocketDebuggerUrl: "ws://127.0.0.1:9229/devtools/page/1" }])) });
  await assert.rejects(() => client.connect(), /未找到 WorkBuddy 页面 target/);
});

test("workbuddy 积分领取只点击免费领取按钮并跳过购买入口", async () => {
  const clicked: string[] = [];
  const buttons = [
    ["每日签到", "每日签到领取积分"], ["领取积分", "积分奖励"], ["限时加购", "积分购买"],
    ["购买积分", "积分商城"], ["去完成", "每日积分任务"], ["签到", "通知设置"], ["去完成", "充值积分任务"],
  ].map(([label, context]) => ({
    innerText: label,
    textContent: label,
    ariaLabel: "",
    title: "",
    disabled: false,
    getAttribute: (name: string) => name === "aria-label" ? "" : null,
    click: () => clicked.push(label),
    getClientRects: () => [{}],
    parentElement: { innerText: context, parentElement: null },
  }));
  const client = new WorkbuddyCdpClient();
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; claimDailyPoints(): Promise<{ clicked: string[]; skipped: number }> };
  internal.evaluate = async (expression) => runInNewContext(expression, {
    document: { querySelectorAll: () => buttons, querySelector: () => null },
  });
  const result = await internal.claimDailyPoints();
  assert.deepEqual([...result.clicked], ["每日签到", "领取积分", "去完成"]);
  assert.equal(result.skipped, 3);
  assert.deepEqual(clicked, ["每日签到", "领取积分", "去完成"]);
});

test("workbuddy 积分领取先切到 Buddy 加油站并点击每日立即领取", async () => {
  const clicks: string[] = [];
  const card = { innerText: "1024 造物挑战开启！" };
  const action = {
    innerText: "立即投稿",
    disabled: false,
    getAttribute: (name: string) => name === "data-track-props" ? JSON.stringify({ index: 1, type: "notice" }) : null,
    getClientRects: () => [{}],
    click: () => clicks.push("action"),
  };
  const dots = ["Buddy加油站", "活动通知", "成长计划"].map((label, index) => ({
    getAttribute: (name: string) => name === "aria-label" ? label : null,
    click: () => {
      clicks.push(`dot-${index}`);
      card.innerText = "Buddy加油站\n每日可领 100 积分";
      action.innerText = "立即领取";
      action.getAttribute = (name: string) => name === "data-track-props" ? JSON.stringify({ index: 0, type: "checkin" }) : null;
    },
  }));
  const root = { querySelector: (selector: string) => selector === "#rw" ? card : selector === "#go" ? action : null, querySelectorAll: (selector: string) => selector === ".dot" ? dots : [] };
  const client = new WorkbuddyCdpClient();
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; claimDailyPoints(): Promise<{ clicked: string[]; skipped: number }> };
  internal.evaluate = async expression => runInNewContext(expression, { document: { querySelectorAll: () => [], querySelector: () => ({ shadowRoot: root }) } });
  const result = await internal.claimDailyPoints();
  assert.deepEqual([...result.clicked], ["Buddy加油站：立即领取"]);
  assert.deepEqual(clicks, ["dot-0", "action"]);
});

test("workbuddy 每日积分调度同一天只执行一次", async () => {
  let claims = 0;
  const client = {
    connect: async () => undefined, close() {}, connected: () => true,
    claimDailyPoints: async () => { claims++; return { clicked: ["每日签到"], skipped: 0 }; },
    direct: async () => "回复",
  };
  const dataDir = await mkdtemp(join(tmpdir(), "wb-daily-points-"));
  const plugin = new WorkbuddyPlugin({ client });
  try {
    await plugin.activate({ dataDir, config: { transport: "cdp", dailyPoints: true, dailyPointsHour: 0, dailyPointsMinute: 0 }, logger: { info() {}, warn() {}, error() {} } });
    for (let index = 0; index < 100 && claims === 0; index++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(claims, 1);
    await plugin.deactivate("stop");
    const restarted = new WorkbuddyPlugin({ client });
    await restarted.activate({ dataDir, config: { transport: "cdp", dailyPoints: true, dailyPointsHour: 0, dailyPointsMinute: 0 }, logger: { info() {}, warn() {}, error() {} } });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(claims, 1);
    await restarted.deactivate("stop");
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("workbuddy 每日积分检查失败后同一天重启会重试", async () => {
  let attempts = 0;
  const client = {
    connect: async () => undefined, close() {}, connected: () => true,
    claimDailyPoints: async () => {
      attempts++;
      if (attempts === 1) throw new Error("CDP 暂时不可用");
      return { clicked: ["每日签到"], skipped: 0 };
    },
    direct: async () => "回复",
  };
  const dataDir = await mkdtemp(join(tmpdir(), "wb-daily-points-retry-"));
  const config = { transport: "cdp", dailyPoints: true, dailyPointsHour: 0, dailyPointsMinute: 0 };
  const logger = { info() {}, warn() {}, error() {} };
  try {
    const first = new WorkbuddyPlugin({ client });
    await first.activate({ dataDir, config, logger });
    for (let index = 0; index < 100 && attempts === 0; index++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(attempts, 1);
    await first.deactivate("stop");
    const restarted = new WorkbuddyPlugin({ client });
    await restarted.activate({ dataDir, config, logger });
    for (let index = 0; index < 100 && attempts === 1; index++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(attempts, 2);
    await restarted.deactivate("stop");
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("workbuddy 只有进入任务入口时重启仍会重试领取", async () => {
  let attempts = 0;
  const client = {
    connect: async () => undefined, close() {}, connected: () => true,
    claimDailyPoints: async () => { attempts++; return { clicked: ["去完成"], skipped: 0 }; },
    direct: async () => "回复",
  };
  const dataDir = await mkdtemp(join(tmpdir(), "wb-daily-points-entry-"));
  const config = { transport: "cdp", dailyPoints: true, dailyPointsHour: 0, dailyPointsMinute: 0 };
  const logger = { info() {}, warn() {}, error() {} };
  try {
    const first = new WorkbuddyPlugin({ client });
    await first.activate({ dataDir, config, logger });
    for (let index = 0; index < 100 && attempts === 0; index++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(attempts, 1);
    await first.deactivate("stop");
    const restarted = new WorkbuddyPlugin({ client });
    await restarted.activate({ dataDir, config, logger });
    for (let index = 0; index < 100 && attempts === 1; index++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(attempts, 2);
    await restarted.deactivate("stop");
  } finally { await rm(dataDir, { recursive: true, force: true }); }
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

test("workbuddy 强制 CDP 时桌面断开不能由本地 CLI 冒充就绪", async () => {
  const root = await mkdtemp(join(tmpdir(), "wb-cdp-health-"));
  const cliPath = join(root, "codebuddy.cjs");
  let connected = true;
  const plugin = new WorkbuddyPlugin({ client: { connect: async () => undefined, close() {}, connected: () => connected, direct: async () => "回复" } });
  try {
    await writeFile(cliPath, "");
    await plugin.activate({ config: { transport: "cdp", cliPath }, logger: { info() {}, warn() {}, error() {} } });
    connected = false;
    assert.equal((await plugin.health()).status, "failed");
    await plugin.deactivate("stop");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("workbuddy 结构化客户端接收附件并保留附件响应和逻辑会话", async () => {
  const attachment = { kind: "file" as const, data: new Uint8Array([1, 2]), filename: "输入.txt", contentType: "text/plain" };
  const output = { kind: "file" as const, data: new Uint8Array([3]), filename: "输出.txt", contentType: "text/plain" };
  const calls: unknown[] = [];
  const client = {
    connect: async () => undefined, close() {}, connected: () => true, createTask: async () => undefined,
    attachmentInput: true,
    direct: async () => { throw new Error("不应退回纯文本接口"); },
    complete: async (request: unknown, expert?: string, newTask?: boolean) => { calls.push({ request, expert, newTask }); return { text: "已生成", attachments: [output], sessionId: "desktop-session" }; },
  };
  const plugin = new WorkbuddyPlugin({ client });
  await plugin.activate({ config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } });
  const request = { task: "读取附件", attachments: [attachment], sessionId: "logical-session", timeoutMs: 1234 };
  assert.deepEqual(await plugin.handle(request), { text: "已生成", attachments: [output], sessionId: "logical-session" });
  assert.deepEqual(calls, [{ request, expert: undefined, newTask: false }]);
  await plugin.deactivate("stop");
});

test("WorkBuddy 模型来源复用独立会话并传递取消信号", async () => {
  const controller = new AbortController();
  const calls: unknown[] = [];
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async () => { calls.push("new-task"); },
    complete: async (request) => { calls.push(request); return { text: "结构化模型回复" }; },
    direct: async () => "不应使用普通入口",
  } });
  await plugin.activate({ config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } });
  try {
    assert.deepEqual(await (plugin as any).modelProvider.complete({ prompt: "模型提示", sessionId: "pa-thread", timeoutMs: 5000, signal: controller.signal }), { text: "结构化模型回复" });
    assert.equal(calls[0], "new-task");
    assert.deepEqual(calls[1], { task: "模型提示", sessionId: "pa-thread", timeoutMs: 5000, signal: controller.signal });
  } finally { await plugin.deactivate("stop"); }
});

test("workbuddy 结构化输出接口不会隐式声明支持附件输入", async () => {
  let calls = 0;
  const client = {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async () => { calls++; }, direct: async () => "文本",
    complete: async () => { calls++; return { text: "文本" }; },
  };
  const plugin = new WorkbuddyPlugin({ client });
  await plugin.activate({ config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } });
  const request = { task: "读取附件", sessionId: "session-a", attachments: [{ kind: "file" as const, data: new Uint8Array([1]), filename: "输入.txt", contentType: "text/plain" }] };
  await assert.rejects(() => plugin.handle(request), /不支持附件输入/);
  assert.equal(calls, 0);
  await plugin.deactivate("stop");
});

test("workbuddy 纯文本客户端在新建任务前拒绝附件", async () => {
  let calls = 0;
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async () => { calls++; }, direct: async () => { calls++; return "不应发送"; },
  } });
  await plugin.activate({ config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } });
  const request = { task: "读取附件", sessionId: "session-a", attachments: [{ kind: "file" as const, data: new Uint8Array([1]), filename: "输入.txt", contentType: "text/plain" }] };
  await assert.rejects(() => plugin.handle(request), /不支持附件输入/);
  assert.equal(calls, 0);
  await plugin.deactivate("stop");
});

test("workbuddy CLI 拒绝附件且不会把请求当纯文本发送", async () => {
  const root = await mkdtemp(join(tmpdir(), "wb-cli-attachment-"));
  const cliPath = join(root, "codebuddy.cjs");
  const plugin = new WorkbuddyPlugin();
  try {
    await writeFile(cliPath, "console.log('不应发送')");
    await plugin.activate({ config: { transport: "cli", cliPath }, logger: { info() {}, warn() {}, error() {} } });
    const request = { task: "读取附件", attachments: [{ kind: "file" as const, data: new Uint8Array([1]), filename: "输入.txt", contentType: "text/plain" }] };
    await assert.rejects(() => plugin.handle(request), /不支持附件输入/);
  } finally { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); }
});

test("workbuddy CDP 仅读取本轮完成消息的本地 artifact 卡片并按字节识别图片", async () => {
  const client = new WorkbuddyCdpClient();
  const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1]);
  const fetched: string[] = [];
  const cards = [
    { id: "old", url: "file:///C:/old.txt" },
    { id: "new", url: "file:///C:/output.bin" },
    { id: "new", url: "file:///C:/output.bin" },
    { id: "new", url: "https://example.com/private.txt" },
    { id: "other", url: "file:///C:/other.txt" },
  ].map(({ id, url }) => ({ getAttribute: (name: string) => name === "data-share" ? url : url.replace("file:///", ""), closest: () => ({ getAttribute: () => id }) }));
  const messages = ["old", "new", "other"].map((id) => ({ getAttribute: () => id, querySelector: () => null, querySelectorAll: () => cards.filter((card) => card.closest().getAttribute() === id) }));
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; readArtifacts(ids: Set<string>): Promise<unknown> };
  internal.evaluate = async (expression) => runInNewContext(expression, {
    document: { querySelectorAll: () => messages }, URL, Uint8Array, btoa,
    fetch: async (url: string) => { fetched.push(url); return new Response(png, { headers: { "content-type": "application/octet-stream" } }); },
  });
  assert.deepEqual(await internal.readArtifacts(new Set(["new"])), [{ kind: "image", filename: "output.bin", contentType: "image/png", data: png }]);
  assert.deepEqual(fetched, ["file:///C:/output.bin"]);
});

test("workbuddy CDP 产物下载失败不能伪装为纯文本成功", async () => {
  const client = new WorkbuddyCdpClient();
  const card = { getAttribute: (name: string) => name === "data-share" ? "file:///C:/missing.txt" : "C:/missing.txt", closest: () => ({ getAttribute: () => "new" }) };
  const message = { getAttribute: () => "new", querySelector: () => null, querySelectorAll: () => [card] };
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; readArtifacts(ids: Set<string>): Promise<unknown> };
  internal.evaluate = async (expression) => runInNewContext(expression, { document: { querySelectorAll: () => [message] }, URL, Uint8Array, btoa, fetch: async () => new Response(null, { status: 404 }) });
  await assert.rejects(() => internal.readArtifacts(new Set(["new"])), /产物读取失败/);
});

test("WorkBuddy 浏览器拒绝 file URL 时由 daemon 读取本轮产物", async () => {
  const directory = await mkdtemp(join(tmpdir(), "wb-artifact-local-"));
  const file = join(directory, "打印结果.pdf");
  const bytes = Buffer.from("%PDF-1.7\n本地文件回传");
  await writeFile(file, bytes);
  const card = { getAttribute: () => pathToFileURL(file).href };
  const message = { getAttribute: () => "new", querySelector: () => null, querySelectorAll: () => [card] };
  const client = new WorkbuddyCdpClient();
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; readArtifacts(ids: Set<string>): Promise<AgentAttachment[]> };
  internal.evaluate = expression => runInNewContext(expression, { document: { querySelectorAll: () => [message] }, URL, btoa, fetch: async () => { throw new TypeError("Failed to fetch"); } });
  try {
    const result = await internal.readArtifacts(new Set(["new"]));
    assert.equal(result[0].filename, "打印结果.pdf");
    assert.deepEqual(Buffer.from(result[0].data), bytes);
    await rm(file);
    await assert.rejects(internal.readArtifacts(new Set(["new"])), /ENOENT/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("workbuddy 不回传视频产物，保留图片和普通附件", async () => {
  const client = new WorkbuddyCdpClient();
  const fetched: string[] = [];
  let cancelled = false;
  const cards = ["file:///C:/movie.MP4", "file:///C:/movie.bin", "file:///C:/image.png"].map(url => ({ getAttribute: () => url }));
  const message = { getAttribute: () => "new", querySelector: () => null, querySelectorAll: () => cards };
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; readArtifacts(ids: Set<string>): Promise<Array<{ filename: string }>> };
  internal.evaluate = async expression => runInNewContext(expression, {
    document: { querySelectorAll: () => [message] }, URL, Uint8Array, btoa,
    fetch: async (url: string) => {
      fetched.push(url);
      if (url.endsWith('.bin')) return { ok: true, headers: { get: () => 'video/mp4' }, body: { cancel: async () => { cancelled = true; }, getReader() { throw new Error('不应读取视频'); } } };
      return new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1]));
    },
  });
  assert.deepEqual((await internal.readArtifacts(new Set(['new']))).map(item => item.filename), ['image.png']);
  assert.deepEqual(fetched, ['file:///C:/movie.bin', 'file:///C:/image.png']);
  assert.equal(cancelled, true);
});

test("workbuddy 最多等待二十分钟并遵守较短的显式超时", async () => {
  const timeouts: Array<number | undefined> = [];
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    direct: async () => '', complete: async request => { timeouts.push(request.timeoutMs); return { text: '已完成' }; },
  } });
  await plugin.activate({ config: { transport: 'cdp' }, logger: { info() {}, warn() {}, error() {} } });
  try {
    await plugin.handle({ task: '生成视频' });
    await plugin.handle({ task: '继续', timeoutMs: 1234 });
    await plugin.handle({ task: '旧版长等待', timeoutMs: 3_600_000 });
    assert.deepEqual(timeouts, [1_200_000, 1234, 1_200_000]);
  } finally { await plugin.deactivate('stop'); }
});

test("workbuddy CDP 读取当前产物面板隐藏文件时排除旧轮次与其他任务", async () => {
  const client = new WorkbuddyCdpClient();
  const fetched: string[] = [];
  const artifacts: Array<Record<string, unknown>> = [
    { uri: "file:///C:/image.png", conversationId: "task-a", requestId: "request-new" },
    { uri: "file:///C:/old.txt", conversationId: "task-a", requestId: "request-old" },
    { uri: "file:///C:/other.txt", conversationId: "task-b", requestId: "request-new" },
  ];
  const panel = { __reactFiberTest: { memoizedProps: { allArtifacts: artifacts, taskId: "task-a", artifactRequestId: "request-new" } } };
  const message = { getAttribute: () => "new", querySelectorAll: () => [], querySelector: () => panel };
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; readArtifacts(ids: Set<string>): Promise<unknown> };
  internal.evaluate = async (expression) => runInNewContext(expression, {
    document: { querySelectorAll: (selector: string) => selector === ".cr-agent[data-message-id]" ? [message] : [] }, URL, Uint8Array, btoa,
    fetch: async (url: string) => { fetched.push(url); return new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1])); },
  });
  const output = await internal.readArtifacts(new Set(["new"])) as Array<{ filename: string; kind: string }>;
  assert.equal(output.length, 1);
  assert.equal(output[0].filename, "image.png");
  assert.equal(output[0].kind, "image");
  assert.deepEqual(fetched, ["file:///C:/image.png"]);
  artifacts.push(
    { uri: "file:///C:/deleted-preview.png", conversationId: "task-a", requestId: "request-new", sourceTool: "WorkspaceWatcher" },
    { uri: "file:///C:/final.pdf", conversationId: "task-a", requestId: "request-new", sourceTool: "PresentFiles" },
  );
  fetched.length = 0;
  await internal.readArtifacts(new Set(["new"]));
  assert.deepEqual(fetched, ["file:///C:/final.pdf"]);
});

test("workbuddy CDP 在读取产物正文前拒绝超大文件", async () => {
  const client = new WorkbuddyCdpClient();
  let read = false;
  let cancelled = false;
  const card = { getAttribute: () => "file:///C:/large.bin" };
  const message = { getAttribute: () => "new", querySelector: () => null, querySelectorAll: () => [card] };
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; readArtifacts(ids: Set<string>): Promise<unknown> };
  internal.evaluate = async (expression) => runInNewContext(expression, {
    document: { querySelectorAll: () => [message] }, URL, Uint8Array, btoa,
    fetch: async () => ({ ok: true, headers: { get: () => String(32 * 1024 * 1024 + 1) }, body: { cancel: async () => { cancelled = true; }, getReader: () => { read = true; throw new Error("不应读取正文"); } } }),
  });
  await assert.rejects(() => internal.readArtifacts(new Set(["new"])), /32 MiB/);
  assert.equal(read, false);
  assert.equal(cancelled, true);
});

test("workbuddy CDP 在 drop 前记录文件标签，上传未确认时不发送", async () => {
  for (const createsChip of [true, false]) {
    const client = new WorkbuddyCdpClient({ timeoutMs: 1 });
    const chips: Array<{ textContent: string }> = [];
    let drops = 0;
    class Transfer { items = { add() {} }; }
    const editor = { querySelectorAll: () => chips, dispatchEvent() { drops++; if (createsChip) chips.push({ textContent: "输入.txt" }); } };
    const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; injectAttachments(items: unknown[]): Promise<void> };
    internal.evaluate = async (expression) => runInNewContext(expression, {
      document: { querySelector: () => editor, querySelectorAll: () => [{ textContent: "历史附件.txt" }] },
      DataTransfer: Transfer, File, DragEvent: class {}, atob, Uint8Array,
    });
    const upload = () => internal.injectAttachments([{ kind: "image", filename: "输入.txt", contentType: "image/png", data: new Uint8Array([1]) }]);
    if (createsChip) await upload();
    else await assert.rejects(upload, /附件上传未确认/);
    assert.equal(drops, 1);
  }
});

test("workbuddy CDP 等待附件处理完成才点击发送", async () => {
  const client = new WorkbuddyCdpClient();
  let readinessChecks = 0;
  let clicks = 0;
  const button = { get disabled() { return ++readinessChecks < 3; }, click() { clicks++; } };
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; cdp(): Promise<unknown>; injectAttachments(): Promise<void>; readArtifacts(): Promise<unknown> };
  internal.cdp = async () => undefined;
  internal.injectAttachments = async () => undefined;
  internal.readArtifacts = async () => [];
  internal.evaluate = async (expression) => {
    if (expression.includes('button[aria-label="发送"]')) return runInNewContext(expression, { document: { querySelector: () => button } });
    if (expression.includes("JSON.stringify")) return expression.includes("finished:") ? JSON.stringify([{ id: "user", userText: "读取附件" }, { id: "new", text: "已读取", finished: true }]) : "[]";
    return true;
  };
  assert.deepEqual(await client.complete({ task: "读取附件", attachments: [{ kind: "file", filename: "输入.txt", contentType: "text/plain", data: new Uint8Array([1]) }] }), { text: "已读取" });
  assert.equal(clicks, 1);
  assert.ok(readinessChecks >= 3);
});

test("workbuddy CDP 页面已停止但没有完成标记时仍回传可见文本", async () => {
  const client = new WorkbuddyCdpClient();
  let polls = 0;
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; cdp(): Promise<unknown>; readArtifacts(): Promise<unknown> };
  internal.cdp = async () => undefined;
  internal.readArtifacts = async () => [];
  internal.evaluate = async (expression) => {
    if (expression.includes("finished:")) {
      polls++;
      return JSON.stringify([{ id: "user", userText: "继续" }, { id: "new", text: "视频已停止", finished: false, stopped: true }]);
    }
    if (expression.includes("conversation-input-area")) return "[]";
    if (expression.includes('button[aria-label="发送"]')) return true;
    if (expression.includes("JSON.stringify")) return "[]";
    return true;
  };
  assert.deepEqual(await client.complete({ task: "继续", timeoutMs: 2_200 }), { text: "视频已停止" });
  assert.ok(polls >= 2);
});

test("WorkBuddy 忽略水合骨架的忙碌标记并及时完成回复及会话恢复", async () => {
  const skeleton = { closest: (selector: string) => selector === ".cr-message-list__hydration-skeleton-content" ? {} : null };
  const editor = { cloneNode: () => ({ textContent: "", querySelectorAll: () => [] }) };
  let clicks = 0;
  const conversation = {
    disabled: false,
    className: "_selected_",
    matches: () => true,
    getAttribute: (name: string) => name === "data-conversation-id" ? "saved" : null,
    click: () => { clicks++; },
  };
  const message = {
    getAttribute: (name: string) => name === "data-message-id" ? "reply" : null,
    querySelector: (selector: string) => selector === "[data-assistant-content]" ? { innerText: "图片已生成" } : null,
    querySelectorAll: () => [],
  };
  const document = {
    querySelectorAll: (selector: string) => selector === "[aria-busy=\"true\"]" ? [skeleton]
      : selector === "[data-conversation-id]" ? [conversation]
        : selector === ".cr-agent[data-message-id]" ? [message] : [],
    querySelector: (selector: string) => selector.includes("contenteditable") ? editor
      : selector.includes("[aria-busy=\"true\"]") ? skeleton : null,
  };

  const client = new WorkbuddyCdpClient() as any;
  client.evaluate = async (expression: string) => runInNewContext(expression, { document });
  client.waitFor = async () => undefined;
  assert.equal((await client.historyAvailability()).generating, false);
  await client.activateConversation("saved", true);
  assert.equal(clicks, 1);

  client.readInteraction = async () => undefined;
  client.readArtifacts = async () => [];
  const reply = await client.waitForReply(new Set(), 3_000);
  assert.deepEqual(reply, { text: "图片已生成" });
});

test("WorkBuddy 真实生成标记仍阻止会话恢复并等待回复", async () => {
  const generating = { closest: () => null };
  const editor = { cloneNode: () => ({ textContent: "", querySelectorAll: () => [] }) };
  const client = new WorkbuddyCdpClient() as any;
  const document = {
    querySelectorAll: (selector: string) => selector === "[aria-busy=\"true\"]" ? [generating] : [],
    querySelector: (selector: string) => selector.includes("contenteditable") ? editor
      : selector.includes("[aria-busy=\"true\"]") ? generating : null,
  };
  client.evaluate = async (expression: string) => runInNewContext(expression, { document });
  assert.equal((await client.historyAvailability()).generating, true);
  await assert.rejects(client.activateConversation("saved", true), /正在生成回复/);
});

test("WorkBuddy 隐藏正文回退读取 textContent 且排除隐藏思考区", async () => {
  const client = new WorkbuddyCdpClient() as any;
  const content = { innerText: "", textContent: "内部推理已完成 10s在线。有事直接说。", querySelectorAll: () => [{ innerText: "", textContent: "内部推理" }, { innerText: "", textContent: "已完成 10s" }] };
  const message = { getAttribute: () => "reply", querySelector: (selector: string) => selector === "[data-assistant-content]" ? content : {} };
  client.evaluate = async (expression: string) => runInNewContext(expression, { document: { querySelectorAll: (selector: string) => selector === ".cr-agent[data-message-id]" ? [message] : [], querySelector: () => null } });
  client.readInteraction = async () => undefined;
  client.readArtifacts = async () => [];
  assert.deepEqual(await client.waitForReply(new Set(), 1200), { text: "在线。有事直接说。" });
});

test("WorkBuddy 回复提取将 DOM 表格保留为 Markdown 表格", async () => {
  const client = new WorkbuddyCdpClient() as any;
  let renderedText = "概述\n项目\t说明\n任务\t侧栏\n表格后内容";
  const originalText = renderedText;
  let includeTableAction = true;
  const markdownElement = { set textContent(value: string) { this.innerText = value; }, innerText: "" };
  const row = (values: string[]) => ({ querySelectorAll: (selector: string) => selector === "th,td" ? values.map(text => ({ innerText: text })) : [] });
  const rows = [row(["项目", "说明"]), row(["任务", "侧栏 \\| 空间\n多行"])];
  const table = {
    querySelectorAll: (selector: string) => selector === "tr" ? rows : [],
    replaceWith(element: typeof markdownElement) { renderedText = `概述\n${element.innerText}\n表格后内容`; },
  };
  const tableAction = { remove() { includeTableAction = false; } };
  const clone = {
    style: { cssText: "", width: "" },
    querySelectorAll: (selector: string) => selector === "table" ? [table] : selector === ".cr-message-quote-table-menu" ? [tableAction] : [],
    remove() { removed = true; },
    get innerText() { return `${includeTableAction ? "添加到对话\n" : ""}${renderedText}`; },
  };
  let removed = false;
  const content = { innerText: renderedText, querySelector: (selector: string) => selector === "table" ? table : null, cloneNode: () => clone, querySelectorAll: () => [] };
  (content as any).getBoundingClientRect = () => ({ width: 400 });
  (content as any).after = (element: unknown) => { assert.equal(element, clone); };
  const message = { getAttribute: () => "reply", querySelector: (selector: string) => selector === "[data-assistant-content]" ? content : {} };
  client.evaluate = async (expression: string) => runInNewContext(expression, { document: {
    querySelectorAll: (selector: string) => selector === ".cr-agent[data-message-id]" ? [message] : [],
    querySelector: () => null,
    createElement: () => markdownElement,
  } });
  client.readInteraction = async () => undefined;
  client.readArtifacts = async () => [];
  assert.deepEqual(await client.waitForReply(new Set(), 1200), { text: [
    "概述",
    "| 项目 | 说明 |",
    "| --- | --- |",
    `| 任务 | ${String.raw`侧栏 \\\| 空间 多行`} |`,
    "表格后内容",
  ].join("\n") });
  assert.equal(clone.style.width, "400px");
  assert.equal(removed, true);
  assert.equal(includeTableAction, false);
  assert.equal(content.innerText, originalText);
});

test("WorkBuddy 等待期间会话切换立即拒绝其他任务的正文和产物", async () => {
  const client = new WorkbuddyCdpClient() as any;
  const forwarded: string[] = [];
  let artifacts = 0;
  client.conversationId = async () => "other";
  const message = { getAttribute: () => "foreign", querySelector: (selector: string) => selector === "[data-assistant-content]" ? { innerText: "其他任务结果" } : {} };
  client.evaluate = async (expression: string) => runInNewContext(expression, { document: {
    querySelectorAll: (selector: string) => selector === "[data-conversation-id]" ? [{ className: "_selected_", getAttribute: () => "other" }] : [message],
    querySelector: () => ({}),
  } });
  client.readInteraction = async () => undefined;
  client.readArtifacts = async () => { artifacts++; return []; };
  await assert.rejects(client.waitForReply(new Set(), 2000, undefined, undefined, "logical", async (text: string) => { forwarded.push(text); }, undefined, "saved"), (error: any) => error.code === "WORKBUDDY_CONVERSATION_CHANGED");
  assert.deepEqual(forwarded, []);
  assert.equal(artifacts, 0);
});

test("WorkBuddy 缺少新任务标识时不能把首次选中的旧会话当成本次任务", async () => {
  const client = new WorkbuddyCdpClient() as any;
  client.conversationId = async () => "other";
  const message = { getAttribute: () => "foreign", querySelector: (selector: string) => selector === "[data-assistant-content]" ? { innerText: "其他任务结果" } : {} };
  client.evaluate = async (expression: string) => runInNewContext(expression, { document: {
    querySelectorAll: (selector: string) => selector === "[data-conversation-id]" ? [{ className: "_selected_", getAttribute: () => "other" }] : [message],
    querySelector: () => ({}),
  } });
  client.readInteraction = async () => undefined;
  client.readArtifacts = async () => [];
  await assert.rejects(client.waitForReply(new Set(), 1200, undefined, undefined, "logical", undefined, undefined, null), (error: any) => error.code === "WORKBUDDY_CONVERSATION_CHANGED");
});

for (const [mode, label] of [["created", "等待侧栏及输入组件同步后绑定新 ID"], ["delayed", "分配 ID 超过单条 CDP 时限仍只提交一次"], ["navigation", "提交后立即点击旧任务时拒绝绑定"], ["timeout", "分配 ID 超时后清理监听"], ["changed", "输入组件就绪前再切换时拒绝绑定"]]) {
  test(`WorkBuddy 首页${label}`, async () => {
    const client = new WorkbuddyCdpClient({ timeoutMs: 150 }) as any;
    let selected: string | null = null;
    let input: string | null = null;
    const listeners = new Map<string, () => void>();
    const bound: unknown[] = [];
    let clicks = 0;
    const editor = { innerText: "", focus() {}, __reactFiberTest: { memoizedProps: { get viewConversationId() { return input; } } } };
    const button = { disabled: false, click() {
      clicks++;
      listeners.get("click")?.();
      if (mode === "created" || mode === "changed") selected = "created";
      if (mode === "created") setTimeout(() => { input = "created"; }, 0);
      if (mode === "delayed") setTimeout(() => { selected = input = "created"; }, 300);
      if (mode === "navigation") setTimeout(() => { listeners.get("click")?.(); selected = input = "other"; }, 0);
      if (mode === "changed") setTimeout(() => { selected = input = "other"; }, 75);
    } };
    const page = createContext({ setTimeout, clearTimeout, setInterval, clearInterval, window: { getSelection() {} }, document: {
      querySelectorAll: (selector: string) => selector === "[data-conversation-id]" ? ["other", ...(selected === "created" ? ["created"] : [])].map(id => ({ className: selected === id ? "_selected_" : "", getAttribute: () => id })) : [],
      querySelector: (selector: string) => selector.includes("contenteditable") ? editor : selector.includes('button[aria-label="发送"]') ? button : null,
      createRange: () => ({ selectNodeContents() {} }),
      addEventListener: (name: string, callback: () => void) => { listeners.set(name, callback); },
      removeEventListener: (name: string) => { listeners.delete(name); },
    } });
    client.evaluate = async (expression: string) => runInContext(expression, page);
    client.cdp = async (method: string, params: any) => { if (method === "Input.insertText") editor.innerText = params.text; };
    client.waitForReply = async (...args: unknown[]) => { bound.push(args[7]); return { text: "已完成" }; };
    const response = client.complete({ task: "在线不？", sessionId: "logical", timeoutMs: 600 }, undefined, false, null);
    if (mode === "created" || mode === "delayed") {
      assert.deepEqual(await response, { text: "已完成" });
      assert.deepEqual(bound, ["created"]);
    } else {
      await assert.rejects(response, /会话|任务标识/);
      assert.deepEqual(bound, []);
    }
    assert.equal(clicks, 1);
    assert.equal(listeners.size, 0);
  });
}

test("WorkBuddy 正文快照之后切换会话也不能读取其他任务的确认选项", async () => {
  const client = new WorkbuddyCdpClient() as any;
  let selected = "saved";
  const editor = { __reactFiberTest: { memoizedProps: { get viewConversationId() { return selected; } } } };
  const message = { getAttribute: () => "reply", querySelector: (selector: string) => selector === "[data-assistant-content]" ? { innerText: "本轮正文" } : {} };
  const option = { innerText: "其他会话选项", closest: () => ({ innerText: "其他会话确认？", getAttribute: () => "foreign", querySelector: () => ({ innerText: "其他会话正文" }) }) };
  client.evaluate = async (expression: string) => {
    if (expression.includes("conversation-input-area")) selected = "other";
    return runInNewContext(expression, { document: {
      querySelectorAll: (selector: string) => selector === "[data-conversation-id]" ? [{ className: "_selected_", getAttribute: () => selected }] : selector === ".cr-agent[data-message-id]" ? [message] : [option],
      querySelector: (selector: string) => selector.includes("contenteditable") ? editor : null,
    } });
  };
  client.readArtifacts = async () => [];
  await assert.rejects(client.waitForReply(new Set(), 1200, undefined, undefined, "logical", undefined, undefined, "saved"), (error: any) => error.code === "WORKBUDDY_CONVERSATION_CHANGED");
  assert.equal(client.pendingInteraction, undefined);
});

test("WorkBuddy 产物读取前及异步读取期间切换会话均拒绝成功回传", async () => {
  for (const initial of ["other", "saved"]) {
    const client = new WorkbuddyCdpClient() as any;
    let selected = initial;
    const editor = { __reactFiberTest: { memoizedProps: { get viewConversationId() { return selected; } } } };
    const message = { getAttribute: () => "reply", querySelector: () => null, querySelectorAll: () => [{ getAttribute: () => "file:///result.txt" }] };
    client.evaluate = async (expression: string) => runInNewContext(expression, { URL, btoa, fetch: async () => {
      selected = "other";
      return new Response("结果", { headers: { "content-type": "text/plain" } });
    }, document: {
      querySelectorAll: (selector: string) => selector === "[data-conversation-id]" ? [{ className: "_selected_", getAttribute: () => selected }] : [message],
      querySelector: () => editor,
    } });
    await assert.rejects(client.readArtifacts(new Set(["reply"]), "saved"), (error: any) => error.code === "WORKBUDDY_CONVERSATION_CHANGED");
  }
});

test("workbuddy CDP 选择后仍在处理时不能把工具状态当成最终回复", async () => {
  const client = new WorkbuddyCdpClient();
  let polls = 0;
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; readArtifacts(): Promise<unknown>; waitForReply(ids: Set<string>, timeoutMs: number): Promise<unknown> };
  internal.readArtifacts = async () => [];
  const message = {
    getAttribute: (name: string) => name === "data-message-id" ? "new" : name === "data-message-processing" && polls < 3 ? "true" : null,
    querySelector: (selector: string) => selector === "[data-assistant-content]" ? { innerText: polls < 3 ? "执行中\nSensitiveProtection" : "图片已收到：1024×768" } : polls >= 3 ? {} : null,
  };
  internal.evaluate = async (expression) => {
    if (expression.includes("finished:")) polls++;
    return runInNewContext(expression, { document: {
      querySelectorAll: (selector: string) => selector === ".cr-agent[data-message-id]" ? [message] : [],
      querySelector: (selector: string) => selector.includes('button[aria-label="停止"]') && polls < 3 ? {} : null,
    } });
  };
  assert.deepEqual(await internal.waitForReply(new Set(), 4_000), { text: "图片已收到：1024×768" });
  assert.equal(polls, 3);
});

test("workbuddy CDP 选择框先回传选项，收到序号后点击并继续等待", async () => {
  const client = new WorkbuddyCdpClient();
  let polls = 0;
  let clicks = 0;
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; cdp(): Promise<unknown>; readArtifacts(): Promise<unknown> };
  internal.cdp = async () => undefined;
  internal.readArtifacts = async () => [];
  internal.evaluate = async (expression) => {
    if (expression.includes("finished:")) {
      polls++;
      return JSON.stringify(polls === 1
        ? [{ id: "user", userText: "生成视频" }, { id: "new", text: "", finished: false, stopped: false }]
        : [{ id: "new", text: "视频已开始", finished: true, stopped: true }]);
    }
    if (expression.includes("option.click")) { clicks++; return true; }
    if (expression.includes("conversation-input-area")) {
      assert.match(expression, /conversation-input-area/);
      return polls === 1 ? JSON.stringify({ prompt: "确认开始生成视频？", options: ["确认", "本次会话始终允许", "拒绝"], messageId: "new", initialText: "" }) : "[]";
    }
    if (expression.includes('button[aria-label="发送"]')) return true;
    if (expression.includes("JSON.stringify")) return "[]";
    return true;
  };
  assert.equal((await client.complete({ task: "生成视频", timeoutMs: 2_200 })).text, "确认开始生成视频？\n1. 确认\n2. 本次会话始终允许\n3. 拒绝");
  assert.deepEqual(await client.complete({ task: "1", timeoutMs: 2_200 }), { text: "视频已开始" });
  assert.equal(clicks, 1);
});

test("workbuddy CDP 回传敏感凭证选择框并按同一组选项继续", async () => {
  const client = new WorkbuddyCdpClient();
  let clicked = -1;
  const labels = ["允许访问", "允许加密访问（推荐）", "禁止访问"];
  const root = { innerText: `是否允许模型访问敏感凭证？\n${labels.map((text, index) => `${index + 1}\n${text}`).join("\n")}` };
  const nodes = labels.map((text, index) => ({
    innerText: `${index + 1}\n${text}`, textContent: `${index + 1}${text}`,
    parentElement: { innerText: "只有选项" },
    closest: (selector: string) => selector.includes("pending-sandbox-panel") ? root : null,
    getAttribute: () => null, click: () => { clicked = index; },
  }));
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; readInteraction(): Promise<unknown>; pendingInteraction: unknown; waitForReply(): Promise<unknown> };
  internal.evaluate = async (expression) => runInNewContext(expression, { document: { querySelectorAll: (selector: string) => selector.includes(".pending-sandbox-panel button") ? nodes : [] } });
  const interaction = await internal.readInteraction();
  assert.deepEqual(interaction, { prompt: "是否允许模型访问敏感凭证？", options: labels, initialText: "" });
  internal.pendingInteraction = interaction;
  internal.waitForReply = async () => ({ text: "已继续" });
  assert.deepEqual(await client.complete({ task: "2" }), { text: "已继续" });
  assert.equal(clicked, 1);
});

test("workbuddy CDP 高额确认框只读取按钮选项", async () => {
  const client = new WorkbuddyCdpClient();
  const labels = ["确认", "本次会话始终允许", "拒绝"];
  const root = { innerText: `确认开始生成视频？\n积分消耗较高\n${labels.map((text, index) => `${index + 1}\n${text}`).join("\n")}` };
  const nodes = labels.map((text, index) => ({
    tagName: "BUTTON", className: "conversation-high-credit-approval__option", innerText: `${index + 1}\n${text}`, textContent: `${index + 1}${text}`,
    closest: (selector: string) => selector.includes("conversation-high-credit-approval") ? root : null,
    getAttribute: (name: string) => name === "data-message-id" ? "new" : null,
    querySelector: () => ({ innerText: "" }), click: () => undefined,
  }));
  const descendants = nodes.flatMap((node, index) => [node,
    { ...node, tagName: "SPAN", className: "conversation-high-credit-approval__option-num", innerText: String(index + 1) },
    { ...node, tagName: "SPAN", className: "conversation-high-credit-approval__option-text", innerText: labels[index] },
  ]);
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; readInteraction(): Promise<unknown> };
  internal.evaluate = async (expression) => runInNewContext(expression, { document: {
    querySelectorAll: (selector: string) => {
      return descendants.filter(node => selector.split(",").some(part => {
        if (part.startsWith(".")) return part.slice(1) === node.className;
        if (part.startsWith("button") && node.tagName !== "BUTTON") return false;
        const classes = [...part.matchAll(/\[class\*=['"]([^'"]+)['"]\]/g)].map(match => match[1]);
        return classes.length > 0 && classes.every(value => node.className.includes(value));
      }));
    },
  } });
  assert.deepEqual(await internal.readInteraction(), { prompt: "确认开始生成视频？\n积分消耗较高", options: labels, initialText: "" });
});

test("workbuddy CDP 执行中的可见消息也回传，不等待最终答案", async () => {
  const client = new WorkbuddyCdpClient();
  const forwarded: string[] = [];
  let polls = 0;
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; readArtifacts(): Promise<unknown>; waitForReply(ids: Set<string>, timeout: number, changedId?: string, initialText?: string, sessionId?: string, onMessage?: (text: string) => Promise<void>): Promise<unknown> };
  internal.readArtifacts = async () => [];
  internal.evaluate = async expression => {
    if (expression.includes("finished:")) {
      polls++;
      return JSON.stringify([{ id: "new", text: polls < 3 ? "请补充视频时长" : "视频已生成", finished: polls >= 3, stopped: false }]);
    }
    return "null";
  };
  assert.deepEqual(await internal.waitForReply(new Set(), 4_000, undefined, undefined, "peer", async text => { forwarded.push(text); }), { text: "视频已生成" });
  assert.deepEqual(forwarded, ["请补充视频时长"]);
});

test("workbuddy 完成后读取桌面会话标识失败，不覆盖最终回复和 PDF", async () => {
  const output = { kind: "file" as const, filename: "知识梳理单.pdf", contentType: "application/pdf", data: new Uint8Array([1, 2, 3]) };
  const warnings: Array<{ message: string; fields?: unknown }> = [];
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    direct: async () => "PDF 已整理完成",
    createTask: async () => undefined,
    complete: async () => ({ text: "PDF 已整理完成", attachments: [output] }),
    conversationId: async () => { throw new Error("WorkBuddy 页面 JS 异常：TypeError: Failed to fetch"); },
  } });
  await plugin.activate({ config: { transport: "cdp" }, logger: { info() {}, warn(message, fields) { warnings.push({ message, fields }); }, error() {} } });
  const response = await plugin.handle({ task: "整理成 PDF", sessionId: "session-a" });
  assert.deepEqual(response, { text: "PDF 已整理完成", attachments: [output], sessionId: "session-a" });
  assert.match(warnings[0]?.message ?? "", /会话状态同步失败，已保留本轮回复/);
  assert.match(JSON.stringify(warnings[0]?.fields), /Failed to fetch/);
});

test("workbuddy CDP 多条可见消息保留分隔并返回完整正文", async () => {
  const client = new WorkbuddyCdpClient();
  const forwarded: string[] = [];
  let polls = 0;
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; readArtifacts(): Promise<unknown>; waitForReply(ids: Set<string>, timeout: number, changedId?: string, initialText?: string, sessionId?: string, onMessage?: (text: string) => Promise<void>): Promise<unknown> };
  internal.readArtifacts = async () => [];
  internal.evaluate = async expression => {
    if (expression.includes("finished:")) {
      polls++;
      return JSON.stringify([
        { id: "first", text: "第一条结果", finished: true, stopped: true },
        { id: "second", text: polls < 3 ? "第二条处理中" : "第二条结果", finished: polls >= 3, stopped: polls >= 3 },
      ]);
    }
    return "null";
  };
  assert.deepEqual(await internal.waitForReply(new Set(), 4_000, undefined, undefined, "peer", async text => { forwarded.push(text); }), { text: "第一条结果\n\n第二条结果" });
  assert.deepEqual(forwarded, ["第一条结果\n\n第二条处理中"]);
});

test("workbuddy CDP 只过滤思考区域，保留全部可见正文", async () => {
  const client = new WorkbuddyCdpClient();
  const content = { innerText: "深度思考\n内部推理\n请确认是否继续\n生成结果已保存", querySelectorAll: () => [{ innerText: "深度思考\n内部推理\n" }] };
  const message = { getAttribute: () => "new", querySelector: (selector: string) => selector === "[data-assistant-content]" ? content : {} };
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; readArtifacts(): Promise<unknown>; waitForReply(ids: Set<string>, timeout: number): Promise<unknown> };
  internal.readArtifacts = async () => [];
  internal.evaluate = async expression => runInNewContext(expression, { document: {
    querySelectorAll: (selector: string) => selector === ".cr-agent[data-message-id]" ? [message] : [],
    querySelector: () => null,
  } });
  assert.deepEqual(await internal.waitForReply(new Set(), 2_000), { text: "请确认是否继续\n生成结果已保存" });
});

test("workbuddy CDP 选择框不截断同轮可见正文", async () => {
  const client = new WorkbuddyCdpClient();
  const forwarded: string[] = [];
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; waitForReply(ids: Set<string>, timeout: number, changedId?: string, initialText?: string, sessionId?: string, onMessage?: (text: string) => Promise<void>): Promise<unknown> };
  internal.evaluate = async expression => expression.includes("finished:")
    ? JSON.stringify([{ id: "new", text: "已准备好，请选择项目", finished: false, stopped: false }])
    : JSON.stringify({ prompt: "选择项目", options: ["项目甲", "项目乙"] });
  assert.deepEqual(await internal.waitForReply(new Set(), 2_000, undefined, undefined, "peer", async text => { forwarded.push(text); }), { text: "已准备好，请选择项目\n\n选择项目\n1. 项目甲\n2. 项目乙" });
  assert.deepEqual(forwarded, ["已准备好，请选择项目"]);
});

test("workbuddy CDP 重载后从当前会话恢复选择框，不重复发送任务", async () => {
  const client = new WorkbuddyCdpClient();
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; cdp(): Promise<unknown> };
  internal.cdp = async () => { throw new Error("不应重新输入任务"); };
  internal.evaluate = async expression => expression.includes("conversation-input-area") ? JSON.stringify({ prompt: "确认开始生成视频？", options: ["确认", "拒绝"] }) : "[]";
  assert.deepEqual(await client.complete({ task: "查看待选项", sessionId: "session-a" }), { text: "确认开始生成视频？\n1. 确认\n2. 拒绝" });
  assert.equal(client.pendingInteractionSessionId(), "session-a");
});

test("workbuddy CDP 附件改变正文时拒绝发送", async () => {
  const client = new WorkbuddyCdpClient();
  let sent = false;
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; cdp(method: string): Promise<unknown>; injectAttachments(items: unknown[]): Promise<void> };
  internal.cdp = async () => undefined;
  internal.injectAttachments = async () => undefined;
  internal.evaluate = async (expression) => {
    if (expression.includes("cloneNode")) return false;
    if (expression.includes('button[aria-label="发送"]')) { sent = true; return true; }
    if (expression.includes("JSON.stringify")) return expression.includes("finished:") ? JSON.stringify([{ id: "new", text: "不应发送", finished: true }]) : "[]";
    return true;
  };
  await assert.rejects(() => client.complete({ task: "当前正文", attachments: [{ kind: "file", filename: "输入.txt", contentType: "text/plain", data: new Uint8Array([1]) }] }), /正文.*校验失败/);
  assert.equal(sent, false);
});

test("workbuddy CDP 允许只包含产物的完成回复", async () => {
  const client = new WorkbuddyCdpClient();
  const output = { kind: "file" as const, filename: "输出.txt", contentType: "text/plain", data: new Uint8Array([1]) };
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; cdp(): Promise<unknown>; readArtifacts(ids: Set<string>): Promise<unknown> };
  internal.cdp = async () => undefined;
  internal.readArtifacts = async (ids) => { assert.deepEqual([...ids], ["new"]); return [output]; };
  internal.evaluate = async (expression) => expression.includes("JSON.stringify") ? expression.includes("finished:") ? JSON.stringify([{ id: "user", userText: "生成附件" }, { id: "new", finished: true }]) : "[]" : true;
  assert.deepEqual(await client.complete({ task: "生成附件", timeoutMs: 2 }), { text: "", attachments: [output] });
});

test("workbuddy CDP 通用文件物化失败时不投递附件", async () => {
  const client = new WorkbuddyCdpClient();
  let dropped = false;
  const adapter = { downloadFileToLocal: async () => ({ success: false }), cleanupDownloadedTemporaryFile: async () => ({ success: true }) };
  let fiber: any = { memoizedProps: { value: { adapter } } };
  for (let depth = 0; depth < 140; depth++) fiber = { return: fiber };
  const editor = { __reactFiberTest: fiber, querySelectorAll: () => [], dispatchEvent: () => { dropped = true; } };
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; injectAttachments(items: unknown[], paths: string[]): Promise<void> };
  internal.evaluate = async (expression) => runInNewContext(expression, { document: { querySelector: () => editor }, DataTransfer: class { items = { add() {} }; }, File, DragEvent: class {}, atob, Uint8Array });
  await assert.rejects(() => internal.injectAttachments([{ kind: "file", filename: "输入.txt", contentType: "text/plain", data: new Uint8Array([1]) }], []), /附件.*物化失败/);
  assert.equal(dropped, false);
});

test("workbuddy CDP 成功和发送失败均清理本次临时文件", async () => {
  for (const fail of [false, true]) {
    const client = new WorkbuddyCdpClient();
    const cleaned: string[][] = [];
    const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; cdp(): Promise<unknown>; injectAttachments(items: unknown[], paths: string[]): Promise<void>; cleanupTemporaryFiles(paths: string[]): Promise<void>; readArtifacts(): Promise<unknown> };
    internal.cdp = async () => undefined;
    internal.injectAttachments = async (_items, paths) => { paths.push("C:\\Temp\\workbuddy-artifacts\\unique\\输入.txt"); if (fail) throw new Error("附件投递失败"); };
    internal.cleanupTemporaryFiles = async (paths) => { cleaned.push([...paths]); };
    internal.readArtifacts = async () => [];
    internal.evaluate = async (expression) => expression.includes("JSON.stringify") ? expression.includes("finished:") ? JSON.stringify([{ id: "user", userText: "读取附件" }, { id: "new", text: "完成", finished: true }]) : "[]" : true;
    const run = () => client.complete({ task: "读取附件", attachments: [{ kind: "file", filename: "输入.txt", contentType: "text/plain", data: new Uint8Array([1]) }] });
    if (fail) await assert.rejects(run, /附件投递失败/);
    else assert.equal((await run()).text, "完成");
    assert.deepEqual(cleaned, [["C:\\Temp\\workbuddy-artifacts\\unique\\输入.txt"]]);
  }
});

test("workbuddy CDP 为普通文件设置真实路径并只清理本次物化路径", async () => {
  const client = new WorkbuddyCdpClient();
  const filename = "输入.txt";
  const path = "C:\\Temp\\workbuddy-artifacts\\unique\\输入.txt";
  const chips: Array<{ textContent: string }> = [];
  const dropped: File[] = [];
  const cleaned: string[] = [];
  const adapter = {
    downloadFileToLocal: async (input: unknown) => { assert.deepEqual(JSON.parse(JSON.stringify(input)), { url: "", fileName: filename, contentBase64: "AQ==" }); return { success: true, filePath: path }; },
    cleanupDownloadedTemporaryFile: async (value: string) => { cleaned.push(value); return { success: true }; },
  };
  const editor = { __reactFiberTest: { memoizedProps: { value: { adapter } } }, querySelectorAll: () => chips, dispatchEvent() { chips.push({ textContent: filename }); } };
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; injectAttachments(items: unknown[], paths: string[]): Promise<void>; cleanupTemporaryFiles(paths: string[]): Promise<void> };
  const sandbox = { document: { querySelector: () => editor }, DataTransfer: class { items = { add: (file: File) => dropped.push(file) }; }, File, DragEvent: class {}, atob, Uint8Array };
  internal.evaluate = async (expression) => runInNewContext(expression, sandbox);
  const paths: string[] = [];
  await internal.injectAttachments([{ kind: "file", filename, contentType: "text/plain", data: new Uint8Array([1]) }], paths);
  assert.deepEqual(paths, [path]);
  assert.equal((dropped[0] as File & { path: string }).path, path);
  await internal.cleanupTemporaryFiles(paths);
  assert.deepEqual(cleaned, [path]);
});

test("workbuddy CDP 单个临时附件清理失败后仍清理其余附件", async () => {
  const client = new WorkbuddyCdpClient();
  const cleaned: string[] = [];
  const adapter = { cleanupDownloadedTemporaryFile: async (path: string) => { cleaned.push(path); if (path === "first") throw new Error("清理失败"); return { success: true }; } };
  const editor = { __reactFiberTest: { memoizedProps: { value: { adapter } } } };
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; cleanupTemporaryFiles(paths: string[]): Promise<void> };
  internal.evaluate = async (expression) => runInNewContext(expression, { document: { querySelector: () => editor } });
  await assert.rejects(() => internal.cleanupTemporaryFiles(["first", "second"]), /临时附件清理失败/);
  assert.deepEqual(cleaned, ["first", "second"]);
});

test("workbuddy CDP 清理失败时保留原始请求错误", async () => {
  const client = new WorkbuddyCdpClient();
  const original = new Error("附件投递失败");
  const cleanup = new Error("临时附件清理失败");
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; cdp(): Promise<unknown>; injectAttachments(items: unknown[], paths: string[]): Promise<void>; cleanupTemporaryFiles(paths: string[]): Promise<void> };
  internal.cdp = async () => undefined;
  internal.evaluate = async (expression) => expression.includes("JSON.stringify") ? "[]" : true;
  internal.injectAttachments = async (_items, paths) => { paths.push("own-path"); throw original; };
  internal.cleanupTemporaryFiles = async () => { throw cleanup; };
  await assert.rejects(() => client.complete({ task: "读取附件", attachments: [{ kind: "file", filename: "输入.txt", contentType: "text/plain", data: new Uint8Array([1]) }] }), (error: unknown) => error instanceof AggregateError && error.errors[0] === original && error.errors[1] === cleanup && error.cause === original);
});

test("workbuddy CDP 等待页面 Promise 时保持全局引用并在返回后释放", async () => {
  const client = new WorkbuddyCdpClient();
  const sandbox = { calls: 0 };
  const internal = client as unknown as { cdp(method: string, params: { expression: string }): Promise<unknown>; evaluate(expression: string): Promise<unknown> };
  internal.cdp = async (_method, params) => {
    const value = runInNewContext(params.expression, sandbox);
    if (value && typeof value.then === "function") assert.ok(Object.values(sandbox).some((state: any) => state?.promise === value), "等待中的 Promise 必须保留强引用");
    return { result: { result: { value: await value } } };
  };
  assert.equal(await internal.evaluate("(async () => { calls++; return '完成'; })()"), "完成");
  assert.deepEqual(Object.keys(sandbox), ["calls"]);
  assert.equal(sandbox.calls, 1);
});

test("workbuddy CDP 顶层协议错误不能作为 undefined 成功结果", async () => {
  const client = new WorkbuddyCdpClient();
  const internal = client as unknown as { cdp(): Promise<unknown>; evaluate(expression: string): Promise<unknown> };
  internal.cdp = async () => ({ error: { code: -32000, message: "Promise was collected" } });
  await assert.rejects(() => internal.evaluate("Promise.resolve(true)"), /CDP.*Promise was collected/);
});

test("workbuddy CDP 投递结果丢失时恢复物化路径且不重复 drop", async () => {
  const client = new WorkbuddyCdpClient();
  const sandbox: Record<string, unknown> = {};
  let drops = 0;
  const path = "C:\\Temp\\workbuddy-artifacts\\one\\输入.txt";
  const adapter = { downloadFileToLocal: async () => ({ success: true, filePath: path }), cleanupDownloadedTemporaryFile: async () => ({ success: true }) };
  const editor = { __reactFiberTest: { memoizedProps: { value: { adapter } } }, querySelectorAll: () => [], dispatchEvent() { drops++; } };
  Object.assign(sandbox, { document: { querySelector: () => editor }, DataTransfer: class { items = { add() {} }; }, File, DragEvent: class {}, atob, Uint8Array });
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; injectAttachments(items: unknown[], paths: string[]): Promise<void> };
  internal.evaluate = async (expression) => {
    const value = await runInNewContext(expression, sandbox);
    if (expression.includes("dispatchEvent(new DragEvent")) throw new Error("CDP Runtime.evaluate：Promise was collected");
    return value;
  };
  const paths: string[] = [];
  await assert.rejects(() => internal.injectAttachments([{ kind: "file", filename: "输入.txt", contentType: "text/plain", data: new Uint8Array([1]) }], paths), /Promise was collected/);
  assert.deepEqual(paths, [path]);
  assert.equal(drops, 1);
  assert.ok(!Object.keys(sandbox).some((key) => key.startsWith("__agentBridgeUpload")));
});

test("workbuddy 清单使用 CDP 插件能力并保持发布版本一致", async () => {
  assert.equal(workbuddyManifest.id, "workbuddy");
  assert.deepEqual(workbuddyManifest.capabilities, ["chat", "health", "model-provider", "desktop-layouts"]);
  for (const file of ["packages/workbuddy/package.json", "packages/workbuddy/plugin.json", "plugins/workbuddy/plugin.json"]) {
    const metadata = JSON.parse(await readFile(file, "utf8"));
    assert.equal(workbuddyManifest.version, metadata.version, file);
  }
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

test("workbuddy 新建任务失败后同一会话可重试并恢复普通对话", async () => {
  let shouldFail = true;
  let creates = 0;
  const calls: string[] = [];
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async () => { creates++; if (shouldFail) throw new Error("创建失败"); },
    direct: async (task: string) => { calls.push(task); return `回复:${task}`; },
  } });
  await plugin.activate({ config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } });
  await assert.rejects(() => plugin.handle({ task: "首次消息", sessionId: "session-b" }), /创建失败/);
  shouldFail = false;
  assert.equal((await plugin.handle({ task: "重试普通对话", sessionId: "session-b" })).text, "回复:重试普通对话");
  assert.equal(creates, 2);
  assert.deepEqual(calls, ["重试普通对话"]);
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

test("workbuddy 缺少桌面绑定时只为本次新消息重开任务，新建失败不提交", async () => {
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
  await assert.rejects(() => plugin.handle({ task: "续聊", sessionId: "new-session" }), /校验失败/);
  assert.equal(creates, 3);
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

test("workbuddy CDP 新建核验新身份或首页，允许输入框已有内容但拒绝旧任务", async () => {
  for (const [initialMessages, clearsMessages, changesIdentity, home, draft, succeeds] of [
    [1, true, true, false, "", true],
    [1, false, true, false, "", false],
    [1, true, false, false, "", false],
    [1, true, false, true, "", true],
    [0, true, false, true, "", true],
    [1, true, false, true, "未发送草稿", true],
    [1, true, true, false, "Excel 表格处理", true],
  ] as const) {
    let messages = initialMessages;
    let conversationId = "old-conversation";
    let clicked = false;
    const button = { textContent: "新建任务", disabled: false, getAttribute: () => null, click: () => { clicked = true; if (clearsMessages) messages = 0; if (changesIdentity) conversationId = "new-conversation"; } };
    const editor = {
      innerText: home ? `\uFEFF\n今天帮你做些什么？${draft}` : draft,
      querySelector: () => home && clicked ? { textContent: "今天帮你做些什么？@ 添加上下文，/调用技能与指令" } : null,
      cloneNode: () => ({ textContent: draft, querySelectorAll: () => [{ remove() {} }] }),
    };
    const document = {
      querySelectorAll: (selector: string) => selector === '.cr-agent[data-message-id]' ? Array(messages).fill({}) : selector === '[data-conversation-id]' ? home && clicked ? [] : [{ className: "_selected_old", getAttribute: () => conversationId }] : [button],
      querySelector: () => editor,
    };
    const client = new WorkbuddyCdpClient({ timeoutMs: 50 });
    const evaluator = client as unknown as { evaluate(expression: string): Promise<unknown>; pendingInteraction: unknown; pendingInteractionCleanup?: string[]; cleanupTemporaryFiles(paths: readonly string[]): Promise<void> };
    evaluator.evaluate = async (expression) => runInNewContext(expression, { document, location: { href: "app://workbuddy/task/old" } });
    evaluator.pendingInteraction = { prompt: "请选择项目", options: ["项目甲"], sessionId: "old-session" };
    evaluator.pendingInteractionCleanup = ["C:/Temp/旧附件.png"];
    const cleaned: string[] = [];
    evaluator.cleanupTemporaryFiles = async (paths) => { cleaned.push(...paths); };
    if (succeeds) await client.createTask();
    else await assert.rejects(() => client.createTask(), /新任务状态校验失败/);
    assert.equal(clicked, true);
    assert.equal(client.pendingInteractionSessionId(), succeeds ? undefined : "old-session");
    assert.deepEqual(cleaned, succeeds ? ["C:/Temp/旧附件.png"] : []);
    assert.deepEqual(evaluator.pendingInteractionCleanup, succeeds ? undefined : ["C:/Temp/旧附件.png"]);
  }
});

test("workbuddy CDP 新建接受旧任务退回无 ID 落地页及已在落地页的启动", async () => {
  for (const initialId of ["old-conversation", null]) {
    let conversationId: string | null = initialId;
    let messages = initialId ? 1 : 0;
    let placeholderRemoved = false;
    const clone = { get textContent() { return placeholderRemoved ? "\uFEFF\u200B\n" : "\uFEFF\u200B\n今天帮你做些什么？"; }, querySelectorAll: () => [{ remove: () => { placeholderRemoved = true; } }] };
    const editor = { innerText: "\uFEFF\u200B\n今天帮你做些什么？", querySelector: () => conversationId === null ? {} : null, cloneNode: () => { placeholderRemoved = false; return clone; } };
    const button = { textContent: "新建任务", disabled: false, getAttribute: () => null, click: () => { conversationId = null; messages = 0; } };
    const document = {
      querySelectorAll: (selector: string) => selector === '.cr-agent[data-message-id]' ? Array(messages).fill({}) : selector === '[data-conversation-id]' ? conversationId ? [{ className: "_selected_old", getAttribute: () => conversationId }] : [] : [button],
      querySelector: () => editor,
    };
    const client = new WorkbuddyCdpClient({ timeoutMs: 1000 });
    const internal = client as unknown as { evaluate(expression: string): Promise<unknown> };
    internal.evaluate = async (expression) => runInNewContext(expression, { document, location: { href: "file:///D:/WorkBuddy/index.html?login=private#state" } });
    await client.createTask();
  }
});

test("WorkBuddy 仅技能标签且无占位提示的首页可以新建，但不接受旧输入组件", async () => {
  for (const viewConversationId of [null, "old"]) {
    const editor = {
      __reactFiberTest: { memoizedProps: { viewConversationId } },
      querySelector: () => null,
      cloneNode: () => ({ textContent: "", querySelectorAll: () => [] }),
    };
    let clicks = 0;
    const button = { textContent: "新建任务", getAttribute: () => null, click() { clicks++; } };
    const client = new WorkbuddyCdpClient({ timeoutMs: 1 }) as any;
    client.evaluate = async (expression: string) => runInNewContext(expression, { location: { href: "app://workbuddy" }, document: {
      querySelector: () => editor,
      querySelectorAll: (selector: string) => selector.includes('button') ? [button] : [],
    } });
    if (viewConversationId === null) await client.createTask();
    else await assert.rejects(client.createTask(), /新任务状态校验失败/);
    assert.equal(clicks, 1);
  }
});

test("workbuddy CDP 新建接受旧版界面清空消息并取消旧任务选中", async () => {
  let selected = true;
  let messages = 1;
  const button = { textContent: "新建任务", disabled: false, getAttribute: () => null, click: () => { selected = false; messages = 0; } };
  const editor = { innerText: "今天帮你做些什么？", querySelector: () => null, cloneNode: () => ({ textContent: "", querySelectorAll: () => [] }) };
  const document = {
    querySelectorAll: (selector: string) => selector === '.cr-agent[data-message-id]' ? Array(messages).fill({}) : selector === '[data-conversation-id]' ? selected ? [{ className: "_selected_old", getAttribute: () => "old-conversation" }] : [] : [button],
    querySelector: () => editor,
  };
  const client = new WorkbuddyCdpClient({ timeoutMs: 1 });
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown> };
  internal.evaluate = async expression => runInNewContext(expression, { document, location: { href: "app://workbuddy/task/old" } });
  await client.createTask();
  assert.equal(selected, false);
  assert.equal(messages, 0);
});

test("workbuddy CDP 新建时立即分配会话 ID 后允许发送首条消息", async () => {
  let conversationId = "old-conversation";
  let messages = 1;
  const editor: any = {
    innerText: "", focus() {}, querySelector: () => null,
    __reactFiberTest: { memoizedProps: {
      get viewConversationId() { return conversationId; },
      editor: { string: () => editor.innerText, start: () => 0, end: () => 0, select() {}, insertText(text: string) { editor.innerText = text; } },
    } },
    cloneNode: () => ({ textContent: editor.innerText, querySelectorAll: () => [{ remove() {} }] }),
  };
  const createButton = { textContent: "新建任务", disabled: false, getAttribute: () => null, click: () => { conversationId = "new-conversation"; messages = 0; } };
  const sendButton = { disabled: false, click() {} };
  const document = {
    querySelectorAll: (selector: string) => selector === '.cr-agent[data-message-id]' ? Array(messages).fill({}) : selector === "[data-conversation-id]" ? [{ className: "_selected_", getAttribute: () => conversationId }] : selector.includes("conversation-input-area") ? [] : [createButton],
    querySelector: (selector: string) => selector.includes("contenteditable") ? editor : selector.includes('button[aria-label="发送"]') ? sendButton : null,
    createRange: () => ({ selectNodeContents() {} }),
  };
  const client = new WorkbuddyCdpClient({ timeoutMs: 500 }) as any;
  client.evaluate = async (expression: string) => runInNewContext(expression, { document, location: { href: "app://workbuddy/task/old" }, window: { getSelection() {} } });
  client.cdp = async () => { assert.fail("原生输入不应依赖桌面按键"); };
  let bound: unknown;
  client.waitForReply = async (...args: unknown[]) => { bound = args[7]; return { text: "已完成" }; };
  client.connected = () => true;
  client.connect = async () => undefined;
  const plugin = new WorkbuddyPlugin({ client });
  await plugin.activate({ config: { transport: "cdp", dailyPoints: false }, logger: { info() {}, warn() {}, error() {} } });
  assert.equal((await plugin.handle({ task: "在线不？", sessionId: "logical" })).text, "已完成");
  assert.equal(bound, "new-conversation");
});

for (const mode of ["同步", "微任务", "异步", "切换", "超时", "目录中切换", "搜索延迟", "搜索回退", "搜索失败"] as const) {
test(`WorkBuddy 新建逻辑会话后专家召唤${mode}分配 ID 时校验专家会话`, async () => {
  const client = new WorkbuddyCdpClient({ timeoutMs: 220 }) as any;
  let selected = "old-conversation";
  let editorId = selected;
  let messages = 1;
  let sentTo: string | undefined;
  let catalogOpen = false;
  let summoned = false;
  let searchReady = mode !== "搜索延迟" && mode !== "搜索回退" && mode !== "搜索失败";
  const listeners = new Map<string, () => void>();
  const editor: any = {
    innerText: "", focus() {}, querySelector: () => null,
    cloneNode: () => ({ textContent: editor.innerText, querySelectorAll: () => [] }),
    __reactFiberTest: { memoizedProps: {
      get viewConversationId() { return editorId; },
      editor: { string: () => editor.innerText, start: () => 0, end: () => 0, select() {}, insertText(text: string) { editor.innerText = text; } },
    } },
  };
  const create = { textContent: "新建任务", disabled: false, getAttribute: () => null, click() { selected = editorId = "new-conversation"; messages = 0; } };
  const send = { disabled: false, click() { sentTo = selected; } };
  const summon = { getAttribute: () => null, click() {
    assert.equal(selected, "new-conversation");
    summoned = true;
    catalogOpen = false;
    if (mode === "同步" || mode === "搜索延迟" || mode === "搜索回退") selected = editorId = "expert-created";
    if (mode === "微任务") void Promise.resolve().then(() => { selected = editorId = "expert-created"; });
    if (mode === "异步") setTimeout(() => { selected = "expert-created"; setTimeout(() => { editorId = selected; }, 60); }, 20);
    if (mode === "切换") setTimeout(() => { listeners.get("click")?.(); selected = editorId = "foreign"; }, 0);
  } };
  const card = { querySelector: (selector: string) => selector.includes("_role_") ? { textContent: searchReady ? "测试专家" : "其他专家" } : summon };
  const input = { value: "测试专家", dispatchEvent() {}, focus() {} };
  const entry = { textContent: "专家·技能·连接器", click() { catalogOpen = true; if (mode === "目录中切换") selected = "foreign"; if (mode === "搜索延迟") setTimeout(() => { searchReady = true; }, 20); } };
  client.evaluate = async (expression: string) => runInNewContext(expression, { setTimeout, clearTimeout, setInterval, clearInterval, location: { href: "app://workbuddy/task/old" }, HTMLInputElement: { prototype: {} }, Event: class {}, window: { getSelection() {} }, document: {
    querySelectorAll: (selector: string) => selector === "[data-conversation-id]" ? [{ className: "_selected_", getAttribute: () => selected }] : selector === '.cr-agent[data-message-id]' ? Array(messages).fill({}) : selector === "article[role=\"button\"]" ? [card] : selector.includes("expert_summon_click") ? [summon] : selector === 'button,[role="button"],a' ? [entry] : selector === 'button,[role="button"],[role="tab"]' ? [create] : [],
    querySelector: (selector: string) => selector.includes("contenteditable") ? catalogOpen ? null : editor : selector.includes("搜索专家") ? input : selector.includes('button[aria-label="发送"]') ? send : null,
    createRange: () => ({ selectNodeContents() {} }),
    addEventListener: (name: string, callback: () => void) => { listeners.set(name, callback); },
    removeEventListener: (name: string) => { listeners.delete(name); },
  } });
  client.cdp = async (_method: string, params: any) => { if (params.text) { if (catalogOpen) { input.value = params.text; if (mode === "搜索回退" && params.text === "测试") searchReady = true; } else editor.innerText = params.text; } };
  let bound: unknown;
  client.waitForReply = async (...args: unknown[]) => { bound = args[7]; return { text: "专家已回复" }; };
  client.connected = () => true;
  client.connect = async () => undefined;
  const plugin = new WorkbuddyPlugin({ client });
  await plugin.activate({ config: { transport: "cdp", dailyPoints: false }, logger: { info() {}, warn() {}, error() {} } });
  const response = plugin.handle({ task: "只要测试专家，帮我处理", sessionId: "logical" });
  if (mode === "切换" || mode === "超时" || mode === "目录中切换" || mode === "搜索失败") {
    await assert.rejects(response, /会话|未输入|未就绪|未找到/);
    assert.equal(sentTo, undefined);
    assert.equal(bound, undefined);
  } else {
    assert.equal((await response).text, "专家已回复");
    assert.equal(sentTo, "expert-created");
    assert.equal(bound, "expert-created");
    assert.equal((plugin as any).activeDesktopConversationId, "expert-created");
  }
  assert.equal(summoned, mode !== "目录中切换" && mode !== "搜索失败");
  assert.equal(listeners.size, 0);
});
}

test("WorkBuddy 新建状态核验后切换到旧会话时不能输入首条消息", async () => {
  const client = new WorkbuddyCdpClient({ timeoutMs: 20 }) as any;
  let selected = "old";
  let switched = false;
  let inputs = 0;
  const editor = { innerText: "", focus() {}, querySelector: () => null, cloneNode: () => ({ textContent: "", querySelectorAll: () => [] }), __reactFiberTest: { memoizedProps: { get viewConversationId() { return selected; } } } };
  const create = { textContent: "新建任务", disabled: false, getAttribute: () => null, click() { selected = "created"; } };
  const document = {
    querySelectorAll: (selector: string) => selector === "[data-conversation-id]" ? [{ className: "_selected_", getAttribute: () => selected }] : selector.includes("cr-agent") || selector.includes("conversation-input-area") ? [] : [create],
    querySelector: () => editor,
    createRange: () => ({ selectNodeContents() {} }),
  };
  client.evaluate = async (expression: string) => {
    const result = runInNewContext(expression, { document, location: { href: "app://task" }, window: { getSelection() {} } });
    if (expression.includes("clearedToUnselected") && result) { selected = "foreign"; switched = true; }
    return result;
  };
  client.cdp = async () => { inputs++; };
  client.waitForReply = async () => ({ text: "不应发送" });
  await assert.rejects(async () => { await client.createTask(); await client.complete({ task: "在线不？", sessionId: "logical" }, undefined, false, null); }, /会话|输入|新任务/);
  assert.equal(switched, true);
  assert.equal(inputs, 0);
});

test("workbuddy CDP 等待新建任务入口完成渲染后再点击", async () => {
  let lookups = 0;
  let clicked = false;
  let clickCount = 0;
  let messages = 1;
  let conversationId: string | null = "old-conversation";
  const button = { textContent: "新建任务", disabled: false, getAttribute: () => null, getClientRects: () => [{}], click: () => { clicked = true; clickCount++; messages = 0; conversationId = null; } };
  const editor = { innerText: "今天帮你做些什么？", querySelector: () => clicked ? {} : null, cloneNode: () => ({ textContent: "", querySelectorAll: () => [] }) };
  const document = {
    querySelectorAll: (selector: string) => {
      if (selector === '.cr-agent[data-message-id]') return Array(messages).fill({});
      if (selector === '[data-conversation-id]') return conversationId ? [{ className: "_selected_old", getAttribute: () => conversationId }] : [];
      return ++lookups < 3 ? [] : [button];
    },
    querySelector: () => editor,
  };
  const client = new WorkbuddyCdpClient({ timeoutMs: 500 });
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown> };
  internal.evaluate = async expression => runInNewContext(expression, { document, location: { href: "app://workbuddy/task/old" } });
  await client.createTask();
  assert.equal(clicked, true);
  assert.equal(clickCount, 1);
});

test("workbuddy CDP 通过无障碍名称识别无可见文字的新建任务图标", async () => {
  let conversationId: string | null = "old-conversation";
  let messages = 1;
  const button = { textContent: "", getAttribute: (name: string) => name === "aria-label" ? "新建任务" : null, disabled: false, click: () => { conversationId = null; messages = 0; }, getClientRects: () => [{}] };
  const editor = { innerText: "今天帮你做些什么？", querySelector: () => conversationId === null ? {} : null, cloneNode: () => ({ textContent: "", querySelectorAll: () => [] }) };
  const document = {
    querySelectorAll: (selector: string) => selector === '.cr-agent[data-message-id]' ? Array(messages).fill({}) : selector === '[data-conversation-id]' ? conversationId ? [{ className: "_selected_old", getAttribute: () => conversationId }] : [] : [button],
    querySelector: () => editor,
  };
  const client = new WorkbuddyCdpClient({ timeoutMs: 1 });
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown> };
  internal.evaluate = async expression => runInNewContext(expression, { document, location: { href: "app://workbuddy/task/old" } });
  await client.createTask();
  assert.equal(conversationId, null);
  assert.equal(messages, 0);
});

test("workbuddy CDP 识别新版侧栏 role=tab 新建任务入口", async () => {
  let conversationId: string | null = "old-conversation";
  let messages = 1;
  const button = { innerText: "新建任务", disabled: false, getAttribute: () => null, getClientRects: () => [{}], click: () => { conversationId = null; messages = 0; } };
  const editor = { innerText: "今天帮你做些什么？", querySelector: () => conversationId === null ? {} : null, cloneNode: () => ({ textContent: "", querySelectorAll: () => [] }) };
  const document = {
    querySelectorAll: (selector: string) => selector === '.cr-agent[data-message-id]' ? Array(messages).fill({}) : selector === '[data-conversation-id]' ? conversationId ? [{ className: "_selected_old", getAttribute: () => conversationId }] : [] : selector.includes('[role="tab"]') ? [button] : [],
    querySelector: () => editor,
  };
  const client = new WorkbuddyCdpClient({ timeoutMs: 1 });
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown> };
  internal.evaluate = async expression => runInNewContext(expression, { document, location: { href: "app://workbuddy/task/old" } });
  await client.createTask();
  assert.equal(conversationId, null);
  assert.equal(messages, 0);
});

test("workbuddy CDP 新建不接受缺少任务身份的旧消息界面直接清空", async () => {
  let messages = 1;
  const button = { textContent: "新建任务", disabled: false, getAttribute: () => null, click: () => { messages = 0; } };
  const document = {
    querySelectorAll: (selector: string) => selector === '.cr-agent[data-message-id]' ? Array(messages).fill({}) : selector === '[data-conversation-id]' ? [] : [button],
    querySelector: () => ({ innerText: "", querySelector: () => null, cloneNode: () => ({ textContent: "", querySelectorAll: () => [] }) }),
  };
  const client = new WorkbuddyCdpClient({ timeoutMs: 1 });
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown> };
  internal.evaluate = async (expression) => runInNewContext(expression, { document, location: { href: "app://workbuddy/task/unknown" } });
  await assert.rejects(() => client.createTask(), /新任务状态校验失败/);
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

test("workbuddy 重载后缺少桌面绑定时新建任务并说明上下文变化", async () => {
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
    const notices: string[] = [];
    assert.equal((await second.handle({ task: "恢复旧会话", sessionId: "session-a", onMessage: async text => { notices.push(text); } })).text, "恢复旧会话");
    assert.equal(creates, 2);
    assert.match(notices.join(''), /新任务.*旧任务保留/);
    const saved = JSON.parse(await readFile(join(dataDir, "known-sessions.json"), "utf8"));
    assert.ok(saved.sessionIds.includes("session-a"));
    await second.deactivate("stop");
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("workbuddy 重载后恢复原桌面任务并继续同一会话", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "wb-active-session-"));
  let creates = 0;
  let desktopId = "desktop-a";
  const client = {
    connect: async () => undefined, close() {}, connected: () => true,
    conversationId: async () => desktopId,
    activateConversation: async (id: string) => { desktopId = id; },
    createTask: async () => { creates++; desktopId = `desktop-${creates}`; }, direct: async (task: string) => task,
  };
  const context = { dataDir, config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } };
  try {
    const first = new WorkbuddyPlugin({ client });
    await first.activate(context);
    await first.handle({ task: "首次", sessionId: "session-a" });
    await first.deactivate("reload");
    const second = new WorkbuddyPlugin({ client });
    await second.activate(context);
    assert.equal((await second.handle({ task: "继续", sessionId: "session-a" })).text, "继续");
    assert.equal(creates, 1);
    await second.deactivate("reload");
    desktopId = "desktop-b";
    const third = new WorkbuddyPlugin({ client });
    await third.activate(context);
    assert.equal((await third.handle({ task: "恢复原任务后继续", sessionId: "session-a" })).text, "恢复原任务后继续");
    assert.equal(desktopId, "desktop-1");
    assert.equal(creates, 1);
    await third.deactivate("stop");
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("workbuddy 多个 AUN 会话交替后重载仍分别恢复桌面会话", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "wb-multiple-sessions-"));
  let creates = 0;
  let desktopId = "desktop-initial";
  const calls: string[] = [];
  const client = {
    connect: async () => undefined, close() {}, connected: () => true,
    conversationId: async () => desktopId,
    activateConversation: async (id: string) => { desktopId = id; },
    createTask: async () => { desktopId = `desktop-${++creates}`; },
    direct: async (task: string) => { calls.push(`${desktopId}:${task}`); return task; },
  };
  const context = { dataDir, config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } };
  try {
    const first = new WorkbuddyPlugin({ client });
    await first.activate(context);
    await first.handle({ task: "peer-a 首条", sessionId: "session-a" });
    await first.handle({ task: "peer-b 首条", sessionId: "session-b" });
    await first.handle({ task: "peer-a 续聊", sessionId: "session-a" });
    await first.deactivate("reload");
    desktopId = "desktop-after-restart";
    const second = new WorkbuddyPlugin({ client });
    await second.activate(context);
    await second.handle({ task: "peer-b 重载后续聊", sessionId: "session-b" });
    await second.handle({ task: "peer-a 重载后续聊", sessionId: "session-a" });
    assert.deepEqual(calls, [
      "desktop-1:peer-a 首条", "desktop-2:peer-b 首条", "desktop-1:peer-a 续聊",
      "desktop-2:peer-b 重载后续聊", "desktop-1:peer-a 重载后续聊",
    ]);
    assert.equal(creates, 2);
    await second.deactivate("stop");
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

for (const busy of [false, true]) {
  test(`workbuddy 同一逻辑会话遇到桌面切换时${busy ? "保留正在执行的任务且不发送" : "直接恢复原会话且不新建"}`, async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "wb-current-session-"));
    let desktopId = "initial";
    let creates = 0;
    const sent: string[] = [];
    const restored: string[] = [];
    const client = {
      connect: async () => undefined, close() {}, connected: () => true,
      conversationId: async () => desktopId,
      createTask: async () => { creates++; desktopId = "original"; },
      activateConversation: async (id: string, checkBusy?: boolean) => {
        assert.equal(checkBusy, true);
        if (busy) throw new Error("WorkBuddy 当前有待确认操作或正在生成回复，未切换会话");
        restored.push(id);
        desktopId = id;
      },
      direct: async (task: string) => { sent.push(`${desktopId}:${task}`); return "回复"; },
    };
    const plugin = new WorkbuddyPlugin({ client });
    try {
      await plugin.activate({ dataDir, config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } });
      await plugin.handle({ task: "首次", sessionId: "logical" });
      desktopId = "other";
      const response = plugin.handle({ task: "续聊", sessionId: "logical" });
      if (busy) {
        await assert.rejects(response, /正在生成回复.*未切换会话/);
        assert.equal(desktopId, "other");
        assert.deepEqual(sent, ["original:首次"]);
        assert.deepEqual(restored, []);
      } else {
        assert.equal((await response).text, "回复");
        assert.deepEqual(sent, ["original:首次", "original:续聊"]);
        assert.deepEqual(restored, ["original"]);
      }
      assert.equal(creates, 1);
      const saved = JSON.parse(await readFile(join(dataDir, "known-sessions.json"), "utf8"));
      assert.equal(saved.bindings.logical.conversationId, "original");
    } finally { await plugin.deactivate("stop"); await rm(dataDir, { recursive: true, force: true }); }
  });
}

test("workbuddy 恢复后台仍在生成的原任务时不追加重试消息", async () => {
  let desktop = "initial";
  let generating = false;
  let creates = 0;
  let sends = 0;
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async () => { creates++; desktop = "original"; },
    conversationId: async () => desktop,
    activateConversation: async id => { desktop = id; },
    historyAvailability: async () => ({ conversationId: desktop, waiting: false, generating }),
    direct: async () => { sends++; return "回复"; },
  } });
  try {
    await plugin.activate({ config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } });
    await plugin.handle({ task: "首轮", sessionId: "logical" });
    desktop = "other";
    generating = true;
    await assert.rejects(plugin.handle({ task: "重试", sessionId: "logical" }), /原会话任务仍在生成.*未追加消息/);
    assert.equal(sends, 1);
    generating = false;
    await plugin.handle({ task: "继续", sessionId: "logical" });
    assert.equal(desktop, "original");
    assert.equal(creates, 1);
    assert.equal(sends, 2);
  } finally { await plugin.deactivate("stop"); }
});

test("workbuddy 拒绝其他会话后仍允许原会话回答待确认选项", async () => {
  let pending = false;
  let sends = 0;
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async () => undefined,
    conversationId: async () => "original",
    pendingInteractionSessionId: () => pending ? "logical" : undefined,
    activateConversation: async () => { throw new Error("待确认的当前会话不应重新点击"); },
    historyAvailability: async () => ({ conversationId: "original", waiting: pending, generating: pending }),
    direct: async () => { sends++; pending = sends === 1; return pending ? "请选择" : "已继续"; },
  } });
  try {
    await plugin.activate({ config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } });
    await plugin.handle({ task: "首轮", sessionId: "logical" });
    await assert.rejects(plugin.handle({ task: "1", sessionId: "other" }), /另一个会话/);
    assert.equal((await plugin.handle({ task: "1", sessionId: "logical" })).text, "已继续");
    assert.equal(sends, 2);
  } finally { await plugin.deactivate("stop"); }
});

test("workbuddy 新建失败的会话 ID 重启后仍可重试", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "wb-failed-session-"));
  let creates = 0;
  let fail = true;
  const client = {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async () => {
      const stored = await readFile(join(dataDir, "known-sessions.json"), "utf8").then(JSON.parse).catch(() => ({ sessionIds: [] }));
      assert.equal(stored.sessionIds.includes("failed-session"), true);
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
    assert.equal((await second.handle({ task: "重试", sessionId: "failed-session" })).text, "重试");
    assert.equal(creates, 2);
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

test("WorkBuddy 沿用原用户目录和官方 CDP 环境变量且不修改父进程环境", async () => {
  const cp = await import("node:child_process");
  const { mock } = await import("node:test");
  const { launchWorkbuddyDesktop } = await import("../src-ts/plugins/workbuddy/desktop-launch");
  const inherited = process.env.WORKBUDDY_USER_DATA_DIR;
  process.env.WORKBUDDY_USER_DATA_DIR = "C:\\旧隔离目录\\workbuddy\\desktop";
  let launch: any;
  const stub = mock.method(cp.default, "spawn", (file: string, args: string[], options: any) => {
    launch = { file, args, options };
    return { pid: 1234, exitCode: null, signalCode: null, unref() {} };
  });
  try {
    launchWorkbuddyDesktop("WorkBuddy.exe", ["--remote-debugging-port=19329"], 19329);
    assert.deepEqual(launch.args, ["--remote-debugging-port=19329", "--lang=zh-CN", "--accept-lang=zh-CN,zh"]);
    assert.equal(launch.options.env.WORKBUDDY_USER_DATA_DIR, undefined);
    assert.equal(launch.options.env.WORKBUDDY_REMOTE_DEBUGGING_PORT, "19329");
    assert.equal(launch.options.env.ELECTRON_RUN_AS_NODE, undefined);
    assert.equal(launch.options.env.PATH, process.env.PATH);
    assert.equal(process.env.WORKBUDDY_USER_DATA_DIR, "C:\\旧隔离目录\\workbuddy\\desktop");
    assert.equal(launch.options.detached, true);
  } finally { stub.mock.restore(); if (inherited === undefined) delete process.env.WORKBUDDY_USER_DATA_DIR; else process.env.WORKBUDDY_USER_DATA_DIR = inherited; }
});

test("Windows WorkBuddy 通过交互启动器传递中文参数和官方 CDP 环境，不创建独立用户目录", async t => {
  const desktop = await import("../src-ts/plugins/desktop-launch");
  const { launchWorkbuddyDesktop } = await import("../src-ts/plugins/workbuddy/desktop-launch");
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const calls: any[] = [];
  t.mock.method(desktop, "launchWindowsDesktopInteractive", async (...args: any[]) => {
    calls.push(args); return { pid: 1234, exitCode: null, signalCode: null, unref() {} };
  });
  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    const signal = new AbortController().signal;
    const child = await launchWorkbuddyDesktop("WorkBuddy.exe", ["--remote-debugging-port=19329"], 19329, signal);
    assert.equal(child.pid, 1234);
    assert.deepEqual(calls, [["WorkBuddy.exe", ["--remote-debugging-port=19329", "--lang=zh-CN", "--accept-lang=zh-CN,zh"], { WORKBUDDY_REMOTE_DEBUGGING_PORT: "19329" }, ["ELECTRON_RUN_AS_NODE", "WORKBUDDY_USER_DATA_DIR"], signal]]);
  } finally { Object.defineProperty(process, "platform", platform); }
});

test("WorkBuddy 读取产物失败明确区别于生成超时", async () => {
  const client = new WorkbuddyCdpClient() as any;
  client.evaluate = async () => JSON.stringify([{ id: "final", text: "PDF 已完成", finished: true }]);
  client.readInteraction = async () => undefined;
  client.readArtifacts = async () => { throw Object.assign(new Error("文件已删除"), { code: "ENOENT" }); };
  await assert.rejects(client.waitForReply(new Set(), 2000), /WORKBUDDY_ARTIFACT_READ_FAILED.*读取.*ENOENT/);
});

test("WorkBuddy 回复正文排除已完成耗时，保留模型决策 JSON", async () => {
  const client = new WorkbuddyCdpClient() as any;
  const decision = JSON.stringify({ role: "assistant", content: "测试标记", tool_calls: [] });
  const content = { innerText: `已完成 13s\n\n${decision}`, querySelectorAll: (selector: string) => selector.includes(".cr-process-row") ? [{ innerText: "已完成 13s" }] : [] };
  const message = { getAttribute: () => "reply", querySelector: (selector: string) => selector === "[data-assistant-content]" ? content : {} };
  client.evaluate = async (expression: string) => runInNewContext(expression, { document: { querySelectorAll: () => [message], querySelector: () => null } });
  client.readInteraction = async () => undefined;
  client.readArtifacts = async () => [];
  const response = await client.waitForReply(new Set(), 2000);
  assert.equal(response.text, decision);
});

test("WorkBuddy 停止期间完成的积分检查不重新启动定时器", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "wb-stop-points-"));
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true, direct: async () => "回复",
    claimDailyPoints: async () => { started(); await pending; return { clicked: ["领取积分"], skipped: 0 }; },
  } });
  try {
    await plugin.activate({ dataDir, config: { transport: "cdp", dailyPointsHour: 0, dailyPointsMinute: 0 }, logger: { info() {}, warn() {}, error() {} } });
    await ready;
    const stop = plugin.deactivate("reload");
    release();
    await stop;
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal((plugin as any).dailyPointsTimer, undefined);
  } finally { release(); await plugin.deactivate("stop"); await rm(dataDir, { recursive: true, force: true }); }
});

test("WorkBuddy 会话准备失败也带阶段信息，避免兼容接口退化为 HTTP 500", async () => {
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true, direct: async () => "回复",
    createTask: async () => { throw new Error("新建任务入口不可用"); },
  } });
  try {
    await plugin.activate({ config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } });
    await assert.rejects(plugin.handle({ task: "消息", sessionId: "test" }), error => (error as any).stage === "准备或恢复 WorkBuddy 会话" && /新建任务入口不可用/.test(String(error)));
  } finally { await plugin.deactivate("stop"); }
});

test("WorkBuddy 新任务校验失败包含前后状态且不泄露草稿和 URL 凭证", async () => {
  let clicked = false;
  const button = { textContent: "新建任务", disabled: false, getAttribute: () => null, click: () => { clicked = true; } };
  const editor = { querySelector: () => null, cloneNode: () => ({ textContent: clicked ? "私密草稿内容" : "", querySelectorAll: () => [] }) };
  const document = {
    querySelectorAll: (selector: string) => selector === '.cr-agent[data-message-id]' ? Array(clicked ? 2 : 1).fill({}) : selector === '[data-conversation-id]' ? [{ className: "_selected_old", getAttribute: () => "old" }] : [button],
    querySelector: () => editor,
  };
  const client = new WorkbuddyCdpClient({ timeoutMs: 1 });
  (client as any).evaluate = async (expression: string) => runInNewContext(expression, { document, location: { href: "https://user:password@example.com/task?token=secret#private" } });
  await assert.rejects(client.createTask(), error => {
    const message = String(error);
    assert.match(message, /新任务状态校验失败/);
    assert.match(message, /before/);
    assert.match(message, /after/);
    assert.match(message, /"messages":1/);
    assert.match(message, /"messages":2/);
    assert.match(message, /"editorEmpty":false/);
    assert.match(message, /"home":false/);
    assert.match(message, /"selected":true/);
    assert.match(message, /https:\/\/example.com\/task/);
    assert.doesNotMatch(message, /私密草稿|password|token|secret|private|user:/);
    return true;
  });
});

test("WorkBuddy 诊断快照读取失败时保留原始校验错误", async () => {
  const client = new WorkbuddyCdpClient({ timeoutMs: 1 });
  let calls = 0;
  (client as any).evaluate = async () => {
    if (++calls === 1) return { url: "file:///C:/Users/private/index.html?token=secret", messages: 0, editor: "", selected: false, home: false };
    if (calls === 2) return true;
    if (calls === 3) return false;
    throw new Error("读取快照失败");
  };
  await assert.rejects(client.createTask(), error => {
    const message = String(error);
    assert.match(message, /新任务状态校验失败/);
    assert.match(message, /快照不可用/);
    assert.doesNotMatch(message, /private|token|secret/);
    return true;
  });
});


test("WorkBuddy 模型排队取消不新建任务，断线不恢复桌面", async () => {
  let connected = true;
  let creates = 0;
  let reconnects = 0;
  let release!: () => void;
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => connected,
    createTask: async () => { creates++; }, direct: async () => "回复",
    complete: async request => { if (request.task === "用户任务") await new Promise<void>(resolve => { release = resolve; }); return { text: "回复" }; },
  } });
  await plugin.activate({ config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } });
  const running = plugin.handle({ task: "用户任务" });
  await new Promise<void>(resolve => setImmediate(resolve));
  const controller = new AbortController();
  const queued = (plugin as any).modelProvider.complete({ prompt: "取消提示", sessionId: "pa-queued", timeoutMs: 5000, signal: controller.signal }).catch(() => undefined);
  controller.abort(new Error("排队取消"));
  release();
  await Promise.all([running, queued]);
  await new Promise<void>(resolve => setImmediate(resolve));
  const afterCancel = creates;
  (plugin as any).reconnect = async () => { reconnects++; connected = true; };
  connected = false;
  const error = await (plugin as any).modelProvider.complete({ prompt: "离线提示", sessionId: "pa-offline", timeoutMs: 5000, signal: new AbortController().signal }).then(() => undefined, (value: unknown) => value);
  await plugin.deactivate("stop");
  assert.equal(afterCancel, 0);
  assert.ok(error);
  assert.equal(reconnects, 0);
});


test("WorkBuddy 自动 CDP 模式提供模型能力，模型与用户任务恢复各自原生会话", async () => {
  let active = "user-chat";
  let sequence = 0;
  const calls: string[] = [];
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    conversationId: async () => active,
    activateConversation: async id => { active = id; },
    createTask: async () => { active = `model-${++sequence}`; },
    complete: async request => { calls.push(`${active}:${request.task}`); return { text: "回复" }; },
    direct: async () => "回复",
  } });
  await plugin.activate({ config: {}, logger: { info() {}, warn() {}, error() {} } });
  try {
    const provider = (plugin as any).modelProvider;
    assert.ok(provider);
    for (const prompt of ["调用视频生成专家", "第二轮"]) {
      await provider.complete({ prompt, sessionId: "pa-thread", timeoutMs: 5000, signal: new AbortController().signal });
      assert.equal(active, "user-chat");
      await plugin.handle({ task: "用户续聊" });
    }
    assert.deepEqual(calls, ["model-1:调用视频生成专家", "user-chat:用户续聊", "model-1:第二轮", "user-chat:用户续聊"]);
  } finally { await plugin.deactivate("stop"); }
});

test("WorkBuddy 用户桌面生成中或待确认时模型请求不切换会话", async () => {
  for (const state of [{ generating: true }, { waiting: true }]) {
    const calls: string[] = [];
    const plugin = new WorkbuddyPlugin({ client: {
      connect: async () => undefined, close() {}, connected: () => true,
      historyAvailability: async () => ({ waiting: false, ...state }),
      createTask: async () => { calls.push("create"); },
      activateConversation: async () => { calls.push("switch"); },
      complete: async () => { calls.push("send"); return { text: "不应发送" }; },
      direct: async () => "不应发送",
    } });
    await plugin.activate({ config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } });
    try {
      await assert.rejects((plugin as any).modelProvider.complete({ prompt: "模型提示", sessionId: "pa-busy", timeoutMs: 5000, signal: new AbortController().signal }), /用户草稿|正在生成|待确认/);
      assert.deepEqual(calls, []);
    } finally { await plugin.deactivate("stop"); }
  }
});

test("WorkBuddy 模型切换会话允许输入框存在草稿", async () => {
  const client = new WorkbuddyCdpClient() as any;
  let clicks = 0;
  const editor = { cloneNode: () => ({ textContent: "刚输入的草稿", querySelectorAll: () => [] }) };
  client.evaluate = async (expression: string) => runInNewContext(expression, { document: {
    querySelector: (selector: string) => selector.includes("contenteditable") ? editor : null,
    querySelectorAll: (selector: string) => selector === '[data-conversation-id]' ? [{ matches: () => true, getAttribute: (name: string) => name === "data-conversation-id" ? "model" : null, click() { clicks++; } }] : [],
  } });
  client.waitFor = async () => true;
  await client.activateConversation("model", true);
  assert.equal(clicks, 1);
});

test("WorkBuddy 运行中 CDP 消失后重新启动桥接实例，普通连接和页面错误不启动", async (t) => {
  const { mock } = await import("node:test");
  const desktopModule = await import("../src-ts/plugins/workbuddy/desktop-launch");
  const desktop = (desktopModule as any).launchWorkbuddyDesktop ? desktopModule as any : (desktopModule as any).default;
  if (typeof desktop?.launchWorkbuddyDesktop !== "function") {
    t.skip("当前测试加载器未暴露可替换的桌面启动函数");
    return;
  }
  let connected = true;
  let launches = 0;
  const diagnostics: Array<{ message: string; fields?: Record<string, unknown> }> = [];
  let pageError = false;
  const plugin = new WorkbuddyPlugin();
  (plugin as any).client = {
    connect: async () => { if (!connected) throw new Error("WorkBuddy CDP 连接失败", { cause: new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9229"), { code: "ECONNREFUSED" }) }) }); },
    close() {}, connected: () => connected,
    direct: async () => { if (pageError) throw new Error("页面入口不可用"); return "恢复成功"; },
  };
  let stub;
  try { stub = mock.method(desktop, "launchWorkbuddyDesktop", (file: string, args: string[], port: number) => {
    launches++;
    assert.equal(file, process.execPath);
    assert.ok(Number.isSafeInteger(port) && port > 0 && port <= 65535);
    assert.ok(args.includes(`--remote-debugging-port=${port}`));
    connected = true;
    const child = new EventEmitter() as any;
    child.unref = () => {};
    child.pid = undefined;
    child.exitCode = null;
    child.signalCode = null;
    queueMicrotask(() => { child.emit("spawn"); child.emit("exit", 0, null); });
    return child;
  }); } catch {
    t.skip("当前测试加载器不支持替换桌面启动模块");
    return;
  }
  try {
    const logger = { info(message: string, fields?: Record<string, unknown>) { diagnostics.push({ message, fields }); }, warn(message: string, fields?: Record<string, unknown>) { diagnostics.push({ message, fields }); }, error(message: string, fields?: Record<string, unknown>) { diagnostics.push({ message, fields }); } };
    await (plugin as any).connectOrStart({ executablePath: process.execPath }, logger, 9229);
    assert.equal(launches, 0);
    connected = false;
    assert.equal((await plugin.handle({ task: "恢复测试" })).text, "恢复成功");
    assert.equal(launches, 1);
    assert.ok(diagnostics.some(item => item.message.includes("WorkBuddy 客户端进程已启动")));
    assert.ok(diagnostics.some(item => item.message.includes("WorkBuddy 客户端进程已退出") && item.fields?.code === 0));
    connected = false;
    assert.equal((await plugin.handle({ task: "再次恢复" })).text, "恢复成功");
    assert.equal(launches, 2);
    pageError = true;
    await assert.rejects(plugin.handle({ task: "页面失败" }), /页面入口不可用/);
    assert.equal(launches, 2);
    connected = false;
    await (plugin as any).connectOrStart({ executablePath: process.execPath, autoStart: false }, { info() {}, warn() {}, error() {} }, 9229).catch(() => {});
    await assert.rejects(plugin.handle({ task: "禁止自动启动" }), /ECONNREFUSED/);
    assert.equal(launches, 2);
  } finally { stub.mock.restore(); await plugin.deactivate("stop"); }
});

test("WorkBuddy CDP 恢复仅记录首次失败并在结束时汇总重试次数", async () => {
  const plugin = new WorkbuddyPlugin();
  const diagnostics: Array<{ message: string; fields?: Record<string, unknown> }> = [];
  let attempts = 0;
  const refused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9229"), { code: "ECONNREFUSED" });
  const cdpError = new Error("WorkBuddy CDP 连接失败（端口 9229）", { cause: new Error("fetch failed", { cause: refused }) });
  (plugin as any).client = { connect: async () => { attempts++; throw cdpError; }, connected: () => false, close() {} };
  (plugin as any).desktop = { recover: async (request: any) => {
    for (let index = 0; index < 20; index++) await assert.rejects(request.connect(), /WorkBuddy CDP 连接失败/);
    throw new Error("模拟 CDP 超时");
  } };
  const logger = {
    info(message: string, fields?: Record<string, unknown>) { diagnostics.push({ message, fields }); },
    warn(message: string, fields?: Record<string, unknown>) { diagnostics.push({ message, fields }); },
    error(message: string, fields?: Record<string, unknown>) { diagnostics.push({ message, fields }); },
  };
  await assert.rejects((plugin as any).connectOrStart({ executablePath: process.execPath }, logger, 9229), /模拟 CDP 超时/);
  assert.equal(attempts, 21);
  assert.equal(diagnostics.filter(item => item.message === "WorkBuddy CDP 连接尝试失败").length, 1);
  assert.match(String(diagnostics.find(item => item.message === "WorkBuddy CDP 连接尝试失败")?.fields?.error), /ECONNREFUSED/);
  assert.equal(diagnostics.find(item => item.message === "WorkBuddy 桌面恢复失败")?.fields?.connectionAttempts, 20);
});

test("WorkBuddy 升级后 CDP 端口未监听时提示现有桌面恢复操作", async () => {
  const failure = new Error("fetch failed", { cause: Object.assign(new Error("拒绝连接"), { code: "ECONNREFUSED" }) });
  const client = new WorkbuddyCdpClient({ port: 19229, fetchImpl: async () => { throw failure; } });
  await assert.rejects(() => client.connect(), (error: any) => /19229/.test(error.message) && /重启桌面/.test(error.message) && error.cause === failure);
});
