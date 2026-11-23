import assert from "node:assert/strict";
import { createServer } from "node:http";
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { ControlServer } from "../src-ts/control-server";
import { PluginManager } from "../src-ts/plugin-manager";
import { DoubaoPlugin, doubaoManifest } from "../src-ts/plugins/doubao";
import { dshManifest } from "../src-ts/plugins/dsh";
import { qwenworkManifest } from "../src-ts/plugins/qwenwork";

test("daemon discovers the bundled TypeScript plugin set and serves abweb", async () => {
  const state = await mkdtemp(join(tmpdir(), "agent-bridge-platform-"));
  const manager = new PluginManager({ pluginsDir: resolve(process.cwd(), "plugins"), stateDir: state });
  const records = await manager.discover();
  assert.deepEqual(records.map((record) => record.id).sort(), ["abweb", "aun", "cc-tunnel", "chatgpt", "claude-cli", "codex-cli", "codex-tunnel", "doubao", "dsh", "dsh-chrome", "feishu", "feishu-desktop", "hermes", "manager", "personal-assistant", "qwenwork", "workbuddy", "zcode"]);
  assert.equal(records.find((record) => record.id === "aun")?.type, "channel");
  const server = new ControlServer({ manager, host: "127.0.0.1", port: 0 });
  const address = await server.start();
  try {
    await manager.start("abweb");
    await manager.start("feishu");
    const page = await fetch(`http://${address.host}:${address.port}/abweb/index.html`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /mab 管理/);
    const plugins = await (await fetch(`http://${address.host}:${address.port}/api/plugins`)).json() as { plugins: Array<{ id: string; manifest: { managementPage?: string } }> };
    assert.equal(plugins.plugins.find((plugin) => plugin.id === "feishu")?.manifest.managementPage, "/abweb/channels/feishu");
    const feishuPage = await fetch(`http://${address.host}:${address.port}/abweb/channels/feishu`);
    assert.equal(feishuPage.status, 200);
    assert.match(await feishuPage.text(), /飞书机器人/);
    const oldAids = await fetch(`http://${address.host}:${address.port}/api/aids`);
    assert.equal(oldAids.status, 200);
    assert.equal((await oldAids.json() as { canCreate: boolean }).canCreate, false);
    await manager.stop("feishu");
    assert.equal((await fetch(`http://${address.host}:${address.port}/abweb/channels/feishu`)).status, 404);
    const unavailable = await fetch(`http://${address.host}:${address.port}/v1/models`);
    assert.equal(unavailable.status, 404);
  } finally {
    if (manager.get("feishu")?.record.status === "ready") await manager.stop("feishu");
    await manager.stop("abweb");
    await server.stop();
    await rm(state, { recursive: true, force: true });
  }
});

