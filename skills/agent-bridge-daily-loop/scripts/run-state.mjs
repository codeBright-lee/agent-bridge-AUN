import { mkdir, readFile, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

function assertDate(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)
    || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) throw new Error('批次日期必须是有效的 YYYY-MM-DD。');
}

export async function claimRun(root, date = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(Date.now())) {
  assertDate(date);
  await mkdir(join(root, 'days'), { recursive: true });
  const lock = join(root, 'active');
  try { await mkdir(lock); }
  catch (error) { if (error.code === 'EEXIST') throw new Error('上轮巡检修复尚未结束；保留 active 目录，禁止重复执行。'); throw error; }
  const run = { date, runId: randomUUID(), status: 'running', startedAt: Date.now() };
  await writeFile(join(lock, 'owner.json'), JSON.stringify(run) + '\n', { flag: 'wx', mode: 0o600 });
  try { await writeFile(join(root, 'days', date + '.json'), JSON.stringify(run) + '\n', { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if (error.code === 'EEXIST') {
      await unlink(join(lock, 'owner.json')); await rmdir(lock);
      throw new Error('当天巡检修复已经领取；本次不重复执行。');
    }
    // 写入结果未知时保留锁，核对记录后再人工恢复。
    throw error;
  }
  return run;
}

export async function finishRun(root, date, runId, status) {
  assertDate(date);
  if (!['passed', 'blocked', 'fixed', 'published', 'upgraded'].includes(status)) throw new Error('收尾状态必须是 passed、blocked、fixed、published 或 upgraded。');
  const lock = join(root, 'active'), file = join(root, 'days', date + '.json');
  const owner = JSON.parse(await readFile(join(lock, 'owner.json'), 'utf8'));
  const run = JSON.parse(await readFile(file, 'utf8'));
  if (!runId || owner.runId !== runId || owner.date !== date || run.runId !== runId || run.date !== date || run.status !== 'running') throw new Error('运行记录不属于当前批次，未收尾或释放锁。');
  // 保留独占收尾凭证，防止并发调用覆盖已保存的终态。
  await writeFile(file + '.finish', runId + '\n', { flag: 'wx', mode: 0o600 });
  const finished = { ...run, status, finishedAt: Date.now() }, temporary = file + '.' + randomUUID();
  await writeFile(temporary, JSON.stringify(finished) + '\n', { flag: 'wx', mode: 0o600 });
  await rename(temporary, file);
  await unlink(join(lock, 'owner.json')); await rmdir(lock);
  return finished;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [operation, ...args] = process.argv.slice(2), root = join(homedir(), '.agent-bridge', 'daily-repair-loop');
    if (!(operation === 'claim' && args.length === 0 || operation === 'finish' && args.length === 3)) throw new Error('用法：run-state.mjs claim 或 run-state.mjs finish <日期> <运行编号> <状态>。');
    console.log(JSON.stringify(operation === 'claim' ? await claimRun(root) : await finishRun(root, ...args)));
  } catch (error) { console.error(`巡检修复批次操作失败：${error.message}`); process.exitCode = 1; }
}
