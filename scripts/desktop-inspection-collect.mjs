// 只读 EvolCore 宿主 AUN 日志；不加载身份库、不发送桌面请求、不建立 SDK 连接，也不启动模型。
import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const sender = 'devproj.agentid.cn';
const targets = ['dshfor246', 'qw246', 'hms246', 'workbuddy246', 'doubao246'];
const windowMs = 180_000;
const dateAt = time => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(time);
const timeAt = time => new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(time);

function journalMessage(row) {
  const payload = row.data?.payload;
  if (row.event !== 'message.send' || payload?.type !== 'observer.forward' || payload.agent_aid !== sender || row.self_aid !== sender) return;
  const original = payload.original;
  if (!original?.message_id) return;
  return { direction: payload.direction, id: original.message_id,
    from: original.from ?? original.envelope?.from, to: original.to ?? original.envelope?.to,
    time: Date.parse(row.ts), text: original.payload?.text,
    encrypted: original.encrypted ?? original.envelope?.encrypted,
    threadId: original.payload?.thread_id, status: original.status };
}

export function collectEvidence(records, { date, now }) {
  const compact = date.replaceAll('-', '');
  const messages = new Map();
  const attempts = [];
  const metadata = [];
  for (const row of records) {
    const timestamp = Date.parse(row.ts);
    if (!Number.isFinite(timestamp) || dateAt(timestamp) !== date || timestamp > now) continue;
    const message = journalMessage(row);
    if (message) messages.set(`${message.direction}:${message.id}`, message);
    if (row.self_aid !== sender) continue;
    if (row.event === 'message.send' && row.data?.payload?.type === 'text') {
      attempts.push({ to: row.data.to, time: timestamp, text: row.data.payload.text ?? '' });
    }
    if (row.event === 'message.received' && row.data?.message_id && row.data.envelope?.to === sender) {
      metadata.push({ id: row.data.message_id, from: row.data.envelope.from, time: timestamp });
    }
  }
  const accepted = [...messages.values()].filter(message => message.direction === 'outbound'
    && message.from === sender && ['accepted', 'delivered', 'sent'].includes(message.status)
    && targets.some(target => message.to === `${target}.agentid.cn`)
    && String(message.text).includes(`ACC-${compact}-`));
  const runIds = [...new Set(accepted.flatMap(message => String(message.text).match(/run_\d+_[a-zA-Z0-9]+/g) ?? []))];
  const incoming = [...messages.values()].filter(message => message.direction === 'inbound' && message.to === sender).sort((a, b) => a.time - b.time);
  const rows = targets.map(target => {
    const aid = `${target}.agentid.cn`;
    const requests = accepted.filter(message => message.to === aid);
    const request = requests.sort((a, b) => a.time - b.time)[0];
    const attempted = attempts.some(message => message.to === aid && message.text.includes(`ACC-${compact}-${target}-run_`));
    if (!request) return { target, status: attempted ? 'unverified' : 'not_sent', detail: attempted ? '已尝试发送，缺少可核验的发送回执' : '未发现当日巡检发送记录' };
    const runId = String(request.text).match(/run_\d+_[a-zA-Z0-9]+/)?.[0];
    const code = `ACC-${compact}-${target}-${runId}`;
    const replies = incoming.filter(message => message.from === aid && message.time >= request.time);
    const matched = replies.filter(message => typeof message.text === 'string' && message.text.includes(code));
    const success = matched.find(message => message.text.trim().replace(/\s+/g, ' ') === `${code} 42`);
    const base = { target, runId, requestId: request.id, sentAt: request.time, deadline: request.time + windowMs, duplicateRequests: requests.length - 1 };
    const result = (status, reply, detail) => ({ ...base, status, replyId: reply?.id, receivedAt: reply?.time, encrypted: reply?.encrypted, detail });
    if (success) return result(success.time <= base.deadline ? 'passed' : 'passed_late', success, success.text);
    // 无验收码的错误只有在本窗没有其它请求时才可归属，避免读错其它任务的错误。
    const error = replies.find(message => /^消息处理失败(?:(?:[：:])|(?:[（(].*?[）)]\s*[：:]))/.test(message.text ?? '') && message.time <= base.deadline
      && requests.length === 1 && !attempts.some(other => other.to === aid && other.time > request.time && other.time <= message.time && !other.text.includes(code)));
    if (error) return result('error', error, error.text);
    if (matched.length) return result('incomplete', matched[0], matched[0].text);
    const unseenBody = metadata.find(message => message.from === aid && message.time >= request.time
      && message.time <= base.deadline && !messages.has(`inbound:${message.id}`));
    if (unseenBody) return result('unverified', unseenBody, '已收到该目标消息，但正文证据缺失，不能判定目标失败');
    const unrelated = replies.filter(message => message.time <= base.deadline);
    if (unrelated.length) return result('unverified', unrelated[0], '收到消息但无法关联本轮验收码，不能判定为无回包');
    return result(now < base.deadline ? 'pending' : 'timeout', undefined, now < base.deadline ? '尚在180秒观察窗内' : '180秒观察窗内未发现可核验回包');
  });
  return { date, runIds, rows, pending: rows.some(row => row.status === 'pending'),
    evidenceProblem: runIds.length > 1 || rows.some(row => ['unverified', 'not_sent'].includes(row.status)) };
}