test("AUN 可信入口可调用个人助理和目标 Agent，HTTP relay 不继承管理身份", async () => {
  const state = await mkdtemp(join(tmpdir(), "agent-bridge-assistant-integration-"));
  const pluginsDir = join(state, "plugins");
  const fakeAunDir = join(pluginsDir, "aun");
  const targetDir = join(pluginsDir, "target-agent");
  await mkdir(pluginsDir, { recursive: true });
  await cp(join(process.cwd(), "plugins", "personal-assistant"), join(pluginsDir, "personal-assistant"), { recursive: true });
  await symlink(resolve(process.cwd(), "node_modules"), join(state, "node_modules"), "dir");
  await mkdir(fakeAunDir, { recursive: true });
  await mkdir(targetDir, { recursive: true });
  await writeFile(join(fakeAunDir, "plugin.json"), JSON.stringify({ id: "aun", version: "1.0.0", type: "channel", displayName: "假 AUN", entry: "index.js", apiVersion: "1", capabilities: ["channel"] }));
  await writeFile(join(fakeAunDir, "index.js"), `module.exports = class {
    aunManagement = { list: async () => ({ aids: ["assistant.agentid.cn", "target.agentid.cn"], bindings: { "assistant.agentid.cn": "personal-assistant", "target.agentid.cn": "target-agent" } }), create: async () => ({}), bind: async () => ({}) };
    identity = { list: async () => ({ evolcore: [], muAgentBridge: [] }), create: async () => ({}), bind: async () => {} };
    async activate(context) { this.ingress = context.ingress; }
    async deactivate() {}
    async health() { return { status: "ready", details: { bindings: { "assistant.agentid.cn": "personal-assistant", "target.agentid.cn": "target-agent" } } }; }
    async publish(message) { return this.ingress.publish(message); }
    async handle() { throw new Error("不支持"); }
  }`);
  await writeFile(join(targetDir, "plugin.json"), JSON.stringify({ id: "target-agent", version: "1.0.0", type: "agent", displayName: "目标 Agent", entry: "index.js", apiVersion: "1", capabilities: ["chat"] }));
  await writeFile(join(targetDir, "index.js"), `module.exports = class {
    manifest = { id: "target-agent", version: "1.0.0", type: "agent", displayName: "目标 Agent", entry: "index.js", apiVersion: "1", process: "in-process", capabilities: ["chat"] };
    async activate() {}
    async deactivate() {}
    async health() { return { status: "ready" }; }
    async handle(request) { return { text: "目标已处理：" + request.task }; }
  }`);

  const modelRequests: Array<{ messages: Array<{ role: string; content?: string }> }> = [];
  const modelServer = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const payload = JSON.parse(body) as { messages: Array<{ role: string; content?: string }> };
    modelRequests.push(payload);
    const reply = modelRequests.length === 1
      ? { choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "list-call", type: "function", function: { name: "agents_list", arguments: "{}" } }] } }] }
      : modelRequests.length === 2
        ? { choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "target-call", type: "function", function: { name: "agents_call", arguments: JSON.stringify({ id: "target-agent", task: "完成独立任务" }) } }] } }] }
        : { choices: [{ message: { role: "assistant", content: "目标 Agent 已完成独立任务。" } }] };
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(reply));
  });
  await new Promise<void>((resolve) => modelServer.listen(0, "127.0.0.1", resolve));
  const modelAddress = modelServer.address();
  assert.ok(modelAddress && typeof modelAddress !== "string");
  const stateDir = join(state, "state");
  await mkdir(join(stateDir, "personal-assistant"), { recursive: true });
  await writeFile(join(stateDir, "personal-assistant", "config.json"), JSON.stringify({
    endpoint: `http://127.0.0.1:${modelAddress.port}/v1/chat/completions`,
    model: "offline-test",
    apiKey: "offline-secret",
    allowedPeers: ["owner.agentid.cn"],
    allowedAgents: ["target-agent"],
  }));
  const manager = new PluginManager({ pluginsDir, stateDir });
  await manager.discover();
  const replies: Array<{ peerId: string; threadId?: string; text: string }> = [];
  try {
    await manager.start("target-agent");
    await manager.start("personal-assistant");
    await manager.start("aun");
    const control = new ControlServer({ manager, host: "127.0.0.1", port: 0 });
    const controlAddress = await control.start();
    try {
      const bind = await fetch(`http://${controlAddress.host}:${controlAddress.port}/api/plugins/personal-assistant/aid`, {
        method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ aid: "assistant.agentid.cn" }),
      });
      assert.equal(bind.status, 200);
      assert.equal((await manager.config("personal-assistant")).aid, undefined);
      const unbind = await fetch(`http://${controlAddress.host}:${controlAddress.port}/api/plugins/personal-assistant/aid`, {
        method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ aid: "" }),
      });
      assert.equal(unbind.status, 400);
      assert.match((await unbind.json() as { error: string }).error, /指定.*AID/);
      assert.equal((await manager.config("personal-assistant")).aid, undefined);
      const rebind = await fetch(`http://${controlAddress.host}:${controlAddress.port}/api/plugins/personal-assistant/aid`, {
        method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ aid: "assistant.agentid.cn" }),
      });
      assert.equal(rebind.status, 200);
    } finally { await control.stop(); }
    const channel = manager.get("aun")?.instance as unknown as { publish(message: { channel: string; peerId: string; threadId: string; agentPlugin: string; text: string; reply(text: string): Promise<void> }): Promise<void> };
    await channel.publish({ channel: "aun", peerId: "owner.agentid.cn", threadId: "thread-1", agentPlugin: "personal-assistant", text: "请调用目标 Agent", reply: async (text) => { replies.push({ peerId: "owner.agentid.cn", threadId: "thread-1", text }); } });
    assert.equal(replies.length, 1);
    assert.deepEqual(replies[0], { peerId: "owner.agentid.cn", threadId: "thread-1", text: "目标 Agent 已完成独立任务。" });
    assert.match(modelRequests[1].messages.at(-1)?.content ?? "", /target\.agentid\.cn/);
    assert.match(modelRequests[2].messages.at(-1)?.content ?? "", /目标已处理：完成独立任务/);

    await channel.publish({ channel: "aun", peerId: "intruder.agentid.cn", threadId: "thread-2", agentPlugin: "personal-assistant", text: "查询管理能力", reply: async (text) => { replies.push({ peerId: "intruder.agentid.cn", threadId: "thread-2", text }); } });
    assert.equal(modelRequests.length, 3);
    assert.match(replies[1].text, /授权的 AUN/);

    await manager.saveConfig("personal-assistant", { allowedPeers: ["*"] });
    await manager.reload("personal-assistant");
    assert.equal((await manager.health("personal-assistant")).status, "ready");
    await channel.publish({ channel: "aun", peerId: "another.agentid.cn", threadId: "thread-3", agentPlugin: "personal-assistant", text: "/assistant agent call target-agent 通配任务", reply: async (text) => { replies.push({ peerId: "another.agentid.cn", threadId: "thread-3", text }); } });
    assert.equal(replies[2].text, "目标已处理：通配任务");

    const server = new ControlServer({ manager, host: "127.0.0.1", port: 0 });
    const address = await server.start();
    try {
      const response = await fetch(`http://${address.host}:${address.port}/api/agents/personal-assistant/v1/chat/completions`, {
        method: "POST", headers: { "content-type": "application/json", "x-evolcore-peer": "owner.agentid.cn", "x-evolcore-session": "forged" },
        body: JSON.stringify({ messages: [{ role: "user", content: "查询管理能力" }] }),
      });
      assert.equal(response.status, 200);
      const result = await response.json() as { choices: Array<{ message: { content: string } }> };
      assert.match(result.choices[0].message.content, /授权的 AUN/);
      assert.equal(modelRequests.length, 3);
    } finally { await server.stop(); }
  } finally {
    for (const id of ["aun", "personal-assistant", "target-agent"]) if (manager.get(id)?.record.status === "ready") await manager.stop(id);
    await new Promise<void>((resolve) => modelServer.close(() => resolve()));
    await rm(state, { recursive: true, force: true });
  }
});

