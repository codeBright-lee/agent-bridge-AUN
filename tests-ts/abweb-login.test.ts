import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";

class Element {
  hidden = true;
  value = "";
  textContent = "";
  options = [];
  selectedIndex = 0;
  onclick?: () => void;
  replaceChildren() {}
  append() {}
  setAttribute() {}
}

test("ABWeb缓存登录在刷新和后台暂时不可用时保留，到期才重新配对", async () => {
  const script = await readFile("src-ts/plugins/abweb/public/app.js", "utf8");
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
