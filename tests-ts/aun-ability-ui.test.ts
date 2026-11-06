import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

class Element {
  children: Element[] = [];
  elements: Record<string, Element> = {};
  attributes: Record<string, string> = {};
  value = "";
  text = "";
  type = "";
  checked = false;
  disabled = false;
  replacements = 0;
  className = "";
  onclick?: () => unknown;
  oninput?: () => unknown;
  onchange?: () => unknown;
  constructor(readonly tagName = "div") {}
  set textContent(value: string) { this.text = value; this.children = []; }
  get textContent(): string { return this.text + this.children.map(child => child.textContent).join(""); }
  append(...items: Element[]) { this.children.push(...items); }
  replaceChildren(...items: Element[]) { this.replacements++; this.text = ""; this.children = items; }
  setAttribute(name: string, value: string) { this.attributes[name] = value; }
  contains(element: Element): boolean { return element === this || this.children.some(child => child.contains(element)); }
  querySelectorAll(selector: string): Element[] {
    const matches = (node: Element) => selector === "input:checked" ? node.tagName === "input" && node.checked : node.tagName === selector;
    return this.children.flatMap(child => [...(matches(child) ? [child] : []), ...child.querySelectorAll(selector)]);
  }
  click() { if (!this.disabled) return this.onclick?.(); }
}

const providerAid = "provider.agentid.cn";
const ownerAid = "owner.agentid.cn";
const tick = () => new Promise(resolve => setImmediate(resolve));
const ability = (ownerVerified = false) => ({ agent: "dsh", pluginVersion: "1.0.0", definitions: [{ name: "读取状态", path: "/status", summary: "状态" }], selected: ["/status"], published: true, ownerAid, ownerVerified, publishAvailable: ownerVerified });
const operation = (overrides = {}) => ({ key: "operation-key", confirmationFingerprint: "exact-confirmation-fingerprint", providerAid, authenticatedCaller: "caller.agentid.cn", operationId: "operation-1", path: "/status", definitionId: "definition-1", params: { message: "待处理内容" }, effects: ["read"], executionTarget: { pluginId: "dsh", pluginVersion: "1.0.0", ownerAid }, expiresAt: Date.now() + 60_000, confirmationExpiresAt: Date.now() + 12 * 60 * 60 * 1000, state: "pending_confirmation", ...overrides });

async function ui(options: { verified?: boolean; operations?: ReturnType<typeof operation>[]; handler?: (path: string, body: any) => Promise<any> } = {}) {
  const elements = new Map<string, Element>();
  for (const id of ["status", "identities", "abilities", "ability-pending", "create-form", "config-form", "refresh"]) elements.set(`#${id}`, new Element());
  for (const name of ["aid", "ownerAid"]) elements.get("#create-form")!.elements[name] = new Element("input");
  for (const name of ["allow_from", "aun_path", "encryption_seed"]) elements.get("#config-form")!.elements[name] = new Element("input");
  const requests: { path: string; method: string; body: any; headers: Record<string, string> }[] = [];
  const notices: any[] = [];
  const timers: (() => unknown)[] = [];
  const state = { abilities: { [providerAid]: ability(options.verified) }, operations: options.operations || [] };
  const document = { hidden: false, activeElement: null as Element | null, querySelector: (selector: string) => elements.get(selector), createElement: (tag: string) => new Element(tag), createTextNode: (text: string) => { const node = new Element("text"); node.textContent = text; return node; } };
  const window = { parent: { postMessage: (message: unknown) => notices.push(message) }, location: { origin: "http://localhost" } };
  runInNewContext(await readFile(join(__dirname, "../src-ts/plugins/aun/public/app.js"), "utf8"), {
    document, window, Date, Error, Option: function () { return new Element("option"); }, localStorage: { getItem: () => "paired-token" },
    setInterval(callback: () => unknown, delay: number) { assert.equal(delay, 10_000); timers.push(callback); },
    fetch: async (path: string, init: any) => {
      const body = init.body && JSON.parse(init.body);
      requests.push({ path, method: init.method, body, headers: init.headers });
      try {
        const result = options.handler && await options.handler(path, body);
        const data = result ?? (path.endsWith("/identities") ? { groups: {} } : path === "/api/plugins" ? { plugins: [] } : path.endsWith("/abilities") ? { abilities: state.abilities } : path.endsWith("/pending") ? { operations: state.operations } : {});
        return { ok: true, json: async () => JSON.parse(JSON.stringify(data)) };
      } catch (error) { return { ok: false, json: async () => ({ error: String(error) }) }; }
    },
  });
  await tick();
  return { elements, state, requests, notices, document, poll: async () => { timers[0](); await tick(); }, abilities: elements.get("#abilities")!, pending: elements.get("#ability-pending")! };
}

