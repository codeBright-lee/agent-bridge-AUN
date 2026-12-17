// .246 隔离验收：连接真实 DSH，仅断开验收客户端自己的 CDP 连接，不发送消息或重启桌面。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { join, resolve } = require("node:path");

const candidate = resolve(process.argv[2]);
const root = resolve(process.argv[3]);
const sourceCommit = process.argv[4];
const { PluginManager } = require(join(candidate, "dist/src-ts/plugin-manager.js"));
const { ControlServer } = require(join(candidate, "dist/src-ts/control-server.js"));
let manager, server;
const report = { sourceCommit, isolated: true, ok: false, checks: [] };

async function main() {
  // 目录必须全新，防止覆盖已有验收记录或在线数据。
  await fs.mkdir(root);
  process.chdir(root);
  const token = (await fs.readFile(join(process.env.USERPROFILE, ".agent-bridge/token.txt"), "utf8")).trim();
  const online = async path => {
    const response = await fetch(`http://127.0.0.1:26107${path}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
    assert.equal(response.status, 200, `在线接口失败：${path}`);
    return response.json();
  };
  const before = await online("/api/plugins/dsh/health");
  assert.equal(before.status, "ready", "真实 DSH 必须先处于就绪状态");
  assert.ok(Number.isInteger(before.details?.port), "必须从在线健康接口获取实际端口");
  const config = await online("/api/plugins/dsh/config");
  const directory = join(root, "plugins/dsh");
  await fs.mkdir(directory, { recursive: true });
  const manifest = JSON.parse(await fs.readFile(join(candidate, "packages/dsh/plugin.json"), "utf8"));
  await fs.writeFile(join(directory, "plugin.json"), JSON.stringify({ ...manifest, entry: "entry.cjs" }));
  await fs.copyFile(join(candidate, "plugins/dsh/config.schema.json"), join(directory, manifest.configSchema));
  await fs.writeFile(join(directory, "entry.cjs"), `module.exports=require(${JSON.stringify(join(candidate, "dist/src-ts/plugins/dsh/index.js"))});`);
  manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
  await manager.discover();
  assert.deepEqual(manager.list().map(item => item.id), ["dsh"], "隔离验收不应加载无关插件");
  await manager.saveConfig("dsh", { executablePath: config.executablePath, autoStart: false, cdpPort: before.details.port });
  await manager.start("dsh", { automatic: true });
  server = new ControlServer({ manager, host: "127.0.0.1", port: 0 });
  const address = await server.start();
  const availability = async () => {
    const response = await fetch(`http://127.0.0.1:${address.port}/api/agents/availability`, { signal: AbortSignal.timeout(10_000) });
    assert.equal(response.status, 200);
    return (await response.json()).agents.find(agent => agent.id === "dsh");
  };
  assert.equal((await availability()).available, true);
  report.checks.push("真实 CDP 已连接时，可用性接口返回可用");
  const client = manager.get("dsh").instance.client;
  assert.ok(client?.connected());
  client.close();
  const offline = await availability();
  assert.equal(offline.available, false);
  assert.match(offline.reason, /CDP/);
  assert.equal(offline.status, "ready", "连接离线不得销毁插件生命周期");
  report.offlineReason = offline.reason;
  report.checks.push("自身 CDP 连接断开后，插件保持已加载，接口显示离线原因");
  await client.connect();
  assert.equal((await availability()).available, true);
  report.checks.push("重新连接真实 CDP 后，可用性恢复");
  assert.equal((await online("/api/plugins/dsh/health")).status, "ready");
  report.checks.push("原在线后台与 DSH 仍就绪");
}

main().then(() => { report.ok = true; }).catch(error => {
  report.error = error.stack;
  process.exitCode = 1;
}).finally(async () => {
  if (manager?.get("dsh")?.instance) await manager.stop("dsh", "reload");
  manager?.desktopLayouts.close();
  await server?.stop();
  await manager?.logs.flush();
  // root 创建失败时不写入可能已经存在的目录。
  if (manager) await fs.writeFile(join(root, "result.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
});
