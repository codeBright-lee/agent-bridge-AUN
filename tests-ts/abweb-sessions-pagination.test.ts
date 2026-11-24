import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import test from "node:test";

class Element {
  hidden = true; value = ""; textContent = ""; disabled = false; options = []; selectedIndex = 0; scrollTop = 0;
  children: Element[] = []; attributes: Record<string, string> = {};
  onclick?: () => void;
  append(...children: Element[]) { this.children.push(...children); }
  replaceChildren(...children: Element[]) { this.children = children; }
  setAttribute(key: string, value: string) { this.attributes[key] = value; }
}
const tick = () => new Promise(resolve => setImmediate(resolve));
const pageData = (page: number, total = 123) => ({ page, pageSize: 50, total, hasNext: page * 50 < total, sessions: Array.from({ length: Math.max(0, Math.min(50, total - (page - 1) * 50)) }, (_, index) => ({ source: "来源", agentPlugin: "demo", sessionId: `会话-${total - (page - 1) * 50 - index}`, updatedAt: new Date(1000000 - ((page - 1) * 50 + index) * 1000).toISOString() })) });

async function setup(handler: (page: number) => Promise<unknown> = async page => pageData(page)) {
  const nodes = new Map<string, Element>();
  const node = (selector: string) => { if (!nodes.has(selector)) nodes.set(selector, new Element()); return nodes.get(selector)!; };
  const requests: string[] = [];
  const intervals: Array<() => void> = [];
  const observers = new Map<Element, (entries: Array<{ isIntersecting: boolean }>) => void>();
  const roots = new Map<Element, Element>();
  class Observer {
    constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void, private options?: { root: Element }) {}
    observe(target: Element) { observers.set(target, this.callback); if (this.options?.root) roots.set(target, this.options.root); }
  }
  runInNewContext(await readFile("src-ts/plugins/abweb/public/app.js", "utf8"), {
    document: { querySelector: node, createElement: () => new Element(), hidden: false },
    localStorage: { getItem: () => null, removeItem() {} }, window: { addEventListener() {} },
    structuredClone, URLSearchParams, IntersectionObserver: Observer, setInterval: (callback: () => void) => intervals.push(callback), confirm: () => false,
    fetch: async (path: string) => {
      requests.push(path);
      const data = path.startsWith("/api/sessions?") ? await handler(Number(new URLSearchParams(path.split("?")[1]).get("page"))) : { plugins: [], messages: [], sessions: [], mode: "manual" };
      return { ok: true, status: 200, json: async () => data };
    },
  });
  await tick();
  const intersect = () => observers.get(node("#sessions-more"))!([{ isIntersecting: true }]);
  const sessionRequests = () => requests.filter(path => path.startsWith("/api/sessions"));
  return { node, requests, intervals, intersect, sessionRequests, roots };
}

test("会话仅在信息展示中加载，50 条一页滚动追加，末页停止并可刷新到最新", async () => {
  const f = await setup();
  assert.deepEqual(f.sessionRequests(), [], "首页不能预取全部会话");
  f.intersect(); await tick();
  assert.deepEqual(f.sessionRequests(), []);
  f.node("#information-tab").onclick!(); await tick();
  assert.deepEqual(f.sessionRequests(), ["/api/sessions?page=1&pageSize=50"]);
  assert.equal(f.node("#sessions").children.length, 50);
  assert.equal(f.roots.get(f.node("#sessions-more")), f.node("#sessions-scroll"));
  assert.equal(f.node("#sessions").children[0].children[2].textContent, "会话-123");
  f.intersect(); f.intersect(); await tick();
  assert.equal(f.sessionRequests().length, 2, "重复触底不能并发请求同页");
  assert.equal(f.node("#sessions").children.length, 100);
  f.intersect(); await tick();
  assert.equal(f.node("#sessions").children.length, 123);
  assert.equal(f.node("#sessions-more").disabled, true);
  assert.match(f.node("#sessions-page").textContent, /第 3 页.*123 条/);
  f.intersect(); await tick();
  assert.equal(f.sessionRequests().length, 3);
  f.node("#settings-tab").onclick!();
  f.intervals.forEach(callback => callback()); await tick();
  f.node("#information-tab").onclick!(); await tick();
  assert.equal(f.sessionRequests().length, 3, "标签切换和后台轮询不得重置已有分页");
  assert.equal(f.node("#sessions").children.length, 123);
  f.node("#sessions-scroll").scrollTop = 800;
  f.node("#sessions-refresh").onclick!(); await tick();
  assert.equal(f.node("#sessions").children.length, 50);
  assert.equal(f.node("#sessions-scroll").scrollTop, 0);
  assert.equal(f.sessionRequests().at(-1), "/api/sessions?page=1&pageSize=50");
  f.node("#settings-tab").onclick!(); f.intersect(); await tick();
  assert.equal(f.sessionRequests().length, 4, "隐藏时触底通知不能加载下一页");
});