test("个人助理默认白名单允许任意 AUN Peer 调用所有 Agent，显式限制优先", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-assistant-defaults-"));
  const pluginsDir = join(root, "plugins");
  const stateDir = join(root, "state");
  const desktops = ["workbuddy", "qwenwork", "doubao", "dsh", "chatgpt"];
  const manager = new PluginManager({ pluginsDir, stateDir });
  try {
    await mkdir(pluginsDir, { recursive: true });
    await cp(join(process.cwd(), "plugins", "personal-assistant"), join(pluginsDir, "personal-assistant"), { recursive: true });
    await symlink(resolve(process.cwd(), "node_modules"), join(root, "node_modules"), "dir");
    const addPlugin = async (id: string) => {
      const dir = join(pluginsDir, id); await mkdir(dir);
      await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, version: "1.0.0", type: id === "aun" ? "channel" : "agent", entry: "index.js", apiVersion: "1", capabilities: id === "aun" ? ["channel"] : ["chat"] }));
      await writeFile(join(dir, "index.js"), "module.exports=class{async activate(c){this.ingress=c.ingress}async deactivate(){}async health(){return {status:'ready'}}async handle(r){return {text:'目标已处理：'+r.task}}async publish(m){return this.ingress.publish(m)}};");
    };
    for (const id of [...desktops, "codex-cli", "codex-tunnel", "aun"]) await addPlugin(id);
    await manager.discover();
    assert.deepEqual((await manager.config("personal-assistant")).allowedPeers, []);
    assert.deepEqual((await manager.config("personal-assistant")).allowedAgents, []);
    await manager.start("personal-assistant");
    assert.equal((await manager.health("personal-assistant")).status, "ready");
    for (const id of [...desktops, "codex-cli"]) {
      await manager.saveConfig(id, { executablePath: process.execPath });
      await manager.start(id);
    }
    await manager.start("aun");
    const channel = manager.get("aun")!.instance as unknown as { publish(message: Record<string, unknown>): Promise<void> };
    const send = async (peerId: string, id: string) => {
      let reply = "";
      await channel.publish({ channel: "aun", peerId, agentPlugin: "personal-assistant", text: `/assistant agent call ${id} 默认测试`, reply: async (text: string) => { reply = text; } });
      return reply;
    };
    for (const id of desktops) assert.equal(await send(`${id}.agentid.cn`, id), "目标已处理：默认测试");
    assert.equal(await send("any.agentid.cn", "codex-cli"), "目标已处理：默认测试");
    await addPlugin("new-agent");
    await manager.discover();
    await manager.start("new-agent");
    assert.equal(await send("newpeer.agentid.cn", "new-agent"), "目标已处理：默认测试");
    await manager.saveConfig("personal-assistant", { allowedPeers: ["owner.agentid.cn"], allowedAgents: ["workbuddy"] });
    assert.match(await send("any.agentid.cn", "workbuddy"), /授权的 AUN/);
    assert.equal(await send("owner.agentid.cn", "workbuddy"), "目标已处理：默认测试");
    assert.match(await send("owner.agentid.cn", "dsh"), /白名单/);
    await manager.saveConfig("personal-assistant", { allowedPeers: [], allowedAgents: [] });
    assert.equal(await send("owner.agentid.cn", "workbuddy"), "目标已处理：默认测试");
    assert.equal(await send("new-peer.agentid.cn", "dsh"), "目标已处理：默认测试");
    assert.deepEqual((await manager.config("personal-assistant")).allowedPeers, []);
    assert.deepEqual((await manager.config("personal-assistant")).allowedAgents, []);
  } finally {
    for (const record of manager.list()) if (manager.get(record.id)?.instance) await manager.stop(record.id);
    await manager.logs.flush();
    await rm(root, { recursive: true, force: true });
  }
});

