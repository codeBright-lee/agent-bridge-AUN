import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";

class Element {
  hidden = true; value = ""; textContent = ""; className = ""; open = false; options = []; selectedIndex = 0;
  children: any[] = []; elements: any = {}; onclick?: () => void; onsubmit?: (event: any) => void;
  replaceChildren(...items: any[]) { this.children = items; }
  append(...items: any[]) { this.children.push(...items); }
  setAttribute() {} querySelector() { return this.children.find(item => item.className === "channel-frame"); }
  showModal() { this.open = true; } close() { this.open = false; }
}
const flush = () => new Promise(resolve => setImmediate(resolve));

test("ABWeb只接受当前同源通道页面的结果，刷新不关闭弹窗", async () => {
  const nodes = new Map<string, Element>();
  const node = (selector: string) => { if (!nodes.has(selector)) nodes.set(selector, new Element()); return nodes.get(selector)!; };
  const source = {};
  const frame: any = new Element(); frame.className = "channel-frame"; frame.contentWindow = source;
  let receive: any;
  runInNewContext(await readFile("src-ts/plugins/abweb/public/app.js", "utf8"), {
    document: { querySelector: node, createElement: () => new Element(), hidden: false },
    window: { location: { origin: "http://localhost:26107" }, addEventListener(name: string, handler: any) { if (name === "message") receive = handler; } },
    localStorage: { getItem: () => null, removeItem() {} }, setInterval() {}, confirm: () => false,
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ plugins: [], messages: [], sessions: [] }) }),
  });
  await flush();
  node("#channel-panel").children = [frame];
  const data = { type: "mab:operation-result", title: "创建 AID 失败", message: "owner AID has no active owner profile", failed: true };
  assert.equal(typeof receive, "function");
  receive({ origin: "http://other.invalid", source, data });
  receive({ origin: "http://localhost:26107", source: {}, data });
  assert.equal(node("#operation-result").open, false);
  receive({ origin: "http://localhost:26107", source, data });
  assert.equal(node("#operation-result").open, true);
  assert.equal(node("#operation-result-title").textContent, data.title);
  assert.equal(node("#operation-result-message").textContent, data.message);
  node("#refresh").onclick!(); await flush();
  assert.equal(node("#operation-result").open, true);
  node("#operation-result-close").onclick!();
  assert.equal(node("#operation-result").open, false);
});