test("会话首屏与追加失败可重试原页，保留已有记录", async () => {
  let fail = true;
  const f = await setup(async page => { if (fail) throw new Error("会话暂时不可用"); return pageData(page); });
  f.node("#information-tab").onclick!(); await tick();
  assert.match(f.node("#sessions-page").textContent, /会话暂时不可用/);
  assert.equal(f.node("#sessions-more").disabled, false);
  fail = false; f.node("#sessions-more").onclick!(); await tick();
  assert.equal(f.node("#sessions").children.length, 50);
  fail = true; f.intersect(); await tick();
  assert.equal(f.node("#sessions").children.length, 50);
  f.intersect(); await tick();
  assert.equal(f.sessionRequests().length, 3, "失败后等待手动重试，不反复自动请求");
  fail = false; f.node("#sessions-more").onclick!(); await tick();
  assert.equal(f.node("#sessions").children.length, 100);
  assert.equal(f.sessionRequests().at(-1), "/api/sessions?page=2&pageSize=50");
  fail = true; f.node("#sessions-refresh").onclick!(); await tick();
  fail = false; f.node("#sessions-more").onclick!(); await tick();
  assert.equal(f.node("#sessions").children.length, 50, "刷新失败后也须重试第一页");
  assert.equal(f.sessionRequests().at(-1), "/api/sessions?page=1&pageSize=50");
});

test("追加未完成时刷新，迟到页面不得覆盖新的第一页", async () => {
  let finish!: (value: unknown) => void;
  let firsts = 0;
  const f = await setup(async page => page === 2 ? new Promise(resolve => { finish = resolve; }) : pageData(1, ++firsts === 1 ? 123 : 1));
  f.node("#information-tab").onclick!(); await tick();
  f.intersect(); await tick();
  f.node("#sessions-refresh").onclick!(); f.node("#sessions-refresh").onclick!();
  finish(pageData(2)); await tick();
  assert.deepEqual(f.sessionRequests(), ["/api/sessions?page=1&pageSize=50", "/api/sessions?page=2&pageSize=50", "/api/sessions?page=1&pageSize=50"]);
  assert.equal(f.node("#sessions").children.length, 1);
  assert.equal(f.node("#sessions").children[0].children[2].textContent, "会话-1");
});

test("空会话显示空态，旧后台不支持分页时不渲染全量列表", async () => {
  for (const legacy of [false, true]) {
    const f = await setup(async () => legacy ? { sessions: pageData(1).sessions } : pageData(1, 0));
    f.node("#information-tab").onclick!(); await tick();
    assert.equal(f.node("#sessions").children.length, 0);
    if (legacy) assert.match(f.node("#sessions-page").textContent, /升级后台/);
    else { assert.equal(f.node("#sessions-empty").hidden, false); assert.equal(f.node("#sessions-more").disabled, true); }
  }
});
