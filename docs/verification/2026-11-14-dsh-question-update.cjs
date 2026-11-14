// 将已提交的候选包交给现有插件升级流程，不结束 daemon 或桌面进程。
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');
const { join, dirname, resolve } = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const [root, state, id] = process.argv.slice(2);
assert.ok(root && state && ['dsh', 'dsh-chrome'].includes(id), '需要候选目录、状态目录和插件 ID');
const report = { startedAt: new Date().toISOString(), id, ok: false };
async function api(route, body) {
  const r = await fetch('http://127.0.0.1:26107' + route, { method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(180000) });
  const value = await r.json(); assert.ok(r.ok, JSON.stringify(value)); return value;
}
(async () => {
  const candidate = JSON.parse(await fs.readFile(join(root, 'candidate.json'), 'utf8'));
  const p = candidate.packages.find(p => p.id === id); assert.ok(p);
  report.sourceCommit = candidate.sourceCommit; report.version = p.version;
  const archive = join(root, p.filename);
  assert.equal('sha512-' + createHash('sha512').update(await fs.readFile(archive)).digest('base64'), p.integrity);
  const before = (await api('/api/plugins')).plugins.find(p => p.id === id);
  assert.ok(before); report.before = { version: before.version, status: before.status };
  await fs.cp(before.path, join(root, 'before-' + id), { recursive: true, errorOnExist: true, force: false });
  const cache = join(state, 'downloads', p.name, p.version);
  assert.equal(existsSync(cache), false, '候选缓存已存在，请检查上次升级结果');
  if (process.platform === 'win32') {
    const cli = join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
    execFileSync(process.execPath, [cli, 'install', '--prefix', cache, '--no-save', '--ignore-scripts', '--no-audit', '--no-fund', archive], { windowsHide: true, stdio: 'pipe' });
  } else execFileSync('npm', ['install', '--prefix', cache, '--no-save', '--ignore-scripts', '--no-audit', '--no-fund', archive], { stdio: 'pipe' });
  const directory = join(cache, 'node_modules', p.name);
  const manifest = require(join(directory, 'plugin.json'));
  const Plugin = require(resolve(directory, manifest.entry)).default;
  assert.equal(new Plugin().manifest.version, p.version);
  const digest = path => fs.readFile(join(path, 'dist/src-ts/plugins/dsh/cdp-client.js')).then(data => createHash('sha256').update(data).digest('hex'));
  assert.equal(await digest(directory), p.cdpSha256);
  const updated = (await api(`/api/plugins/${id}/update`, { packageName: p.name, version: p.version })).plugin;
  assert.equal(updated.version, p.version); assert.equal(updated.status, 'ready');
  assert.equal(await digest(updated.path), p.cdpSha256);
  report.runningPath = updated.path; report.health = await api('/api/health'); report.ok = true;
})().catch(e => { report.error = e.stack || String(e); process.exitCode = 1; })
  .finally(async () => { report.finishedAt = new Date().toISOString(); await fs.writeFile(join(root, id + '-update.json'), JSON.stringify(report, null, 2)); console.log(JSON.stringify(report)); });
