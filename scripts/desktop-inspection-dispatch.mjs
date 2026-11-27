// 本脚本只生成发包委托；正式报告由独立的日志收集 Trigger 投递给 Owner。
import { pathToFileURL } from 'node:url';

export function dispatchReply(context) {
  if (!context.run?.id || !Number.isFinite(context.run.firedAt)) throw new Error('缺少 Trigger 运行编号或触发时间');
  if (context.args?.mode && context.args.mode !== 'daily') throw new Error('不支持的发包模式');
  const date = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(context.run.firedAt);
  const compact = date.replaceAll('-', '');
  const targets = ['dshfor246', 'qw246', 'hms246', 'workbuddy246', 'doubao246'];
  const commands = targets.map(target => {
    const text = `AUN 一次性巡检（${compact} ${context.run.id}，来自 devproj.agentid.cn）。请只回复一条纯文本：先写验收码 ACC-${compact}-${target}-${context.run.id}，再写 17+25 的计算结果。本轮为一次性巡检，收件方只回复一次；本端收到成功、错误、残缺或超时后均仅记录，不确认、不追问、不补发、不要求修复。不要调用任何工具，不要读写文件。`;
    return `ecmsg send '${text}' --thread main:devproj.agentid.cn:${target}.agentid.cn --check-every none`;
  });
  return { outcome: 'success', text: [
    `${date} 北京时间 10:00 的 .246 五目标巡检发包委托，运行编号 ${context.run.id}。`,
    '本任务仅负责发包，正式结果由 10:04 的确定性日志收集任务直接发送给 Owner。不得生成“无回包”“通过0项”等汇总，也不要向 abcode 或 Owner 发送阶段报告或收尾报告。',
    '只通过当前 devproj 的获准托管通道执行下面五条命令，每次工具调用只执行一条完整命令。不要创建或查询话题，不要调用不可用的 ec thread，不要切换身份或自建 SDK 连接。',
    '每个目标只调用一次；无论成功、失败或发送结果未知，都不得重试、确认、追问或补发。不得升级、重启或启动其它桌面。排除 ZCode 和 DSH Chrome。',
    '不要创建复查 Trigger，不等待回包，不把“尚未观察”报告成“无消息”。回包触发的各目标会话同样只保留记录，不向目标或汇总会话发送任何消息。收集任务会直接读取原始收件证据。',
    ...commands,
    '执行完后只输出 [[NOOP]] 并结束。',
  ].join('\n') };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    let input = '';
    for await (const chunk of process.stdin) input += chunk;
    process.stdout.write(JSON.stringify(dispatchReply(JSON.parse(input))) + '\n');
  } catch (error) {
    process.stdout.write(JSON.stringify({ outcome: 'error', text: `生成巡检发包委托失败：${error.message}` }) + '\n');
    process.exitCode = 1;
  }
}
