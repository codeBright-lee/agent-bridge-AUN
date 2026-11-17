import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

class Element {
  value = "";
  textContent = "";
  className = "";
  children: Element[] = [];
  elements: Record<string, Element> = {};
  onclick?: () => void;
  onsubmit?: (event: { preventDefault(): void }) => void;
  append(...items: Element[]) { this.children.push(...items); }
  replaceChildren(...items: Element[]) { this.children = items; }
  setAttribute() {}
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test("AUN 创建表单允许留空 Owner 并说明默认值来源", async () => {
  const html = await readFile("src-ts/plugins/aun/public/index.html", "utf8");
  assert.match(html, /<input name="ownerAid"(?![^>]*\brequired\b)[^>]*>/);
  assert.match(html, /留空.*默认 Owner/);
});

test("AUN 创建表单显示默认 Owner，刷新后按当前输入提交且不在通知中透露 Owner", async () => {
  const nodes = new Map<string, Element>();
  const node = (selector: string) => {
    if (!nodes.has(selector)) nodes.set(selector, new Element());
    return nodes.get(selector)!;
  };
  for (const [selector, keys] of [["#create-form", ["aid", "ownerAid"]], ["#config-form", ["allow_from", "aun_path", "encryption_seed"]]] as const) {
    for (const key of keys) node(selector).elements[key] = new Element();
  }
  let owner = "first.agentid.cn";
  let periodicRefresh: () => void = () => {};
  const posts: Array<{ aid: string; ownerAid: string }> = [];
  const messages: unknown[] = [];
  runInNewContext(await readFile("src-ts/plugins/aun/public/app.js", "utf8"), {
    document: { querySelector: node, createElement: () => new Element(), hidden: false },
    window: { parent: { postMessage(message: unknown) { messages.push(message); } }, location: { origin: "http://localhost:26107" } },
    localStorage: { getItem: () => null },
    Option: function () { return new Element(); },
    setInterval(handler: () => void) { periodicRefresh = handler; },
    fetch: async (path: string, options: { method: string; body?: string }) => {
      if (path === "/api/plugins/aun/aid") {
        posts.push(JSON.parse(options.body!));
        return { ok: true, json: async () => ({ status: "已创建", connection: "ready" }) };
      }
      const data = path === "/api/plugins/aun/config" ? { owner_aid: owner, allow_from: "*" }
        : path === "/api/plugins/aun/identities" ? { groups: { muAgentBridge: [], evolcore: [] } }
        : { plugins: [] };
      return { ok: true, json: async () => data };
    },
  });

  const create = node("#create-form");
  await flush();
  assert.equal(create.elements.ownerAid.value, "first.agentid.cn");
  assert.equal(node("#config-form").elements.allow_from.value, "", "旧通配名单显示为空白，沿用接受所有来源的语义");
  owner = "second.agentid.cn";
  node("#refresh").onclick!();
  await flush();
  assert.equal(create.elements.ownerAid.value, "second.agentid.cn");

  create.elements.aid.value = "new.agentid.cn";
  create.elements.ownerAid.value = "chosen.agentid.cn";
  periodicRefresh();
  await flush();
  assert.equal(create.elements.ownerAid.value, "chosen.agentid.cn", "后台刷新保留当前输入");
  create.onsubmit!({ preventDefault() {} });
  await flush();
  assert.deepEqual(posts[0], { aid: "new.agentid.cn", ownerAid: "chosen.agentid.cn" });

  create.elements.ownerAid.value = "";
  create.onsubmit!({ preventDefault() {} });
  await flush();
  assert.deepEqual(posts[1], { aid: "new.agentid.cn", ownerAid: "" });
  assert.equal(messages.length, 2);
  assert.doesNotMatch(JSON.stringify(messages), /first\.agentid\.cn|second\.agentid\.cn|chosen\.agentid\.cn/);
});
