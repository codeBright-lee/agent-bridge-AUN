// 只编排已构建客户端的只读采集，不发送任务、不切换会话、不启动或退出桌面。
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');

async function main() {
  const args = Object.fromEntries(process.argv.slice(2).map(value => {
    const at = value.indexOf('=');
    assert.ok(at > 2, '参数使用 --名称=值');
    return [value.slice(2, at), value.slice(at + 1)];
  }));
  assert.ok(args['candidate-dir'] && args['output-dir'], '必须指定候选安装目录和独立验收目录');
  const root = path.resolve(args['candidate-dir']), output = path.resolve(args['output-dir']);
  const metadata = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  const build = JSON.parse(await fs.readFile(path.join(root, 'dist/src-ts/build-source.json'), 'utf8'));
  assert.equal(metadata.name, 'mu-agent-daemon');
  assert.match(metadata.version, /-test\./, '只接受独立候选包');
  assert.match(build.commit, /^[a-f0-9]{40}$/);
  assert.equal(build.dirty, false, '必须从已提交且干净的源码构建');
  const { parseLayoutProfile, sha256 } = require(path.join(root, 'dist/src-ts/desktop-layouts/profile.js'));
  const { builtinLayoutCandidates } = require(path.join(root, 'dist/src-ts/desktop-layouts/builtin.js'));
  const definitions = {
    qwenwork: ['QwenCdpClient', 9228], workbuddy: ['WorkbuddyCdpClient', 9229],
    doubao: ['DoubaoCdpClient', 9227], dsh: ['DshCdpClient', 9226],
    zcode: ['ZcodeCdpClient', 9231], chatgpt: ['ChatgptCdpClient', 9230],
  };
  const selected = args.plugins ? args.plugins.split(',') : Object.keys(definitions);
  assert.ok(selected.length && selected.every(id => Object.hasOwn(definitions, id)), '插件列表包含未知插件');
  await fs.mkdir(output, { recursive: true });
  const result = { hostname: os.hostname(), version: metadata.version, sourceCommit: build.commit, startedAt: new Date().toISOString(), mode: '只读采集，未验证 Peer 通信或公开 FS 发布', plugins: [] };
  for (const id of selected) {
    const [name, fallbackPort] = definitions[id], Client = require(path.join(root, `dist/src-ts/plugins/${id}/cdp-client.js`))[name];
    let port = fallbackPort;
    try {
      const response = await fetch(`${args['control-url'] || 'http://127.0.0.1:26107'}/api/plugins/${id}/health`, { signal: AbortSignal.timeout(3000) });
      if (response.ok) {
        const health = await response.json(), actual = health.details?.cdpPort ?? health.details?.port;
        if (Number.isSafeInteger(actual) && actual > 0 && actual <= 65535) port = actual;
      }
    } catch { /* 独立验收环境没有原后台时使用插件默认端口。 */ }
    const client = new Client({ port, timeoutMs: 5000, connectionTimeoutMs: 5000 });
    const record = { pluginId: id, port, ok: false };
    try {
      await client.connect();
      record.identity = await client.desktopIdentity();
      assert.ok(record.identity, '无法确认运行版本');
      if (id === 'qwenwork' && process.platform === 'win32') {
        const { findWindowsExecutable } = require(path.join(root, 'dist/src-ts/plugins/desktop-launch.js'));
        const { readQwenInstalledVersion } = require(path.join(root, 'dist/src-ts/plugins/qwenwork/installed-version.js'));
        const executable = await findWindowsExecutable('QwenWorkCN.exe');
        assert.ok(executable, '未找到千问安装文件');
        record.installedVersion = await readQwenInstalledVersion(executable);
        assert.equal(record.installedVersion, record.identity.desktopVersion, '千问安装文件与运行页面的完整构建版本不一致');
      }
      const controls = await client.captureLayout(AbortSignal.timeout(15000));
      if (!controls) {
        const candidate = builtinLayoutCandidates(record.identity)[0];
        if (candidate) record.probe = await client.probeLayout(candidate.profile, 'chat', AbortSignal.timeout(15000));
      }
      assert.ok(controls, '当前页面不满足空闲采集及原生身份检查');
      const bytes = Buffer.from(JSON.stringify({ schema: 'agent-bridge.desktop-layout.v1', publisher_aid: 'local.agentid.cn', identity: record.identity, revision: 1, min_plugin_version: '0.0.0', controls }));
      const profile = parseLayoutProfile(bytes, 'local.agentid.cn');
      record.probe = await client.probeLayout(profile, 'chat', AbortSignal.timeout(15000));
      assert.equal(record.probe.ok, true, record.probe.reason);
      record.sha256 = sha256(bytes);
      await fs.writeFile(path.join(output, `${id}-candidate.json`), bytes, { flag: 'wx' });
      record.ok = true;
    } catch (error) { record.error = error.message; }
    finally { client.close(); }
    result.plugins.push(record);
  }
  result.finishedAt = new Date().toISOString();
  await fs.writeFile(path.join(output, 'inspection.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result));
  if (result.plugins.some(item => !item.ok)) process.exitCode = 1;
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
