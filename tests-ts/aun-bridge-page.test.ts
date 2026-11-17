import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

class Element {
  children: Element[] = [];
  elements: Record<string, Element> = {};
  attributes: Record<string, string> = {};
  value = "";
  text = "";
  className = "";
  hidden = false;
  disabled = false;
  src = "";
  href = "";
  download = "";
  selected = false;
  onclick?: () => unknown;
  onsubmit?: (event: { preventDefault(): void }) => unknown;
  constructor(readonly tagName = "div") {}
  set textContent(value: string) { this.text = value; this.children = []; }
  get textContent(): string { return this.text + this.children.map(child => child.textContent).join(""); }
  append(...items: Element[]) { this.children.push(...items); }
  replaceChildren(...items: Element[]) { this.text = ""; this.children = items; }
  setAttribute(name: string, value: string) { this.attributes[name] = value; }
  removeAttribute(name: string) { delete this.attributes[name]; if (name === "src") this.src = ""; if (name === "href") this.href = ""; }
  focus() {}
  select() { this.selected = true; }
  querySelectorAll(tagName: string): Element[] {
    return this.children.flatMap(child => [...(child.tagName === tagName ? [child] : []), ...child.querySelectorAll(tagName)]);
  }
}

const bridge = "bridge.agentid.cn";
const caller = "caller.agentid.cn";
const owner = "owner.agentid.cn";
const tick = () => new Promise(resolve => setImmediate(resolve));
const invitation = () => ({ type: "agent-bridge.bind", schemaVersion: 1, invitationId: "invite-1", token: "a".repeat(43), bridgeAid: bridge, bridgeAlias: "工作桥", expectedCallerAid: caller, expiresAt: Date.now() + 86_400_000 });
const record = (bindingState: string, extra = {}) => ({ id: "invite-1", invitationId: "invite-1", bindingRequestId: "request-1", bindingId: "binding-1", bridgeAid: bridge, bridgeAlias: "工作桥", expectedCallerAid: caller, callerAid: caller, ownerAid: owner, allowedAgents: ["workbuddy"], expiresAt: Date.now() + 600_000, confirmationExpiresAt: Date.now() + 600_000, callerSetupStatus: "not_reported", bindingState, ...extra });

