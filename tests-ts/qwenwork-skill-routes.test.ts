import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";
import Ajv from "ajv/dist/2020";
import { QwenworkPlugin } from "../src-ts/plugins/qwenwork";
import { QwenCdpClient, inputSelector } from "../src-ts/plugins/qwenwork/cdp-client";
import type { PluginAbilityInvocation } from "../src-ts/plugin";

const skill = { id: "stock", search: "股票", name: "A 股行情与基本面速查—鲸腾", publisher: "鲸腾网络", version: "1.0.0", mentionId: "skill:aghq-jbmsc", desktopVersion: "2.4.3-26120204" };
const template = (name: string) => name + "\n \n请描述你想完成的任务和期望结果。也可以附上相关文件，并说明输出格式或其他要求";

async function pluginFixture() {
  const calls: any[] = [];
  let online = false, release: (() => void) | undefined, blocked: Promise<void> | undefined;
  const client = {
    connect: async () => { online = true; }, connected: () => online, close: () => { online = false; }, send: async () => { throw Error("禁止模型请求"); }, direct: async () => { throw Error("禁止模型请求"); },
    openSkillRoute: async (route: any, signal?: AbortSignal) => {
      signal?.throwIfAborted(); calls.push(route); await blocked;
      return { status: "opened" as const, routeId: route.id, skillId: route.mentionId, skillName: route.name, path: ["技能 · 扩展", "技能", "技能市场", route.name, "新对话"], modelInvoked: false as const };
    },
  };
  const dataDir = await mkdtemp(join(tmpdir(), "qwen-skill-routes-"));
  const plugin = new QwenworkPlugin({ client, httpPort: 0, healthIntervalMs: 60_000 });
  const activate = () => plugin.activate({ config: { autoStart: false }, dataDir });
  await activate();
  const call = async (params: unknown, signal = new AbortController().signal) => {
    const ability = plugin.abilities.find(a => a.definition.path === "agent/skill/open");
    assert.ok(ability, "缺少接收语义并直接导航的 agent/skill/open 能力");
    const result = await ability.handler(params, { providerAid: "qw.agentid.cn", callerAid: "peer.agentid.cn", path: ability.definition.path, signal } as PluginAbilityInvocation);
    const ajv = new Ajv({ strict: false });
    assert.equal(ajv.validate(ability.definition.result_schema, result), true, ajv.errorsText());
    return result as any;
  };
  return { plugin, calls, call, activate, block: () => { blocked = new Promise<void>(resolve => { release = resolve; }); }, release: () => release?.(), close: async () => { release?.(); await plugin.deactivate("stop"); await rm(dataDir, { recursive: true, force: true }); } };
}

test("千问语义直接匹配已保存链路，重载后仍可用，导航不调用模型", async () => {
  const f = await pluginFixture();
  try {
    assert.equal((await f.call({ intent: "帮我找到股票查询的 skills" })).routeId, "stock");
    assert.equal((await f.call({ intent: "写一集短剧剧本" })).routeId, "drama");
    await f.plugin.deactivate("reload", { preserveDesktop: true }); await f.activate();
    assert.equal((await f.call({ intent: "打开 A 股行情与基本面速查—鲸腾" })).modelInvoked, false);
    assert.deepEqual(f.calls.map(c => c.mentionId), ["skill:aghq-jbmsc", "skill:js-mark-drama-writer", "skill:aghq-jbmsc"]);
  } finally { await f.close(); }
});

test("千问未知、歧义及无效语义不导航，也不回退模型", async () => {
  const f = await pluginFixture();
  try {
    for (const params of [null, [], {}, { intent: " " }, { intent: 1 }, { intent: "股票", script: "不允许自定义脚本" }, { intent: "股".repeat(2001) }]) await assert.rejects(f.call(params), /参数|intent|语义/);
    for (const intent of ["查一下天气", "打开 Shutterstock 图片素材技能", "打开天气行情技能", "打开 melodrama 技能"]) await assert.rejects(f.call({ intent }), /未保存|未匹配/);
    await assert.rejects(f.call({ intent: "股票和短剧都打开" }), /多条|歧义/);
    const controller = new AbortController(); controller.abort(new Error("本次取消"));
    await assert.rejects(f.call({ intent: "股票技能" }, controller.signal), /取消/);
    assert.equal(f.calls.length, 0);
  } finally { await f.close(); }
});