const button = (parent: Element, label: string) => parent.querySelectorAll("button").find(node => node.textContent === label)!;

test("能力界面通过现有配对会话发起 Owner 验证，轮询保留编辑值并门控非空发布", async () => {
  const app = await ui({ handler: async path => path.endsWith("/owner-challenge") ? { ok: true, aid: providerAid, ownerAid, expiresAt: Date.now() + 60_000 } : undefined });
  const owner = app.abilities.querySelectorAll("input").find(node => node.type !== "checkbox");
  assert.ok(owner, "提供宿主委托 Owner 输入框");
  assert.equal(owner.value, ownerAid);
  const save = button(app.abilities, "保存发布");
  assert.equal(save.disabled, true);
  button(app.abilities, "发送 Owner 确认通知").click();
  await tick();
  assert.deepEqual(app.requests.find(item => item.path.endsWith("/owner-challenge"))?.body, { aid: providerAid, ownerAid });
  assert.match(app.abilities.textContent, /Owner.*确认/);
  assert.match(app.notices.at(-1).message, /直接回复“确认”/);
  assert.doesNotMatch(app.notices.at(-1).message, /\/ability-owner|令牌/);
  assert.equal(app.requests.every(item => item.headers.authorization === "Bearer paired-token"), true);
  const choice = app.abilities.querySelectorAll("input").find(node => node.type === "checkbox")!;
  const replacements = app.abilities.replacements;
  choice.checked = false;
  app.state.abilities[providerAid] = ability(true);
  await app.poll();
  assert.equal(app.abilities.querySelectorAll("input").find(node => node.type === "checkbox"), choice);
  assert.equal(choice.checked, false);
  assert.equal(app.abilities.replacements, replacements, "轮询不移除输入框，保留原生焦点");
  assert.match(app.abilities.textContent, /已验证/);
  choice.checked = true;
  owner.value = "draft.agentid.cn";
  owner.oninput?.();
  await app.poll();
  assert.equal(owner.value, "draft.agentid.cn");
  assert.equal(save.disabled, true, "未验证的新 Owner 不得发布");
  owner.value = ownerAid;
  owner.oninput?.();
  save.click();
  await tick();
  assert.deepEqual(app.requests.find(item => item.path.endsWith("/publish"))?.body, { aid: providerAid, paths: ["/status"] });
});

test("重新发送 Owner 验证立即暂停旧证明，发送失败后允许重试", async () => {
  let fail!: (error: Error) => void;
  const app = await ui({ verified: true, operations: [operation()], handler: async path => path.endsWith("/owner-challenge") ? new Promise((_resolve, reject) => { fail = reject; }) : undefined });
  const challenge = button(app.abilities, "发送 Owner 确认通知");
  challenge.click();
  assert.equal(button(app.abilities, "保存发布").disabled, true);
  assert.equal(button(app.pending, "批准一次").disabled, true);
  assert.equal(challenge.disabled, true);
  fail(new Error("验证发送失败"));
  await tick();
  assert.equal(challenge.disabled, false);
  assert.equal(button(app.abilities, "保存发布").disabled, true);
  assert.match(app.notices.at(-1).message, /验证发送失败/);
});

test("重新发起时服务端发现 Owner 已验证，界面恢复发布状态且不要求重复回复", async () => {
  const app = await ui({ handler: async path => path.endsWith("/owner-challenge") ? { ok: true, alreadyVerified: true } : undefined });
  button(app.abilities, "发送 Owner 确认通知").click();
  await tick();
  assert.equal(button(app.abilities, "保存发布").disabled, false);
  assert.match(app.notices.at(-1).message, /已完成验证，无需重复确认/);
});