test("model manifests keep the platform defaults and explicit doubao degraded adapter", async () => {
  assert.equal(qwenworkManifest.defaults.cdpPort, 9228);
  assert.equal(qwenworkManifest.defaults.httpPort, 17893);
  assert.equal(dshManifest.id, "dsh");
  assert.equal(doubaoManifest.id, "doubao");
});

test("新 Channel 只通过清单和自身路由提供管理页面", async () => {
  const state = await mkdtemp(join(tmpdir(), "agent-bridge-channel-"));
  const pluginDir = join(state, "plugins", "sample");
  await mkdir(pluginDir, { recursive: true });
  await writeFile(join(pluginDir, "plugin.json"), JSON.stringify({ id: "sample", version: "1.0.0", type: "channel", displayName: "示例通道", entry: "index.js", apiVersion: "1", capabilities: ["channel"], managementPage: "/abweb/channels/sample" }));
  await writeFile(join(pluginDir, "index.js"), `module.exports = class { async activate(context) { this.dispose = context.http.register({ method: "GET", path: "/abweb/channels/sample", handler: (_request, response) => { response.statusCode = 200; response.end("示例通道设置"); } }); } async deactivate() { this.dispose(); } async health() { return { status: "ready" }; } async handle() { throw new Error("不支持"); } }`);
  const manager = new PluginManager({ pluginsDir: join(state, "plugins"), stateDir: join(state, "state") });
  const server = new ControlServer({ manager, host: "127.0.0.1", port: 0 });
  try {
    await manager.discover();
    const address = await server.start();
    await manager.start("sample");
    const base = `http://${address.host}:${address.port}`;
    const plugins = await (await fetch(`${base}/api/plugins`)).json() as { plugins: Array<{ id: string; manifest: { managementPage?: string } }> };
    assert.equal(plugins.plugins.find((plugin) => plugin.id === "sample")?.manifest.managementPage, "/abweb/channels/sample");
    assert.equal(await (await fetch(`${base}/abweb/channels/sample`)).text(), "示例通道设置");
    await manager.stop("sample");
    assert.equal((await fetch(`${base}/abweb/channels/sample`)).status, 404);
  } finally {
    if (manager.get("sample")?.record.status === "ready") await manager.stop("sample");
    await server.stop(); await rm(state, { recursive: true, force: true });
  }
});

test("doubao plugin forwards a request through its client", async () => {
  const calls: string[] = [];
  const client = {
    async connect() {},
    async close() {},
    connected: () => true,
    async direct(text: string) { calls.push(text); return "豆包回复"; },
  };
  const plugin = new DoubaoPlugin(client);
  await plugin.activate({ config: {} });
  assert.deepEqual(await plugin.handle({ task: "你好" }), { text: "豆包回复" });
  assert.deepEqual(calls, ["你好"]);
  assert.equal((await plugin.health()).status, "ready");
  await plugin.deactivate();
});
