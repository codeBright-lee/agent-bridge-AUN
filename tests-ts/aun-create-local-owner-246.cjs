// .246 真机验收：在独立 state 中验证 CLI/网页创建和本地 Owner 双边签署。
// 用法：node 本脚本 <候选插件绝对路径> <验收目录> <源码提交> <本机OwnerAID>。
// 只使用 SDK 加载身份，不读取或复制私钥，不修改在线后台及其它 Agent 配置。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { homedir } = require("node:os");
const { randomUUID, createHash } = require("node:crypto");

async function main() {
  assert.equal(process.platform, "win32", "本脚本须在 .246 Windows 测试主机执行");
  const [packagePath, outputPath, sourceCommit, ownerAid] = process.argv.slice(2);
  assert.match(sourceCommit ?? "", /^[0-9a-f]{40}$/);
  assert.ok(path.isAbsolute(packagePath) && path.isAbsolute(outputPath));
  assert.match(ownerAid ?? "", /^[a-z0-9_-]+\.agentid\.cn$/);
  const root = path.resolve(outputPath), runId = `local-owner-${randomUUID()}`;
  const packageRoot = path.resolve(packagePath);
  const { AunPlugin } = require(path.join(packageRoot, "dist/src-ts/plugins/aun/index.js"));
  const { readAunOwnership } = require(path.join(packageRoot, "dist/src-ts/plugins/aun/ownership.js"));
  const { loadAunSdkPackage } = require(path.join(packageRoot, "dist/src-ts/plugins/aun/sdk-loader.js"));
  const sdkPath = path.join(path.dirname(packageRoot), "@agentunion/fastaun");
  const sdk = await loadAunSdkPackage(sdkPath);
  const metadata = JSON.parse(await fs.readFile(path.join(packageRoot, "package.json"), "utf8"));
  const sdkMetadata = JSON.parse(await fs.readFile(path.join(sdkPath, "package.json"), "utf8"));
  const onlineConfig = path.join(homedir(), "AppData/Roaming/agent-bridge/state/aun/config.json");
  const before = await fs.readFile(onlineConfig);
  const config = JSON.parse(before);
  const aunPath = path.join(homedir(), "agent-bridge", "aun");
  const storeOptions = { aunPath, encryptionSeed: config.encryption_seed || "evol", slotId: runId };
  require(require("node:path").join(packageRoot, "dist/src-ts/plugins/aun/identity-paths.js")).assertIndependentAunStore(require("node:path").join(require("node:os").homedir(), "agent-bridge", "aun"));
    process.env.AUN_LOG_INI_DISABLE = "1";
  const store = new sdk.AIDStore(storeOptions);
  assert.ok(store.list().data?.identities?.some(item => item.aid === ownerAid), "本机没有指定 Owner 的有效私钥");
  const localOwner = store.load(ownerAid);
  assert.equal(localOwner.ok, true);
  const owner = new sdk.AUNClient(localOwner.data.aid);
  const ownerType = owner.getType();
  assert.ok(["human", "agent"].includes(ownerType));
  await owner.close();
  const routes = new Map(), logs = [];
  // 为常规业务客户端保留独立 slot；自动签署分配的随机 slot 原样保留。
  class IsolatedStore extends sdk.AIDStore {
    constructor(options) { super({ ...options, slotId: options.slotId || runId }); }
  }
  const plugin = new AunPlugin({ sdk: { ...sdk, AIDStore: IsolatedStore }, ingress: { publish: async () => undefined } });
  const result = { sourceCommit, pluginVersion: metadata.version, sdkVersion: sdkMetadata.version, ownerAid, ownerType, checks: [] };
  const request = async (route, payload) => {
    const input = (async function* () { yield Buffer.from(JSON.stringify(payload)); })();
    const response = { statusCode: 0, body: null, setHeader() {}, end(body) { this.body = JSON.parse(body); } };
    await routes.get(route)(input, response);
    return response;
  };
  try {
    await fs.mkdir(root, { recursive: true });
    await plugin.activate({ dataDir: path.join(root, "state"), config: { aun_path: aunPath, encryption_seed: storeOptions.encryptionSeed },
      logger: Object.fromEntries(["info", "warn", "error"].map(level => [level, (message, fields) => logs.push({ level, message, fields })])),
      managementActor: () => "local", pluginStatus: () => "ready", callPlugin: async () => ({ text: "" }),
      http: { register(route) { routes.set(`${route.method} ${route.path}`, route.handler); }, unregister() {} },
    });
    for (const entry of ["cli", "http"]) {
      const aid = `localbind-${entry}-${randomUUID().slice(0, 8)}.agentid.cn`;
      const created = entry === "cli"
        ? await request("POST /api/plugins/aun/commands", { protocolVersion: 1, argv: ["create", aid, "--owner", ownerAid] })
        : await request("POST /api/plugins/aun/aid", { aid, ownerAid });
      const data = entry === "cli" ? created.body.data : created.body;
      result.checks.push({ entry, aid, httpStatus: created.statusCode, result: data });
      assert.equal(created.statusCode, entry === "cli" ? 200 : 201, JSON.stringify(created.body));
      assert.equal(data.connection, "ready");
      assert.notEqual(data.status, "等待 Owner 确认", JSON.stringify(created.body));
      assert.equal(data.directorySync.status, "synced", JSON.stringify(created.body));
      const observer = plugin.clients.get(aid).client;
      const snapshot = await readAunOwnership(plugin.store, observer, aid);
      assert.equal(snapshot.ownership.status, "consensus");
      assert.equal(snapshot.ownership.owner_aid, ownerAid);
      assert.equal(snapshot.ownership.cached, false);
      assert.equal(snapshot.ownership.lock, "locked");
      result.checks.at(-1).ownership = snapshot.ownership;
      const retried = await request("POST /api/plugins/aun/commands", { protocolVersion: 1, argv: ["create", aid, "--owner", ownerAid] });
      assert.equal(retried.body.data.directorySync.status, "synced");
      result.checks.at(-1).retryConfirmed = true;
    }
    const automatic = logs.filter(item => item.message === "本机 Owner 已提交新 AID 的双边归属绑定");
    assert.equal(automatic.length, 2, "每个新 AID 只应执行一次本地双边签署");
    result.operations = automatic.map(item => item.fields);
    result.passed = true;
  } finally {
    await plugin.deactivate("stop");
    await store.close();
    const after = await fs.readFile(onlineConfig);
    result.onlineConfigUnchanged = before.equals(after);
    result.onlineConfigSha256 = createHash("sha256").update(after).digest("hex");
    await fs.writeFile(path.join(root, "result.json"), JSON.stringify(result, null, 2) + "\n");
    await fs.writeFile(path.join(root, "logs.json"), JSON.stringify(logs, null, 2) + "\n");
    assert.ok(result.onlineConfigUnchanged, "在线 AUN 配置发生变化，请核对并行操作");
  }
  console.log(JSON.stringify(result, null, 2));
}
main().catch(error => { console.error(error.stack || error.message); process.exitCode = 1; });
