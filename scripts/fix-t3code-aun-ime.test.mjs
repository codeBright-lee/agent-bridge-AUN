import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const script = new URL('./fix-t3code-aun-ime.sh', import.meta.url);

test('隔离配置可发现系统 IBus，保留原目录且重复修复不再备份', async () => {
  const root = await mkdtemp(join(tmpdir(), 't3-ime-'));
  try {
    const profile = join(root, '隔离配置'), system = join(root, '系统配置');
    const source = join(system, 'ibus/bus'), target = join(profile, 'ibus/bus');
    await mkdir(source, { recursive: true });
    await mkdir(target, { recursive: true });
    await writeFile(join(target, '旧连接'), '保留');
    await writeFile(join(source, '显示器-10'), 'IBUS_ADDRESS=unix:path=/tmp/ibus-first');
    const run = () => spawnSync('sh', [script.pathname, profile, system], { encoding: 'utf8' });
    assert.equal(run().status, 0);
    assert.equal(await realpath(target), await realpath(source));
    const backups = (await readdir(join(profile, 'ibus'))).filter(name => name.startsWith('bus.before-'));
    assert.equal(backups.length, 1);
    assert.equal(await readFile(join(profile, 'ibus', backups[0], 'bus/旧连接'), 'utf8'), '保留');
    await writeFile(join(source, '显示器-10'), 'IBUS_ADDRESS=unix:path=/tmp/ibus-restarted');
    assert.equal(await readFile(join(target, '显示器-10'), 'utf8'), 'IBUS_ADDRESS=unix:path=/tmp/ibus-restarted');
    assert.equal(run().status, 0);
    assert.deepEqual((await readdir(join(profile, 'ibus'))).filter(name => name.startsWith('bus.before-')), backups);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('系统未安装 IBus 时失败并保留原配置', async () => {
  const root = await mkdtemp(join(tmpdir(), 't3-ime-'));
  try {
    const profile = join(root, 'profile');
    await mkdir(join(profile, 'ibus/bus'), { recursive: true });
    await writeFile(join(profile, 'ibus/bus/original'), '保留');
    const result = spawnSync('sh', [script.pathname, profile, join(root, 'missing')], { encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.equal(await readFile(join(profile, 'ibus/bus/original'), 'utf8'), '保留');
    assert.deepEqual(await readdir(join(profile, 'ibus')), ['bus']);
  } finally { await rm(root, { recursive: true, force: true }); }
});
