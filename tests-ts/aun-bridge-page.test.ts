import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

class Element {
  children: Element[] = [];
  elements: Record<string, Element> = {};
  value = "";
  text = "";
  className = "";
  hidden = false;
  disabled = false;
  href = "";
  type = "";
  onchange?: () => unknown;
  oninput?: () => unknown;
  onclick?: () => unknown;
  onsubmit?: (event: { preventDefault(): void }) => unknown;
  constructor(readonly tagName = "div") {}
  set textContent(value: string) { this.text = value; this.children = []; }
  get textContent(): string { return this.text + this.children.map(child => child.textContent).join(""); }
  append(...items: Element[]) { this.children.push(...items); }
  replaceChildren(...items: Element[]) { this.text = ""; this.children = items; }
  querySelectorAll(tagName: string): Element[] {
    return this.children.flatMap(child => [...(child.tagName === tagName ? [child] : []), ...child.querySelectorAll(tagName)]);
  }
}

const bridge = "bridge.agentid.cn";
const caller = "caller.agentid.cn";
const tick = () => new Promise(resolve => setImmediate(resolve));
const record = (bindingState: string, extra = {}) => ({ id: "invite-1", invitationId: "invite-1", bindingId: "binding-1", bridgeAid: bridge, callerAid: caller, createdAt: "2026-11-17T00:00:00.000Z", bindingState, ...extra });

