// Windows 真机验收：部署豆包新入口兼容候选，核验完整包、配置与后台健康。
// 用法：node 本脚本 <deploy|rollback> <验收目录>；目录预置 candidate 及 artifact.json。
const fs = require("node:fs/promises"), path = require("node:path"), assert = require("node:assert/strict");
const { createHash, randomUUID } = require("node:crypto");
const root = path.resolve(process.argv[3] || "."), mode = process.argv[2];
const install = ["agent-bridge-aun", "mu-agent-bridge"].map(name => path.join(process.env.LOCALAPPDATA, name))
  .find(directory => require("node:fs").existsSync(path.join(directory, "node/common.js")));
assert.ok(install, "未找到桌面安装目录");
const state = path.join(process.env.USERPROFILE, ".agent-bridge", "state");
const live = path.join(state, "npm/agent-bridge-doubao/node_modules/agent-bridge-doubao");
const prefix = path.resolve(live, "../..");
const candidate = path.join(root, "candidate"), backup = path.join(root, "original-package");
process.env.NODE_PATH = [path.join(live, "node_modules"), path.dirname(live), process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
require("node:module").Module._initPaths();
const read = async file => JSON.parse((await fs.readFile(file, "utf8")).replace(/^\uFEFF/, ""));
const sha = value => createHash("sha256").update(value).digest("hex");
const save = (file, value) => fs.writeFile(path.join(root, file), JSON.stringify(value, null, 2) + "\n");
async function api(route, body) {
  const address = await read(path.join(state, "daemon-address.json"));
  const response = await fetch(`http://127.0.0.1:${address.port}${route}`, {
    ...(body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(120000),
  });
  const result = await response.json();
  assert.ok(response.ok, `后台接口失败：${route}，HTTP ${response.status}，${result.error || ""}`);
  return result;
}
async function digest(directory) {
  const entries = [];
  async function walk(relative = "") {
    for (const entry of await fs.readdir(path.join(directory, relative), { withFileTypes: true })) {
      if (relative === "node_modules/" && entry.name === ".bin") continue;
      const file = relative + entry.name;
      if (entry.isDirectory()) await walk(file + "/");
      else { assert.ok(entry.isFile(), "候选含不支持的文件类型"); entries.push([file, sha(await fs.readFile(path.join(directory, file)))]); }
    }
  }
  await walk();
  entries.sort((a, b) => a[0].localeCompare(b[0], "en-US"));
  return sha(JSON.stringify(entries));
}
async function snapshot() {
  assert.equal((await api("/api/health")).status, "ok");
  const plugins = (await api("/api/plugins")).plugins;
  const plugin = plugins.find(item => item.id === "doubao");
  assert.equal(plugin.status, "ready"); assert.equal(path.resolve(plugin.path), live);
  return { pid: (await read(path.join(state, "daemon-address.json"))).pid, version: plugin.version,
    config: await fs.readFile(path.join(state, "doubao/config.json")).then(sha, error => { if (error.code === "ENOENT") return null; throw error; }),
    others: plugins.filter(item => item.id !== "doubao").map(({ id, version, status }) => ({ id, version, status })), package: await digest(live),
    dependencies: await fs.access(path.join(live, "node_modules")).then(() => digest(path.join(live, "node_modules")), () => null) };
}
async function deploy() {
  const artifact = await read(path.join(root, "artifact.json")), before = await snapshot();
  assert.equal(await digest(candidate), artifact.packageDigest);
  for (const file of ["package.json", "plugin.json"]) assert.equal((await read(path.join(candidate, file))).version, artifact.version);
  const entry = require(path.join(candidate, "dist/src-ts/plugins/doubao/index.js"));
  assert.equal(new entry.default().manifest.version, artifact.version);
  assert.equal(await fs.access(backup).then(() => true, () => false), false, "备份已存在，拒绝覆盖");
  await fs.cp(prefix, backup, { recursive: true });
  const cache = path.join(state, "downloads/agent-bridge-doubao", artifact.version);
  assert.equal(await fs.access(cache).then(() => true, () => false), false, "升级缓存已存在，拒绝覆盖");
  await fs.cp(prefix, cache, { recursive: true });
  const staged = path.join(cache, "node_modules/agent-bridge-doubao");
  for (const file of await fs.readdir(staged)) if (file !== "node_modules") await fs.rm(path.join(staged, file), { recursive: true, force: true });
  await fs.cp(candidate, staged, { recursive: true });
  assert.equal(await digest(staged), artifact.packageDigest);
  await save("deploy.json", { artifact, before, passed: false });
  try {
    await api("/api/plugins/doubao/update", { packageName: "agent-bridge-doubao", version: artifact.version });
    const after = await snapshot();
    assert.equal(after.version, artifact.version); assert.equal(after.package, artifact.packageDigest);
    assert.equal(after.pid, before.pid); assert.equal(after.config, before.config); assert.deepEqual(after.others, before.others);
    assert.equal(after.dependencies, before.dependencies);
    await save("deploy.json", { artifact, before, after, passed: true, at: new Date().toISOString() });
    console.log(JSON.stringify({ deployed: true, version: after.version, sourceCommit: artifact.sourceCommit, packageDigest: after.package }));
  } catch (error) {
    if ((await snapshot()).package !== before.package) await rollback();
    throw error;
  }
}
async function rollback() {
  const record = await read(path.join(root, "deploy.json"));
  const cache = path.join(state, "downloads/agent-bridge-doubao", record.before.version);
  assert.equal(await fs.access(cache).then(() => true, () => false), false, "回滚缓存已存在，拒绝覆盖");
  await fs.cp(backup, cache, { recursive: true });
  await api("/api/plugins/doubao/update", { packageName: "agent-bridge-doubao", version: record.before.version });
  const after = await snapshot(); assert.equal(after.package, record.before.package); assert.equal(after.version, record.before.version);
  console.log(JSON.stringify({ rolledBack: true }));
}
(async () => {
  assert.equal(process.platform, "win32"); await fs.mkdir(root, { recursive: true });
  if (mode === "deploy") await deploy(); else if (mode === "rollback") await rollback(); else throw new Error("需要 deploy 或 rollback");
})().catch(error => { console.error(JSON.stringify({ passed: false, error: error.message, stack: error.stack })); process.exitCode = 1; });
