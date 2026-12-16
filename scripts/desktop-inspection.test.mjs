import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, copyFile, writeFile, rename, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectEvidence, formatReport, readJournal } from './desktop-inspection-collect.mjs';
import { dispatchReply } from './desktop-inspection-dispatch.mjs';

const date = '2026-11-27';
const base = Date.parse(`${date}T10:00:00+08:00`);
const runId = 'run_1795744800001_fc017a';
const targets = ['dshfor246', 'qw246', 'hms246', 'workbuddy246', 'doubao246'];
const code = target => `ACC-20261127-${target}-${runId}`;
function message(direction, target, text, offset, id = `${direction}-${target}`) {
  const outgoing = direction === 'outbound';
  return { ts: new Date(base + offset).toISOString(), self_aid: 'devproj.agentid.cn', event: 'message.send',
    data: { payload: { type: 'observer.forward', agent_aid: 'devproj.agentid.cn', direction, original: {
      message_id: id, ...(outgoing ? { status: 'accepted' } : {}),
      envelope: { from: outgoing ? 'devproj.agentid.cn' : `${target}.agentid.cn`, to: outgoing ? `${target}.agentid.cn` : 'devproj.agentid.cn', encrypted: !outgoing },
      payload: { type: 'text', text },
    } } } };
}
const request = (target, offset = 20_000) => message('outbound', target, `AUN 一次性巡检 ${code(target)}`, offset);
const reply = (target, offset = 80_000, text = `${code(target)} 42`) => message('inbound', target, text, offset);
const collect = (records, offset = 240_000) => collectEvidence(records, { date, now: base + offset });

test('五目标已有成功回包时，汇总不能因阶段报告缺失而判失败', () => {
  const evidence = collect([...targets.map(target => request(target)), ...targets.map(target => reply(target))]);
  assert.deepEqual(evidence.rows.map(row => row.status), Array(5).fill('passed'));
  assert.match(formatReport(evidence).text, /通过 5 项，失败 0 项/);
});

test('复现今日三成功两错误，错误回包同样计为已收到', () => {
  const records = [...targets.map(target => request(target)), reply('dshfor246', 25_000, '消息处理失败：ACCOUNT_QUOTA'),
    reply('workbuddy246', 65_000, '消息处理失败：WORKBUDDY_CONVERSATION_CHANGED'),
    reply('qw246', 110_000), reply('hms246', 96_000), reply('doubao246', 67_000)];
  const evidence = collect(records);
  assert.deepEqual(evidence.rows.map(row => row.status), ['error', 'passed', 'passed', 'error', 'passed']);
  assert.match(formatReport(evidence).text, /通过 3 项，失败 2 项/);
  assert.equal(evidence.rows[0].replyId, 'inbound-dshfor246');
});

test('各请求独立180秒窗口，截止前保持观察，成功不会被后来的错误覆盖', () => {
  const records = [request('qw246'), request('hms246', 100_000), reply('qw246'),
    message('inbound', 'qw246', '消息处理失败：另一个任务失败', 120_000, 'other-error')];
  const evidence = collect(records, 240_000);
  assert.equal(evidence.rows[1].status, 'passed');
  assert.equal(evidence.rows[2].status, 'pending');
  assert.equal(evidence.pending, true);
  assert.equal(collect(records, 281_000).rows[2].status, 'timeout');
});

test('旧日期、旧运行编号及其它来源的42不能充当本轮成功', () => {
  const stale = reply('qw246', 60_000, 'ACC-20261126-qw246-run_old 42');
  const wrongSender = reply('hms246');
  wrongSender.data.payload.original.envelope.from = 'other.agentid.cn';
  const evidence = collect([request('qw246'), request('hms246'), stale, wrongSender]);
  assert.equal(evidence.rows[1].status, 'unverified');
  assert.equal(evidence.rows[2].status, 'timeout');
});

test('收到入站元数据但正文被省略时，报告取证问题而非目标超时', () => {
  const metadata = { ts: new Date(base + 70_000).toISOString(), event: 'message.received', self_aid: 'devproj.agentid.cn',
    data: { message_id: 'body-omitted', envelope: { from: 'qw246.agentid.cn', to: 'devproj.agentid.cn' }, payload: { type: 'text', body_omitted: true } } };
  const evidence = collect([request('qw246'), metadata]);
  assert.equal(evidence.rows[1].status, 'unverified');
  assert.match(evidence.rows[1].detail, /已收到.*正文证据缺失/);
  assert.equal(formatReport(evidence).meta.failed, 0);
});

test('未发包和未确认发送均不计为桌面故障', () => {
  const attempt = { ts: new Date(base + 20_000).toISOString(), event: 'message.send', self_aid: 'devproj.agentid.cn',
    data: { to: 'qw246.agentid.cn', payload: { type: 'text', text: code('qw246') } } };
  const result = formatReport(collect([attempt]));
  assert.equal(result.meta.failed, 0);
  assert.equal(result.meta.unknown, 5);
  assert.equal(result.meta.evidence.rows[1].status, 'unverified');
});

test('原请求迟到成功和重复日志保留成功，不会回退为超时', () => {
  const incoming = reply('qw246', 210_000);
  const result = collect([request('qw246'), incoming, incoming]);
  assert.equal(result.rows[1].status, 'passed_late');
  assert.match(formatReport(result).text, /通过（迟到）/);
});