async function ui(options: { records?: any[]; connected?: string[]; managerStatus?: string; failure?: string; httpFailure?: number; token?: string | null; tokenExpiry?: number; refreshFailureAfterUnbind?: boolean; confirmed?: boolean; clipboard?: boolean } = {}) {
  const html = await readFile("src-ts/plugins/aun/public/index.html", "utf8");
  const nodes = new Map([...html.matchAll(/\bid="([^"]+)"/g)].map(match => [`#${match[1]}`, new Element()]));
  for (const id of ["#bound-actions", "#bridge-invitation", "#bridge-unbind-instructions", "#bridge-login"]) nodes.get(id)!.hidden = true;
  const bridgeForm = nodes.get("#bridge-form")!;
  bridgeForm.elements.self = nodes.get("#bridge-aid")!;
  bridgeForm.elements.caller = nodes.get("#caller-aid")!;
  const requests: { path: string; body: any; headers: any }[] = [];
  const copies: string[] = [];
  const confirmations: string[] = [];
  const timers: (() => unknown)[] = [];
  const records = (options.records || []).map(item => ({ ...item }));
  let inviteSequence = 0;
  const storage = new Map<string, string>(options.token === null ? [] : [["mab-login-token", options.token || "paired-token"]]);
  if (options.tokenExpiry !== undefined) storage.set("mab-login-expires-at", String(options.tokenExpiry));
  let heldList: { started: Promise<void>; start(): void; released: Promise<void>; release(): void } | undefined;
  const window: any = { parent: { postMessage() {} }, location: { origin: "http://localhost:26107", hash: "#bridge-section" }, confirm(message: string) { confirmations.push(message); return options.confirmed !== false; } };
  runInNewContext(await readFile("src-ts/plugins/aun/public/app.js", "utf8"), {
    document: { hidden: false, querySelector: (selector: string) => nodes.get(selector), createElement: (tag: string) => new Element(tag) },
    window, Date, Error,
    Option: function (text: string, value: string) { const element = new Element("option"); element.textContent = text; element.value = value; return element; },
    localStorage: { getItem: (key: string) => storage.get(key), setItem: (key: string, value: string) => storage.set(key, value) },
    setInterval(callback: () => unknown) { timers.push(callback); },
    navigator: options.clipboard === false ? {} : { clipboard: { async writeText(value: string) { copies.push(value); } } },
    fetch: async (path: string, init: any) => {
      const body = init.body && JSON.parse(init.body);
      requests.push({ path, body, headers: init.headers });
      const identityData = { groups: { muAgentBridge: [bridge, "offline.agentid.cn", "workbuddy.agentid.cn", "second-bridge.agentid.cn"], evolcore: ["external.agentid.cn"] }, bindings: { [bridge]: "manager", "offline.agentid.cn": "manager", "workbuddy.agentid.cn": "workbuddy", "second-bridge.agentid.cn": "manager", "external.agentid.cn": "manager" } };
      let data: any = path.endsWith("/identities") ? identityData
        : path === "/api/pair-code" ? { code: "123456" }
        : path === "/api/pair" ? { token: "new-token", expiresAt: Date.now() + 86_400_000 }
        : path === "/api/plugins" ? { plugins: [{ id: "manager", type: "agent", status: options.managerStatus ?? "ready" }] }
        : path === "/api/plugins/manager/config" ? { allowedAgents: [], allowedPeers: [] }
        : {};
      if (path.endsWith("/commands")) {
        const argv = body.argv;
        if (argv[1] === "list" && options.refreshFailureAfterUnbind && records.some(item => item.bindingState === "revoked")) return { ok: false, status: 503, json: async () => ({ message: "绑定账本暂不可读" }) };
        if (argv[1] === "list" && heldList) {
          const pending = heldList;
          heldList = undefined;
          const snapshot = records.map(item => ({ ...item }));
          pending.start();
          await pending.released;
          return { ok: true, json: async () => ({ ok: true, data: { records: snapshot } }) };
        }
        if (options.httpFailure && argv[1] === "unbind") return { ok: false, status: options.httpFailure, json: async () => ({ message: "管理会话已失效" }) };
        if (options.failure && argv[0] === "pair" && argv[1] !== "list") return { ok: true, json: async () => ({ ok: false, message: options.failure }) };
        if (argv[1] === "create") {
          const self = argv[argv.indexOf("--self") + 1];
          if (records.some(item => item.bridgeAid === self && ["created", "pending", "applying", "failed"].includes(item.bindingState))) return { ok: true, json: async () => ({ ok: false, message: "此 Bridge 已有未完成邀请，请先拒绝或撤销" }) };
          const invitation = { invitationId: `new-invite-${++inviteSequence}`, bridgeAid: self, expectedCallerAid: argv.at(-1), expiresAt: Date.now() + 86_400_000 };
          records.push({ ...invitation, bindingState: "created" });
          return { ok: true, json: async () => ({ ok: true, data: { invitation, temporarySkill: `绑定 ${invitation.expectedCallerAid}，完成后保存长期技能` } }) };
        }
        if (argv[1] === "reject") {
          const active = records.find(item => item.invitationId === argv[2]);
          if (active) active.bindingState = "rejected";
        }
        const value = argv[0] === "status" ? { details: { aids: options.connected || [bridge, "workbuddy.agentid.cn", "second-bridge.agentid.cn"] } }
          : argv[1] === "list" ? { records }
          : argv[1] === "unbind" ? { managerStopped: false, cleanupInstruction: `清理 ${bridge} / ${caller} / ${records.find(item => item.bindingId === argv[2])?.bindingId} 的技能 bridge-desktop-test，使用免绑定的新发现流程。` } : {};
        if (argv[1] === "unbind") {
          const active = records.find(item => item.bindingId === argv[2]);
          if (active) active.bindingState = "revoked";
        }
        data = { ok: true, message: "操作完成", data: value };
      }
      return { ok: true, json: async () => data };
    },
  });
  await tick();
  await tick();
  return { html, nodes, requests, copies, confirmations, storage, records,
    holdNextList() {
      let start!: () => void, release!: () => void;
      const started = new Promise<void>(resolve => { start = resolve; });
      const released = new Promise<void>(resolve => { release = resolve; });
      heldList = { started, start, released, release };
      return { started, release };
    },
    poll: async () => { timers[0]?.(); await tick(); await tick(); } };
}

const pairRequests = (app: Awaited<ReturnType<typeof ui>>, verb: string) => app.requests.filter(item => item.body?.argv?.[0] === "pair" && item.body.argv[1] === verb);

function unbindButton(app: Awaited<ReturnType<typeof ui>>, aid = caller): Element {
  const row = app.nodes.get("#bound-actions")!.children.find(item => item.textContent.includes(aid));
  assert.ok(row, `缺少管家绑定：${aid}`);
  const button = row.querySelectorAll("button")[0];
  assert.ok(button, `缺少解绑操作：${aid}`);
  return button;
}

test("绑定页仅呈现 Bridge 绑定控件，不显示身份目录、EvolCore 账户、配置表单或绑定历史", async () => {
  const app = await ui();
  assert.equal(app.nodes.get("#settings-section")!.hidden, true);
  assert.equal(app.nodes.get("#bridge-section")!.hidden, false);
  assert.equal(app.nodes.get("#create-form")!.onsubmit, undefined);
  assert.doesNotMatch(app.html, /bridge-records|绑定记录/);
  assert.equal([...app.html.matchAll(/id="binding-state"/g)].length, 1);
  assert.ok(app.nodes.has("#bridge-aid"));
  assert.ok(app.nodes.has("#binding-state"));
  assert.equal(app.requests.some(request => /\/api\/plugins\/aun\/(?:aid|settings|config)(?:$|\/)/.test(request.path) || request.path.includes("/abilities")), false);
  assert.equal(app.nodes.get("#bridge-aid")!.children.length, 2);
  assert.deepEqual(app.nodes.get("#bridge-aid")!.children.map(option => option.value), [bridge, "second-bridge.agentid.cn"]);
  assert.equal(app.nodes.get("#binding-state")!.textContent, "未绑定");
});

test("已绑定的 Bridge 保留新增入口和单个状态汇总，旧记录不进入页面", async () => {
  const app = await ui({ records: [record("revoked", { callerAid: "old.agentid.cn", invitationId: "old-invite" }), record("bound"), record("expired", { invitationId: "expired-invite" })] });
  assert.equal(app.nodes.get("#binding-state")!.textContent, "已绑定（1 位管家）");
  assert.match(app.nodes.get("#bound-actions")!.textContent, /caller.agentid.cn/);
  assert.equal(app.nodes.get("#bind-fields")!.hidden, false);
  assert.equal(app.nodes.get("#bound-actions")!.hidden, false);
  const rendered = [...app.nodes.values()].map(node => node.textContent).join("\n");
  assert.doesNotMatch(rendered, /old.agentid.cn|old-invite|expired-invite|邀请 ID|Owner：/);
});

test("管家绑定表格逐行显示 AID、已绑定和解绑，新绑定表单位于表格下方", async () => {
  const app = await ui({ records: [record("bound")] });
  assert.match(app.html, /<table[^>]*>[\s\S]*?<th[^>]*>上级管家 AID<\/th>[\s\S]*?<th[^>]*>绑定状态<\/th>[\s\S]*?<th[^>]*>操作<\/th>[\s\S]*?<tbody id="bound-actions"/);
  assert.ok(app.html.indexOf('id="bound-actions"') < app.html.indexOf('id="bind-fields"'));
  const row = app.nodes.get("#bound-actions")!.children[0];
  assert.equal(row.tagName, "tr");
  assert.deepEqual(row.children.map(cell => cell.tagName), ["td", "td", "td"]);
  assert.equal(row.children[0].textContent, caller);
  assert.equal(row.children[1].textContent, "已绑定");
  assert.equal(row.children[2].querySelectorAll("button")[0].textContent, "解绑");
});

test("切换 Bridge AID 后状态只对应当前选择", async () => {
  const app = await ui({ records: [record("bound", { bridgeAid: "second-bridge.agentid.cn", callerAid: "second-caller.agentid.cn" })] });
  const select = app.nodes.get("#bridge-aid")!;
  select.value = "second-bridge.agentid.cn";
  select.onchange?.();
  assert.equal(app.nodes.get("#binding-state")!.textContent, "已绑定（1 位管家）");
  assert.match(app.nodes.get("#bound-actions")!.textContent, /second-caller.agentid.cn/);
  assert.equal(app.nodes.get("#bind-fields")!.hidden, false);
  assert.equal(app.nodes.get("#bound-actions")!.hidden, false);
});

test("未绑定时可创建一份绑定说明并复制给上级管家执行", async () => {
  const app = await ui({ records: [record("revoked"), record("expired", { invitationId: "expired-invite" })] });
  assert.equal(app.nodes.get("#binding-state")!.textContent, "未绑定");
  assert.equal(app.nodes.get("#bind-fields")!.hidden, false);
  assert.equal(app.nodes.get("#bound-actions")!.hidden, true);
  app.nodes.get("#bridge-form")!.elements.caller.value = caller;
  await app.nodes.get("#bridge-form")!.onsubmit?.({ preventDefault() {} });
  await tick();
  assert.deepEqual(pairRequests(app, "create")[0]?.body.argv, ["pair", "create", "--self", bridge, "--caller", caller]);
  assert.equal(app.nodes.get("#bridge-instructions")!.value, `绑定 ${caller}，完成后保存长期技能`);
  await app.nodes.get("#copy-instructions")!.onclick?.();
  assert.deepEqual(app.copies, [`绑定 ${caller}，完成后保存长期技能`]);
  assert.equal(app.requests.every(request => request.headers.authorization === "Bearer paired-token"), true);
  assert.equal(app.nodes.get("#bind")!.disabled, true);
  assert.doesNotMatch([...app.nodes.values()].map(node => node.textContent).join("\n"), /expired-invite|邀请 ID|绑定 ID/);
});

test("解绑只撤销当前 Bridge 的绑定，随后显示未绑定及绑定操作", async () => {
  const app = await ui({ records: [record("bound")] });
  await unbindButton(app).onclick?.();
  await tick();
  assert.deepEqual(pairRequests(app, "unbind")[0]?.body.argv, ["pair", "unbind", "binding-1"]);
  assert.equal(app.nodes.get("#bridge-unbind-instructions")!.hidden, false);
  assert.match(app.nodes.get("#bridge-unbind-text")!.value, /bridge\.agentid\.cn.*caller\.agentid\.cn.*binding-1.*bridge-desktop-test.*免绑定/);
  await app.nodes.get("#copy-unbind-instructions")!.onclick?.();
  assert.equal(app.copies.at(-1), app.nodes.get("#bridge-unbind-text")!.value);
  assert.equal(app.nodes.get("#binding-state")!.textContent, "未绑定");
  assert.equal(app.nodes.get("#bind-fields")!.hidden, false);
  assert.equal(app.nodes.get("#bound-actions")!.hidden, true);
  await app.poll();
  assert.equal(app.nodes.get("#bridge-unbind-instructions")!.hidden, false);
  app.nodes.get("#bridge-aid")!.value = "second-bridge.agentid.cn";
  app.nodes.get("#bridge-aid")!.onchange?.();
  assert.equal(app.nodes.get("#bridge-unbind-instructions")!.hidden, true);
  assert.equal(app.nodes.get("#bridge-unbind-text")!.value, "");
  app.nodes.get("#bridge-aid")!.value = bridge;
  app.nodes.get("#bridge-aid")!.onchange?.();
  app.nodes.get("#caller-aid")!.value = "another.agentid.cn";
  await app.nodes.get("#bridge-form")!.onsubmit?.({ preventDefault() {} });
  assert.equal(pairRequests(app, "create")[0]?.body.argv.at(-1), "another.agentid.cn");
});

test("未登录时不在加载中配对，确认解绑后使用原生本机登录并继续", async () => {
  const app = await ui({ records: [record("bound")], token: null });
  assert.equal(app.requests.some(item => item.path === "/api/pair-code" || item.path === "/api/pair"), false);
  await unbindButton(app).onclick?.();
  assert.match(app.confirmations[0], /本机配置码.*登录/);
  assert.deepEqual(app.requests.find(item => item.path === "/api/pair")?.body, { code: "123456" });
  assert.equal(pairRequests(app, "unbind")[0]?.headers.authorization, "Bearer new-token");
  assert.equal(app.storage.get("mab-login-token"), "new-token");
  assert.equal(app.nodes.get("#binding-state")!.textContent, "未绑定");
  assert.equal(app.nodes.get("#bridge-login")!.hidden, true);
});

test("拒绝本机登录确认时不提交配对或绑定请求", async () => {
  const app = await ui({ token: null, confirmed: false });
  app.nodes.get("#caller-aid")!.value = caller;
  await app.nodes.get("#bridge-form")!.onsubmit?.({ preventDefault() {} });
  assert.equal(app.requests.some(item => item.path === "/api/pair-code" || item.path === "/api/pair"), false);
  assert.equal(pairRequests(app, "create").length, 0);
});

test("已过期的管理会话在确认绑定后重新登录，一次提交完成", async () => {
  const app = await ui({ tokenExpiry: Date.now() - 1000 });
  app.nodes.get("#caller-aid")!.value = caller;
  await app.nodes.get("#bridge-form")!.onsubmit?.({ preventDefault() {} });
  assert.equal(pairRequests(app, "create").length, 1);
  assert.equal(pairRequests(app, "create")[0]?.headers.authorization, "Bearer new-token");
});

test("解绑被管理鉴权拒绝后，轮询不会清除失败原因或伪装成已解绑", async () => {
  const app = await ui({ records: [record("bound")], httpFailure: 403 });
  await unbindButton(app).onclick?.();
  await app.poll();
  assert.match(app.nodes.get("#bridge-feedback")!.textContent, /管理会话已失效/);
  assert.equal(app.nodes.get("#bridge-login")!.hidden, false);
  assert.equal(app.nodes.get("#binding-state")!.textContent, "已绑定（1 位管家）");
});

test("解绑遇到尚未完成的轮询时等待旧快照，执行后读取最新绑定状态", async () => {
  const app = await ui({ records: [record("bound")] });
  const pending = app.holdNextList();
  await app.poll();
  await pending.started;
  const unbinding = unbindButton(app).onclick?.();
  await tick();
  pending.release();
  await unbinding;
  await tick();
  assert.equal(app.nodes.get("#binding-state")!.textContent, "未绑定");
  assert.equal(app.nodes.get("#bind-fields")!.hidden, false);
});

test("解绑后的状态回读失败时不报告解绑完成", async () => {
  const app = await ui({ records: [record("bound")], refreshFailureAfterUnbind: true });
  await unbindButton(app).onclick?.();
  assert.equal(pairRequests(app, "unbind").length, 1);
  assert.match(app.nodes.get("#bridge-feedback")!.textContent, /最新状态读取失败/);
  assert.doesNotMatch(app.nodes.get("#bridge-feedback")!.textContent, /^已解绑/);
  assert.equal(app.nodes.get("#binding-state")!.textContent, "无可用 Bridge AID");
});

test("管家 AID 格式错误或 manager 未就绪时不会创建绑定邀请", async () => {
  const invalid = await ui();
  invalid.nodes.get("#bridge-form")!.elements.caller.value = "not an aid";
  await invalid.nodes.get("#bridge-form")!.onsubmit?.({ preventDefault() {} });
  assert.equal(pairRequests(invalid, "create").length, 0);
  assert.match(invalid.nodes.get("#bridge-feedback")!.textContent, /AID 格式无效/);

  const unavailable = await ui({ managerStatus: "failed" });
  assert.equal(unavailable.nodes.get("#binding-state")!.textContent, "未绑定");
  assert.equal(unavailable.nodes.get("#bind")!.disabled, true);
});

test("管家名称与 ACP-APP 的三个预置域名组合提交，完整 AID 粘贴可自动拆分", async () => {
  const app = await ui();
  const domain = app.nodes.get("#caller-domain");
  assert.ok(domain);
  assert.deepEqual(domain.children.map(item => item.value), ["agentid.cn", "evolagent.cn", "agentid.pub"]);
  const input = app.nodes.get("#caller-aid")!;
  input.value = "devproj";
  await app.nodes.get("#bridge-form")!.onsubmit?.({ preventDefault() {} });
  assert.equal(pairRequests(app, "create")[0]?.body.argv.at(-1), "devproj.agentid.cn");
  input.value = "another.evolagent.cn";
  input.oninput?.();
  assert.equal(input.value, "another");
  assert.equal(domain.value, "evolagent.cn");
  assert.equal(app.nodes.get("#bridge-invitation")!.hidden, true);
  assert.equal(app.nodes.get("#bridge-instructions")!.value, "");
  assert.equal(app.nodes.get("#bind")!.disabled, false);
  await app.nodes.get("#bridge-form")!.onsubmit?.({ preventDefault() {} });
  assert.equal(pairRequests(app, "create")[1]?.body.argv.at(-1), "another.evolagent.cn");
});

test("修改 AID 后作废旧邀请并生成新说明，复制内容不再包含旧 AID", async () => {
  const app = await ui();
  const input = app.nodes.get("#caller-aid")!;
  input.value = "old.agentid.pub";
  await app.nodes.get("#bridge-form")!.onsubmit?.({ preventDefault() {} });
  const oldId = app.records.at(-1)!.invitationId;
  input.value = "devproj.agentid.cn";
  input.oninput?.();
  assert.equal(app.nodes.get("#bridge-invitation")!.hidden, true);
  assert.equal(app.nodes.get("#bridge-instructions")!.value, "");
  assert.equal(app.nodes.get("#bind")!.disabled, false);
  await app.nodes.get("#bridge-form")!.onsubmit?.({ preventDefault() {} });
  assert.deepEqual(pairRequests(app, "reject")[0]?.body.argv, ["pair", "reject", oldId]);
  assert.equal(app.records.find(item => item.invitationId === oldId)!.bindingState, "rejected");
  assert.equal(app.records.at(-1)!.expectedCallerAid, "devproj.agentid.cn");
  assert.notEqual(app.records.at(-1)!.invitationId, oldId);
  await app.nodes.get("#copy-instructions")!.onclick?.();
  assert.match(app.copies.at(-1)!, /devproj.agentid.cn/);
  assert.doesNotMatch(app.copies.at(-1)!, /old.agentid.pub/);
});

test("刷新页面后仍可更正后台尚未提交的错误邀请，保留其它 Bridge 邀请", async () => {
  const app = await ui({ records: [record("created", { expectedCallerAid: "devproj.agentcn.cn", callerAid: undefined }), record("created", { bridgeAid: "second-bridge.agentid.cn", invitationId: "other-invite" })] });
  app.nodes.get("#caller-aid")!.value = "devproj.agentid.cn";
  await app.nodes.get("#bridge-form")!.onsubmit?.({ preventDefault() {} });
  assert.equal(pairRequests(app, "create").length, 1);
  assert.equal(app.records.find(item => item.invitationId === "invite-1")!.bindingState, "rejected");
  assert.equal(app.records.find(item => item.invitationId === "other-invite")!.bindingState, "created");
  assert.match(app.nodes.get("#bridge-instructions")!.value, /devproj.agentid.cn/);
});

test("更正输入不会自动撤销已经进入授权处理的申请", async () => {
  const app = await ui({ records: [record("pending")] });
  app.nodes.get("#caller-aid")!.value = "another.agentid.cn";
  await app.nodes.get("#bridge-form")!.onsubmit?.({ preventDefault() {} });
  assert.equal(pairRequests(app, "reject").length, 0);
  assert.equal(app.records[0].bindingState, "pending");
  assert.equal(app.nodes.get("#bridge-invitation")!.hidden, true);
  assert.match(app.nodes.get("#bridge-feedback")!.textContent, /未完成邀请/);
});

test("只更换域名也会隐藏旧说明，拼错的完整域名不能生成新邀请", async () => {
  const app = await ui();
  app.nodes.get("#caller-aid")!.value = "devproj";
  await app.nodes.get("#bridge-form")!.onsubmit?.({ preventDefault() {} });
  const domain = app.nodes.get("#caller-domain");
  assert.ok(domain);
  domain.value = "agentid.pub";
  domain.onchange?.();
  assert.equal(app.nodes.get("#bridge-invitation")!.hidden, true);
  app.nodes.get("#caller-aid")!.value = "devproj.agentcn.cn";
  await app.nodes.get("#bridge-form")!.onsubmit?.({ preventDefault() {} });
  assert.equal(pairRequests(app, "create").length, 1);
  assert.equal(pairRequests(app, "reject").length, 0);
  assert.match(app.nodes.get("#bridge-feedback")!.textContent, /AID 格式无效/);
});


test("多个有效管家全部显示，解绑一个后另一个和新增入口仍保留", async () => {
  const secondCaller = "second.agentid.pub";
  const app = await ui({ records: [record("bound"), record("bound", { invitationId: "invite-2", bindingId: "binding-2", callerAid: secondCaller }), record("revoked", { invitationId: "old", callerAid: "old.agentid.cn" }), record("bound", { invitationId: "other", bridgeAid: "second-bridge.agentid.cn", callerAid: "other.agentid.cn" })] });
  assert.equal(app.nodes.get("#binding-state")!.textContent, "已绑定（2 位管家）");
  assert.equal(app.nodes.get("#bound-actions")!.querySelectorAll("button").length, 2);
  assert.doesNotMatch(app.nodes.get("#bound-actions")!.textContent, /old.agentid.cn|other.agentid.cn/);
  assert.equal(app.nodes.get("#bind-fields")!.hidden, false);
  assert.equal(app.nodes.get("#bind")!.textContent, "绑定新的管家");
  await unbindButton(app, secondCaller).onclick?.();
  assert.deepEqual(pairRequests(app, "unbind")[0]?.body.argv, ["pair", "unbind", "binding-2"]);
  assert.equal(app.nodes.get("#binding-state")!.textContent, "已绑定（1 位管家）");
  assert.equal(app.records.find(item => item.bindingId === "binding-1")!.bindingState, "bound");
  assert.equal(app.nodes.get("#bind-fields")!.hidden, false);
  assert.doesNotMatch(app.nodes.get("#bound-actions")!.textContent, /second.agentid.pub/);
});

test("已有绑定仍能为另一个管家生成说明，轮询不清除这份说明", async () => {
  const app = await ui({ records: [record("bound")] });
  app.nodes.get("#caller-aid")!.value = "second.agentid.pub";
  await app.nodes.get("#bridge-form")!.onsubmit?.({ preventDefault() {} });
  assert.equal(pairRequests(app, "create").length, 1);
  assert.equal(pairRequests(app, "unbind").length, 0);
  await app.poll();
  assert.equal(app.nodes.get("#bridge-invitation")!.hidden, false);
  await app.nodes.get("#copy-instructions")!.onclick?.();
  assert.match(app.copies.at(-1)!, /second.agentid.pub/);
  const invitation = app.records.at(-1)!;
  Object.assign(invitation, { callerAid: "second.agentid.pub", bindingState: "bound", bindingId: "binding-2" });
  await app.poll();
  assert.equal(app.nodes.get("#bridge-invitation")!.hidden, true);
  assert.equal(app.nodes.get("#binding-state")!.textContent, "已绑定（2 位管家）");
  assert.equal(app.nodes.get("#bind")!.disabled, false);
});

test("同一目标已绑定时不创建重复邀请，也不撤销其它未完成邀请", async () => {
  const app = await ui({ records: [record("bound"), record("created", { invitationId: "new", callerAid: undefined, expectedCallerAid: "second.agentid.pub" })] });
  app.nodes.get("#caller-aid")!.value = caller;
  await app.nodes.get("#bridge-form")!.onsubmit?.({ preventDefault() {} });
  assert.equal(pairRequests(app, "create").length, 0);
  assert.equal(pairRequests(app, "reject").length, 0);
  assert.match(app.nodes.get("#bridge-feedback")!.textContent, /此管家已绑定/);
});