test("待确认界面展示完整请求，只提交原始指纹和逐项批准决定", async () => {
  const entry = operation();
  const app = await ui({ verified: true, operations: [entry], handler: async path => path.endsWith("/confirm") ? { ok: true, state: "succeeded", result: { value: "已完成" }, delivered: false } : undefined });
  for (const text of [entry.key, entry.confirmationFingerprint, entry.providerAid, entry.authenticatedCaller, entry.operationId, entry.path, entry.definitionId, "待处理内容", "read", "dsh", "pending_confirmation", String(entry.confirmationExpiresAt)]) assert.ok(app.pending.textContent.includes(text), `显示 ${text}`);
  assert.equal(app.pending.querySelectorAll("pre").some(node => node.textContent.includes("待处理内容")), true);
  button(app.pending, "批准一次").click();
  await tick();
  assert.deepEqual(app.requests.find(item => item.path.endsWith("/confirm"))?.body, { key: entry.key, confirmationFingerprint: entry.confirmationFingerprint, approved: true });
  assert.equal(app.requests.filter(item => item.method !== "GET").length, 1);
  assert.match(app.notices.at(-1).message, /已完成/);
  assert.match(app.notices.at(-1).message, /回投.*失败|尚未送达/);
});

test("待确认界面阻止过期批准和无 Owner 证明的确认，失败后恢复按钮", async () => {
  const expired = await ui({ verified: true, operations: [operation({ confirmationExpiresAt: Date.now() - 1 })] });
  assert.equal(button(expired.pending, "批准一次").disabled, true);
  assert.match(expired.pending.textContent, /审批申请已过期/);
  const unverified = await ui({ operations: [operation()] });
  assert.equal(button(unverified.pending, "批准一次").disabled, true);
  assert.equal(button(unverified.pending, "拒绝").disabled, true);
  assert.match(unverified.pending.textContent, /Owner.*未验证|先验证.*Owner/);
  const app = await ui({ verified: true, operations: [operation()], handler: async path => { if (path.endsWith("/confirm")) throw new Error("确认失败"); } });
  const reject = button(app.pending, "拒绝");
  reject.click();
  await tick();
  assert.equal(reject.disabled, false);
  assert.equal(button(app.pending, "批准一次").disabled, false);
  assert.deepEqual(app.requests.find(item => item.path.endsWith("/confirm"))?.body, { key: "operation-key", confirmationFingerprint: "exact-confirmation-fingerprint", approved: false });
  assert.match(app.notices.at(-1).message, /确认失败/);
});

test("协议 TTL 到期后审批记录仍可查看和拒绝，但禁止执行", async () => {
  const entry = operation({ expiresAt: Date.now() - 1 });
  const app = await ui({ verified: true, operations: [entry] });
  assert.equal(button(app.pending, "批准一次").disabled, true);
  assert.equal(button(app.pending, "拒绝").disabled, false);
  assert.match(app.pending.textContent, /Owner 审批截止时间/);
  assert.match(app.pending.textContent, /调用已超过最晚启动时间/);
});

test("确认进行中和按钮聚焦时轮询保留当前操作行", async () => {
  let finish!: (value: unknown) => void;
  const app = await ui({ verified: true, operations: [operation()], handler: async path => path.endsWith("/confirm") ? new Promise(resolve => { finish = resolve; }) : undefined });
  const approve = button(app.pending, "批准一次");
  app.document.activeElement = approve;
  app.state.operations.push(operation({ key: "new-key", confirmationFingerprint: "new-fingerprint", operationId: "new-operation" }));
  await app.poll();
  assert.equal(button(app.pending, "批准一次"), approve);
  approve.click();
  await tick();
  app.document.activeElement = null;
  await app.poll();
  assert.equal(button(app.pending, "批准一次"), approve);
  assert.equal(approve.disabled, true);
  finish({ ok: true, state: "failed", result: { error: { message: "Owner 已拒绝" } }, delivered: true });
  await tick();
});