test("千问语义导航复用业务队列，两个请求不同时点击页面", async () => {
  const f = await pluginFixture();
  try {
    f.block();
    const first = f.call({ intent: "股票技能" });
    const second = f.call({ intent: "短剧技能" });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(f.calls.length, 1);
    f.release(); await Promise.all([first, second]);
    assert.deepEqual(f.calls.map(c => c.id), ["stock", "drama"]);
  } finally { await f.close(); }
});

function pageFixture() {
  const client = new QwenCdpClient({ timeoutMs: 200 }) as any;
  const actions: string[] = [];
  let view = "chat", focused: any, chatId: string | null = "existing-chat", generating = false, mention: any;
  let publisher = skill.publisher, version = skill.desktopVersion, duplicate = false, missingUse = false, queryDelay = false;
  let delayedEditor = false, editorMounted = true, delayedDetail = false, detailLoaded = true;
  let onFocus: (() => void) | undefined;
  const visible = { getClientRects: () => [1], closest: () => null };
  const props = { files: [] as object[], images: [], slashAddedFiles: [], onAddAttachments() {}, get chatId() { return chatId; }, get subChatId() { return chatId ? "existing-sub" : null; } };
  const editor = { ...visible, innerText: "", __reactFiberTest: { memoizedProps: props }, focus() { focused = editor; onFocus?.(); }, querySelector: () => mention ?? null };
  class HTMLInputElement {
    private text = "";
    get value() { return this.text; }
    set value(value: string) { this.text = value; }
  }
  const search = Object.assign(new HTMLInputElement(), visible, { focus() { focused = search; onFocus?.(); }, select() {}, getAttribute: () => null, dispatchEvent() { actions.push("输入:" + search.value); } });
  const button = (text: string, label: string | null, click: () => void, role?: string) => ({ ...visible, innerText: text, disabled: false, getAttribute: (name: string) => name === "aria-label" ? label : name === "role" ? role : null, click() { actions.push(text || label!); click(); } });
  const extension = button("技能 · 扩展", null, () => { view = "extensions"; });
  const tabs = [button("技能", null, () => { view = "skills"; }, "tab"), button("技能市场", null, () => { view = "market"; }, "tab")];
  const searchButton = button("", "搜索", () => { view = "search"; });
  const detail = button(skill.name, "查看详情 " + skill.name, () => { view = "detail"; if (delayedDetail) { detailLoaded = false; setTimeout(() => { detailLoaded = true; }, 30); } });
  const use = button("使用", null, () => { view = "chat"; chatId = null; mention = { innerText: skill.name, getAttribute: () => skill.mentionId }; editor.innerText = template(skill.name); if (delayedEditor) { editorMounted = false; setTimeout(() => { editorMounted = true; }, 30); } });
  const dialog = { ...visible, get innerText() { return detailLoaded ? skill.name + "\n" + publisher + "\n1.0.0\n" : "加载中"; }, querySelectorAll: () => missingUse ? [] : [use] };
  const listeners = new Map<string, (event: { isTrusted: boolean }) => void>();
  const document = {
    hidden: false,
    get activeElement() { return focused; },
    execCommand(command: string) { assert.equal(command, "delete"); assert.equal(focused, editor); editor.innerText = ""; mention = undefined; return true; },
    addEventListener(type: string, listener: (event: { isTrusted: boolean }) => void) { listeners.set(type, listener); },
    removeEventListener(type: string) { listeners.delete(type); },
    querySelectorAll(selector: string): any[] {
      if (selector === inputSelector) return view === "chat" && editorMounted ? [editor] : [];
      if (selector === '[role="dialog"]') return view === "detail" ? [dialog] : [];
      if (selector === '[role="tab"]') return ["extensions", "skills", "market", "search"].includes(view) ? tabs : [];
      if (selector === 'input[placeholder="搜索"]') return view === "search" ? [search] : [];
      if (selector === "button") return view === "chat" ? [extension] : view === "detail" ? [] : [extension, searchButton, ...(view === "search" && search.value === skill.search && !queryDelay ? duplicate ? [detail, detail] : [detail] : [])];
      if (selector === '[data-message-id]') return [];
      return [];
    },
    querySelector(selector: string): any { return document.querySelectorAll(selector)[0] ?? null; },
    createRange: () => ({ selectNodeContents() {}, setStart() {}, setEnd() {} }),
  };
  const selection = { removeAllRanges() {}, addRange() {} };
  const context = createContext({ document, window: { getSelection: () => selection }, location: { href: `file:///C:/QwenWorkCN/${version}/resources/app.asar/out/renderer/index.html#windowId=main&windowStorageId=main` }, getComputedStyle: () => ({ visibility: "visible" }), getSelection: () => selection, URL, HTMLInputElement, Event: class { constructor(public type: string, public options: object) {} } });
  client.evaluate = async (expression: string) => runInContext(expression, context);
  client.ensureVisible = async () => undefined;
  client.desktopIdentity = async () => ({ desktopVersion: version });
  client.readTaskState = async () => ({ url: context.location.href, editor: 1, chatId, subChatId: chatId ? "existing-sub" : null, input: editor.innerText, messages: 0, generating });
  client.cdp = async (method: string, params: any) => {
    if (method === "Input.insertText") { assert.equal(focused, search); search.value = params.text; actions.push("输入:" + params.text); }
    else if (method === "Input.dispatchKeyEvent" && params.type === "keyDown") { editor.innerText = ""; mention = undefined; }
    else if (method !== "Input.dispatchKeyEvent") throw Error("不允许的 CDP 操作：" + method);
  };
  return { client, actions, editor, props, context, use, listeners, state: () => ({ view, chatId, mention }),
    setGenerating: () => { generating = true; }, setPublisher: () => { publisher = "另一发布者"; },
    setVersion: () => { version = "9.0.0"; }, setDuplicate: () => { duplicate = true; }, setMissingUse: () => { missingUse = true; },
    setQueryDelay: () => { queryDelay = true; }, clearQueryDelay: () => { queryDelay = false; },
    delayEditor: () => { delayedEditor = true; }, delayDetail: () => { delayedDetail = true; },
    changeTask: () => { chatId = "different-task"; }, onFocus: (callback: () => void) => { onFocus = callback; },
    load: (id: string, name: string) => { chatId = null; mention = { innerText: name, getAttribute: () => id }; editor.innerText = template(name); } };
}

