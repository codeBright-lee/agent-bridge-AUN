import { AunThreadError, topicStatus, type ThreadContext } from "./thread-types";

export const AUN_THREAD_USAGE = "用法：mab aun thread <peers|list|show|history|create|rename|label|status|delete|summary|check-index|rebuild-index> [参数] --self <AID>；summary 支持 show/log/set/clear，set 必须传 --name <名称或->。";
export interface ThreadCommand { command: string; values: string[]; options: Record<string, string | boolean>; }
const common = ["self", "format"];
const allowed: Record<string, string[]> = {
  peers: [], list: ["page", "limit", "sort", "status", "label", "unlabeled"], show: [],
  history: ["limit", "before", "after", "direction"], create: ["name", "label", "status"], rename: [],
  label: ["clear"], status: [], delete: [], "check-index": [], "rebuild-index": ["dry-run"],
  "summary show": [], "summary log": [], "summary set": ["name", "if-rev"], "summary clear": [],
};
export function parseThreadCommand(argv: string[], remote = false): ThreadCommand {
  const args = [...argv];
  let command = args.shift() ?? "";
  if (command === "summary") command += ` ${args.shift() ?? ""}`;
  if (!Object.hasOwn(allowed, command)) throw new AunThreadError("INVALID_ARGUMENT", AUN_THREAD_USAGE);
  if (remote && !["summary show", "summary log"].includes(command)) throw new AunThreadError("NOT_ALLOWED", "远端 CLI 仅支持话题摘要读取");
  const values: string[] = [], options: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("--")) { values.push(arg); continue; }
    const key = arg.slice(2);
    if (![...common, ...allowed[command]].includes(key) || Object.hasOwn(options, key)) throw new AunThreadError("INVALID_ARGUMENT", `不支持或重复的参数：${arg}`);
    if (["clear", "unlabeled", "dry-run"].includes(key)) options[key] = true;
    else {
      const value = args[++i];
      if (value === undefined || value.startsWith("--") || !value) throw new AunThreadError("INVALID_ARGUMENT", `${arg} 需要参数`);
      options[key] = value;
    }
  }
  const count = ["peers", "check-index", "rebuild-index"].includes(command) ? 0
    : command === "rename" || command === "status" || command === "summary set" || command === "label" && !options.clear ? 2 : 1;
  if (values.length !== count) throw new AunThreadError("INVALID_ARGUMENT", `${command} 需要 ${count} 个位置参数`);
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
  return { command, values, options };
}

/** 文本只分词，不执行 shell；未闭合引号明确报错，避免命令落入模型。 */
export function threadTextArgv(text: string): string[] | undefined {
  const match = text.trim().match(/^(?:\/thread|ec[ \t]+thread|mab[ \t]+aun[ \t]+thread)(?:\s|$)/);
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
