import { AunThreadError, topicStatus, type ThreadContext } from "./thread-types";

export const AUN_THREAD_USAGE = "用法：aba aun thread <peers|list|show|history|create|rename|label|status|delete|summary|storage|check-index|rebuild-index> [参数] --self <AID>；summary 支持 show/log/set/clear，set 必须传 --name <名称或->；storage 支持 show/clean/compact，clean 先预览，加 --execute 才清理。";
export interface ThreadCommand { command: string; values: string[]; options: Record<string, string | boolean>; }
const common = ["self", "format", "json"];
const allowed: Record<string, string[]> = {
  peers: [], list: ["page", "limit", "sort", "status", "label", "unlabeled"], show: [],
  history: ["limit", "before", "after", "direction"], create: ["name", "label", "status", "group", "private"], rename: [],
  label: ["clear"], status: [], delete: [], "check-index": ["agent"], "rebuild-index": ["dry-run", "check", "agent"],
  "summary show": [], "summary log": [], "summary set": ["name", "if-rev"], "summary clear": [],
  "storage show": [], "storage clean": ["before", "execute"], "storage compact": [],
};
export function parseThreadCommand(argv: string[], remote = false): ThreadCommand {
  const args = [...argv];
  let command = args.shift() ?? "";
  if (command === "summary") command += ` ${args.shift() ?? ""}`;
  if (command === "storage") command += ` ${args[0] && !args[0].startsWith("--") ? args.shift() : "show"}`;
  if (!Object.hasOwn(allowed, command)) throw new AunThreadError("INVALID_ARGUMENT", AUN_THREAD_USAGE);
  if (remote && !["summary show", "summary log"].includes(command)) throw new AunThreadError("NOT_ALLOWED", "远端 CLI 仅支持话题摘要读取");
  const values: string[] = [], options: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("--")) { values.push(arg); continue; }
    const key = arg.slice(2);
    if (![...common, ...allowed[command]].includes(key) || Object.hasOwn(options, key)) throw new AunThreadError("INVALID_ARGUMENT", `不支持或重复的参数：${arg}`);
    if (["clear", "unlabeled", "dry-run", "check", "json", "group", "private", "execute"].includes(key)) options[key] = true;
    else {
      const value = args[++i];
      if (value === undefined || value.startsWith("--") || !value) throw new AunThreadError("INVALID_ARGUMENT", `${arg} 需要参数`);
      options[key] = value;
    }
  }
  const count = ["peers", "check-index", "rebuild-index"].includes(command) || command.startsWith("storage ") ? 0
    : command === "rename" || command === "status" || command === "summary set" || command === "label" && !options.clear ? 2 : 1;
  if (command === "summary set" && values.length > 2) values.splice(1, values.length - 1, values.slice(1).join(" "));
  if (values.length !== count) throw new AunThreadError("INVALID_ARGUMENT", `${command} 需要 ${count} 个位置参数`);
  for (const key of ["before", "after"]) if (options[key] !== undefined) options[key] = String(threadTime(String(options[key])));
  for (const key of ["page", "limit", "before", "after", "if-rev"]) if (options[key] !== undefined
    && (!/^\d+$/.test(String(options[key])) || !Number.isSafeInteger(Number(options[key]))
      || Number(options[key]) < (key === "if-rev" || key === "before" || key === "after" ? 0 : 1))) throw new AunThreadError("INVALID_ARGUMENT", `${key} 数值无效`);
  if (options.limit !== undefined && Number(options.limit) > 10000) throw new AunThreadError("INVALID_ARGUMENT", "limit 不得大于 10000");
  if (options.sort !== undefined && !["recent", "created"].includes(String(options.sort))) throw new AunThreadError("INVALID_ARGUMENT", "sort 必须为 recent 或 created");
  if (options.direction !== undefined && !["in", "out", "all"].includes(String(options.direction))) throw new AunThreadError("INVALID_ARGUMENT", "direction 必须为 in、out 或 all");
  if (options.status !== undefined) topicStatus(options.status);
  if (command === "status") topicStatus(values[1]);
  if (options.format !== undefined && options.format !== "json") throw new AunThreadError("INVALID_ARGUMENT", "format 仅支持 json");
  if (command === "summary set" && !options.name) throw new AunThreadError("INVALID_ARGUMENT", "summary set 必须传 --name，保留标题请传 --name -");
  if (command === "storage clean" && options.before === undefined) throw new AunThreadError("INVALID_ARGUMENT", "storage clean 必须传 --before，限定清理时间");
  if (command === "create" && !options.name) throw new AunThreadError("INVALID_ARGUMENT", "create 必须传 --name");
  if (options.group) throw new AunThreadError("NOT_SUPPORTED", "群话题的协议与成员授权尚未接入");
  if (options.agent !== undefined) {
    if (options.self !== undefined && options.agent !== options.self) throw new AunThreadError("INVALID_ARGUMENT", "--agent 与 --self 必须相同");
    options.self = options.agent;
  }
  return { command, values, options };
}

