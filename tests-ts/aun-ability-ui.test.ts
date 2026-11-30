import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

class Element {
  children: Element[] = [];
  elements: Record<string, Element> = {};
  attributes: Record<string, string> = {};
  value = "";
  disabled = false;
  hidden = false;
  text = "";
  className = "";
  onclick?: () => unknown;
  onchange?: () => unknown;
  oninput?: () => unknown;
  onsubmit?: (event: { preventDefault(): void }) => unknown;
  constructor(readonly tagName = "div") {}
  set textContent(value: string) { this.text = value; this.children = []; }
  get textContent(): string { return this.text + this.children.map(child => child.textContent).join(""); }
  append(...items: Element[]) { this.children.push(...items); }
  replaceChildren(...items: Element[]) { this.text = ""; this.children = items; }
  setAttribute(name: string, value: string) { this.attributes[name] = value; }
  querySelectorAll(tagName: string): Element[] {
    return this.children.flatMap(child => [...(child.tagName === tagName ? [child] : []), ...child.querySelectorAll(tagName)]);
  }
}

const providerAid = "provider.agentid.cn";
const unboundAid = "unbound.agentid.cn";
const ownerAid = "owner.agentid.cn";
const tick = () => new Promise(resolve => setImmediate(resolve));

async function ui(created = { status: "已创建", connection: "ready", directorySync: { status: "synced" } }, externalAids: string[] = [], bridgeRows = false, busyUnbind?: { confirm: boolean }) {
  const html = await readFile("src-ts/plugins/aun/public/index.html", "utf8");
  const elements = new Map([...html.matchAll(/\bid="([^"]+)"/g)].map(match => [`#${match[1]}`, new Element()]));
  for (const name of ["aid", "ownerAid"]) elements.get("#create-form")!.elements[name] = new Element("input");
  elements.get("#create-form")!.elements.agentId = elements.get("#create-agent")!;
  const requests: { path: string; method: string; body: any; headers: Record<string, string> }[] = [];
  const bindings: Record<string, string> = { [providerAid]: "dsh", ...(bridgeRows ? { "bridge.agentid.cn": "manager", "offline.agentid.cn": "manager", "external.agentid.cn": "manager" } : {}) };
  const notices: any[] = [];
  const timers: (() => unknown)[] = [];
  const storage = new Map([["mab-login-token", "paired-token"]]);
  const document = { hidden: false, querySelector: (selector: string) => elements.get(selector), createElement: (tag: string) => new Element(tag) };
  const confirmations: string[] = [];
  const window = { parent: { postMessage: (message: unknown) => notices.push(message) }, location: { origin: "http://localhost" }, confirm: (text: string) => { confirmations.push(text); return busyUnbind?.confirm; } };
  runInNewContext(await readFile("src-ts/plugins/aun/public/app.js", "utf8"), {
    document, window, Date, Error,
    Option: function (text: string, value: string) { const option = new Element("option"); option.textContent = text; option.value = value; return option; },
    localStorage: { getItem: (key: string) => storage.get(key), setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) },
    setInterval(callback: () => unknown, delay: number) { assert.equal(delay, 10_000); timers.push(callback); },
    fetch: async (path: string, init: any) => {
      requests.push({ path, method: init.method, body: init.body && JSON.parse(init.body), headers: init.headers });
      const requestBody = init.body && JSON.parse(init.body);
      if (init.method === "PATCH" && path.startsWith("/api/plugins/") && path.endsWith("/aid")) {
        const agent = path.split("/")[3];
        if (requestBody?.aid) bindings[requestBody.aid] = agent;
      }
      if (path.endsWith("/unbind")) {
        if (busyUnbind && requestBody.force !== true) return { ok: false, status: 409, json: async () => ({ code: "AUN_AID_BUSY", error: "该 AID 正在处理消息，是否仍要解除关联？" }) };
        delete bindings[requestBody.aid];
      }
      const data = path.endsWith("/identities") ? { groups: { muAgentBridge: [providerAid, unboundAid, ...(bridgeRows ? ["bridge.agentid.cn", "offline.agentid.cn"] : []), ...Object.keys(bindings).filter(aid => aid !== providerAid && aid !== unboundAid)], evolcore: externalAids }, bindings }
        : path.endsWith("/commands") ? { ok: true, data: { details: { aids: [providerAid, "bridge.agentid.cn", "external.agentid.cn"] } } }
        : path === "/api/plugins" ? { plugins: [{ id: "cc-tunnel", displayName: "Claude Code 通道", type: "agent", status: "ready" }, { id: "dsh", displayName: "桌面助手", type: "agent", status: "ready" }, { id: "aun", type: "channel", status: "ready" }, ...(bridgeRows ? [{ id: "manager", displayName: "桌面 Agent 管理员", type: "agent", status: "ready" }] : [])] }
        : path.endsWith("/config") ? { owner_aid: ownerAid, allow_from: "peer.agentid.cn", aun_path: "/data/aun" }
        : path.endsWith("/aid") ? created
        : {};
      return { ok: true, json: async () => data };
    },
  });
  await tick();
  return { html, elements, requests, notices, confirmations, storage, document, poll: async () => { timers[0](); await tick(); } };
}

