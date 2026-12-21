import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { claimRun, finishRun } from './run-state.mjs';

async function temporary(run) {
  const root = await mkdtemp(join(tmpdir(), 'agent-bridge-loop-'));
  try { await run(root); } finally { await rm(root, { recursive: true, force: true }); }
}

test('并发领取只允许一个运行，跨日也不能绕过活动运行', () => temporary(async root => {
  const results = await Promise.allSettled([claimRun(root, '2026-12-22'), claimRun(root, '2026-12-22')]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter(result => result.status === 'rejected').length, 1);
  await assert.rejects(claimRun(root, '2026-12-23'), /尚未结束/);
}));

test('只有所属运行能收尾，收尾后当天不能重跑，次日可以领取', () => temporary(async root => {
  const run = await claimRun(root, '2026-12-22');
  await assert.rejects(finishRun(root, run.date, '其它运行', 'passed'), /不属于/);
  await assert.rejects(claimRun(root, '2026-12-23'), /尚未结束/);
  const finished = await finishRun(root, run.date, run.runId, 'blocked');
  assert.equal(finished.status, 'blocked');
  assert.ok(finished.finishedAt >= finished.startedAt);
  assert.deepEqual(JSON.parse(await readFile(join(root, 'days', run.date + '.json'), 'utf8')), finished);
  await assert.rejects(claimRun(root, run.date), /已经领取/);
  assert.equal((await claimRun(root, '2026-12-23')).date, '2026-12-23');
}));

test('无效日期、未知状态和重复收尾不会改写记录', () => temporary(async root => {
  await assert.rejects(claimRun(root, '../其它目录'), /日期/);
  await assert.rejects(claimRun(root, '2026-02-30'), /日期/);
  const run = await claimRun(root, '2026-12-22');
  await assert.rejects(finishRun(root, run.date, run.runId, '随意成功'), /状态/);
  await finishRun(root, run.date, run.runId, 'upgraded');
  await assert.rejects(finishRun(root, run.date, run.runId, 'passed'));
  assert.equal(JSON.parse(await readFile(join(root, 'days', run.date + '.json'), 'utf8')).status, 'upgraded');
}));

test('领取中断遗留的空锁也会阻止下一批次', () => temporary(async root => {
  await mkdir(join(root, 'active'));
  await assert.rejects(claimRun(root, '2026-12-22'), /尚未结束/);
}));

test('并发收尾不能覆盖唯一成功回执的终态', () => temporary(async root => {
  for (let day = 1; day <= 20; day++) {
    const run = await claimRun(root, `2026-12-${String(day).padStart(2, '0')}`);
    const results = await Promise.allSettled([
      finishRun(root, run.date, run.runId, 'passed'),
      finishRun(root, run.date, run.runId, 'blocked'),
    ]);
    const finished = results.filter(result => result.status === 'fulfilled');
    assert.equal(finished.length, 1);
    assert.deepEqual(JSON.parse(await readFile(join(root, 'days', run.date + '.json'), 'utf8')), finished[0].value);
  }
}));
