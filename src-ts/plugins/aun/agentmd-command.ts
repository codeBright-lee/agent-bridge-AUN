/** 只识别整条名片命令；引号用于分隔参数，文本从不交给 shell。 */
export function parseAgentMdCommand(text: string): { verb: string; aid: string; values: string[]; json: boolean } | undefined {
  const prefix = text.match(/^(?:ec[ \t]+aid|mab[ \t]+aun)[ \t]+agentmd(?:[ \t]+|$)/);
  if (!prefix) return undefined;
  const input = text.slice(prefix[0].length);
  const args: string[] = [];
  let position = 0;
  while (position < input.length) {
    while (/\s/.test(input[position] ?? "") && position < input.length) position++;
    if (position === input.length) break;
    const quote = input[position];
    if (quote === "'" || quote === '"') {
      const start = position++;
      if (quote === '"') {
        while (position < input.length) {
          if (input[position] === "\\") { position += 2; continue; }
          if (input[position++] === '"') break;
        }
        try { args.push(JSON.parse(input.slice(start, position))); }
        catch { throw new Error("双引号参数必须是完整的 JSON 字符串；普通正文可使用单引号"); }
      } else {
        const end = input.indexOf("'", position);
        if (end < 0) throw new Error("名片命令的单引号未闭合");
        args.push(input.slice(position, end)); position = end + 1;
      }
      if (position < input.length && !/\s/.test(input[position])) throw new Error("引号参数后需要空格或换行");
    } else {
      const end = input.slice(position).search(/\s/);
      const length = end < 0 ? input.length - position : end;
      args.push(input.slice(position, position + length)); position += length;
    }
  }
  let json = false;
  // 格式选项只允许出现在尾部，正文中的选项字样保持原样。
  if (args.at(-1) === "--json") { json = true; args.pop(); }
  else if (args.at(-2) === "--format" && args.at(-1) === "json") { json = true; args.splice(-2); }
  const [verb = "", aid = "", ...values] = args;
  if (!["get", "set", "put"].includes(verb) || !aid) throw new Error("用法：ec aid agentmd get <当前AID> | set <当前AID> <字段> <值> | put <当前AID> <完整Markdown>");
  return { verb, aid, values, json };
}