for (const confirm of [true, false]) test(`AUN 忙碌解绑提示后${confirm ? "确认立即解绑" : "取消保留原关联"}`, async () => {
  const app = await ui(undefined, [], false, { confirm });
  const select = app.elements.get("#identities")!.querySelectorAll("select").find(node => node.attributes["aria-label"] === `${providerAid} 关联 Agent`)!;
  select.value = "";
  select.onchange?.();
  await tick();
  assert.equal(app.confirmations.length, 1);
  assert.match(app.confirmations[0], /桌面.*继续/);
  assert.deepEqual(app.requests.filter(item => item.path.endsWith("/unbind")).map(item => item.body), [{ aid: providerAid }, ...(confirm ? [{ aid: providerAid, force: true }] : [])]);
  const current = app.elements.get("#identities")!.querySelectorAll("select").find(node => node.attributes["aria-label"] === `${providerAid} 关联 Agent`)!;
  assert.equal(current.value, confirm ? "" : "dsh");
  if (confirm) assert.equal(app.notices.at(-1).title, "解除关联成功");
});

test("AUN 创建等待 Owner 确认时显示普通提醒", async () => {
  const app = await ui({ status: "等待 Owner 确认", connection: "ready", directorySync: { status: "not_synced" } });
  const create = app.elements.get("#create-form")!;
  create.elements.aid.value = "new.agentid.cn";
  create.onsubmit?.({ preventDefault() {} });
  await tick();
  const notice = app.notices.at(-1);
  assert.equal(notice.failed, false);
  assert.equal(notice.title, "等待 Owner 确认");
  assert.match(notice.message, /已创建并连接/);
  assert.match(notice.message, /等待 Owner 确认/);
  assert.doesNotMatch(notice.message, /失败|未同步|未知/);
});

test("AUN 页面加载、刷新和轮询不再请求能力管理 API", async () => {
  const app = await ui();
  app.elements.get("#refresh")!.onclick?.();
  await tick();
  await app.poll();
  assert.deepEqual(app.requests.filter(item => item.path.includes("/abilities")), [], "不再加载能力发布或待审批列表");
  assert.doesNotMatch(app.html, /id="(?:abilities|ability-pending)"|Agent 能力发布|待确认能力调用/);
  for (const path of ["/api/plugins/aun/identities", "/api/plugins", "/api/plugins/aun/config"]) {
    assert.equal(app.requests.filter(item => item.path === path).length, 3, `${path} 保留首次加载、手动刷新和轮询`);
  }
  assert.equal(app.requests.some(item => item.path === "/api/plugins/aun/commands"), false, "移除绑定入口后不再查询绑定状态");
  assert.equal(app.elements.get("#status")!.textContent, "2 个已连接 AID");
  assert.equal(app.elements.get("#identities")!.children.length, 2);
});

test("AUN 页面保留身份创建、关联和解绑，并使用现有配对 token", async () => {
  const app = await ui();
  const create = app.elements.get("#create-form")!;
  assert.equal(create.elements.ownerAid.value, ownerAid);
  create.elements.aid.value = " new.agentid.cn ";
  create.elements.ownerAid.value = " chosen.agentid.cn ";
  create.onsubmit?.({ preventDefault() {} });
  await tick();
  assert.deepEqual(app.requests.find(item => item.path === "/api/plugins/aun/aid")?.body, { aid: "new.agentid.cn", ownerAid: "chosen.agentid.cn" });
  assert.equal(app.notices.at(-1).title, "AID 创建结果");
  const identities = app.elements.get("#identities")!;
  const unbound = identities.querySelectorAll("select").find(node => node.attributes["aria-label"] === `${unboundAid} 关联 Agent`)!;
  assert.deepEqual(unbound.children.map(node => node.value), ["", "cc-tunnel", "dsh"], "显示 Agent 插件");
  unbound.value = "dsh";
  unbound.onchange?.();
  await tick();
  assert.deepEqual(app.requests.find(item => item.path === "/api/plugins/dsh/aid")?.body, { aid: unboundAid });
  assert.equal(app.notices.at(-1).title, "关联成功");
  const bound = identities.querySelectorAll("select").find(node => node.attributes["aria-label"] === `${providerAid} 关联 Agent`)!;
  bound.value = "";
  bound.onchange?.();
  await tick();
  assert.deepEqual(app.requests.find(item => item.path === "/api/plugins/aun/unbind")?.body, { aid: providerAid });
  assert.equal(app.notices.at(-1).title, "解除关联成功");
  assert.equal(app.requests.every(item => item.headers.authorization === "Bearer paired-token"), true);
  assert.equal(app.storage.get("mab-login-token"), "paired-token");
  assert.deepEqual(app.requests.filter(item => item.path.includes("/abilities")), []);
});