export function formatReport(evidence) {
  const { rows, date, runIds } = evidence;
  const passed = rows.filter(row => row.status.startsWith('passed')).length;
  const failed = rows.filter(row => ['error', 'incomplete', 'timeout'].includes(row.status)).length;
  const unknown = rows.length - passed - failed;
  const labels = { passed: '通过', passed_late: '通过（迟到）', error: '目标返回错误', incomplete: '回复不完整',
    timeout: '观察窗超时', pending: '仍在观察', unverified: '证据不足', not_sent: '未发现发包' };
  const clean = value => String(value ?? '—').replaceAll('|', '｜').replace(/\s+/g, ' ').trim();
  const text = [
    `${date} .246 桌面巡检正式结果：通过 ${passed} 项，失败 ${failed} 项，待核验/未发送 ${unknown} 项。`,
    `运行编号：${runIds.join('、') || '未发现可核验发包'}。结果来自 devproj 原始收件日志。`,
    '', '| 目标 | 结果 | 收到时间（北京） | 原始结果 |', '| --- | --- | --- | --- |',
    ...rows.map(row => `| ${row.target} | ${labels[row.status]} | ${row.receivedAt ? timeAt(row.receivedAt) : '—'} | ${clean(row.detail)} |`),
    '', '原始回包 message_id：', ...rows.filter(row => row.replyId).map(row => `${row.target}：${row.replyId}`),
  ];
  if (evidence.evidenceProblem) text.push('存在发送或取证环节异常；未发送、证据不足均不代表桌面目标故障。');
  if (rows.some(row => row.duplicateRequests)) text.push('发现重复巡检请求，已保留记录；收集器没有补发。');
  text.push('本收集任务只读日志，不向桌面发送、确认、追问或补发。排除 ZCode 和 DSH Chrome。');
  return { outcome: 'success', text: text.join('\n'), meta: { date, passed, failed, unknown, evidence } };
}

export async function readJournal(logDir, date, cache = new Map()) {
  const start = Date.parse(`${date}T00:00:00+08:00`);
  const entries = await readdir(logDir, { withFileTypes: true });
  const filenames = entries.filter(entry => entry.isFile() && /^aun(?:-\d{8}(?:-\d{2})?)?\.log(?:\.\d+)?$/.test(entry.name)).map(entry => entry.name);
  if (!filenames.length) throw new Error('AUN 日志不存在，无法核验；不能据此判断桌面目标故障');
  const records = [];
  for (const name of filenames) {
    const path = join(logDir, name);
    const info = await stat(path);
    if (info.mtimeMs < start) continue;
    const signature = `${info.ino}:${info.size}:${info.mtimeMs}`;
    let cached = cache.get(name);
    if (cached?.signature !== signature) {
      const rows = [];
      const input = createReadStream(path, { encoding: 'utf8' });
      const lines = createInterface({ input, crlfDelay: Infinity });
      try {
        for await (const line of lines) {
          try {
            const row = JSON.parse(line);
            if (row.self_aid === sender && dateAt(Date.parse(row.ts)) === date
              && ['message.send', 'message.received'].includes(row.event)) rows.push(row);
          } catch { /* 日志追加中的不完整末行留待下次读取，不把它当作目标失败。 */ }
        }
      } finally { lines.close(); input.destroy(); }
      cached = { signature, rows };
      cache.set(name, cached);
    }
    records.push(...cached.rows);
  }
  return records;
}

export async function collectReply(context) {
  if (!context.run?.id || !Number.isFinite(context.run.firedAt)) throw new Error('缺少 Trigger 运行编号或触发时间');
  const date = dateAt(context.run.firedAt);
  // 发包身份 devproj 托管在 EvolCore；日志源与 Bridge 插件的独立身份目录无关。
  const evolcoreHome = process.env.EVOLCORE_HOME || join(homedir(), '.evolcore');
  if (!isAbsolute(evolcoreHome)) throw new Error('EVOLCORE_HOME 必须使用绝对路径，避免随触发器工作目录变化');
  const logDir = join(evolcoreHome, 'logs');
  const cache = new Map();
  const stopAt = Date.now() + 540_000;
  let evidence;
  do {
    evidence = collectEvidence(await readJournal(logDir, date, cache), { date, now: Date.now() });
    if (!evidence.pending) break;
    await new Promise(resolve => setTimeout(resolve, 2000));
  } while (Date.now() < stopAt);
  return formatReport(evidence);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    let input = '';
    for await (const chunk of process.stdin) input += chunk;
    process.stdout.write(JSON.stringify(await collectReply(JSON.parse(input))) + '\n');
  } catch (error) {
    process.stdout.write(JSON.stringify({ outcome: 'error', text: `巡检日志收集失败：${error.message}；本次不能判断桌面目标是否故障。` }) + '\n');
    process.exitCode = 1;
  }
}
