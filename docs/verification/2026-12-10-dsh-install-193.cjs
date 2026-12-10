// 本地候选安装验收入口；复用已通过 .246 验收的后台切换、回滚及独立插件安装实现。
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execute = promisify(execFile);
const root = __dirname;
const sourceCommit = '771269073454cdaa38026c6613bd03b6b98142b9';
const expectedSha256 = '73c818928eb5cd5f5e0f240d00fffee4c6be2199bfadfbd93f8d04ff90360c9f';
const archive = path.join(root, 'agent-bridge-aun-1.0.108.tgz');
const tools = path.join(root, 'tools');
const hash = value => createHash('sha256').update(value).digest('hex');
async function json(file) { return JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, '')); }
async function main() {
  const args = process.argv.slice(2);
  assert(args.length <= 1 && (!args.length || args[0] === '--preview'), '只支持 --preview 或无参数正式执行。');
  assert.equal(hash(await fs.readFile(archive)), expectedSha256, '候选后台 SHA-256 校验失败。');
  assert.equal(process.platform, 'win32', '需要 Windows。');
  const { paths, Journal, BridgeApi, readJson, saveJson, run } = require(path.join(tools, 'node/common.js'));
  const { WindowsBridge } = require(path.join(tools, 'node/windows.js'));
  const { checkNpmInstall, prepareNpmPackage, switchNpmPayload } = require(path.join(tools, 'node/npm-install.js'));
  const { ensureDefaultPlugins } = require(path.join(tools, 'node/plugin-packages.js'));
  const context = paths(path.join(process.env.LOCALAPPDATA, 'mu-agent-bridge'));
  const metadata = await checkNpmInstall(context, tools);
  const source = await json(path.join(context.install, 'install-source.json'));
  assert.equal(source.packaging, 'msi-online', '本验收脚本只替换既有 MSI 在线安装的后台，不覆盖 MSI 所维护的运行时。');
  const currentBundle = await json(path.join(context.install, 'bundle.json'));
  const oldPackage = await json(path.resolve(context.cli, '../../..', 'package.json'));
  assert.equal(oldPackage.name, 'agent-bridge-aun');
  assert.equal(oldPackage.version, '1.0.108', '本候选只用于当前 1.0.108 安装的迁移验收，拒绝覆盖其它版本。');
  const npmCli = path.join(path.dirname(context.node), 'node_modules/npm/bin/npm-cli.js');
  await fs.access(npmCli);
  const npm = async argv => {
    const result = await execute(context.node, [npmCli, ...argv], { windowsHide: true, timeout: 900000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, PATH: [path.dirname(context.node), process.env.PATH || ''].join(path.delimiter) } });
    if (result.stdout) console.log(result.stdout.trim());
    if (result.stderr) console.error(result.stderr.trim());
    return result.stdout;
  };
  const status = { status: message => console.log(message) };
  console.log('候选完整性、安装来源、版本和 npm 校验通过。源码：' + sourceCommit);
  if (args[0] === '--preview') { console.log('预检通过；未停止后台、下载插件或修改身份。'); return; }
  assert.equal(process.env.COMPUTERNAME, 'DESKTOP-56VQH0B', '正式执行仅用于已授权的 .193 测试主机。');
  const log = new Journal(context);
  const worker = new WindowsBridge({ ...context, host: path.join(tools, 'windows-host.exe') }, log);
  const address = await worker.address();
  assert(address, '原后台未运行，先核实原安装。');
  const beforeApi = new BridgeApi(address.port);
  assert.equal((await beforeApi.request('/api/health')).status, 'ok');
  const beforeIdentities = await beforeApi.request('/api/plugins/aun/identities');
  const progressFile = path.join(context.state, 'installer-onboarding.json');
  const progressBefore = await fs.readFile(progressFile);
  const originalPaths = await readJson(path.join(context.user, 'paths.json'), {});
  let download;
  try {
    // 只将下载来源替换为经过固定摘要校验的本地 tarball，保留生产安装器的包检查与回滚。
    download = await prepareNpmPackage(context, argv => npm(argv.map(value => value === 'agent-bridge-aun@latest' ? archive : value)));
    const packageRoot = path.join(download.directory, 'app/node_modules/agent-bridge-aun');
    assert.equal((await json(path.join(packageRoot, 'dist/src-ts/build-source.json'))).commit, sourceCommit);
    assert(!existsSync(path.join(packageRoot, 'plugins')), '候选后台存在插件副本。');
    await saveJson(path.join(download.directory, 'bundle.json'), { ...currentBundle, version: download.version, sourceCommit, downloadSource: 'local-validation', candidateSha256: expectedSha256 });
    console.log('本地候选安装完成；正在切换后台、等待健康并从 npm 安装独立插件。');
    let api = await switchNpmPayload(context, download.directory, worker, originalPaths.autostart !== false, worker, api => ensureDefaultPlugins(api, status));
    async function verify() {
      assert.equal((await api.request('/api/health')).status, 'ok');
      const { plugins } = await api.request('/api/plugins');
      for (const id of ['aun', 'abweb', 'manager']) {
        const plugin = plugins.find(item => item.id === id);
        assert(plugin && plugin.managed === true && plugin.status === 'ready', id + ' 独立插件未就绪。');
        assert(path.resolve(plugin.path).startsWith(path.join(context.state, 'npm') + path.sep), id + ' 加载来源不是独立目录。');
      }
      // 后台发现插件时会创建空的搜索目录；只拒绝其中存在实际发布文件。
      const copies = await fs.readdir(path.resolve(context.cli, '../../..', 'plugins')).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
      assert.equal(copies.length, 0, '安装目录残留插件副本。');
      assert.deepEqual((await api.request('/api/plugins/aun/identities')).bindings, beforeIdentities.bindings, '原身份关联发生变化。');
      assert.equal(hash(await fs.readFile(progressFile)), hash(progressBefore), '原安装身份进度发生变化。');
      return plugins.map(({ id, version, status, path, managed }) => ({ id, version, status, path, managed }));
    }
    const installed = await verify();
    console.log('首次加载通过，正在重新启动后台并复核独立插件。');
    api = await worker.install(originalPaths.autostart !== false);
    await ensureDefaultPlugins(api, status);
    const restarted = await verify();
    const report = { completedAt: new Date().toISOString(), sourceCommit, candidateSha256: expectedSha256, daemonVersion: download.version, installed, restarted, bindingsPreserved: true, onboardingPreserved: true, ownerApproval: '保留原状态，未修改或宣称已批准', npmPublished: false };
    await fs.writeFile(path.join(root, 'result.json'), JSON.stringify(report, null, 2) + '\n');
    console.log('安装成功，重启复核通过，退出码 0。原身份与 Owner 进度保留。');
    console.log(JSON.stringify(report, null, 2));
  } finally {
    if (download) await fs.rm(download.directory, { recursive: true, force: true, maxRetries: 3 });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
