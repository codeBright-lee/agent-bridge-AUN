import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import test from "node:test";

class Element {
  hidden = true; value = ""; textContent = ""; options = []; selectedIndex = 0;
  children: Element[] = []; style: Record<string, string> = {}; attributes: Record<string, string> = {};
  tHead?: { rows: Array<{ cells: Element[] }> };
  onpointerdown?: (event: any) => void;
  onpointermove?: (event: any) => void;
  onpointerup?: (event: any) => void;
  onpointercancel?: (event: any) => void;
  onkeydown?: (event: any) => void;
  constructor(public width = 0) {}
  append(...children: Element[]) { this.children.push(...children); }
  replaceChildren() { this.children = []; }
  setAttribute(key: string, value: string) { this.attributes[key] = value; }
  setPointerCapture() {}
  focus() {}
  getBoundingClientRect() { return { width: this.style.width ? Number.parseFloat(this.style.width) : this.width }; }
}

test("运行日志支持拖动相邻列并保存，刷新恢复且详细字段保留最小宽度", async () => {
  const script = await readFile("src-ts/plugins/abweb/public/app.js", "utf8");
  const storage = new Map<string, string>();
  let blocked = false;
  const open = async () => {
    const nodes = new Map<string, Element>();
    const headers = [125, 60, 130, 320, 1237].map(width => new Element(width));
    const table = new Element(1872); table.tHead = { rows: [{ cells: headers }] };
    nodes.set(".logs-table", table);
    const node = (selector: string) => { if (!nodes.has(selector)) nodes.set(selector, new Element()); return nodes.get(selector)!; };
    runInNewContext(script, {
      document: { querySelector: node, createElement: () => new Element(), hidden: false },
      localStorage: { getItem: (key: string) => { if (blocked && key.includes("columns")) throw new Error("存储不可用"); return storage.get(key) ?? null; }, setItem: (key: string, value: string) => { if (blocked && key.includes("columns")) throw new Error("存储不可用"); storage.set(key, value); }, removeItem: (key: string) => storage.delete(key) },
      window: { addEventListener() {} }, setInterval() {},
      fetch: async () => ({ ok: true, status: 200, json: async () => ({ plugins: [], messages: [], sessions: [] }) }),
    });
    await new Promise(resolve => setImmediate(resolve));
    return { headers, table };
  };
  const pointer = (clientX: number) => ({ button: 0, pointerId: 1, clientX, preventDefault() {} });
  const first = await open();
  assert.deepEqual(first.headers.map(header => header.children.length), [1, 1, 1, 1, 0]);
  const divider = first.headers[3].children[0];
  assert.equal(divider.attributes.role, "separator");
  assert.ok(Number(divider.attributes["aria-valuenow"]) <= Number(divider.attributes["aria-valuemax"]));
  divider.onpointerdown!(pointer(635)); divider.onpointermove!(pointer(535)); divider.onpointerup!(pointer(535));
  assert.equal(first.headers[3].style.width, "220px");
  const saved = [...storage.values()].find(value => value.startsWith("["));
  assert.ok(saved, "松开分隔线后应保存列宽");
  const refreshed = await open();
  assert.equal(refreshed.headers[3].style.width, "220px");
  const again = refreshed.headers[3].children[0];
  again.onpointerdown!(pointer(535)); again.onpointermove!(pointer(10000)); again.onpointerup!(pointer(10000));
  assert.equal(refreshed.headers[3].style.width, "1317px", "详细字段至少保留 240px");
  const beforeCancel = [...storage.values()];
  again.onpointerdown!(pointer(100)); again.onpointermove!(pointer(-1000)); again.onpointercancel!(pointer(-1000));
  assert.equal(refreshed.headers[3].style.width, "1317px");
  assert.deepEqual([...storage.values()], beforeCancel, "取消拖动不能修改已保存设置");
  again.onkeydown!({ key: "ArrowLeft", preventDefault() {} });
  assert.equal(refreshed.headers[3].style.width, "1307px");
  const firstDivider = first.headers[0].children[0];
  firstDivider.onpointerdown!(pointer(125)); firstDivider.onpointermove!(pointer(1000)); firstDivider.onpointerup!(pointer(1000));
  assert.equal(first.headers[0].style.width, "135px");
  assert.equal(first.headers[1].style.width, "50px");
  const key = [...storage.keys()].find(key => key.includes("columns"))!;
  assert.ok(key);
  for (const invalid of ["{", "null", "[]", "[125,60,130]", "[125,60,130,-1]", "[125,60,130,null]"]) {
    storage.set(key, invalid);
    const invalidPage = await open();
    assert.equal(invalidPage.headers[3].style.width, undefined, "无效设置应回退 CSS 默认宽度");
  }
  blocked = true;
  const unavailable = await open();
  unavailable.headers[3].children[0].onkeydown!({ key: "ArrowLeft", preventDefault() {} });
  assert.equal(unavailable.headers[3].style.width, "310px", "存储不可用时仍可调整列宽");
});
