import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import test from "node:test";

class Element {
  hidden = true; value = ""; textContent = ""; disabled = false; options: unknown[] = []; selectedIndex = 0;
  children: Element[] = []; style: Record<string, string> = {}; attributes: Record<string, string> = {};
  onclick?: () => void; onchange?: () => void; onkeydown?: (event: any) => void;
  tHead?: { rows: Array<{ cells: Element[] }> };
  append(...children: Element[]) { this.children.push(...children); }
  replaceChildren() { this.children = []; }
  setAttribute(key: string, value: string) { this.attributes[key] = value; }
  getBoundingClientRect() { return { width: 900 }; }
}

test("运行日志滚动到底自动追加下一页，筛选后重新从第一页加载", async () => {
  const script = await readFile("src-ts/plugins/abweb/public/app.js", "utf8");
  const nodes = new Map<string, Element>();
  const node = (selector: string) => { if (!nodes.has(selector)) nodes.set(selector, new Element()); return nodes.get(selector)!; };
  let intersect!: (entries: Array<{ isIntersecting: boolean }>) => void;
  const requests: string[] = [];
  let logRequest = 0;
  class Observer { constructor(callback: typeof intersect) { intersect = callback; } observe() {} disconnect() {} }
  runInNewContext(script, {
    document: { querySelector: node, createElement: () => new Element(), hidden: false },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    window: { addEventListener() {} }, URLSearchParams, IntersectionObserver: Observer, setInterval() {}, confirm: () => false,
    fetch: async (path: string) => {
      if (path.startsWith("/api/logs?")) {
        requests.push(path);
        const page = Number(new URLSearchParams(path.split("?")[1]).get("page"));
        logRequest++;
        return { ok: true, status: 200, json: async () => ({ logs: Array.from({ length: 100 }, (_, i) => ({ time: new Date(1000000 + page * 100 + i).toISOString(), level: "info", source: "test", message: `p${page}-${i}` })), page, hasNext: page < 2 }) };
      }
      return { ok: true, status: 200, json: async () => ({ plugins: [], messages: [], sessions: [], mode: "manual" }) };
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  await node("#logs-tab").onclick?.();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(logRequest, 1);
  const defaults = new URLSearchParams(requests[0].split("?")[1]);
  assert.equal(defaults.get("level"), "all");
  assert.equal(defaults.has("source"), false);
  assert.equal(defaults.has("since"), false);
  assert.equal(defaults.has("until"), false);
  assert.equal(node("#logs").children.length, 100);
  assert.ok(node("#logs-sources").children.some(option => option.value === "test"), "来源候选应包含已加载日志的来源");
  intersect([{ isIntersecting: true }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.match(requests[1], /page=2/);
  assert.equal(node("#logs").children.length, 200, "第二页应追加到现有行后");
  node("#logs-query").value = "failure";
  node("#logs-level").value = "warn";
  node("#logs-source").value = "AUN";
  node("#logs-since").value = "2026-11-04T08:00";
  node("#logs-until").value = "2026-11-04T09:00";
  await node("#logs-search").onclick?.();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(requests[2], /page=1/);
  assert.match(requests[2], /q=failure/);
  assert.match(requests[2], /level=warn/);
  assert.match(requests[2], /source=AUN/);
  assert.match(requests[2], /since=/);
  assert.match(requests[2], /until=/);
  const filters = new URLSearchParams(requests[2].split("?")[1]);
  assert.equal(filters.get("since"), new Date("2026-11-04T08:00").toISOString());
  assert.equal(filters.get("until"), new Date(new Date("2026-11-04T09:00").getTime() + 59_999).toISOString());
  assert.equal(node("#logs").children.length, 100, "筛选应清空旧结果并从第一页显示");
  node("#logs-since").value = "2026-11-05T08:00";
  node("#logs-search").onclick?.();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 3, "反向时间范围不应发送请求");
  assert.match(node("#error").textContent, /开始时间不能晚于结束时间/);
});