test("千问保存链路执行真实页面表达式并验证技能已加载，再次打开直接复用", async () => {
  const f = pageFixture();
  const result = await f.client.openSkillRoute(skill);
  assert.equal(result.status, "opened"); assert.equal(result.modelInvoked, false); assert.equal(result.skillId, skill.mentionId);
  assert.deepEqual(f.actions, ["技能 · 扩展", "技能", "技能市场", "搜索", "输入:股票", skill.name, "使用"]);
  assert.equal(f.state().chatId, null); assert.equal(f.editor.innerText, template(skill.name));
  assert.equal((await f.client.openSkillRoute(skill)).status, "already-open"); assert.equal(f.actions.length, 7);
});

test("千问语义链路保留草稿和附件，生成或版本不符时不点击", async () => {
  for (const mode of ["draft", "attachment", "generating", "version"]) {
    const f = pageFixture();
    if (mode === "draft") f.editor.innerText = "用户尚未发送的草稿";
    if (mode === "attachment") f.props.files.push({ id: "user-file" });
    if (mode === "generating") f.setGenerating();
    if (mode === "version") f.setVersion();
    const before = f.editor.innerText;
    await assert.rejects(f.client.openSkillRoute(skill), /草稿|附件|生成|版本/);
    assert.deepEqual(f.actions, []); assert.equal(f.editor.innerText, before);
  }
});

test("千问技能默认模板可切换，增补过的模板不能覆盖", async () => {
  const f = pageFixture(); f.load("skill:js-mark-drama-writer", "短剧剧本创作");
  assert.equal((await f.client.openSkillRoute(skill)).skillId, skill.mentionId);
  f.editor.innerText += "不要删除这条草稿";
  await assert.rejects(f.client.openSkillRoute(skill), /草稿/);
  assert.ok(f.editor.innerText.endsWith("不要删除这条草稿"));
});

test("千问导航中技能发布者不符或入口歧义时不使用技能", async () => {
  for (const mode of ["publisher", "duplicate"]) {
    const f = pageFixture();
    if (mode === "publisher") f.setPublisher(); else f.setDuplicate();
    await assert.rejects(f.client.openSkillRoute(skill), /发布者|身份|唯一|歧义/);
    assert.equal(f.actions.includes("使用"), false);
  }
});

