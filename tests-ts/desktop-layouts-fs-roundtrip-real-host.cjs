// 在真机上使用既有 AUN 连接上传，再以另一 AID 和匿名公开通道分别读取；不发送消息或切换会话。
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

async function main() {
  const args = Object.fromEntries(process.argv.slice(2).map(value => {
    const at = value.indexOf('=');
    assert.ok(at > 2, '参数使用 --名称=值');
    return [value.slice(2, at), value.slice(at + 1)];
  }));
  for (const key of ['candidate-dir', 'output-dir', 'publisher', 'reader']) assert.ok(args[key], `必须指定 ${key}`);
  assert.equal(process.platform, 'win32', '本脚本须在 Windows 测试主机上运行');
  assert.notEqual(args.publisher, args.reader, '上传与下载须使用不同 AID');
  const root = path.resolve(args['candidate-dir']), output = path.resolve(args['output-dir']);
  const load = name => require(path.join(root, 'dist/src-ts', name));
  const build = JSON.parse(await fs.readFile(path.join(root, 'dist/src-ts/build-source.json'), 'utf8'));
  assert.equal(build.dirty, false, '必须使用已提交源码的构建');
  assert.match(build.commit, /^[a-f0-9]{40}$/);
  const { parseAunFsPath, readPublicAunFsBytes } = load('plugins/aun/fs.js');
  parseAunFsPath(`${args.publisher}:/identity`); parseAunFsPath(`${args.reader}:/identity`);
  const { runAunFsCommand } = load('cli-commands.js');
  const { parseLayoutProfile, parseLayoutIndex, sha256, LAYOUT_SCHEMA, LAYOUT_INDEX_SCHEMA } = load('desktop-layouts/profile.js');
  const { DesktopLayoutSynchronizer } = load('desktop-layouts/sync.js');
  const { QwenCdpClient } = load('plugins/qwenwork/cdp-client.js');
  const { QwenworkPlugin } = load('plugins/qwenwork/index.js');
  const { readQwenInstalledVersion } = load('plugins/qwenwork/installed-version.js');
  const port = Number(args['control-port'] || 26107), cdpPort = Number(args['cdp-port'] || 9228);
  assert.ok(Number.isSafeInteger(port) && port > 0 && port < 65536);
  assert.ok(Number.isSafeInteger(cdpPort) && cdpPort > 0 && cdpPort < 65536);
  await fs.mkdir(output); // 已有验收目录不得覆盖。
  const result = { hostname: os.hostname(), sourceCommit: build.commit, publisherAid: args.publisher, readerAid: args.reader,
    startedAt: new Date().toISOString(), ok: false, steps: [], messageSent: false, residentPluginChanged: false };
  const command = async (argv, allowMissing = false) => {
    const response = await runAunFsCommand(argv, port, { json: true, timeoutMs: 60000 });
    const value = JSON.parse(response.stdout);
    if (allowMissing && response.exitCode !== 0 && value.data?.code === 'NOT_FOUND') return undefined;
    assert.equal(response.exitCode, 0, value.message || response.stderr);
    assert.equal(value.ok, true, value.message);
    return value.data;
  };
  const client = new QwenCdpClient({ port: cdpPort, timeoutMs: 5000 });
  const prefix = '/bridge/desktop-layouts/v1', indexPath = `${prefix}/index.json`;
  let synchronizer;
  try {
    await client.connect();
    const identity = await client.desktopIdentity();
    assert.ok(identity, '无法读取千问运行身份');
    result.identity = identity;
    const script = "Get-CimInstance Win32_Process -Filter \"Name='QwenWorkCN.exe'\" | Where-Object { $_.CommandLine -match '--remote-debugging-port=" + cdpPort + "' -and $_.CommandLine -notmatch '--type=' } | Select-Object -ExpandProperty ExecutablePath | ConvertTo-Json -Compress";
    const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, timeout: 10000 });
    const executable = JSON.parse(stdout.trim().replace(/^\uFEFF/, ''));
    assert.equal(typeof executable, 'string', '运行中的千问主进程必须唯一');
    result.runningExecutable = executable;
    result.runningFileVersion = await readQwenInstalledVersion(executable);
    assert.equal(result.runningFileVersion, identity.desktopVersion, '运行 EXE 与 CDP 完整版本必须一致');
    const controls = await client.captureLayout(AbortSignal.timeout(15000));
    assert.ok(controls, '当前页面有草稿、正在生成或不可采集');
    const profileBytes = Buffer.from(JSON.stringify({ schema: LAYOUT_SCHEMA, publisher_aid: args.publisher, identity,
      revision: 1, min_plugin_version: load('plugins/qwenwork/index.js').qwenworkManifest.version, controls }));
    const profile = parseLayoutProfile(profileBytes, args.publisher);
    result.probeBeforeUpload = await client.probeLayout(profile, 'chat', AbortSignal.timeout(15000));
    assert.equal(result.probeBeforeUpload.ok, true, result.probeBeforeUpload.reason);
    const profilePath = `${prefix}/qwenwork/${identity.desktopVersion}/r1/layout.json`;
    result.profilePath = `${args.publisher}:${profilePath}`;
    result.indexPath = `${args.publisher}:${indexPath}`;
    result.sha256 = sha256(profileBytes); result.sizeBytes = profileBytes.length;
    const entry = { identity, path: profilePath.slice(prefix.length), revision: 1, sha256: result.sha256,
      size_bytes: profileBytes.length, min_plugin_version: profile.min_plugin_version, status: 'published', compatible_versions: [] };
    const indexBytes = Buffer.from(JSON.stringify({ schema: LAYOUT_INDEX_SCHEMA, publisher_aid: args.publisher, revision: 1, entries: [entry], policies: [] }));
    parseLayoutIndex(indexBytes, args.publisher);
    assert.equal(await command(['stat', result.indexPath, '--as', args.publisher], true), undefined, '首次验收不得覆盖已有索引');
    assert.equal(await command(['stat', result.profilePath, '--as', args.publisher], true), undefined, '首次验收不得覆盖已有布局');
    const localProfile = path.join(output, 'uploaded-layout.json'), localIndex = path.join(output, 'uploaded-index.json');
    await fs.writeFile(localProfile, profileBytes, { flag: 'wx' }); await fs.writeFile(localIndex, indexBytes, { flag: 'wx' });
    const directory = `${args.publisher}:${path.posix.dirname(profilePath)}`;
    const existingDirectory = await command(['stat', directory, '--as', args.publisher], true);
    if (existingDirectory) assert.equal(existingDirectory.node.type, 'dir', '布局父路径必须是目录');
    else await command(['mkdir', directory, '--parents', '--as', args.publisher]);
    result.steps.push({ stage: '上传布局', receipt: await command(['cp', localProfile, result.profilePath, '--as', args.publisher]) });
    await command(['chmod', 'public', result.profilePath, '--as', args.publisher]);
    const downloaded = path.join(output, 'reader-downloaded-layout.json');
    result.steps.push({ stage: '另一 AID 下载布局', receipt: await command(['cp', result.profilePath, downloaded, '--as', args.reader]) });
    assert.deepEqual(await fs.readFile(downloaded), profileBytes, '另一 AID 下载的布局字节不一致');
    assert.deepEqual(Buffer.from(await readPublicAunFsBytes(args.publisher, profilePath, 65536)), profileBytes, '匿名公开布局字节不一致');
    result.steps.push({ stage: '上传索引', receipt: await command(['cp', localIndex, result.indexPath, '--as', args.publisher]) });
    await command(['chmod', 'public', result.indexPath, '--as', args.publisher]);
    const downloadedIndex = path.join(output, 'reader-downloaded-index.json');
    result.steps.push({ stage: '另一 AID 下载索引', receipt: await command(['cp', result.indexPath, downloadedIndex, '--as', args.reader]) });
    assert.deepEqual(await fs.readFile(downloadedIndex), indexBytes, '另一 AID 下载的索引字节不一致');
    result.publicUrls = [`https://${args.publisher}${indexPath}`, `https://${args.publisher}${profilePath}`];
    const dataDir = path.join(output, 'consumer'); await fs.mkdir(dataDir);
    const publicReads = [];
    synchronizer = new DesktopLayoutSynchronizer({ dataDir, publisherAid: args.publisher, readPublic: async (aid, remotePath, maxBytes, signal) => {
      publicReads.push(remotePath); return readPublicAunFsBytes(aid, remotePath, maxBytes, signal);
    } });
    const synced = await synchronizer.resolve(identity);
    assert.equal(synced.status, 'synced', synced.errorCode);
    assert.equal(synced.candidates.length, 1);
    const selected = synced.candidates[0];
    assert.equal(selected.source, 'network'); assert.equal(selected.sha256, result.sha256);
    assert.deepEqual(selected.profile.identity, identity, '下载布局必须精确匹配实际运行版本');
    client.close();
    const consumerClient = new QwenCdpClient({ port: cdpPort, timeoutMs: 5000 });
    const plugin = new QwenworkPlugin({ client: consumerClient, cdpPort, httpPort: 0, healthIntervalMs: 60000 });
    try {
      await plugin.activate({ config: { cdpPort, httpPort: 0, autoStart: false }, dataDir,
        logger: { info() {}, error() {} },
        desktopLayouts: { enabled: async () => true, resolve: async current => synchronizer.resolve(current), report: async () => {} },
      });
      await plugin.prepareLayout('chat');
      assert.deepEqual(consumerClient.layoutProfile, selected.profile, '千问插件必须采用公开下载的布局');
      assert.deepEqual(plugin.selectedLayout.identity, identity);
      assert.equal(plugin.selectedLayout.hash, result.sha256);
      result.probeAfterDownload = await consumerClient.probeLayout(selected.profile, 'chat', AbortSignal.timeout(15000));
      assert.equal(result.probeAfterDownload.ok, true, result.probeAfterDownload.reason);
      result.appliedInputSelector = consumerClient.layoutInputSelector;
      result.appliedSendSelector = consumerClient.layoutSendSelector;
      assert.equal((await consumerClient.readTaskStateFor(consumerClient.layoutTaskStateExpression)).generating, false);
      const cached = await synchronizer.resolve(identity);
      assert.equal(cached.status, 'cached'); assert.equal(cached.candidates[0].source, 'cache');
      result.consumer = { status: synced.status, source: selected.source, identity: selected.profile.identity, sha256: selected.sha256,
        cacheDirectory: path.join(dataDir, 'desktop-layouts'), subsequentStatus: cached.status, publicReads,
        pluginVersion: load('plugins/qwenwork/index.js').qwenworkManifest.version, selectedLayoutHash: plugin.selectedLayout.hash };
    } finally {
      await plugin.deactivate('reload', { preserveDesktop: true });
    }
    assert.equal(publicReads.length, 2, '缓存命中不应再访问网络');
    result.remoteStat = await command(['stat', result.profilePath, '--as', args.publisher]);
    assert.equal(result.remoteStat.node.isPublic, true);
    assert.equal(result.remoteStat.node.sha256, result.sha256);
    result.ok = true;
  } catch (error) { result.error = error.message; process.exitCode = 1; }
  finally {
    synchronizer?.cancelAll(); client.close(); result.finishedAt = new Date().toISOString();
    await fs.writeFile(path.join(output, 'result.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
    console.log(JSON.stringify(result));
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
