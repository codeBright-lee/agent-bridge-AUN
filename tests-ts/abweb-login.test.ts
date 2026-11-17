import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";

class Element {
  hidden = true;
  value = "";
  textContent = "";
  options = [];
  selectedIndex = 0;
  children: Element[] = [];
  href = "";
  onclick?: () => void;
  replaceChildren(...children: Element[]) { this.children = children; }
  append(...children: Element[]) { this.children.push(...children); }
  setAttribute() {}
}

test("ABWeb缓存登录在刷新和后台暂时不可用时保留，到期才重新配对", async () => {
  const script = ts.transpileModule(await readFile("src-ts/plugins/abweb/public/app.ts", "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  let now = Date.now();
  const storage = new Map<string, string>();
  let unavailable = false;
  const calls: Array<{ path: string; token?: string }> = [];
  const open = async () => {
    const nodes = new Map<string, Element>();
    const node = (selector: string) => { if (!nodes.has(selector)) nodes.set(selector, new Element()); return nodes.get(selector)!; };
    runInNewContext(script, {
      document: { querySelector: node, createElement: () => new Element(), hidden: false },
      localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) },
      Date: class extends Date { static now() { return now; } },
      window: { addEventListener() {} },
      setInterval() {}, confirm: () => false,
      fetch: async (path: string, options: any) => {
        calls.push({ path, token: options.headers.authorization });
        if (unavailable) throw new Error("后台正在重启");
        if (path === "/api/pair") return { ok: true, status: 200, json: async () => ({ token: "测试会话", expiresAt: now + 86400000 }) };
        const authorized = options.headers.authorization === "Bearer 测试会话" && Number(storage.get("mab-login-expires-at")) > now;
        return { ok: authorized, status: authorized ? 200 : 401, json: async () => ({ plugins: [], messages: [], sessions: [], mode: "auto-install" }) };
      },
    });
    await new Promise(resolve => setImmediate(resolve));
    return node;
  };
  const first = await open();
  assert.equal(first("#access-panel").hidden, false);
  first("#pair-code").value = "123456";
  first("#pair-button").onclick!();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(first("#access-panel").hidden, true);
  const expiry = storage.get("mab-login-expires-at");
  now += 23 * 3600000;
  const refreshed = await open();
  assert.equal(refreshed("#access-panel").hidden, true);
  unavailable = true;
  const restarting = await open();
  assert.equal(restarting("#access-panel").hidden, true, "后台暂时不可用不能提示重新配对");
  assert.equal(storage.get("mab-login-token"), "测试会话");
  unavailable = false;
  assert.equal((await open())("#access-panel").hidden, true);
  assert.equal(storage.get("mab-login-expires-at"), expiry);
  now = Number(expiry);
  assert.equal((await open())("#access-panel").hidden, false);
  assert.equal(storage.has("mab-login-token"), false);
  assert.equal(calls.filter(call => call.path === "/api/pair").length, 1);
});

test("ABWeb 首页仅保留管理登录，绑定入口由对应插件页面提供", async () => {
  const html = await readFile("src-ts/plugins/abweb/public/index.html", "utf8");
  assert.doesNotMatch(html, /href="\/abweb\/channels\/aun#bridge-section"|header-actions|绑定上级管家/);
  assert.match(html, /id="pair-code-button"/);
});