export function threadTime(value: string, now = Date.now()): number {
  let result: number;
  if (/^\d+$/.test(value)) result = Number(value) * (value.length === 10 ? 1000 : 1);
  else if (value.toLowerCase() === "now") result = now;
  else {
    const relative = value.match(/^(\d+)\s*(s|sec|secs|m|min|mins|h|hr|hrs|d|day|days)$/i);
    if (relative) result = now - Number(relative[1]) * ({ s: 1000, m: 60000, h: 3600000, d: 86400000 }[relative[2][0].toLowerCase()]!);
    else {
      const parts = value.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?)?\s*(Z|UTC|GMT|[+-]\d{2}(?::?\d{2})?)?$/i);
      if (!parts) throw new AunThreadError("INVALID_ARGUMENT", "时间需要毫秒/秒时间戳、ISO 日期或相对时间");
      const [, y, mo, d, h = "0", mi = "0", s = "0", fraction = "", zone] = parts;
      const numbers = [y, mo, d, h, mi, s].map(Number), [year, month, day, hour, minute, second] = numbers;
      const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second, Number(fraction.slice(0, 3).padEnd(3, "0"))));
      if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) throw new AunThreadError("INVALID_ARGUMENT", "日期或时间超出有效范围");
      if (zone === undefined) result = new Date(year, month - 1, day, hour, minute, second, date.getUTCMilliseconds()).getTime();
      else if (/^(Z|UTC|GMT)$/i.test(zone)) result = date.getTime();
      else {
        const offset = zone.match(/^([+-])(\d{2})(?::?(\d{2}))?$/)!;
        if (Number(offset[2]) > 14 || Number(offset[3] || 0) > 59) throw new AunThreadError("INVALID_ARGUMENT", "时区偏移无效");
        result = date.getTime() - (offset[1] === "-" ? -1 : 1) * (Number(offset[2]) * 60 + Number(offset[3] || 0)) * 60000;
      }
    }
  }
  if (!Number.isSafeInteger(result) || result < 0) throw new AunThreadError("INVALID_ARGUMENT", "时间数值无效");
  return result;
}

export const threadTextPrefix = /^(?:\/thread|aba[ \t]+aun[ \t]+thread|ec[ \t]+thread)(?:\s|$)/;

/** 文本只分词，不执行 shell；未闭合引号明确报错，避免命令落入模型。 */
export function threadTextArgv(text: string): string[] | undefined {
  const match = text.trim().match(threadTextPrefix);
  if (!match) return undefined;
  const input = text.trim().slice(match[0].length), result: string[] = [];
  let index = 0;
  while (index < input.length) {
    if (/\s/.test(input[index])) { index++; continue; }
    const quote = input[index];
    if (quote === "'" || quote === '"') {
      const end = input.indexOf(quote, index + 1);
      if (end < 0) throw new AunThreadError("INVALID_ARGUMENT", "话题命令引号未闭合");
      result.push(input.slice(index + 1, end)); index = end + 1;
      if (index < input.length && !/\s/.test(input[index])) throw new AunThreadError("INVALID_ARGUMENT", "引号参数后需要空格");
    } else {
      const start = index;
      while (index < input.length && !/\s/.test(input[index])) index++;
      result.push(input.slice(start, index));
    }
  }
  return result;
}
export function commandContext(parsed: ThreadCommand, context: ThreadContext): ThreadContext {
  if (parsed.options.self !== undefined && parsed.options.self !== context.self) throw new AunThreadError("NOT_ALLOWED", "命令本端与接收身份不匹配");
  return context;
}