test('缺少计算结果为残缺，不把验收码或任意42当作通过', () => {
  assert.equal(collect([request('qw246'), reply('qw246', 60_000, code('qw246'))]).rows[1].status, 'incomplete');
  assert.equal(collect([request('qw246'), reply('qw246', 60_000, `${code('qw246')} 17+25=41 42`)]).rows[1].status, 'incomplete');
});

test('同窗其它请求的无验收码错误不能误归属巡检', () => {
  const attempt = { ts: new Date(base + 30_000).toISOString(), event: 'message.send', self_aid: 'devproj.agentid.cn',
    data: { to: 'qw246.agentid.cn', payload: { type: 'text', text: '另一项工作' } } };
  const result = collect([request('qw246'), attempt, reply('qw246', 80_000, '消息处理失败：另一个工作失败')]);
  assert.equal(result.rows[1].status, 'unverified');
});

test('阶段和错误码格式的千问失败回执计为失败，且仍遵守同窗请求归属保护', () => {
  const qwenError = '消息处理失败（阶段：执行 Agent 任务，错误码：QWEN_SESSION_BIND_FAILED）：千问未确认消息已提交';
  const failed = collect([request('qw246'), reply('qw246', 46_000, qwenError)]);
  assert.equal(failed.rows[1].status, 'error');
  assert.match(formatReport(failed).text, /qw246 \| 目标返回错误/);

  const attempt = { ts: new Date(base + 30_000).toISOString(), event: 'message.send', self_aid: 'devproj.agentid.cn',
    data: { to: 'qw246.agentid.cn', payload: { type: 'text', text: '另一项工作' } } };
  const ambiguous = collect([request('qw246'), attempt, reply('qw246', 80_000, qwenError)]);
  assert.equal(ambiguous.rows[1].status, 'unverified');
});

test('日志跨文件轮转及追加后仍能完整收集，目录不存在时明确失败', async () => {
  assert.ok(process.env.TMPDIR, '必须使用会话 TMPDIR');
  const directory = await mkdtemp(join(process.env.TMPDIR, 'inspection-logs-'));
  try {
    const cache = new Map();
    const current = join(directory, 'aun.log');
    await writeFile(current, JSON.stringify(request('qw246')) + '\n');
    assert.equal(collect(await readJournal(directory, date, cache), 100_000).rows[1].status, 'pending');
    await rename(current, join(directory, 'aun-20261127-10.log'));
    await writeFile(current, JSON.stringify(reply('qw246')) + '\n');
    assert.equal(collect(await readJournal(directory, date, cache)).rows[1].status, 'passed');
    await assert.rejects(readJournal(join(directory, 'missing'), date), /ENOENT/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

for (const configured of [true, false]) {
  test(`脚本复制到独立目录后读取${configured ? '显式绝对路径' : '默认宿主'}日志，无需工程编译依赖或身份库`, async () => {
    const directory = await mkdtemp(join(process.env.TMPDIR, 'inspection-copy-'));
    try {
      const home = join(directory, 'user');
      const root = configured ? join(directory, 'runtime') : join(home, '.evolcore');
      await mkdir(join(root, 'logs'), { recursive: true });
      const script = join(directory, 'desktop-inspection-collect.mjs');
      await copyFile(new URL('./desktop-inspection-collect.mjs', import.meta.url), script);
      const records = [...targets.map(target => request(target)), ...targets.map(target => reply(target))];
      await writeFile(join(root, 'logs', 'aun.log'), records.map(row => JSON.stringify(row)).join('\n') + '\n');
      const env = { ...process.env, HOME: home, USERPROFILE: home, AUN_HOME: join(directory, 'missing-identity') };
      if (configured) env.EVOLCORE_HOME = root;
      else delete env.EVOLCORE_HOME;
      const result = spawnSync(process.execPath, [script], {
        cwd: directory, env, encoding: 'utf8', timeout: 10_000,
        input: JSON.stringify({ run: { id: runId, firedAt: base } }),
      });
      assert.equal(result.status, 0, result.stderr || result.stdout);
      const report = JSON.parse(result.stdout);
      assert.equal(report.outcome, 'success');
      assert.equal(report.meta.passed, 5);
      assert.equal(report.meta.failed, 0);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
}

test('相对日志根目录给出结构化错误，不随触发器工作目录读取其它日志', () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./desktop-inspection-collect.mjs', import.meta.url))], {
    env: { ...process.env, EVOLCORE_HOME: 'relative-runtime' }, encoding: 'utf8', timeout: 10_000,
    input: JSON.stringify({ run: { id: runId, firedAt: base } }),
  });
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout);
  assert.equal(report.outcome, 'error');
  assert.match(report.text, /EVOLCORE_HOME 必须使用绝对路径/);
  assert.match(report.text, /不能判断桌面目标是否故障/);
});

test('发包委托只要求五次发送，不再建话题或生成过早报告', () => {
  const result = dispatchReply({ run: { id: runId, firedAt: base }, args: { mode: 'daily' } });
  assert.equal((result.text.match(/^ecmsg send /gm) ?? []).length, 5);
  assert.equal((result.text.match(/--check-every none/g) ?? []).length, 5);
  assert.doesNotMatch(result.text, /ec thread create/);
  assert.match(result.text, /正式结果由 10:04/);
  assert.match(result.text, /不要向 abcode 或 Owner 发送阶段报告/);
  assert.throws(() => dispatchReply({}), /缺少 Trigger/);
});
