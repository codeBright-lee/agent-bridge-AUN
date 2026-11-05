const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { mkdir, writeFile } = require("node:fs/promises");
const { createRequire } = require("node:module");
const { join, resolve } = require("node:path");

const root = resolve(process.argv[2]);
const dataDir = resolve(process.argv[3]);
const aid = "sdk31-246-100932.agentid.cn";
const pluginRoot = join(root, "node_modules", "agent-bridge-aun");
const load = createRequire(join(pluginRoot, "package.json"));
const { AunPlugin } = load(join(pluginRoot, "dist/src-ts/plugins/aun/index.js"));
const routes = new Map();
const report = { host: require("node:os").hostname(), aid, startedAt: new Date().toISOString(), steps: [] };

function request(argv) {
  const body = JSON.stringify({ protocolVersion: 1, argv });
  const stream = (async function* () { yield Buffer.from(body); })();
  Object.assign(stream, { socket: { remoteAddress: "127.0.0.1" } });
  const response = Object.assign(new EventEmitter(), {
    statusCode: 0,
    writableEnded: false,
    body: undefined,
    setHeader() {},
    end(value) { this.writableEnded = true; this.body = JSON.parse(value); },
  });
  return { stream, response };
}

(async () => {
  await mkdir(dataDir, { recursive: true });
  const plugin = new AunPlugin({ ingress: { async publish() {} } });
  await plugin.activate({
    dataDir,
    config: { aun_path: join(require("node:os").homedir(), ".evolcore"), bindings: { [aid]: "workbuddy" } },
    logger: { info(message, fields) { report.steps.push({ level: "info", message, fields }); }, warn(message, fields) { report.steps.push({ level: "warn", message, fields }); }, error(message, fields) { report.steps.push({ level: "error", message, fields }); } },
    pluginStatus: id => id === "workbuddy" ? "ready" : undefined,
    callPlugin: async () => ({ text: "" }),
    http: { register(route) { routes.set(`${route.method} ${route.path}`, route.handler); return () => undefined; }, unregister() {} },
  });
  try {
    const { stream, response } = request(["repair-old-aids"]);
    await routes.get("POST /api/plugins/aun/commands")(stream, response);
    assert.equal(response.statusCode, 200, JSON.stringify(response.body));
    assert.equal(response.body.ok, true, JSON.stringify(response.body));
    assert.equal(response.body.data.scanned, 1, JSON.stringify(response.body));
    assert.equal(response.body.data.failed, 0, JSON.stringify(response.body));
    assert.equal(response.body.data.results[0].aid, aid);
    assert.equal(response.body.data.results[0].status, "repaired", JSON.stringify(response.body));
    assert.equal(response.body.data.results[0].directorySync.status, "synced", JSON.stringify(response.body));
    report.response = response.body;
    report.success = true;
  } catch (error) {
    report.success = false;
    report.error = String(error.stack || error);
    process.exitCode = 1;
  } finally {
    await plugin.deactivate("stop");
    report.finishedAt = new Date().toISOString();
    await writeFile(join(dataDir, "result.json"), `${JSON.stringify(report, null, 2)}\n`);
    console.log(JSON.stringify({ success: report.success, response: report.response, error: report.error }));
  }
})();
