// 隔离后台只读采集已连接的桌面，跳过未安装、停用或断连的目标，不启动或重启应用。
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');

async function main() {
  const args = Object.fromEntries(process.argv.slice(2).map(value => {
    const at = value.indexOf('='); assert.ok(at > 2, '参数使用 --名称=值');
    return [value.slice(2, at), value.slice(at + 1)];
  }));
  assert.equal(process.platform, 'win32');
  const root = path.resolve(args['candidate-dir']), output = path.resolve(args['output-dir']);
  const build = JSON.parse(await fs.readFile(path.join(root, 'dist/src-ts/build-source.json'), 'utf8'));
  assert.equal(build.dirty, false);
  const { PluginManager } = require(path.join(root, 'dist/src-ts/plugin-manager.js'));
  const base = `http://127.0.0.1:${Number(args['control-port'] || 26107)}`;
  const api = async route => {
    const response = await fetch(base + route, { signal: AbortSignal.timeout(5000) });
    assert.ok(response.ok, `${route}: ${response.status}`); return response.json();
  };
  const residents = (await api('/api/plugins')).plugins;
  const pluginsDir = path.join(output, 'plugins'), stateDir = path.join(output, 'state');
  await fs.mkdir(pluginsDir, { recursive: true });
  const results = [], manager = new PluginManager({ pluginsDir, stateDir });
  const result = { host: os.hostname(), sourceCommit: build.commit, startedAt: new Date().toISOString(), publicReads: 0, publicWrites: 0, results };
  manager.desktopLayouts.options.port = () => ({ readPublic: async () => { result.publicReads++; throw new Error('只读本地验收禁止下载'); }, publish: async () => { result.publicWrites++; throw new Error('禁止上传'); } });
  const names = { qwenwork: ['QwenworkPlugin', 'QwenCdpClient'], workbuddy: ['WorkbuddyPlugin', 'WorkbuddyCdpClient'], doubao: ['DoubaoPlugin', 'DoubaoCdpClient'], dsh: ['DshPlugin', 'DshCdpClient'], 'dsh-chrome': ['DshChromePlugin', 'DshCdpClient'], zcode: ['ZcodePlugin', 'ZcodeCdpClient'], chatgpt: ['ChatgptPlugin', 'ChatgptCdpClient'], 'feishu-desktop': ['FeishuDesktopPlugin'] };
  try {
    // 先检查实际交付的辅助功能驱动语法；无需打开或操作飞书窗口。
    const driver = path.join(root, 'dist/src-ts/plugins/feishu-desktop/ui-driver.ps1').replace(/'/g, "''");
    const command = `$source=[IO.File]::ReadAllText('${driver}',[Text.Encoding]::UTF8);$e=$null;$t=$null;[void][System.Management.Automation.Language.Parser]::ParseInput($source,[ref]$t,[ref]$e);if($e.Count){$e|ForEach-Object{$_.Message};exit 1}`;
    const parsed = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], { encoding: 'utf8' });
    assert.equal(parsed.status, 0, parsed.stdout + parsed.stderr);
    result.uiaDriverSyntax = 'passed';
    for (const [id, [Plugin, Client]] of Object.entries(names)) {
      const resident = residents.find(item => item.id === id);
      if (!resident || resident.status !== 'ready') { results.push({ id, status: 'skipped', reason: !resident ? '未安装' : `常驻状态 ${resident.status}` }); continue; }
      const health = await api(`/api/plugins/${id}/health`);
      const port = health.details?.port ?? health.details?.cdpPort;
      if (health.status !== 'ready' || Client && !Number.isSafeInteger(port)) { results.push({ id, status: 'skipped', reason: health.message || '未取得已连接 CDP 端口' }); continue; }
      const directory = path.join(pluginsDir, id); await fs.mkdir(directory);
      const entry = path.join(root, 'dist/src-ts/plugins', id, 'index.js');
      const clientEntry = path.join(root, 'dist/src-ts/plugins', id === 'dsh-chrome' ? 'dsh' : id, id === 'feishu-desktop' ? 'client.js' : 'cdp-client.js');
      const clientOptions = { port, ...(id === 'dsh-chrome' ? { pageUrlPrefix: 'http://100.103.16.41:64220/' } : {}) };
      // 飞书正常 connect 会选择侧栏，验收入口只允许读取当前页面。
      const make = Client ? `new P.${Plugin}({client:new C.${Client}(${JSON.stringify(clientOptions)})})`
        : `new P.${Plugin}(new C.FeishuDesktopClient((operation,params,signal)=>{if(!['open','snapshot','inspect-layout','probe-layout'].includes(operation))throw Error('只读验收禁止操作窗口');return C.windowsTransport(operation==='open'?'snapshot':operation,params,signal)}))`;
      await fs.writeFile(path.join(directory, 'plugin.json'), JSON.stringify({ id, version: resident.version, entry: 'index.js', apiVersion: '1', capabilities: ['chat'] }));
      await fs.writeFile(path.join(directory, 'index.js'), `const P=require(${JSON.stringify(entry)});const C=require(${JSON.stringify(clientEntry)});module.exports=()=>${id === 'doubao' ? `new P.${Plugin}(new C.${Client}(${JSON.stringify(clientOptions)}))` : make};`);
      await manager.discover();
      await manager.saveConfig(id, { autoStart: false, cdpPort: port, ...(id === 'workbuddy' ? { transport: 'cdp', dailyPoints: false } : {}) });
      try {
        await manager.start(id);
        const file = path.join(stateDir, id, 'desktop-layouts/local.json');
        const profile = JSON.parse(await fs.readFile(file, 'utf8'));
        assert.equal(profile.identity.pluginId, id);
        const before = (await fs.stat(file)).mtimeMs;
        assert.equal((await manager.desktopLayouts.prepareLocal(id)).status, 'ready');
        assert.equal((await fs.stat(file)).mtimeMs, before);
        results.push({ id, status: 'passed', identity: profile.identity, controls: profile.controls, generatedAtStartup: true, unchangedReused: true });
      } catch (error) {
        const check = await manager.desktopLayouts.prepareLocal(id).catch(failure => ({ reason: failure.message }));
        results.push({ id, status: 'blocked', reason: check.reason || error.message });
      }
      finally { await manager.stop(id, 'reload'); }
      const after = (await api('/api/plugins')).plugins.find(item => item.id === id);
      assert.equal(after.path, resident.path); assert.equal(after.version, resident.version); assert.equal(after.status, resident.status);
    }
    assert.equal(result.publicReads, 0); assert.equal(result.publicWrites, 0);
  } finally {
    manager.desktopLayouts.close();
    result.finishedAt = new Date().toISOString();
    await fs.writeFile(path.join(output, 'result.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
    console.log(JSON.stringify(result));
  }
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