test("千问语义导航取消后不再执行下一步", async () => {
  const f = pageFixture(), controller = new AbortController();
  f.setQueryDelay();
  const run = f.client.openSkillRoute(skill, controller.signal);
  const rejection = assert.rejects(run, /取消/);
  await new Promise<void>(resolve => setImmediate(resolve));
  controller.abort(new Error("导航取消"));
  await rejection;
  assert.equal(f.actions.includes("使用"), false);
  assert.equal(f.listeners.size, 0);
});

test("千问导航期间用户操作、页面变化或入口缺失均停止并清理监听", async () => {
  for (const mode of ["user", "url", "missing"]) {
    const f = pageFixture(); f.setQueryDelay();
    const run = f.client.openSkillRoute(skill);
    const rejection = assert.rejects(run, /被操作|地址已变化|未就绪/);
    await new Promise<void>(resolve => setImmediate(resolve));
    if (mode === "user") f.listeners.get("pointerdown")?.({ isTrusted: true });
    if (mode === "url") f.context.location.href += "&other=1";
    await rejection;
    assert.equal(f.actions.includes("使用"), false); assert.equal(f.listeners.size, 0);
  }
});

test("千问等待异步挂载的新对话编辑器及加载中的技能详情", async () => {
  for (const mode of ["editor", "detail"]) {
    const f = pageFixture();
    if (mode === "editor") f.delayEditor(); else f.delayDetail();
    const result = await f.client.openSkillRoute(skill);
    assert.equal(result.status, "opened"); assert.equal(result.skillId, skill.mentionId);
    assert.equal(f.actions.filter(n => n === "使用").length, 1);
  }
});

test("千问首次修改前任务变化时不清模板或导航", async () => {
  const f = pageFixture();
  f.load("skill:js-mark-drama-writer", "短剧剧本创作");
  const evaluate = f.client.evaluate;
  let changed = false;
  f.client.evaluate = async (expression: string) => {
    const value = await evaluate(expression);
    if (!changed && expression.includes("mentionId:")) { changed = true; f.changeTask(); }
    return value;
  };
  await assert.rejects(f.client.openSkillRoute(skill), /身份|变化/);
  assert.equal(f.editor.innerText, template("短剧剧本创作")); assert.deepEqual(f.actions, []);
});

test("千问模板清理及市场搜索不通过跨请求的全局键盘输入", async () => {
  const f = pageFixture(); f.load("skill:js-mark-drama-writer", "短剧剧本创作");
  f.client.cdp = async () => { throw Error("全局输入会写入其它控件"); };
  assert.equal((await f.client.openSkillRoute(skill)).status, "opened");
});

test("千问清模板聚焦期间用户操作时保留内容并停止", async () => {
  const f = pageFixture(); f.load("skill:js-mark-drama-writer", "短剧剧本创作");
  f.onFocus(() => { f.listeners.get("pointerdown")?.({ isTrusted: true }); });
  await assert.rejects(f.client.openSkillRoute(skill), /被操作/);
  assert.equal(f.editor.innerText, template("短剧剧本创作")); assert.deepEqual(f.actions, []);
  assert.equal(f.listeners.size, 0);
});

test("千问保护注册后任务、草稿及附件变化时首个点击仍检查", async () => {
  for (const mode of ["task", "draft", "attachment", "drop"]) {
    const f = pageFixture(), evaluate = f.client.evaluate;
    f.client.evaluate = async (expression: string) => {
      const value = await evaluate(expression);
      if (expression.includes("window.__agentBridgeQwenSkillNavigation = current")) {
        if (mode === "task") f.changeTask();
        if (mode === "draft") f.editor.innerText = "新的用户草稿";
        if (mode === "attachment") f.props.files.push({ id: "new-attachment" });
        if (mode === "drop") f.listeners.get("drop")?.({ isTrusted: true });
      }
      return value;
    };
    await assert.rejects(f.client.openSkillRoute(skill), /身份|变化|被操作/);
    assert.deepEqual(f.actions, []); assert.equal(f.listeners.size, 0);
    if (mode === "draft") assert.equal(f.editor.innerText, "新的用户草稿");
    if (mode === "attachment") assert.equal(f.props.files.length, 1);
  }
});