test("创建 AID 后可立即关联所选 Agent 并回读确认", async () => {
  const app = await ui();
  const create = app.elements.get("#create-form")!;
  create.elements.aid.value = "new-agent.agentid.cn";
  create.elements.agentId.value = "cc-tunnel";
  create.onsubmit?.({ preventDefault() {} });
  await tick();
  await tick();
  assert.deepEqual(app.requests.find(item => item.path === "/api/plugins/aun/aid")?.body, { aid: "new-agent.agentid.cn", ownerAid });
  assert.deepEqual(app.requests.find(item => item.path === "/api/plugins/cc-tunnel/aid")?.body, { aid: "new-agent.agentid.cn" });
  assert.equal(app.requests.some(item => item.path === "/api/plugins/aun/identities" && item.method === "GET"), true);
  assert.match(app.notices.at(-1).message, /已关联 cc-tunnel/);
});

test("AUN 页面移除整个通道配置表单，创建草稿在轮询后保留且手动刷新读取默认 Owner", async () => {
  const app = await ui();
  const create = app.elements.get("#create-form")!;
  assert.equal(app.elements.has("#config-form"), false);
  assert.doesNotMatch(app.html, /通道配置|允许的来源|AUN 存储路径|加密种子|保存配置/);
  create.elements.ownerAid.value = "draft.agentid.cn";
  await app.poll();
  assert.equal(create.elements.ownerAid.value, "draft.agentid.cn");
  app.elements.get("#refresh")!.onclick?.();
  await tick();
  assert.equal(create.elements.ownerAid.value, ownerAid);
  assert.equal(app.requests.some(item => item.path.endsWith("/settings") || item.path.endsWith("/reload")), false);
  assert.equal(app.requests.every(item => item.headers.authorization === "Bearer paired-token"), true);
  assert.equal(app.storage.get("mab-login-token"), "paired-token");
  assert.deepEqual(app.requests.filter(item => item.path.includes("/abilities")), []);
});


test("AUN 页面首次加载和刷新仅显示本工程身份，隐藏 EvolCore 身份", async () => {
  const aid = "external.agentid.cn";
  const app = await ui(undefined, [aid, providerAid]);
  for (const refresh of [undefined, app.elements.get("#refresh")!.onclick, app.poll]) {
    await refresh?.();
    await tick();
    const list = app.elements.get("#identities")!;
    assert.doesNotMatch(list.textContent, /external\.agentid\.cn|EvolCore/);
    assert.deepEqual(list.children.map(row => row.children[0].textContent), [providerAid, unboundAid]);
    assert.equal(list.querySelectorAll("select").length, 2);
    assert.equal(app.elements.get("#status")!.textContent, "2 个已连接 AID");
  }
});


test("主页通道设置保留原管理界面，不显示管家绑定面板", async () => {
  const app = await ui();
  assert.equal((app.elements.get("#settings-section") as any)?.hidden, false);
  assert.equal((app.elements.get("#bridge-section") as any)?.hidden, true);
  assert.ok(app.elements.get("#create-form")?.onsubmit);
  assert.equal(app.elements.has("#config-form"), false);
  assert.equal(app.requests.some(item => item.body?.argv?.[0] === "pair"), false);
});

test("AUN 身份列表不再提供绑定管家入口", async () => {
  const app = await ui(undefined, ["external.agentid.cn"], true);
  const rows = app.elements.get("#manager-identities")!.children;
  const bridge = rows.find(row => row.children[0]?.textContent === "bridge.agentid.cn")!;
  assert.equal(bridge.querySelectorAll("a").length, 0);
  for (const row of rows) assert.equal(row.querySelectorAll("a").length, 0);
});

