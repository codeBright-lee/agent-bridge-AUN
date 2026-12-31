// .246 真实页面验收：只断开本脚本自建连接，原任务、正式连接和桌面进程保持原状。
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { homedir } = require('node:os');
const { createHash } = require('node:crypto');
const read = async file => JSON.parse(await fs.readFile(file, 'utf8'));
async function main() {
  assert.equal(process.platform, 'win32');
  const [artifacts, output] = process.argv.slice(2);
  assert.ok(artifacts && output, '需要冻结归档目录和报告路径');
  const manifest = await read(join(artifacts, 'manifest.json'));
  const user = join(homedir(), '.agent-bridge'), paths = await read(join(user, 'paths.json'));
  const core = resolve(paths.cli, '../../..');
  assert.equal((await read(join(core, 'dist/src-ts/build-source.json'))).commit, manifest.sourceCommit);
  const { DesktopProcessManager } = require(join(core, 'dist/src-ts/desktop-process-manager.js'));
  const { windowsDesktopEndpointIdentity, findWindowsExecutable } = require(join(core, 'dist/src-ts/plugins/desktop-launch.js'));
  const token = (await fs.readFile(join(user, 'token.txt'), 'utf8')).trim();
  const api = async route => {
    const response = await fetch('http://127.0.0.1:26107' + route, { headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(15000) });
    assert.ok(response.ok, route); return response.json();
  };
  const listed = (await api('/api/plugins')).plugins;
  const report = { sourceCommit: manifest.sourceCommit, startedAt: new Date().toISOString(), plugins: [], ok: false };
  const adapters = [['doubao', 'DoubaoCdpClient', 'Doubao.exe'], ['workbuddy', 'WorkbuddyCdpClient', 'WorkBuddy.exe'], ['dsh', 'DshCdpClient', 'DeepSeek Harness.exe'], ['zcode', 'ZcodeCdpClient', 'ZCode.exe'], ['chatgpt', 'ChatgptCdpClient', 'ChatGPT.exe'], ['qwenwork', 'QwenCdpClient', 'QwenWorkCN.exe']];
  try {
    for (const [id, name, executableName] of adapters) {
      try {
      const installed = listed.find(item => item.id === id);
      if (!installed) { report.plugins.push({ id, skipped: '未安装' }); continue; }
      const health = await api(`/api/plugins/${id}/health`), config = await api(`/api/plugins/${id}/config`);
      assert.equal(health.status, 'ready', `${id} 正式插件未就绪`);
      const port = health.details?.port ?? health.details?.cdpPort;
      assert.ok(Number.isInteger(port) && port > 0 && port <= 65535, `${id} 缺少实际端口`);
      const executable = await findWindowsExecutable(executableName, config.executablePath);
      assert.ok(executable, `${id} 无法定位原桌面程序`);
      const controller = new AbortController(), runtime = new DesktopProcessManager().forPlugin(controller.signal, () => {});
      const original = await windowsDesktopEndpointIdentity(executable, port, controller.signal);
      let transport, connections = 0;
      const Client = require(join(installed.path, `dist/src-ts/plugins/${id}/cdp-client.js`))[name];
      const client = new Client({ port, timeoutMs: 10000, connectionTimeoutMs: 10000, windowsExecutable: () => executable,
        createCdp: options => transport = runtime.createCdp({ ...options, webSocket: url => { connections++; return options.webSocket ? options.webSocket(url) : new WebSocket(url); } }),
      });
      try {
        await client.connect(controller.signal);
        assert.equal(client.connected(), true);
        await client.healthCheck?.();
        let reads = 0;
        const result = await transport.read(async () => {
          if (++reads === 1) transport.disconnect();
          return transport.command('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true }, 10000, controller.signal);
        }, 20000, controller.signal);
        assert.ok(['interactive', 'complete'].includes(result.result?.result?.value));
        assert.equal(reads, 2); assert.equal(connections, 2);
        assert.equal(await windowsDesktopEndpointIdentity(executable, port, controller.signal), original, '原桌面进程身份不得改变');
        assert.equal((await api(`/api/plugins/${id}/health`)).status, 'ready');
        report.plugins.push({ id, version: installed.version, port, reconnects: connections - 1, originalProcessHash: createHash('sha256').update(original).digest('hex'), ok: true });
      } finally { controller.abort(); }
      } catch (error) { report.plugins.push({ id, ok: false, error: error.stack }); }
      await fs.writeFile(output, JSON.stringify(report, null, 2));
    }
    report.ok = report.plugins.every(item => item.ok || item.skipped);
    if (!report.ok) process.exitCode = 1;
  } catch (error) { report.error = error.stack; process.exitCode = 1; }
  finally { report.finishedAt = new Date().toISOString(); await fs.writeFile(output, JSON.stringify(report, null, 2)); }
  console.log(JSON.stringify(report));
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
