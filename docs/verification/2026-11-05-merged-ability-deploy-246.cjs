// 指定测试机的候选包预检和插件升级，不结束 daemon 或桌面进程。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { existsSync } = require("node:fs");
const { createHash } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { createRequire } = require("node:module");
const { join, dirname, resolve, isAbsolute } = require("node:path");

const root = process.argv[2];
assert.ok(root && isAbsolute(root), "必须提供测试目录的绝对路径");
const action = process.argv[3] || "prepare";
const state = join(process.env.APPDATA, "agent-bridge", "state");
const base = "http://127.0.0.1:26107";
const incoming = join(root, "incoming");
const desktopSnapshot = () => JSON.parse(execFileSync("powershell.exe", ["-NoProfile", "-Command", "[Console]::OutputEncoding=[Text.UTF8Encoding]::new(); @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -match '(?i)Doubao|Qwen|千问|通义|WorkBuddy|CodeBuddy|DeepSeek|ZCode|ChatGPT|Codex|\\\\dsh' } | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath) | ConvertTo-Json -Compress"], { encoding: "utf8", windowsHide: true }) || "[]");
const request = async (route, body) => {
  const response = await fetch(base + route, { method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10 * 60_000) });
  const value = await response.json();
  if (!response.ok) throw new Error(`${route} HTTP ${response.status}: ${JSON.stringify(value)}`);
  return value;
};
async function digest(directory) {
  const entries = [];
  async function walk(current, relative = "") {
    for (const item of await fs.readdir(current, { withFileTypes: true })) {
      const name = relative ? `${relative}/${item.name}` : item.name;
      // npm 的命令链接随系统生成，包内容仍逐文件核对。
      if (item.name === ".bin" && current.endsWith("node_modules")) continue;
      if (item.isDirectory()) await walk(join(current, item.name), name);
      else if (item.isFile()) entries.push([name, createHash("sha256").update(await fs.readFile(join(current, item.name))).digest("hex")]);
      else throw new Error(`包内存在不支持的文件类型：${name}`);
    }
  }
  await walk(directory);
  entries.sort(([a], [b]) => a.localeCompare(b, "en"));
  return { files: entries.length, sha256: createHash("sha256").update(JSON.stringify(entries)).digest("hex") };
}
async function main() {
  const candidates = JSON.parse(await fs.readFile(join(incoming, "candidates.json"), "utf8"));
  if (action === "prepare") {
    const beforeDir = join(root, "before");
    assert.equal(existsSync(beforeDir), false, "备份已存在，不能覆盖");
    await fs.mkdir(beforeDir, { recursive: true });
    const before = { plugins: (await request("/api/plugins")).plugins, desktops: desktopSnapshot(), policy: await request("/api/update-policy"), at: new Date().toISOString() };
    await fs.writeFile(join(beforeDir, "state.json"), JSON.stringify(before, null, 2));
    for (const id of [...candidates.packages.map(p => p.id), "aun"]) {
      const old = before.plugins.find(p => p.id === id);
      if (old && id !== "aun") await fs.cp(old.path, join(beforeDir, id), { recursive: true });
      const config = join(state, id, "config.json");
      if (existsSync(config)) await fs.copyFile(config, join(beforeDir, `${id}-config.json`));
    }
    const npmCli = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
    assert.ok(existsSync(npmCli), "未找到当前 Node 配套的 npm CLI");
    const checks = [];
    for (const candidate of candidates.packages) {
      const archive = join(incoming, candidate.filename);
      assert.equal("sha512-" + createHash("sha512").update(await fs.readFile(archive)).digest("base64"), candidate.integrity, `${candidate.id} 上传完整性不一致`);
      const prefix = join(state, "downloads", candidate.name, candidate.version);
      assert.equal(existsSync(prefix), false, "候选缓存已存在，不能覆盖");
      execFileSync(process.execPath, [npmCli, "install", "--prefix", prefix, "--offline", "--no-save", "--ignore-scripts", "--no-audit", "--no-fund", archive], { encoding: "utf8", windowsHide: true, timeout: 120_000 });
      const directory = join(prefix, "node_modules", candidate.name);
      const load = createRequire(join(directory, "package.json"));
      const meta = load("./package.json");
      const manifest = load("./plugin.json");
      const instance = new (load(resolve(directory, manifest.entry)).default)();
      assert.equal(meta.version, candidate.version);
      assert.equal(instance.manifest.version, candidate.version);
      if (meta.mabVerification) assert.equal(meta.mabVerification.sourceCommit, candidates.sourceCommit);
      if (!["abweb", "personal-assistant", "claude-cli", "codex-cli"].includes(candidate.id)) {
        assert.deepEqual(instance.abilities.map(a => a.definition.path), ["agent/status/readiness"]);
        load(resolve(directory, "dist/src-ts/plugins", candidate.id, "ability/generated/index.js"));
      }
      const actual = await digest(directory);
      assert.deepEqual(actual, candidate.installedDigest, `${candidate.id} 安装文件与本机隔离包不一致`);
      checks.push({ id: candidate.id, version: candidate.version, ...actual });
      console.log(JSON.stringify({ prepared: candidate.id, version: candidate.version }));
    }
    await fs.writeFile(join(root, "prepared.json"), JSON.stringify({ sourceCommit: candidates.sourceCommit, checks, at: new Date().toISOString() }, null, 2));
    return;
  }
  assert.equal(action, "upgrade", "仅支持 prepare 或 upgrade");
  const prepared = JSON.parse(await fs.readFile(join(root, "prepared.json"), "utf8"));
  assert.equal(prepared.sourceCommit, candidates.sourceCommit);
  const result = { sourceCommit: candidates.sourceCommit, startedAt: new Date().toISOString(), plugins: [] };
  for (const id of candidates.packages.filter(candidate => !candidate.activationDeferred).map(candidate => candidate.id)) {
    const candidate = candidates.packages.find(p => p.id === id);
    try {
      const updated = (await request(`/api/plugins/${id}/update`, { packageName: candidate.name, version: candidate.version })).plugin;
      assert.equal(updated.version, candidate.version);
      assert.equal(updated.status, "ready", `${id} 升级后必须就绪`);
      assert.deepEqual(await digest(updated.path), candidate.installedDigest);
      result.plugins.push({ id, version: updated.version, status: updated.status, integrityMatched: true });
    } catch (error) {
      result.plugins.push({ id, error: error.message, actual: (await request("/api/plugins")).plugins.find(p => p.id === id) });
      if (id !== "chatgpt") throw error;
    } finally {
      result.desktopsAfter = desktopSnapshot();
      await fs.writeFile(join(root, "upgrade-result.json"), JSON.stringify(result, null, 2));
      console.log(JSON.stringify(result.plugins.at(-1)));
    }
  }
  result.health = await request("/api/health");
  result.finishedAt = new Date().toISOString();
  await fs.writeFile(join(root, "upgrade-result.json"), JSON.stringify(result, null, 2));
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
