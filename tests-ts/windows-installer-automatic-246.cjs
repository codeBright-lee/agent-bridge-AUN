// .246 真实验收：独立后台和槽位，复用正在运行的客户端，只发送随机串验证任务。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { join, resolve } = require("node:path");
const { homedir } = require("node:os");
const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const [packageRoot, sourceRoot, runRoot, sourceCommit] = process.argv.slice(2).map((value, i) => i < 3 ? resolve(value) : value);
assert.equal(process.platform, "win32");
assert.match(sourceCommit, /^[a-f0-9]{40}$/);
const ownerAid = "sdk31-246-100932.agentid.cn";
const topic = `installer-${randomUUID()}`;
const json = path => fs.readFile(path, "utf8").then(JSON.parse);
const wait = ms => new Promise(done => setTimeout(done, ms));
const { loadAunSdkPackage } = require(join(packageRoot, "dist/src-ts/plugins/aun/sdk-loader.js"));
const { PluginManager } = require(join(packageRoot, "dist/src-ts/plugin-manager.js"));
const { ControlServer } = require(join(packageRoot, "dist/src-ts/control-server.js"));
const { DESKTOP_AGENT_IDS } = require(join(packageRoot, "dist/src-ts/desktop-agents.js"));
let manager, server, owner, store, subscription, processChild;
const report = { sourceCommit, version: "1.0.97", checks: [], published: false };
async function http(base, method, path, body) {
  const response = await fetch(base + path, { method, signal: AbortSignal.timeout(120000), headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const result = await response.json();
  assert.ok(response.ok, `${method} ${path}：${JSON.stringify(result)}`);
  return result;
}
async function main() {
  assert.ok(!require("node:fs").existsSync(runRoot), "验收目录必须全新");
  await fs.mkdir(runRoot, { recursive: true });
  const nestedSdk = join(packageRoot, "node_modules/@agentunion/fastaun");
  const sdk = await loadAunSdkPackage(require("node:fs").existsSync(nestedSdk) ? nestedSdk : join(packageRoot, "../@agentunion/fastaun"));
  globalThis.__installerSdk = sdk;
  globalThis.__installerSlot = topic;
  const online = "http://127.0.0.1:26107";
  const onlineBindings = await http(online, "GET", "/api/plugins/aun/identities");
  const onlinePlugins = (await http(online, "GET", "/api/plugins")).plugins;
  const desktopIds = ["qwenwork", "dsh"].filter(id => onlinePlugins.some(item => item.id === id));
  const aunPath = join(homedir(), "agent-bridge", "aun");
  for (const id of ["aun", "manager", ...desktopIds]) {
    const directory = join(runRoot, "plugins", id);
    await fs.mkdir(directory, { recursive: true });
    const original = join(packageRoot, "plugins", id);
    const manifest = await json(join(original, "plugin.json"));
    await fs.copyFile(join(original, manifest.configSchema), join(directory, manifest.configSchema));
    await fs.writeFile(join(directory, "plugin.json"), JSON.stringify({ ...manifest, entry: "entry.cjs" }));
    const entry = join(original, manifest.entry);
    let wrapper = `module.exports=require(${JSON.stringify(entry)});`;
    if (id === "aun") wrapper = `const sdk=globalThis.__installerSdk; class Store extends sdk.AIDStore {constructor(options){super({...options,slotId:globalThis.__installerSlot})}}; const {AunPlugin}=require(${JSON.stringify(entry)}); module.exports=new AunPlugin({sdk:{...sdk,AIDStore:Store}});`;
    await fs.writeFile(join(directory, "entry.cjs"), wrapper);
    const config = id === "aun" ? { aun_path: aunPath } : id === "manager" ? { allowedPeers: [ownerAid], allowedAgents: [] } : await http(online, "GET", `/api/plugins/${id}/config`);
    const clean = { ...config }; delete clean.aid;
    await fs.mkdir(join(runRoot, "state", id), { recursive: true });
    await fs.writeFile(join(runRoot, "state", id, "config.json"), JSON.stringify(clean));
  }
  manager = new PluginManager({ pluginsDir: join(runRoot, "plugins"), stateDir: join(runRoot, "state") });
  server = new ControlServer({ manager, host: "127.0.0.1", port: 0 });
  const address = await server.start();
  const base = `http://127.0.0.1:${address.port}`;
  manager.setControlUrl(base);
  await manager.discover();
  // 只连接在线已就绪的客户端，自动扫描阶段仍使用完整检测函数。
  for (const id of desktopIds.filter(id => onlinePlugins.some(item => item.id === id && item.status === "ready"))) await manager.start(id);
  await manager.start("manager"); await manager.start("aun");
  require(require("node:path").join(packageRoot, "dist/src-ts/plugins/aun/identity-paths.js")).assertIndependentAunStore(require("node:path").join(require("node:os").homedir(), "agent-bridge", "aun"));
    process.env.AUN_LOG_INI_DISABLE = "1";
  store = new sdk.AIDStore({ aunPath, encryptionSeed: "evol", verifySsl: true, rootCaPath: join(aunPath, "CA/root/root.crt"), slotId: `${topic}-owner` });
  const loaded = store.load(ownerAid);
  assert.ok(loaded.ok && loaded.data, "验收 Owner 私钥不可用");
  owner = new sdk.AUNClient(loaded.data.aid);
  let request;
  for (const event of ["message.received", "message.recalled", "message.batch"]) owner.on(event, () => {});
  const requests = [];
  subscription = owner.on("ownership.request", value => { if (value.owner_aid === ownerAid && value.operation === "bind" && value.requester_aid === value.sub_aid) requests.push(value); });
  await owner.connect({ background_sync: true, auto_reconnect: false });
  let output = "";
  processChild = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(sourceRoot, "tests/windows-installer-automatic-live.ps1"), "-Port", String(address.port), "-StateRoot", join(runRoot, "state"), "-OwnerAid", ownerAid, "-SourceRoot", sourceRoot], { env: process.env });
  const childDone = new Promise((done, reject) => { processChild.on("error", reject); processChild.on("exit", code => code === 0 ? done() : reject(new Error(`自动流程退出 ${code}：${output.slice(-5000)}`))); });
  childDone.catch(() => {});
  processChild.stdout.on("data", data => { output += data.toString("utf8"); });
  processChild.stderr.on("data", data => { output += data.toString("utf8"); });
  const pendingDeadline = Date.now() + 120000;
  let state;
  while (Date.now() < pendingDeadline) {
    try { state = await json(join(runRoot, "state/installer-onboarding.json")); } catch { await wait(200); continue; }
    request = requests.find(value => value.sub_aid === state.bridgeAid);
    if (request && output.includes("等待 Owner")) break;
    await wait(200);
  }
  assert.ok(request && output.includes("等待 Owner"), `没有观察到当前 Bridge 的真实审批等待：${JSON.stringify({ bridgeAid: state?.bridgeAid, observed: requests.map(value => value.sub_aid), output: output.slice(-1200) })}`);
  assert.equal(Object.keys(state.agents).length, 0, "批准前不应创建下级身份");
  assert.equal(state.bridgeAid, request.sub_aid);
  report.checks.push("真实 Owner 申请到达，批准前未扫描创建子身份");
  const approved = await owner.acceptOwnershipRequest(request.operation_id);
  assert.ok(["pending", "completed"].includes(approved.status));
  let deadline;
  try { await Promise.race([childDone, new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error("自动关联验收超时")), 600000); })]); }
  finally { clearTimeout(deadline); }
  state = await json(join(runRoot, "state/installer-onboarding.json"));
  assert.equal(state.completed, true);
  const bindings = await http(base, "GET", "/api/plugins/aun/identities");
  for (const [id, entry] of Object.entries(state.agents)) {
    assert.equal(entry.status, "bound"); assert.equal(bindings.bindings[entry.aid], id);
    const checked = await http(base, "POST", "/api/plugins/aun/commands", { protocolVersion: 1, argv: ["ownership", entry.aid] });
    assert.equal(checked.data.ownership.status, "consensus"); assert.equal(checked.data.ownership.owner_aid, state.bridgeAid);
  }
  report.checks.push("检测到的办公 AI 均以 Bridge 为 Owner，自动批准并关联回读通过");
  report.state = state;
  report.desktopCalls = [];
  for (const id of ["qwenwork", "dsh"]) {
    if (!state.agents[id]) continue;
    const marker = `安装验证-${id}-${randomUUID()}`;
    const response = await http(base, "POST", `/api/agents/${id}/v1/chat/completions`, { model: id, messages: [{ role: "user", content: `不要调用工具、文件或联网，只回复：${marker}` }] });
    assert.ok(response.choices[0].message.content.includes(marker));
    report.desktopCalls.push({ id, passed: true });
  }
  const finalOnline = await http(online, "GET", "/api/plugins/aun/identities");
  assert.deepEqual(finalOnline.bindings, onlineBindings.bindings, "验收改变了在线关联");
  report.checks.push("在线原 AID 映射未改变");
}
main().then(() => { report.ok = true; }).catch(error => { report.ok = false; report.error = error.stack; process.exitCode = 1; }).finally(async () => {
  if (processChild && processChild.exitCode === null) processChild.kill();
  subscription?.unsubscribe(); await owner?.close().catch(() => {}); await store?.close();
  if (manager) for (const id of ["aun", "manager", "qwenwork", "dsh"]) if (manager.get(id)?.instance) await manager.stop(id, "reload").catch(() => {});
  await server?.stop(); await manager?.logs.flush();
  await fs.writeFile(join(runRoot, "result.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
});
