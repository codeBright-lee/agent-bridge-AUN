// .246 真机验收：候选包、独立宿主进程及 state；仅发送不调用工具的随机串任务。
// 用法：node 本脚本 <全新验收目录> <候选node_modules绝对路径> <源码提交40位SHA>。
// 运行前须先提交候选源码并确认允许部署；本脚本不安装包、不替换在线后台。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { existsSync, realpathSync } = require("node:fs");
const { basename, dirname, join, resolve, sep } = require("node:path");
const { homedir } = require("node:os");
const { fork } = require("node:child_process");
const { randomUUID } = require("node:crypto");

const childMode = process.argv[2] === "--daemon";
const args = process.argv.slice(childMode ? 3 : 2);
assert.equal(args.length, childMode ? 4 : 3, "需要验收目录、候选 node_modules、源码提交；子进程另带本轮话题");
const root = resolve(args[0]), modules = resolve(args[1]), sourceCommit = args[2];
assert.match(sourceCommit, /^[a-f0-9]{40}$/);
assert.equal(process.platform, "win32", "本脚本只能在 .246 的 Windows 测试主机执行");
const bridge = "bridge246-verify-1116-v2.agentid.cn", caller = "sdk31-246-100932.agentid.cn";
const workbuddyAid = "bridge246-verify-1116.agentid.cn";
const baseline = "devproj.agentid.cn", aunPath = join(homedir(), ".agent-bridge", "aun");
const onlineState = join(homedir(), ".agent-bridge", "state");
function canonicalPath(file) {
  let current = resolve(file);
  const missing = [];
  for (;;) {
    try { return resolve(realpathSync.native(current), ...missing).toLowerCase(); }
    catch (error) {
      if (error.code !== "ENOENT") throw error;
      const parent = dirname(current);
      assert.notEqual(parent, current, "无法解析验收目录的真实父目录");
      missing.unshift(basename(current)); current = parent;
    }
  }
}
const inside = (file, parent) => file === parent || file.startsWith(parent + sep);
const realOnlineState = canonicalPath(onlineState), realRoot = canonicalPath(root), realModules = canonicalPath(modules);
for (const [label, file, real] of [["验收目录", root, realRoot], ["候选包目录", modules, realModules]]) {
  assert.ok(!inside(file.toLowerCase(), onlineState.toLowerCase()) && !inside(real, realOnlineState), `${label}不能位于在线 state 或经目录联接指向在线 state`);
}
assert.ok(!inside(realModules, realRoot), "候选包与每轮全新 state 分开存放");
const topic = childMode ? args[3] : `binding-246-${randomUUID()}`;
const ids = ["aun", "manager", "workbuddy", "dsh"];
const pkg = id => join(modules, id === "daemon" ? "agent-bridge-aun" : id === "aun" ? "agent-bridge-auncore" : `agent-bridge-${id}`);
const entry = (id, file = "index") => join(pkg(id), `dist/src-ts/plugins/${id}/${file}.js`);
const delay = ms => new Promise(done => setTimeout(done, ms));
const json = file => fs.readFile(file, "utf8").then(JSON.parse);
async function poll(check, label, timeout = 45000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await check(); if (value) return value; await delay(150); }
  throw new Error(`等待超时：${label}`);
}
async function loadSdk() {
  const { loadAunSdkPackage } = require(entry("aun", "sdk-loader"));
  const local = join(pkg("aun"), "node_modules/@agentunion/fastaun");
  return loadAunSdkPackage(existsSync(local) ? local : join(modules, "@agentunion/fastaun"));
}
async function http(base, method, path, body, token) {
  const response = await fetch(base + path, { method, signal: AbortSignal.timeout(120000),
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() };
}

async function daemon() {
  const { PluginManager } = require(join(pkg("daemon"), "dist/src-ts/plugin-manager.js"));
  const { ControlServer } = require(join(pkg("daemon"), "dist/src-ts/control-server.js"));
  globalThis.__bindingSdk = await loadSdk();
  globalThis.__bindingAllowed = new Set();
  globalThis.__bindingInbound = 0;
  globalThis.__bindingTopic = topic;
  globalThis.__bindingWorkbuddySessionIds = [];
  globalThis.__bindingWorkbuddyNativeSessionIds = [];
  globalThis.__bindingTaskErrors = [];
  const counts = globalThis.__bindingCounts = { manager: 0, workbuddy: 0, dsh: 0 };
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
  const server = new ControlServer({ manager, host: "127.0.0.1", port: 0 });
  const stop = async () => {
    await server.stop();
    for (const id of ["aun", "manager", "workbuddy", "dsh"]) if (manager.get(id)?.instance) await manager.stop(id, "reload");
    await manager.logs.flush();
  };
  process.on("message", message => {
    void (async () => {
      const { id, action } = message;
      if (action === "allow") globalThis.__bindingAllowed.add(message.text);
      else if (action === "stats") {
        const aun = manager.get("aun")?.instance;
        return process.send({ id, counts: { ...counts }, inbound: globalThis.__bindingInbound,
          pending: aun?.pendingMessages?.size ?? 0, active: manager.activeIngress?.size ?? 0,
          workbuddySessionIds: [...globalThis.__bindingWorkbuddySessionIds],
          workbuddyNativeSessionIds: [...globalThis.__bindingWorkbuddyNativeSessionIds], taskErrors: [...globalThis.__bindingTaskErrors] });
      } else if (action === "stop") { await stop(); process.send({ id, stopped: true }); process.disconnect(); return; }
      process.send({ id, ok: true });
    })().catch(() => process.send({ id: message.id, error: "候选进程控制失败" }));
  });
  try {
    const address = await server.start();
    const base = `http://127.0.0.1:${address.port}`;
    manager.setControlUrl(base);
    const records = await manager.discover();
    assert.deepEqual(records.map(item => item.id).sort(), [...ids].sort(), "隔离宿主只允许四个指定插件");
    for (const id of ["workbuddy", "dsh", "manager", "aun"]) {
      await manager.start(id);
      assert.equal(manager.get(id).record.status, "ready", `候选 ${id} 未就绪`);
    }
    process.send({ ready: true, base, pid: process.pid });
  } catch { await stop().catch(() => {}); process.send({ error: "候选宿主启动失败；请检查隔离 state 日志" }); process.disconnect(); process.exitCode = 1; }
}

async function preparePackages(config) {
  for (const id of ids) {
    const metadata = await json(join(pkg(id), "package.json")), manifest = await json(join(pkg(id), "plugin.json"));
    assert.equal(metadata.version, manifest.version, `${id} 包与清单版本不一致`);
    const directory = join(root, "plugins", id);
    await fs.mkdir(directory, { recursive: true });
    if (manifest.configSchema) await fs.copyFile(join(pkg(id), manifest.configSchema), join(directory, manifest.configSchema));
    await fs.writeFile(join(directory, "plugin.json"), JSON.stringify({ ...manifest, entry: "entry.cjs" }));
    const code = id === "aun" ? `
const sdk=globalThis.__bindingSdk;
const {AunPlugin}=require(${JSON.stringify(entry("aun"))});
class IsolatedStore extends sdk.AIDStore { constructor(options){super({...options,slotId:globalThis.__bindingTopic+'-bridge'})} }
class IsolatedClient extends sdk.AUNClient {
  on(event,handler){return super.on(event,event==='message.received'?raw=>{
    if(raw.from!==${JSON.stringify(caller)}||raw.encrypted!==true)return;
    const payload=raw.payload;
    if(!globalThis.__bindingAllowed.has(payload?.text)&&!(typeof payload?.thread_id==='string'&&payload.thread_id.startsWith(globalThis.__bindingTopic)))return;
    globalThis.__bindingInbound++;
    return handler(raw);
  }:handler)}
}
module.exports=new AunPlugin({sdk:{...sdk,AIDStore:IsolatedStore,AUNClient:IsolatedClient}});
` : `const mod=require(${JSON.stringify(entry(id))});const value=mod.default??mod.plugin??mod;const instance=typeof value==='function'?new value():value;const handle=instance.handle.bind(instance);instance.handle=async request=>{globalThis.__bindingCounts[${JSON.stringify(id)}]++;${id === "workbuddy" ? "globalThis.__bindingWorkbuddySessionIds.push(request.sessionId ?? null);" : ""}try{const response=await handle(request);${id === "workbuddy" ? "globalThis.__bindingWorkbuddyNativeSessionIds.push(await instance.client?.conversationId?.() ?? null);" : ""}return response}catch(error){globalThis.__bindingTaskErrors.push({pluginId:${JSON.stringify(id)},message:error.message,stage:error.stage});throw error}};module.exports=instance;`;
    await fs.writeFile(join(directory, "entry.cjs"), code);
    await fs.mkdir(join(root, "state", id), { recursive: true });
    await fs.writeFile(join(root, "state", id, "config.json"), JSON.stringify(config[id]));
  }
  // 避免候选宿主从运行目录发现无关 npm 插件。
  await fs.writeFile(join(root, "package.json"), JSON.stringify({ name: "binding-246-isolated", version: "0.0.0", private: true }));
}

async function desktopProbe(config, saveOriginal = false) {
  const { WorkbuddyCdpClient, editorSelector } = require(entry("workbuddy", "cdp-client"));
  const { DshCdpClient } = require(entry("dsh", "cdp-client"));
  const wb = new WorkbuddyCdpClient({ port: config.workbuddy.cdpPort }), dsh = new DshCdpClient({ port: config.dsh.cdpPort });
  try {
    await wb.connect(); await dsh.connect();
    const w = await wb.evaluate(`(() => {
      const editor=document.querySelector(${JSON.stringify(editorSelector)}),copy=editor?.cloneNode(true);
      copy?.querySelectorAll('[data-slate-placeholder="true"],[data-slate-zero-width]').forEach(item=>item.remove());
      return { present:!!editor, draft:!!copy?.textContent?.replace(/[\\uFEFF\\u200B]/g,'').trim(),
        busy:!!document.querySelector('button[aria-label="停止"],button[aria-label="停止生成"],button[aria-label="Stop generating"]')||[...document.querySelectorAll('[aria-busy="true"]')].some(item=>!item.closest('.cr-message-list__hydration-skeleton-content')),
        pending:!!document.querySelector('[role="dialog"],.pending-sandbox-panel,.conversation-high-credit-approval'),
        attachments:document.querySelectorAll('.conversation-input-area [data-attachment-id],.conversation-input-area [class*="attachment"]').length };
    })()`);
    const d = await dsh.state();
    assert.equal(w.present, true, "WorkBuddy 输入框不可用"); assert.equal(w.draft, false, "WorkBuddy 存在草稿"); assert.equal(w.busy, false, "WorkBuddy 桌面仍忙碌"); assert.equal(w.pending, false, "WorkBuddy 存在待确认面板"); assert.equal(w.attachments, 0, "WorkBuddy 存在附件");
    assert.ok(d.sessionId, "DSH 会话不可用"); assert.equal(Boolean(d.editorText), false, "DSH 存在草稿"); assert.equal(d.busy, false, "DSH 桌面仍忙碌"); assert.equal(d.pendingAttachments.length, 0, "DSH 存在附件"); assert.equal(Boolean(d.attachmentError), false, "DSH 附件异常");
    return saveOriginal ? { workbuddy: await wb.conversationId(), dsh: d.sessionId } : true;
  } finally { wb.close(); dsh.close(); }
}

async function main() {
  let child, base, token, store, client, subscription, original, config, bindingId;
  const received = [], pending = new Map();
  const report = { sourceCommit, bridge, caller, startedAt: new Date().toISOString(), checks: [], taskEvidence: [], daemonPids: [],
    callerNativeSkill: { verified: false, reason: "未调用或伪造调用端原生持久 skill 登记接口，未发送 /bridge ready" } };
  let sequence = 0;
  const control = (action, data = {}) => {
    const id = randomUUID();
    return new Promise((done, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error("隔离宿主控制超时")); }, 45000);
      pending.set(id, message => { clearTimeout(timer); message.error ? reject(new Error(message.error)) : done(message); });
      child.send({ id, action, ...data }, error => {
        if (error) { clearTimeout(timer); pending.delete(id); reject(new Error("隔离宿主控制通道已关闭")); }
      });
    });
  };
  const launch = async () => {
    child = fork(__filename, ["--daemon", root, modules, sourceCommit, topic], { cwd: root, windowsHide: true,
      env: { ...process.env, AGENT_BRIDGE_PLUGIN_PACKAGES: "", AGENT_BRIDGE_WORKBUDDY_CDP_PORT: String(config.workbuddy.cdpPort) }, stdio: ["ignore", "ignore", "ignore", "ipc"] });
    const ready = await new Promise((done, reject) => {
      const timer = setTimeout(() => reject(new Error("候选宿主启动超时")), 90000);
      child.on("message", message => {
        if (message.id) { const reply = pending.get(message.id); pending.delete(message.id); reply?.(message); }
        if (message.ready) { clearTimeout(timer); done(message); }
        else if (message.error && !message.id) { clearTimeout(timer); reject(new Error(message.error)); }
      });
      child.once("exit", () => { clearTimeout(timer); reject(new Error("候选宿主提前退出")); });
      child.once("error", () => { clearTimeout(timer); reject(new Error("候选宿主进程错误")); });
    });
    base = ready.base; report.daemonPids.push(ready.pid);
    const pairCode = await http(base, "GET", "/api/pair-code");
    assert.equal(pairCode.status, 200);
    const paired = await http(base, "POST", "/api/pair", { code: pairCode.body.code });
    assert.equal(paired.status, 200); assert.ok(paired.body.token); token = paired.body.token;
  };
  const stop = async () => {
    if (!child || child.exitCode !== null || !child.connected) return;
    const current = child, exited = new Promise(done => current.once("exit", done));
    await control("stop"); await Promise.race([exited, delay(30000).then(() => { throw new Error("候选进程退出未确认"); })]);
    child = undefined; token = undefined;
  };
  const command = async (argv, authenticated = true) => http(base, "POST", "/api/plugins/aun/commands", { protocolVersion: 1, argv: ["pair", ...argv] }, authenticated ? token : undefined);
  const send = async (text, thread) => {
    await control("allow", { text });
    return client.call("message.send", { to: bridge, encrypt: true, payload: { type: "text", text, ...(thread ? { thread_id: thread } : {}) } });
  };
  const bindingReply = async (text, predicate) => {
    const start = received.length;
    await send(text);
    return poll(() => received.slice(start).map(raw => { try { return JSON.parse(raw.payload?.text); } catch { return undefined; } }).find(value => value && predicate(value)), "真实加密绑定响应");
  };
  const conversation = async (text, predicate, timeout = 45000, threadId) => {
    const thread = threadId ?? `${topic}-${++sequence}`, start = received.length;
    await send(text, thread);
    return poll(async () => {
      const replies = received.slice(start).filter(raw => raw.payload?.thread_id === thread);
      for (const raw of replies) {
        const text = raw.payload?.text ?? "";
        if (predicate(text)) return text;
        let payload; try { payload = JSON.parse(text); } catch { continue; }
        if (payload?.error) {
          const stats = await control("stats");
          throw new Error(`真实任务失败：${stats.taskErrors.at(-1)?.message ?? payload.error}`);
        }
      }
    }, "真实加密桌面回复", timeout);
  };
  const rejectTask = async label => {
    const before = await control("stats"), thread = `${topic}-${++sequence}`;
    await send(`/abcall workbuddy 仅原样回复“拒绝验证_${randomUUID()}”，不要调用工具。`, thread);
    await poll(async () => (await control("stats")).inbound > before.inbound, "候选实际收到拒绝验证消息");
    // 在消息确已到达后观察拒绝窗口，并确认实际 AUN 队列和宿主任务已清空。
    await delay(3000);
    const after = await poll(async () => { const value = await control("stats"); return value.pending === 0 && value.active === 0 && value; }, "拒绝后的队列清空");
    assert.deepEqual(after.counts, before.counts, "未授权请求不得进入 Manager 或桌面入口");
    report.checks.push(label);
  };
  const callDesktop = async (id, phase, threadId) => {
    report.lastStep = `${phase}：准备调用 ${id}`;
    await poll(async () => {
      try { return await desktopProbe(config); }
      catch (error) {
        // 桌面最终文本可先于停止按钮消失；仅等忙碌状态收敛，草稿和待确认仍立即停止验收。
        if (/桌面仍忙碌/.test(error.message)) return false;
        throw error;
      }
    }, "上一轮桌面生成结束", 30000);
    const marker = `绑定验收_${id}_${randomUUID()}`, before = await control("stats"), started = Date.now();
    await conversation(`/abcall ${id} 请仅原样回复下面校验串，不要调用工具，不要读取或修改文件，不要联网：\n${marker}`, text => text.includes(marker), 180000, threadId);
    const after = await poll(async () => { const value = await control("stats"); return value.pending === 0 && value.active === 0 && value; }, "本轮实际任务完成并落盘");
    assert.equal(after.counts.manager, before.counts.manager + 1);
    assert.equal(after.counts[id], before.counts[id] + 1);
    report.taskEvidence.push({ phase, desktop: id, markerMatched: true, before: before.counts, after: after.counts,
      ...(id === "workbuddy" ? { sessionId: after.workbuddySessionIds.at(-1), nativeSessionId: after.workbuddyNativeSessionIds.at(-1) } : {}), elapsedMs: Date.now() - started });
    report.checks.push(`${phase}：${id}真实桌面经加密AUN返回本轮校验串，管理和桌面入口各增加一次`);
    return after;
  };
  try {
    assert.equal(existsSync(root), false, "每次使用不存在的全新验收目录");
    const online = "http://127.0.0.1:26107";
    const health = await http(online, "GET", "/api/health"); assert.equal(health.status, 200); assert.equal(health.body.status, "ok");
    const onlineAun = (await http(online, "GET", "/api/plugins/aun/config")).body;
    const aunConfig = onlineAun.config ?? onlineAun;
    assert.ok([bridge, caller, workbuddyAid].every(aid => !aunConfig.bindings?.[aid]), "测试身份不能与在线通道关联");
    const wbHealth = (await http(online, "GET", "/api/plugins/workbuddy/health")).body;
    const dshHealth = (await http(online, "GET", "/api/plugins/dsh/health")).body;
    assert.equal(wbHealth.status, "ready"); assert.equal(dshHealth.status, "ready");
    assert.ok(Number.isSafeInteger(wbHealth.details?.port)); assert.ok(Number.isSafeInteger(dshHealth.details?.port));
    const onlineWb = (await http(online, "GET", "/api/plugins/workbuddy/config")).body;
    const onlineDsh = (await http(online, "GET", "/api/plugins/dsh/config")).body;
    const safeDesktopConfig = value => { const source = value.config ?? value; return Object.fromEntries(["executablePath", "pageUrlPrefix", "sessionsRoot"].filter(key => typeof source[key] === "string").map(key => [key, source[key]])); };
    config = { aun: { aun_path: aunPath, created_aids: [bridge, workbuddyAid], bindings: { [bridge]: "manager", [workbuddyAid]: "workbuddy" } },
      manager: { aid: bridge, allowedPeers: [baseline], allowedAgents: ["workbuddy", "dsh"] },
      workbuddy: { ...safeDesktopConfig(onlineWb), cdpPort: wbHealth.details.port, transport: "cdp", autoStart: false, dailyPoints: false },
      dsh: { ...safeDesktopConfig(onlineDsh), cdpPort: dshHealth.details.port, autoStart: false } };
    original = await desktopProbe(config, true);
    assert.ok(original.workbuddy && original.dsh, "必须能恢复两个桌面的原会话");
    const sdk = await loadSdk();
    require(entry("aun", "identity-paths")).assertIndependentAunStore(aunPath);
    process.env.AUN_LOG_INI_DISABLE = "1";
    store = new sdk.AIDStore({ aunPath, encryptionSeed: "evol", verifySsl: true, rootCaPath: join(aunPath, "CA/root/root.crt"), slotId: `${topic}-caller` });
    const identity = store.load(caller); assert.equal(identity.ok, true, "真实调用端身份不可装载");
    assert.equal(store.load(bridge).ok, true, "真实 Bridge 身份不可装载");
    client = new sdk.AUNClient(identity.data.aid);
    subscription = client.on("message.received", raw => { if (raw.from === bridge && raw.encrypted === true) received.push(raw); });
    await client.connect();
    const { readAunOwnership } = require(entry("aun", "ownership"));
    const proof = await readAunOwnership(store, client, bridge);
    const callerProof = await readAunOwnership(store, client, caller);
    const workbuddyProof = await readAunOwnership(store, client, workbuddyAid);
    assert.equal(proof.type, "agent"); assert.equal(proof.ownership.status, "consensus");
    assert.equal(callerProof.type, "agent"); assert.equal(callerProof.ownership.status, "consensus");
    assert.notEqual(callerProof.ownership.owner_aid, proof.ownership.owner_aid, "未绑定验收调用方必须与 Bridge Owner 不同");
    assert.equal(workbuddyProof.ownership.status, "consensus"); assert.equal(workbuddyProof.ownership.owner_aid, proof.ownership.owner_aid, "WorkBuddy 测试身份必须与 Manager 属于同一 Owner");
    report.owner = { aid: proof.ownership.owner_aid, callerOwnerAid: callerProof.ownership.owner_aid,
      consensus: true, cached: proof.ownership.cached, callerCached: callerProof.ownership.cached };
    await fs.mkdir(root, { recursive: false });
    await preparePackages(config);
    await launch();
    await rejectTask("未绑定的真实调用端请求被拒绝，管理插件和两桌面入口次数均未增加");
    const created = await command(["create", "--self", bridge, "--caller", caller]);
    assert.equal(created.status, 200);
    const invitation = created.body.data.invitation; assert.ok(invitation.token);
    assert.equal(invitation.expectedCallerAid, caller);
    assert.equal(created.body.data.record.expectedCallerAid, caller);
    assert.equal(created.body.data.record.callerAid, undefined);
    assert.equal(created.body.data.command, `/bridge bind ${invitation.invitationId} ${invitation.token} ${caller}`);
    const ack = await bindingReply(`/bridge bind ${invitation.invitationId} ${invitation.token} ${caller}`, value => value.kind === "bridge.binding.result" && value.invitationId === invitation.invitationId);
    assert.equal(ack.bindingState, "bound");
    assert.equal(ack.expectedCallerAid, caller);
    assert.equal(created.body.data.record.preauthorized, true);
    assert.equal(invitation.expiresAt - created.body.data.record.createdAt, 24 * 60 * 60_000);
    assert.ok(ack.nextAction);
    assert.deepEqual(Object.keys(ack.skill.files).sort(), ["SKILL.md", "references/catalog.json", "references/connection.json"].sort());
    const grantedManagerConfig = (await http(base, "GET", "/api/plugins/manager/config", undefined, token)).body;
    assert.ok((grantedManagerConfig.config ?? grantedManagerConfig).allowedPeers.includes(caller), "批准绑定后 Manager 必须允许真实调用 AID");
    bindingId = ack.bindingId; assert.ok(bindingId);
    const state = await bindingReply(`/bridge status ${bindingId}`, value => value.bindingId === bindingId);
    assert.equal(state.bindingState, "bound"); assert.equal(state.callerSetupStatus, "not_reported");
    report.bindingId = bindingId;
    report.checks.push("本机指定AID生成预授权邀请，目标真实加密bind直接bound并取得三文件技能，无人工批准");
    const forbidden = await command(["unbind", bindingId], false);
    assert.equal(forbidden.status, 403, "无管理会话不能解绑");
    await conversation("/abhelp --json", text => { try { return Array.isArray(JSON.parse(text).agents); } catch { return false; } });
    const catalog = JSON.parse(await conversation("/ablist --json", text => { try { return Array.isArray(JSON.parse(text).agents); } catch { return false; } }));
    for (const id of ["workbuddy", "dsh"]) assert.equal(catalog.agents.find(agent => agent.id === id)?.callable, true, `${id} 真实目录不可调用`);
    report.catalog = catalog.agents.map(({ id, displayName, status, callable, abilityStatus }) => ({ id, displayName, status, callable, abilityStatus }));
    const skill = await bindingReply(`/bridge skill ${bindingId}`, value => value.kind === "bridge.binding.skill" && value.bindingId === bindingId);
    assert.deepEqual(Object.keys(skill.skill.files).sort(), ["SKILL.md", "references/catalog.json", "references/connection.json"].sort());
    const sameTopic = `${topic}-same-topic-${++sequence}`;
    const firstWorkbuddy = await callDesktop("workbuddy", "同话题首次Manager调用", sameTopic);
    const secondWorkbuddy = await callDesktop("workbuddy", "同Peer同话题再次Manager调用", sameTopic);
    assert.notEqual(firstWorkbuddy.workbuddySessionIds.at(-1), secondWorkbuddy.workbuddySessionIds.at(-1), "相同 Peer 和话题的 Manager 桥接必须创建不同 WorkBuddy 会话");
    assert.ok(firstWorkbuddy.workbuddyNativeSessionIds.at(-1), "WorkBuddy 未返回本次原生会话标识");
    assert.ok(secondWorkbuddy.workbuddyNativeSessionIds.at(-1), "WorkBuddy 未返回第二次原生会话标识");
    assert.notEqual(firstWorkbuddy.workbuddyNativeSessionIds.at(-1), secondWorkbuddy.workbuddyNativeSessionIds.at(-1), "相同 Peer 和话题的 Manager 桥接复用了旧 WorkBuddy 原生会话");
    report.checks.push("同一Peer同一AUN话题连续两次真实Manager桥接，各创建独立WorkBuddy逻辑及原生会话");
    await callDesktop("dsh", "首次绑定后");
    const reload = await http(base, "POST", "/api/plugins/aun/reload", {}, token); assert.equal(reload.status, 200);
    const restored = await bindingReply(`/bridge status ${bindingId}`, value => value.bindingId === bindingId);
    assert.equal(restored.bindingState, "bound");
    assert.equal(restored.expectedCallerAid, caller);
    await conversation("/ablist --json", text => { try { return JSON.parse(text).agents.some(agent => agent.id === "workbuddy" && agent.callable); } catch { return false; } });
    await callDesktop("workbuddy", "AUN重载后");
    report.checks.push("真实AUN插件重载后绑定及真实目录可用");
    await stop(); await launch();
    assert.notEqual(report.daemonPids[0], report.daemonPids[1]);
    const restarted = await bindingReply(`/bridge status ${bindingId}`, value => value.bindingId === bindingId);
    assert.equal(restarted.bindingState, "bound");
    assert.equal(restarted.expectedCallerAid, caller);
    await conversation("/ablist --json", text => { try { return JSON.parse(text).agents.some(agent => agent.id === "dsh" && agent.callable); } catch { return false; } });
    await callDesktop("dsh", "daemon进程重启后");
    report.checks.push("隔离daemon进程真实退出并以同一state重启，绑定和目录恢复");
    const revoked = await command(["unbind", bindingId]); assert.equal(revoked.status, 200); assert.equal(revoked.body.data.bindingState, "revoked");
    assert.equal((await bindingReply(`/bridge status ${bindingId}`, value => value.bindingId === bindingId)).bindingState, "revoked");
    await rejectTask("撤销后真实加密状态回包bindingState=revoked，新任务不进入管理插件及桌面");
    const managerConfig = (await http(base, "GET", "/api/plugins/manager/config", undefined, token)).body;
    assert.deepEqual((managerConfig.config ?? managerConfig).allowedPeers, [baseline]);
    const rebound = await command(["create", "--self", bridge, "--caller", caller]);
    assert.equal(rebound.status, 200);
    const next = rebound.body.data;
    const second = await bindingReply(next.command, value => value.kind === "bridge.binding.result" && value.invitationId === next.invitation.invitationId);
    assert.equal(second.bindingState, "bound");
    assert.notEqual(second.bindingId, bindingId);
    const retryOld = await command(["unbind", bindingId]);
    assert.equal(retryOld.status, 200);
    assert.equal((await bindingReply(`/bridge status ${second.bindingId}`, value => value.bindingId === second.bindingId)).bindingState, "bound", "重试旧解绑不得损害新绑定");
    const old = await bindingReply(created.body.data.command, value => value.invitationId === invitation.invitationId);
    assert.equal(old.bindingState, "revoked", "旧邀请不能恢复旧绑定");
    bindingId = second.bindingId;
    await callDesktop("workbuddy", "同AID解绑重新绑定后");
    report.checks.push("同一AID解绑后新邀请自动绑定；旧邀请保持revoked；新绑定实际桌面调用通过");
    report.ok = true;
  } catch (error) { report.ok = false; report.error = { code: error.code, message: error.message }; process.exitCode = 1; }
  finally {
    // 未完成的绑定只撤销本轮隔离账本；不触碰在线身份关联。
    if (bindingId && base && child?.connected) {
      try { await command(["unbind", bindingId]); } catch { report.cleanupBindingUnconfirmed = true; }
    }
    try { await stop(); } catch (error) { report.ok = false; report.cleanupError = error.message; process.exitCode = 1; }
    subscription?.unsubscribe();
    try { await client?.close(); await store?.close(); } catch (error) { report.ok = false; report.sdkCleanupError = error.message; process.exitCode = 1; }
    if (original && config) {
      const { WorkbuddyCdpClient } = require(entry("workbuddy", "cdp-client"));
      const { DshCdpClient } = require(entry("dsh", "cdp-client"));
      const wb = new WorkbuddyCdpClient({ port: config.workbuddy.cdpPort }), dsh = new DshCdpClient({ port: config.dsh.cdpPort });
      try { await wb.connect(); await dsh.connect(); await wb.activateConversation(original.workbuddy, true); await dsh.activateSession(original.dsh); report.desktopRestored = true; }
      catch (error) { report.ok = false; report.restoreError = error.message; process.exitCode = 1; }
      finally { wb.close(); dsh.close(); }
    }
    try { const health = await http("http://127.0.0.1:26107", "GET", "/api/health"); assert.equal(health.body.status, "ok"); report.onlineHealthy = true; }
    catch { report.ok = false; report.onlineHealthy = false; process.exitCode = 1; }
    report.finishedAt = new Date().toISOString();
    if (existsSync(root)) await fs.writeFile(join(root, "result.json"), JSON.stringify(report, null, 2) + "\n");
    console.log(JSON.stringify(report));
  }
}
void (childMode ? daemon() : main()).catch(() => { console.error("隔离验收未能正常结束，请检查候选状态"); process.exitCode = 1; });