test("本机无需 token 也能读取后台时仍显示管理配对，获取配置码后沿用原会话", async () => {
  const script = ts.transpileModule(await readFile("src-ts/plugins/abweb/public/app.ts", "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const nodes = new Map<string, Element>();
  const node = (selector: string) => { if (!nodes.has(selector)) nodes.set(selector, new Element()); return nodes.get(selector)!; };
  const storage = new Map<string, string>();
  const calls: Array<{ path: string; method: string; token?: string; body?: any }> = [];
  runInNewContext(script, {
    document: { querySelector: node, createElement: () => new Element(), hidden: false },
    localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) },
    window: { addEventListener() {}, location: { hash: "" } },
    setInterval() {}, confirm: () => false,
    fetch: async (path: string, options: any) => {
      calls.push({ path, method: options.method, token: options.headers.authorization, body: options.body && JSON.parse(options.body) });
      return { ok: true, status: 200, json: async () => path === "/api/pair-code" ? { code: "234567", expiresAt: Date.now() + 600_000 }
        : path === "/api/pair" ? { ok: true, token: "本机管理会话", expiresAt: Date.now() + 86_400_000 }
        : { plugins: [], messages: [], sessions: [], mode: "auto-install" } };
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(node("#access-panel").hidden, false, "本机读取成功不能代替管理登录");
  assert.equal(calls.some(item => item.path === "/api/pair-code"), false, "不能自动获取或消耗配置码");
  node("#pair-code-button").onclick?.();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(node("#pair-code").value, "234567");
  assert.equal(calls.filter(item => item.path === "/api/pair").length, 0);
  node("#pair-button").onclick?.();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.find(item => item.path === "/api/pair")?.body, { code: "234567" });
  assert.equal(storage.get("mab-login-token"), "本机管理会话");
  assert.equal(node("#access-panel").hidden, true);
  assert.ok(calls.some(item => item.path === "/api/health" && item.token === "Bearer 本机管理会话"));
});

test("从绑定页显式进入管理登录时，即使缓存 token 未过期也显示配对入口", async () => {
  const script = ts.transpileModule(await readFile("src-ts/plugins/abweb/public/app.ts", "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const nodes = new Map<string, Element>();
  const node = (selector: string) => { if (!nodes.has(selector)) nodes.set(selector, new Element()); return nodes.get(selector)!; };
  const storage = new Map([["mab-login-token", "已失效但本地未过期的会话"], ["mab-login-expires-at", String(Date.now() + 86_400_000)]]);
  runInNewContext(script, {
    document: { querySelector: node, createElement: () => new Element(), hidden: false },
    localStorage: { getItem: (key: string) => storage.get(key) ?? null, removeItem: (key: string) => storage.delete(key) },
    window: { addEventListener() {}, location: { hash: "#access-panel" } },
    setInterval() {}, confirm: () => false,
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ plugins: [], messages: [], sessions: [], mode: "auto-install" }) }),
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(node("#access-panel").hidden, false, "回环读取成功也不能遮住用户明确打开的登录入口");
});

test("远程获取本机配置码被拒绝时说明在后台电脑运行 mab pair，不自动发起配对", async () => {
  const script = ts.transpileModule(await readFile("src-ts/plugins/abweb/public/app.ts", "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const nodes = new Map<string, Element>();
  const node = (selector: string) => { if (!nodes.has(selector)) nodes.set(selector, new Element()); return nodes.get(selector)!; };
  const calls: string[] = [];
  runInNewContext(script, {
    document: { querySelector: node, createElement: () => new Element(), hidden: false },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    window: { addEventListener() {}, location: { hash: "#access-panel" } },
    setInterval() {}, confirm: () => false,
    fetch: async (path: string) => {
      calls.push(path);
      return path === "/api/pair-code" ? { ok: false, status: 403, json: async () => ({ error: "配对码只能在本机获取" }) }
        : { ok: false, status: 401, json: async () => ({ error: "请配对" }) };
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  node("#pair-code-button").onclick?.();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(node("#error").textContent, /后台.*电脑.*mab pair/);
  assert.equal(calls.includes("/api/pair"), false);
});

test("仅 Bridge manager 插件操作行提供绑定管家入口，不出现在桌面 Agent 行", async () => {
  const script = ts.transpileModule(await readFile("src-ts/plugins/abweb/public/app.ts", "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const nodes = new Map<string, Element>();
  const node = (selector: string) => { if (!nodes.has(selector)) nodes.set(selector, new Element()); return nodes.get(selector)!; };
  runInNewContext(script, {
    document: { querySelector: node, createElement: () => new Element(), hidden: false },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    window: { addEventListener() {} }, structuredClone,
    setInterval() {}, confirm: () => false,
    fetch: async (path: string) => ({ ok: true, status: 200, json: async () => path === "/api/plugins" ? { plugins: [
      { id: "manager", displayName: "桌面 Agent 管理员", type: "agent", version: "1.0.0", status: "ready", path: "plugins/manager" },
      { id: "workbuddy", displayName: "WorkBuddy", type: "agent", version: "1.0.0", status: "ready", path: "plugins/workbuddy" },
    ] } : { plugins: [], messages: [], sessions: [], mode: "auto-install" } }),
  });
  await new Promise(resolve => setImmediate(resolve));
  const rows = node("#plugins").children;
  const link = rows[0].children.at(-1)!.children.find(item => item.textContent === "绑定管家");
  assert.ok(link, "Bridge manager 操作区应提供绑定入口");
  assert.equal(link.href, "/abweb/channels/aun#bridge-section");
  assert.equal(rows[1].children.at(-1)!.children.some(item => item.textContent === "绑定管家"), false);
});

test("AUN iframe 可重复跳转父页登录锚点，配对成功后清理锚点且不改变当前路径", async () => {
  const script = ts.transpileModule(await readFile("src-ts/plugins/abweb/public/app.ts", "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const nodes = new Map<string, Element>();
  const node = (selector: string) => { if (!nodes.has(selector)) nodes.set(selector, new Element()); return nodes.get(selector)!; };
  const events = new Map<string, () => void>();
  const location = { hash: "", pathname: "/abweb", search: "?view=settings" };
  const replacements: string[] = [];
  const storage = new Map([["mab-login-token", "本地缓存会话"], ["mab-login-expires-at", String(Date.now() + 86_400_000)]]);
  const calls: string[] = [];
  runInNewContext(script, {
    document: { querySelector: node, createElement: () => new Element(), hidden: false },
    localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) },
    window: { addEventListener(name: string, callback: () => void) { events.set(name, callback); }, location, history: { replaceState(_state: unknown, _unused: string, url: string) { replacements.push(url); location.hash = ""; } } },
    setInterval() {}, confirm: () => false,
    fetch: async (path: string) => { calls.push(path); return { ok: true, status: 200, json: async () => path === "/api/pair" ? { token: "新管理会话", expiresAt: Date.now() + 86_400_000 } : { plugins: [], messages: [], sessions: [], mode: "auto-install" } }; },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(node("#access-panel").hidden, true);
  location.hash = "#access-panel";
  events.get("hashchange")?.();
  assert.equal(node("#access-panel").hidden, false);
  assert.equal(calls.includes("/api/pair-code"), false);
  assert.equal(calls.includes("/api/pair"), false);
  node("#pair-code").value = "234567";
  node("#pair-button").onclick?.();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(node("#access-panel").hidden, true);
  assert.deepEqual(replacements, ["/abweb?view=settings"]);
  const previousHash = location.hash;
  location.hash = "#access-panel";
  if (location.hash !== previousHash) events.get("hashchange")?.();
  assert.equal(node("#access-panel").hidden, false, "再次打开同一登录入口仍需显示配对框");
  assert.equal(calls.filter(path => path === "/api/pair").length, 1, "重新显示入口不会自动再次配对");
});
