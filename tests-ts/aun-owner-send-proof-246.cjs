// .246 隔离验收：真实 SDK 发送、Owner 收到相同操作号、批准与安装日志闭环。
// 用法：node 本脚本 <候选插件目录> <已编译安装器目录> <验收目录> <源码提交> [已存在的冲突AID]。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID, createHash } = require("node:crypto");

async function main() {
  assert.equal(process.platform, "win32", "须在 Windows 测试主机执行");
  const [packageRoot, installerRoot, output, sourceCommit, conflictAid] = process.argv.slice(2);
  assert.match(sourceCommit ?? "", /^[0-9a-f]{40}$/);
  for (const dir of [packageRoot, installerRoot, output]) assert.ok(path.isAbsolute(dir));
  process.env.AUN_LOG_INI_DISABLE = "1";
  const { AunPlugin } = require(path.join(packageRoot, "dist/src-ts/plugins/aun/index.js"));
  const { AutomaticSetup, newAgentAid } = require(path.join(installerRoot, "automatic.js"));
  const { BridgeApiError, Journal, paths, saveJson } = require(path.join(installerRoot, "common.js"));
  const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
  const ownerAid = `proof-owner-${suffix}.agentid.cn`;
  let bridgeAid = conflictAid ?? newAgentAid("bridge");
  const root = path.resolve(output), logs = [], received = [], approvals = [];
  const onlineConfig = path.join(process.env.USERPROFILE, ".agent-bridge/state/aun/config.json");
  const before = await fs.readFile(onlineConfig);
  const context = paths(path.join(root, "install"), { USERPROFILE: root, LOCALAPPDATA: path.join(root, "Local"), TMPDIR: root });
  const journal = new Journal(context), result = { sourceCommit, ownerAid, bridgeAid, conflictAid, createAttempts: [], conflicts: [], receivedOperationIds: received, approvalResults: [], passed: false };
  const plugins = [];
  async function activate(label, config) {
    const plugin = new AunPlugin({ ingress: { publish: async () => undefined } }), routes = new Map();
    const dataDir = path.join(root, label, "state");
    const start = async value => plugin.activate({ dataDir, config: value,
      logger: Object.fromEntries(["info", "warn", "error"].map(level => [level, (message, fields) => logs.push({ label, level, message, fields })])),
      managementActor: () => "local", pluginStatus: () => "ready", callPlugin: async () => ({ text: "" }),
      http: { register(route) { routes.set(`${route.method} ${route.path}`, route.handler); }, unregister() {} },
    });
    await start(config); plugins.push(plugin);
    return { plugin, async restart() {
      const saved = JSON.parse(await fs.readFile(path.join(dataDir, "config.json"), "utf8"));
      await plugin.deactivate("stop"); routes.clear(); await start(saved);
    }, async request(method, uri, body) {
      const input = (async function* () { if (body !== undefined) yield Buffer.from(JSON.stringify(body)); })();
      const response = { statusCode: 0, body: null, setHeader() {}, end(value) { this.body = JSON.parse(value); } };
      const handler = routes.get(`${method} ${uri}`); assert.ok(handler, uri); await handler(input, response);
      if (response.statusCode >= 400) {
        if (response.body?.data?.code === "AID_NAME_TAKEN") result.conflicts.push(response.body.data);
        throw new BridgeApiError(JSON.stringify(response), response.body?.data);
      }
      return response.body;
    } };
  }
  try {
    const owner = await activate("owner", { aun_path: path.join(root, "owner", "keystore") });
    const createdOwner = await owner.plugin.identity.create(ownerAid, ownerAid);
    assert.equal(createdOwner.directorySync.status, "synced", JSON.stringify(createdOwner));
    const ownerClient = owner.plugin.clients.get(ownerAid).client;
    // SDK 仅在有消息订阅时自动拉取 P2P 消息，单独订阅 ownership.request 不会启动拉取。
    ownerClient.on("message.received", () => {});
    ownerClient.on("ownership.request", request => {
      if (request.sub_aid !== bridgeAid || request.owner_aid !== ownerAid || request.requester_aid !== bridgeAid || request.action !== "bind.request") return;
      received.push(request.operation_id);
      journal.write(`测试 Owner 收到申请：AID=${bridgeAid}；Owner=${ownerAid}；operation_id=${request.operation_id}`);
      // 离开 SDK 事件回调后批准，避免阻塞同一消息队列。
      setTimeout(() => {
        const task = ownerClient.acceptOwnershipRequest(request.operation_id).then(value => { result.approvalResults.push(value); return value; });
        task.catch(error => journal.error(error)); approvals.push(task);
      }, 0);
    });
    const bridge = await activate("bridge", { aun_path: path.join(root, "bridge", "keystore") });
    const api = {
      command: argv => {
        if (argv[0] === "create") { bridgeAid = argv[1]; result.createAttempts.push(bridgeAid); }
        return bridge.request("POST", "/api/plugins/aun/commands", { protocolVersion: 1, argv });
      },
      async request(uri, method = "GET", body) {
        if (uri === "/api/plugins/aun/identities") return bridge.request(method, uri, body);
        if (uri === "/api/plugins/manager/aid") { await bridge.plugin.identity.bind("manager", body.aid, 0); return { ok: true }; }
        if (uri === "/api/plugins/manager/config") return { allowedPeers: [], allowedAgents: [] };
        if (uri === "/api/plugins/manager/start") return { ok: true };
        if (uri === "/api/plugins") return { plugins: [] };
        if (uri === "/api/agents/availability") return { agents: [] };
        throw new Error(`非预期接口：${uri}`);
      },
    };
    const ui = { signal: AbortSignal.timeout(120_000), status(message) { journal.write(message); }, progress() {}, async ask() { throw new Error("验收不应询问桌面配置"); } };
    if (conflictAid) await saveJson(path.join(context.state, "installer-onboarding.json"), { schemaVersion: 1, bridgeAid, ownerAid, generatedBridgeAid: true, agents: {}, completed: false });
    const setup = new AutomaticSetup(api, context, journal, ui, async () => undefined, conflictAid ? { ownerAid } : { bridgeAid, ownerAid });
    const state = await setup.run();
    result.bridgeAid = state.bridgeAid;
    assert.match(state.bridgeAid, /^bridge-[a-z0-9]{6}\.agentid\.cn$/);
    if (conflictAid) {
      assert.equal(result.conflicts.length, 1);
      assert.equal(result.conflicts[0].created, false);
      assert.equal(result.createAttempts[0], conflictAid);
      assert.equal(result.createAttempts.length, 2);
      assert.notEqual(state.bridgeAid, conflictAid);
    }
    assert.equal(state.completed, true); assert.ok(state.ownerRequest?.operationId);
    await Promise.all(approvals);
    assert.deepEqual(received, [state.ownerRequest.operationId], "Owner 收到的申请须与安装器回执一致");
    const text = await fs.readFile(journal.file, "utf8");
    assert.ok(text.includes(`Owner 请求已提交：AID=${bridgeAid}；Owner=${ownerAid}；operation_id=${received[0]}`));
    assert.ok(text.includes(`Owner 共识已确认：AID=${bridgeAid}；Owner=${ownerAid}；operation_id=${received[0]}`));
    await bridge.restart();
    assert.equal((await setup.run()).completed, true);
    assert.deepEqual(received, [state.ownerRequest.operationId], "续装不得重新发送 Owner 申请");
    result.operationId = received[0]; result.submittedAt = state.ownerRequest.submittedAt;
    result.maintenanceLog = journal.file; result.resumedWithoutResend = true; result.passed = true;
  } catch (error) {
    result.error = String(error); journal.error(error); throw error;
  } finally {
    for (const plugin of plugins.reverse()) await plugin.deactivate("stop");
    const after = await fs.readFile(onlineConfig);
    result.onlineConfigUnchanged = before.equals(after);
    result.onlineConfigSha256 = createHash("sha256").update(after).digest("hex");
    await fs.writeFile(path.join(root, "aun-logs.json"), JSON.stringify(logs, null, 2));
    await fs.writeFile(path.join(root, "result.json"), JSON.stringify(result, null, 2));
    assert.ok(result.onlineConfigUnchanged, "在线配置发生变化，请核对并行操作");
  }
  console.log(JSON.stringify(result, null, 2));
}
main().catch(error => { console.error(error.stack || error.message); process.exitCode = 1; });