async function ui(options: { records?: any[]; hash?: string; connected?: string[]; allowedPeers?: string[]; allowedAgents?: string[]; managerStopped?: boolean; managerStatus?: string; failure?: string; listFailure?: string; confirmed?: boolean; clipboard?: boolean; token?: string | null; decisionStatus?: number } = {}) {
  const html = await readFile("src-ts/plugins/aun/public/index.html", "utf8");
  const nodes = new Map([...html.matchAll(/\bid="([^"]+)"/g)].map(match => [`#${match[1]}`, new Element()]));
  if (nodes.has("#bridge-login")) nodes.get("#bridge-login")!.hidden = true;
  for (const [id, names] of [["create-form", ["aid", "ownerAid"]], ["config-form", ["allow_from", "aun_path", "encryption_seed"]], ["bridge-form", ["self", "caller"]]] as const) {
    for (const name of names) if (nodes.has(`#${id}`)) nodes.get(`#${id}`)!.elements[name] = new Element(name === "self" ? "select" : "input");
  }
  const requests: { path: string; body: any; headers: any }[] = [];
  const copies: string[] = [];
  const blobs: Blob[] = [];
  const revoked: string[] = [];
  const confirmations: string[] = [];
  const timers: (() => unknown)[] = [];
  const window: any = { parent: { postMessage() {} }, location: { origin: "http://localhost:26107", hash: options.hash || "" }, confirm(message: string) { confirmations.push(message); return options.confirmed !== false; } };
  runInNewContext(await readFile("src-ts/plugins/aun/public/app.js", "utf8"), {
    document: { hidden: false, querySelector: (selector: string) => nodes.get(selector), createElement: (tag: string) => new Element(tag), execCommand(name: string) { assert.equal(name, "copy"); copies.push([...nodes.values()].find(node => node.selected)!.value); return true; } },
    window, Date, Error, Blob, URLSearchParams,
    URL: { createObjectURL(blob: Blob) { blobs.push(blob); return `blob:${blobs.length}`; }, revokeObjectURL(url: string) { revoked.push(url); } },
    navigator: options.clipboard === false ? {} : { clipboard: { async writeText(value: string) { copies.push(value); } } },
    Option: function (text: string, value: string) { const element = new Element("option"); element.textContent = text; element.value = value; return element; },
    localStorage: { getItem: () => options.token === undefined ? "paired-token" : options.token },
    setInterval(callback: () => unknown) { timers.push(callback); },
    fetch: async (path: string, init: any) => {
      const body = init.body && JSON.parse(init.body);
      requests.push({ path, body, headers: init.headers });
      let data: any = path.endsWith("/identities") ? { groups: { muAgentBridge: [bridge, "offline.agentid.cn", "desktop.agentid.cn"], evolcore: ["external.agentid.cn"] }, bindings: { [bridge]: "manager", "offline.agentid.cn": "manager", "desktop.agentid.cn": "workbuddy", "external.agentid.cn": "manager" } }
        : path === "/api/plugins" ? { plugins: [{ id: "manager", type: "agent", status: options.managerStatus ?? "ready" }] }
        : path === "/api/plugins/manager/config" ? { allowedAgents: options.allowedAgents || [], allowedPeers: options.allowedPeers || (options.records || []).filter(item => item.independentPeer).map(item => item.callerAid) }
        : path.endsWith("/config") ? { owner_aid: owner } : {};
      if (path.endsWith("/commands")) {
        const argv = body.argv;
        if (options.decisionStatus && ["create", "approve", "reject", "unbind"].includes(argv[1])) return { ok: false, status: options.decisionStatus, json: async () => ({ ok: false, message: "授权生成、取消邀请、解绑和旧邀请批准需要有效管理会话" }) };
        const value = argv[0] === "status" ? { details: { aids: options.connected || [bridge, "desktop.agentid.cn", "external.agentid.cn"] } }
          : argv[1] === "list" ? { records: options.records || [] }
          : argv[1] === "create" ? { invitation: invitation(), command: "/bridge bind invite-1 临时凭据 caller.agentid.cn", temporarySkill: "临时引导技能正文", qrSvg: "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>" }
          : argv[1] === "unbind" ? { managerStopped: options.managerStopped === true }
          : argv[1] === "skill" ? { name: "工作桥技能", templateVersion: 1, files: { "SKILL.md": "持久技能正文", "references/connection.json": "{}", "references/catalog.json": "{\"observedAt\":null,\"agents\":[]}" } } : {};
        data = options.listFailure && argv[1] === "list" ? { ok: false, message: options.listFailure }
          : options.failure && argv[0] === "pair" && argv[1] !== "list" ? { ok: false, message: options.failure } : { ok: true, message: "操作完成", data: value };
      }
      return { ok: true, json: async () => data };
    },
  });
  await tick();
  await tick();
  return { html, nodes, requests, copies, blobs, revoked, confirmations, window, poll: async () => { timers[0](); await tick(); await tick(); } };
}

const pairRequests = (app: Awaited<ReturnType<typeof ui>>, verb: string) => app.requests.filter(item => item.body?.argv?.[0] === "pair" && item.body.argv[1] === verb);
const submit = async (app: Awaited<ReturnType<typeof ui>>, callerValue: string) => { app.nodes.get("#bridge-form")!.elements.caller.value = callerValue; app.nodes.get("#bridge-form")?.onsubmit?.({ preventDefault() {} }); await tick(); await tick(); };

test("上级管家仅选择真实连接且属于本工程的 manager 身份，创建使用已有管理 token", async () => {
  const app = await ui();
  assert.ok(app.nodes.has("#bridge-form"), "页面提供上级管家入口");
  assert.match(app.html, /上级管家 AID<input name="caller"[^>]*required[^>]*placeholder="例如：steward\.agentid\.cn"/);
  assert.doesNotMatch(app.html, /name="alias"|桥别名/);
  const form = app.nodes.get("#bridge-form")!;
  assert.deepEqual(form.elements.self.children.map(option => option.value).filter(Boolean), [bridge]);
  form.elements.self.value = bridge;
  await submit(app, " caller.agentid.cn ");
  assert.deepEqual(pairRequests(app, "create")[0]?.body, { protocolVersion: 1, argv: ["pair", "create", "--self", bridge, "--caller", caller] });
  assert.equal(app.requests.every(item => item.headers.authorization === "Bearer paired-token"), true);
  const offline = await ui({ connected: [] });
  await submit(offline, caller);
  assert.equal(pairRequests(offline, "create").length, 0);
  assert.match(offline.nodes.get("#bridge-status")!.textContent, /已连接.*manager|manager.*已连接/);
});

test("创建邀请要求有效的上级管家 AID，校验失败时不发送请求", async () => {
  for (const value of ["", "   ", "不合法目标", "steward", "steward..agentid.cn"]) {
    const app = await ui();
    await submit(app, value);
    assert.equal(pairRequests(app, "create").length, 0);
    assert.match(app.nodes.get("#bridge-status")!.textContent, value.trim() ? /上级管家 AID.*格式无效/ : /上级管家 AID.*必填/);
    assert.equal(app.nodes.get("#bridge-status")!.className, "error");
  }
});

test("授权并生成邀请展示当前桌面范围和24小时有效期，管家执行后自动绑定且不新增确认", async () => {
  const app = await ui({ allowedAgents: ["workbuddy"] });
  assert.match(app.html, /id="bridge-create"[^>]*>授权并生成邀请<\/button>/);
  assert.match(app.html, /生成邀请即.*授权决定/);
  assert.match(app.html, /新邀请有效期为 24 小时.*旧邀请.*10 分钟.*不.*延期/);
  for (const phrase of ["workbuddy", "完整会话历史", "新建身份", "改绑"]) assert.ok(app.nodes.get("#bridge-scope")?.textContent.includes(phrase), phrase);
  await submit(app, caller);
  assert.equal(pairRequests(app, "create").length, 1);
  assert.equal(app.confirmations.length, 0);
  assert.match(app.nodes.get("#bridge-status")!.textContent, /已预授权.*认证.*自动.*绑定/);
  assert.match(app.nodes.get("#bridge-target")!.textContent, /无需.*本机.*确认/);
  assert.doesNotMatch(app.nodes.get("#bridge-status")!.textContent + app.nodes.get("#bridge-target")!.textContent, /尚未授予权限|仍需本机确认/);
  const all = await ui();
  assert.match(all.nodes.get("#bridge-scope")!.textContent, /所有受支持.*桌面.*后续新增/);
});

test("预授权申请不提供允许绑定，旧邀请仍明确提示并保留人工批准", async () => {
  const app = await ui({ records: [record("pending", { preauthorized: true }), record("pending", { invitationId: "legacy-invite" })] });
  const cards = app.nodes.get("#bridge-records")!.children;
  assert.equal(cards[0].querySelectorAll("button").some(item => item.textContent === "允许绑定"), false);
  assert.match(cards[0].textContent, /已预授权.*自动.*绑定/);
  assert.doesNotMatch(cards[0].textContent, /等待本机确认/);
  assert.match(cards[1].textContent, /旧邀请.*本机.*允许绑定/);
  await cards[1].querySelectorAll("button").find(item => item.textContent === "允许绑定")!.onclick?.();
  assert.equal(pairRequests(app, "approve")[0]?.body.argv[2], "legacy-invite");
});

test("邀请可复制 JSON 和下载临时技能，二维码仅使用后台 SVG 的 Blob URL 并及时释放", async () => {
  const app = await ui();
  await submit(app, caller);
  assert.match(app.nodes.get("#bridge-status")!.textContent, /交给 caller\.agentid\.cn 的管家 Agent 执行/);
  assert.match(app.nodes.get("#bridge-target")!.textContent, /预期管家：caller\.agentid\.cn/);
  app.nodes.get("#bridge-copy")?.onclick?.();
  await tick();
  assert.equal(JSON.parse(app.copies[0]).type, "agent-bridge.bind");
  assert.equal(app.nodes.get("#bridge-qr")!.src, "blob:1");
  assert.equal(app.blobs[0].type, "image/svg+xml");
  assert.equal(app.nodes.get("#bridge-temporary")!.download, "SKILL.md");
  assert.equal(await app.blobs[1].text(), "临时引导技能正文");
  await submit(app, caller);
  assert.deepEqual(app.revoked, ["blob:1", "blob:2"]);
  app.window.onpagehide?.();
  assert.deepEqual(app.revoked, ["blob:1", "blob:2", "blob:3", "blob:4"]);
  assert.doesNotMatch(app.html, /https?:\/\/|innerHTML|cdn/i);
});

test("完整绑定说明可作为普通文本复制，无需下载或安装临时技能", async () => {
  const app = await ui();
  assert.match(app.html, /复制绑定说明文本/);
  await submit(app, caller);
  assert.equal(app.nodes.get("#bridge-instructions")?.value, "临时引导技能正文");
  await app.nodes.get("#bridge-copy-instructions")?.onclick?.();
  assert.deepEqual(app.copies, ["临时引导技能正文"]);
  assert.match(app.html, /普通文本.*长期技能/);
});

test("旧邀请确认展示实际身份和权限，批准需人工确认，支持刷新取消邀请和解绑", async () => {
  const app = await ui({ records: [record("pending"), record("bound", { id: "bound", invitationId: "bound" })] });
  const content = app.nodes.get("#bridge-records")!;
  for (const phrase of [caller, bridge, owner, "workbuddy", "完整会话历史", "新建身份", "改绑", "未报告就绪"]) assert.ok(content.textContent.includes(phrase), phrase);
  const button = (label: string) => content.querySelectorAll("button").find(item => item.textContent === label)!;
  await button("允许绑定").onclick?.();
  await tick();
  assert.equal(app.confirmations.length, 1);
  for (const phrase of [caller, bridge, owner, "workbuddy", "完整会话历史", "新建身份", "改绑"]) assert.ok(app.confirmations[0].includes(phrase), phrase);
  assert.equal(pairRequests(app, "approve")[0]?.body.argv[2], "invite-1");
  await button("取消邀请").onclick?.();
  await tick();
  assert.equal(pairRequests(app, "reject").length, 1);
  await button("解绑").onclick?.();
  await tick();
  assert.equal(pairRequests(app, "unbind")[0]?.body.argv[2], "binding-1");
  assert.match(app.nodes.get("#bridge-status")!.textContent, /同一 AID.*重新生成邀请/);
  app.nodes.get("#bridge-refresh")?.onclick?.();
  await tick();
  assert.ok(pairRequests(app, "list").length >= 5);
  const denied = await ui({ records: [record("pending")], confirmed: false });
  await denied.nodes.get("#bridge-records")!.querySelectorAll("button").find(item => item.textContent === "允许绑定")!.onclick?.();
  assert.equal(pairRequests(denied, "approve").length, 0);
});

test("绑定卡片分别展示预期管家与已认证管家，不把预期身份冒充认证身份", async () => {
  const app = await ui({ records: [record("created", { callerAid: undefined, expectedCallerAid: caller }), record("bound", { expectedCallerAid: undefined })] });
  const content = app.nodes.get("#bridge-records")!;
  assert.match(content.children[0].textContent, /预期管家：caller\.agentid\.cn/);
  assert.match(content.children[0].textContent, /认证管家：尚未认证/);
  assert.doesNotMatch(content.children[0].textContent, /认证管家：caller\.agentid\.cn/);
  assert.match(content.children[1].textContent, /预期管家：未指定/);
  assert.match(content.children[1].textContent, /认证管家：caller\.agentid\.cn/);
});

test("持久技能提供固定三文件下载并要求调用端原生导入与刷新，不假装已经安装", async () => {
  const app = await ui({ records: [record("bound", { allowedAgents: [] })] });
  const content = app.nodes.get("#bridge-records")!;
  assert.match(content.textContent, /所有受支持.*桌面/);
  await content.querySelectorAll("button").find(item => item.textContent === "获取持久技能")!.onclick?.();
  await tick();
  const links = content.querySelectorAll("a");
  assert.deepEqual(links.map(item => item.download), ["SKILL.md", "connection.json", "catalog.json"]);
  assert.deepEqual(links.map(item => item.textContent), ["SKILL.md", "references/connection.json", "references/catalog.json"]);
  assert.match(content.textContent, /原生.*持久技能.*刷新/);
  assert.match(content.textContent, /未报告就绪/);
  await app.poll();
  assert.equal(app.revoked.length, 3, "刷新后释放技能文件 URL");
});

test("过期申请不能批准，调用端自报就绪不会显示独立验收通过", async () => {
  const app = await ui({ records: [record("pending", { confirmationExpiresAt: Date.now() - 1 }), record("bound", { callerSetupStatus: "reported_ready" })] });
  const content = app.nodes.get("#bridge-records")!;
  assert.match(content.textContent, /已过期/);
  assert.equal(content.querySelectorAll("button").some(item => item.textContent === "允许绑定"), false);
  assert.match(content.textContent, /管家已自报就绪/);
  assert.match(content.textContent, /真实调用.*验证|验证.*真实调用/);
});

test("fragment 邀请仅校验展示，打开时不自动申请或批准，不制造公网链接", async () => {
  const data = invitation();
  const app = await ui({ hash: `#invitation=${encodeURIComponent(JSON.stringify(data))}` });
  assert.match(app.nodes.get("#bridge-fragment")!.textContent, /bridge\.agentid\.cn/);
  assert.match(app.nodes.get("#bridge-fragment")!.textContent, /预期管家：caller\.agentid\.cn/);
  assert.equal(pairRequests(app, "create").length, 0);
  assert.equal(pairRequests(app, "approve").length, 0);
  assert.equal(pairRequests(app, "request").length, 0);
  assert.match(app.nodes.get("#bridge-fragment")!.textContent, /不会自动/);
  const invalid = await ui({ hash: `#invitation=${encodeURIComponent(JSON.stringify({ ...data, schemaVersion: 2 }))}` });
  assert.match(invalid.nodes.get("#bridge-fragment")!.textContent, /无效/);
  assert.equal(pairRequests(invalid, "approve").length, 0);
  const { expectedCallerAid: _, ...legacy } = data;
  const old = await ui({ hash: `#invitation=${encodeURIComponent(JSON.stringify(legacy))}` });
  assert.match(old.nodes.get("#bridge-fragment")!.textContent, /收到邀请：工作桥/);
  assert.match(old.nodes.get("#bridge-fragment")!.textContent, /预期管家：未指定/);
});

test("fragment 邀请包含格式无效的预期管家 AID 时拒绝展示", async () => {
  const app = await ui({ hash: `#invitation=${encodeURIComponent(JSON.stringify({ ...invitation(), expectedCallerAid: "不是AID" }))}` });
  assert.match(app.nodes.get("#bridge-fragment")!.textContent, /邀请无效/);
  assert.equal(pairRequests(app, "request").length, 0);
});

test("命令 HTTP 成功但 ok=false 时显示后台错误消息", async () => {
  const app = await ui({ failure: "Manager 身份与当前配置不一致" });
  await submit(app, caller);
  assert.match(app.nodes.get("#bridge-status")!.textContent, /Manager 身份与当前配置不一致/);
  assert.equal(app.nodes.get("#bridge-status")!.className, "error");
});

test("尚未申请的邀请可取消，授权保存失败记录可解绑以清理本轮授权", async () => {
  const app = await ui({ records: [record("created", { callerAid: undefined }), record("failed", { reason: "保存后回读失败" })] });
  const content = app.nodes.get("#bridge-records")!;
  assert.match(content.textContent, /保存后回读失败/);
  await content.querySelectorAll("button").find(item => item.textContent === "取消邀请")!.onclick?.();
  await tick();
  assert.equal(pairRequests(app, "reject").length, 1);
  await content.querySelectorAll("button").find(item => item.textContent === "解绑")!.onclick?.();
  await tick();
  assert.equal(pairRequests(app, "unbind").length, 1);
});

test("已有独立手工管理授权的管家明确提示解绑后仍可访问", async () => {
  const app = await ui({ records: [record("bound", { independentPeer: true })] });
  const content = app.nodes.get("#bridge-records")!;
  assert.match(content.textContent, /已有手工管理授权.*解绑后仍可访问/);
  await content.querySelectorAll("button").find(item => item.textContent === "解绑")!.onclick?.();
  await tick();
  assert.match(app.confirmations[0], /已有手工管理授权.*解绑后仍可访问/);
  assert.match(app.nodes.get("#bridge-status")!.textContent, /解绑后仍可访问/);
  assert.match(app.nodes.get("#bridge-status")!.textContent, /同一 AID.*重新生成邀请/);
});

test("局域网 HTTP 页面没有 Clipboard API 时仍可从选中的邀请文本复制", async () => {
  const app = await ui({ clipboard: false });
  await submit(app, caller);
  await app.nodes.get("#bridge-copy")!.onclick?.();
  assert.equal(app.nodes.get("#bridge-json")!.selected, true);
  assert.equal(JSON.parse(app.copies[0]).bridgeAid, bridge);
});

test("重新生成邀请失败后清除旧邀请文本、下载链接和二维码，避免误用旧凭据", async () => {
  const options: { failure?: string } = {};
  const app = await ui(options);
  await submit(app, caller);
  options.failure = "新邀请创建失败";
  await submit(app, caller);
  assert.equal(app.nodes.get("#bridge-invitation")!.hidden, true);
  assert.equal(app.nodes.get("#bridge-json")!.value, "");
  assert.equal(app.nodes.get("#bridge-command")!.value, "");
  assert.equal(app.nodes.get("#bridge-qr")!.src, "");
  assert.equal(app.nodes.get("#bridge-temporary")!.href, "");
  assert.deepEqual(app.revoked, ["blob:1", "blob:2"]);
  await app.nodes.get("#bridge-copy")!.onclick?.();
  assert.equal(app.copies.length, 0);
});

test("批准后列表刷新失败时保留错误，不把旧列表误报为刷新成功", async () => {
  const options: { records: any[]; listFailure?: string } = { records: [record("pending")] };
  const app = await ui(options);
  options.listFailure = "刷新绑定失败，请稍后核对";
  await app.nodes.get("#bridge-records")!.querySelectorAll("button").find(item => item.textContent === "允许绑定")!.onclick?.();
  assert.match(app.nodes.get("#bridge-status")!.textContent, /刷新绑定失败/);
  assert.equal(app.nodes.get("#bridge-status")!.className, "error");
});

test("尚无绑定 ID 的失效申请使用邀请 ID 解绑", async () => {
  const app = await ui({ records: [record("invalidated", { id: undefined, bindingId: undefined })] });
  await app.nodes.get("#bridge-records")!.querySelectorAll("button").find(item => item.textContent === "解绑")!.onclick?.();
  assert.equal(pairRequests(app, "unbind")[0]?.body.argv[2], "invite-1");
});

test("解绑清理失败不报成功，终态刷新后仍可重试清理", async () => {
  const options = { records: [record("bound", { addedPeer: true })], failure: "绑定已撤销，白名单清理尚未完成" };
  const app = await ui(options);
  await app.nodes.get("#bridge-records")!.querySelectorAll("button").find(item => item.textContent === "解绑")!.onclick?.();
  assert.match(app.nodes.get("#bridge-status")!.textContent, /白名单清理尚未完成/);
  assert.equal(app.nodes.get("#bridge-status")!.className, "error");
  options.records = [record("revoked", { addedPeer: true })];
  options.failure = "";
  await app.poll();
  assert.match(app.nodes.get("#bridge-records")!.textContent, /同一 AID.*重新生成邀请/);
  await app.nodes.get("#bridge-records")!.querySelectorAll("button").find(item => item.textContent === "重试解绑清理")!.onclick?.();
  assert.equal(pairRequests(app, "unbind").length, 2);
  assert.match(app.nodes.get("#bridge-status")!.textContent, /已解绑/);
});

test("解绑或重试清理停下manager时要求恢复服务后再生成邀请，并保留手工授权警示", async () => {
  for (const state of ["bound", "revoked"]) {
    const app = await ui({ managerStopped: true, records: [record(state, { addedContact: true, independentPeer: true })] });
    await app.nodes.get("#bridge-records")!.querySelectorAll("button").find(item => item.textContent === (state === "bound" ? "解绑" : "重试解绑清理"))!.onclick?.();
    const status = app.nodes.get("#bridge-status")!.textContent;
    assert.match(status, /已解绑，manager 已停止；请先通过原管理入口配置真实管理来源并恢复服务，再重新生成邀请/);
    assert.match(status, /已有手工管理授权.*解绑后仍可访问/);
    assert.doesNotMatch(status, /同一 AID 可以重新生成邀请/);
    assert.equal(pairRequests(app, "unbind").length, 1);
  }
});

test("manager停止后刷新禁用邀请创建并拒绝绕过按钮提交，恢复后才允许重新邀请", async () => {
  const options = { managerStatus: "ready", records: [record("revoked", { addedPeer: true })] };
  const app = await ui(options);
  assert.equal(app.nodes.get("#bridge-create")!.disabled, false);
  for (const state of ["stopped", "degraded"]) {
    options.managerStatus = state;
    await app.poll();
    assert.equal(app.nodes.get("#bridge-create")!.disabled, true);
    assert.match(app.nodes.get("#bridge-status")!.textContent, /manager.*未就绪.*配置真实管理来源并恢复服务/);
    assert.ok(app.nodes.get("#bridge-records")!.querySelectorAll("button").some(item => item.textContent === "重试解绑清理"));
    await submit(app, caller);
    assert.equal(pairRequests(app, "create").length, 0);
    assert.match(app.nodes.get("#bridge-status")!.textContent, /配置真实管理来源并恢复服务/);
  }
  options.managerStatus = "ready";
  await app.poll();
  assert.equal(app.nodes.get("#bridge-create")!.disabled, false);
  await submit(app, caller);
  assert.equal(pairRequests(app, "create").length, 1);
});

test("页面提示无在途任务时操作并说明严格来源名单必须预先允许管家", async () => {
  const app = await ui();
  assert.match(app.html, /无在途任务.*重载 manager/);
  assert.match(app.html, /allow_from.*严格名单.*加入管家 AID.*不会自动扩大来源名单/);
});

test("待确认申请按当前 manager 名单展示独立手工权限，不误称身份写入完全禁止", async () => {
  const app = await ui({ records: [record("pending", { independentPeer: false })], allowedPeers: [caller] });
  const content = app.nodes.get("#bridge-records")!;
  assert.match(content.textContent, /已有手工管理授权.*解绑后仍可访问/);
  assert.match(content.textContent, /本绑定不新增.*原手工管理权限.*保留/);
  assert.doesNotMatch(content.textContent, /禁止新建身份、改绑身份/);
  await content.querySelectorAll("button").find(item => item.textContent === "允许绑定")!.onclick?.();
  assert.match(app.confirmations[0], /原手工管理权限.*保留/);
});

test("同来源已有本流程新增授权时，新申请不误判为独立手工管理授权", async () => {
  const app = await ui({ records: [record("bound", { addedPeer: true, independentPeer: false }), record("pending", { independentPeer: false })], allowedPeers: [caller] });
  assert.doesNotMatch(app.nodes.get("#bridge-records")!.textContent, /已有手工管理授权/);
});

test("绑定页无登录或决策被拒绝时提供固定可达的管理登录入口", async () => {
  const app = await ui({ token: null });
  assert.ok(app.nodes.has("#bridge-login"));
  assert.equal(app.nodes.get("#bridge-login")!.hidden, false);
  assert.match(app.html, /href="\/abweb#access-panel"[^>]*target="_top"[^>]*>前往管理登录<\/a>/);
  assert.match(app.html, /授权生成、取消邀请、解绑和旧邀请批准需要管理登录/);
  const creationDenied = await ui({ decisionStatus: 403 });
  await submit(creationDenied, caller);
  assert.equal(creationDenied.nodes.get("#bridge-login")!.hidden, false);
  assert.match(creationDenied.nodes.get("#bridge-status")!.textContent, /管理会话.*管理登录/);
  assert.equal(creationDenied.nodes.get("#bridge-invitation")!.hidden, true);
  assert.equal(creationDenied.confirmations.length, 0);
  assert.equal(pairRequests(creationDenied, "create").length, 1, "管理会话被拒后不得自动重试授权生成");
  const denied = await ui({ records: [record("pending")], decisionStatus: 403 });
  assert.equal(denied.nodes.get("#bridge-login")!.hidden, true);
  await denied.nodes.get("#bridge-records")!.querySelectorAll("button").find(item => item.textContent === "允许绑定")!.onclick?.();
  assert.equal(denied.nodes.get("#bridge-login")!.hidden, false);
  assert.match(denied.nodes.get("#bridge-status")!.textContent, /管理会话.*管理登录/);
  assert.equal(pairRequests(denied, "approve").length, 1, "登录失败后不得自动重试授权");
});

test("AUN 插件页面管理区提供绑定管家入口并定位现有绑定区域", async () => {
  const app = await ui();
  assert.match(app.html, /<header>.*href="#bridge-section"[^>]*>绑定管家<\/a>.*<\/header>/);
  assert.match(app.html, /id="bridge-section"/);
});

test("对应已连接 manager 身份行进入绑定时准确预选该 Bridge，不自动创建或批准", async () => {
  const app = await ui({ connected: [bridge, "offline.agentid.cn", "desktop.agentid.cn", "external.agentid.cn"] });
  const rows = app.nodes.get("#identities")!.children;
  const buttons = rows.flatMap(row => row.querySelectorAll("a"));
  assert.equal(buttons.length, 2, "只有本工程两个实时连接manager身份出现入口");
  const row = rows.find(item => item.children[0].textContent === "offline.agentid.cn")!;
  const entry = row.querySelectorAll("a").find(item => item.textContent === "绑定管家")!;
  assert.ok(entry);
  await entry.onclick?.();
  assert.equal(app.nodes.get("#bridge-form")!.elements.self.value, "offline.agentid.cn");
  assert.equal(app.window.location.hash, "#bridge-section");
  assert.equal(pairRequests(app, "create").length, 0);
  assert.equal(pairRequests(app, "approve").length, 0);
  const limited = await ui();
  assert.equal(limited.nodes.get("#identities")!.querySelectorAll("a").length, 1, "离线manager身份不展示入口");
});