test("AUN 身份下管理员置首，桌面共用一个次级标签；轮询与刷新保留所选标签", async () => {
  const app = await ui(undefined, [], true);
  const manager = app.elements.get("#manager-identities")!;
  const desktops = app.elements.get("#identities")!;
  assert.ok(app.html.indexOf('id="manager-tab"') < app.html.indexOf('id="desktop-tab"'));
  assert.match(app.html, /id="manager-tab"[^>]*aria-selected="true"[^>]*>Agent 管理员/);
  assert.match(app.html, /id="desktop-panel"[^>]*hidden/);
  assert.deepEqual(manager.children.map(row => row.children[0].textContent), ["bridge.agentid.cn", "external.agentid.cn", "offline.agentid.cn"]);
  assert.deepEqual(desktops.children.map(row => row.children[0].textContent), [providerAid, unboundAid]);
  assert.deepEqual(app.elements.get("#create-agent")!.children.map(option => option.value), ["", "manager", "cc-tunnel", "dsh"]);
  const create = app.elements.get("#create-form")!;
  create.elements.aid.value = "草稿";
  create.elements.ownerAid.value = "draft.agentid.cn";
  const count = app.requests.length;
  app.elements.get("#desktop-tab")!.onclick!();
  assert.equal(app.requests.length, count, "切换分类不重复请求身份列表");
  for (const refresh of [app.poll, app.elements.get("#refresh")!.onclick]) {
    await refresh?.(); await tick();
    assert.equal(app.elements.get("#desktop-tab")!.attributes["aria-selected"], "true");
    assert.equal(app.elements.get("#manager-panel")!.hidden, true);
    assert.equal(app.elements.get("#desktop-panel")!.hidden, false);
    assert.equal(create.elements.aid.value, "草稿");
  }
  app.elements.get("#manager-tab")!.onclick!();
  assert.equal(app.elements.get("#desktop-panel")!.hidden, true);
  assert.equal(app.elements.get("#manager-panel")!.hidden, false);
});

test("身份改绑后移入对应标签，解绑后仍可在桌面标签中重新关联", async () => {
  const app = await ui(undefined, [], true);
  const select = app.elements.get("#identities")!.querySelectorAll("select").find(node => node.attributes["aria-label"] === `${providerAid} 关联 Agent`)!;
  select.value = "manager"; select.onchange!(); await tick();
  const managers = app.elements.get("#manager-identities")!;
  assert.equal(app.elements.get("#identities")!.textContent.includes(providerAid), false);
  const bound = managers.querySelectorAll("select").find(node => node.attributes["aria-label"] === `${providerAid} 关联 Agent`)!;
  assert.ok(bound);
  bound.value = ""; bound.onchange!(); await tick();
  assert.equal(managers.textContent.includes(providerAid), false);
  assert.ok(app.elements.get("#identities")!.textContent.includes(providerAid));
  assert.match(app.elements.get("#status")!.textContent, /已解除关联/);
});

test("创建新 AID 只填名称并选择三个预置域名，默认 agentid.cn", async () => {
  const app = await ui();
  const domain = app.elements.get("#create-domain");
  assert.ok(domain);
  assert.deepEqual(domain.children.map(item => item.value), ["agentid.cn", "evolagent.cn", "agentid.pub"]);
  assert.equal(domain.value, "agentid.cn");
  const create = app.elements.get("#create-form")!;
  for (const suffix of ["agentid.cn", "evolagent.cn", "agentid.pub"]) {
    create.elements.aid.value = "new-user";
    domain.value = suffix;
    create.onsubmit?.({ preventDefault() {} });
    await tick();
    assert.deepEqual(app.requests.filter(item => item.path === "/api/plugins/aun/aid").at(-1)?.body, { aid: `new-user.${suffix}`, ownerAid });
  }
});

test("创建表单粘贴完整 AID 自动拆分，轮询保留所选域名与名称", async () => {
  const app = await ui();
  const input = app.elements.get("#create-form")!.elements.aid;
  input.value = "pasted.evolagent.cn";
  input.oninput?.();
  assert.equal(input.value, "pasted");
  assert.equal(app.elements.get("#create-domain")?.value, "evolagent.cn");
  await app.poll();
  assert.equal(input.value, "pasted");
  assert.equal(app.elements.get("#create-domain")?.value, "evolagent.cn");
});

test("创建表单拒绝拼错的完整域名，不发出注册请求", async () => {
  const app = await ui();
  app.elements.get("#create-form")!.elements.aid.value = "new.agentcn.cn";
  app.elements.get("#create-form")!.onsubmit?.({ preventDefault() {} });
  await tick();
  assert.equal(app.requests.some(item => item.path === "/api/plugins/aun/aid"), false);
  assert.match(app.elements.get("#status")!.textContent, /AID 格式无效/);
});
