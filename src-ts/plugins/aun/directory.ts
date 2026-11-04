import { AunFsError } from "./fs";

export const AUN_DIRECTORY_USAGE = "mab directory list [--page <页码>] [--limit <1-100>] [--self <已连接 AID>] [--format json]\n      mab directory show <AID或名称> [--self <已连接 AID>] [--format json]";

export function parseDirectoryCommand(args: string[]): { action: "list" | "show"; selfAid?: string; target?: string; page: number; limit: number } {
  const action = args[0] === "info" ? "show" : args[0];
  if (action !== "list" && action !== "show") throw new AunFsError("INVALID_REQUEST", AUN_DIRECTORY_USAGE);
  const flags = new Map<string, string>();
  const positional: string[] = [];
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith("--")) {
      if (!["--self", "--page", "--limit"].includes(arg) || flags.has(arg) || !args[i + 1] || args[i + 1].startsWith("--")) throw new AunFsError("INVALID_REQUEST", `名录参数无效：${arg}`);
      flags.set(arg, args[++i]);
    } else positional.push(arg);
  }
  const page = flags.get("--page") ?? "1", limit = flags.get("--limit") ?? "20";
  if (!/^[1-9]\d*$/.test(page) || !Number.isSafeInteger(Number(page)) || !/^[1-9]\d*$/.test(limit) || Number(limit) > 100
    || action === "list" && positional.length || action === "show" && (!positional.length || flags.has("--page") || flags.has("--limit"))) throw new AunFsError("INVALID_REQUEST", "名录命令参数无效，页码从 1 开始，每页最多 100 条；show 需要 AID 或名称");
  return { action, selfAid: flags.get("--self"), page: Number(page), limit: Number(limit), target: positional.join(" ") || undefined };
}

export function queryOwnerDirectory(directory: Record<string, any>, query: ReturnType<typeof parseDirectoryCommand>, selfAid: string, ownerAid: string): { message: string; data: Record<string, unknown> } {
  const blocked = new Set(directory.blocked_aids.map((item: { target_id: string }) => item.target_id));
  const entries: Array<Record<string, any>> = [];
  for (const entry of [directory.owner, directory.personal_assistant, ...directory.entries]) {
    if (entry && !blocked.has(entry.aid)) {
      const existing = entries.findIndex(item => item.aid === entry.aid);
      if (existing < 0) entries.push(entry);
      else entries[existing] = { ...entries[existing], ...entry };
    }
  }
  const base = { selfAid, ownerAid, path: "/data/directories/v2/contacts.json" };
  if (query.action === "show") {
    const target = query.target!.replace(/^@/, "").toLowerCase();
    const matches = entries.filter(entry => entry.aid.toLowerCase() === target || typeof entry.name === "string" && entry.name.toLowerCase() === target);
    if (!matches.length) throw new AunFsError("DIRECTORY_NOT_FOUND", `Owner 名录中未找到联系人：${query.target}`);
    return { message: `名录详情：\n${JSON.stringify(matches, null, 2)}`, data: { ...base, entries: matches, ...(matches.length === 1 ? { entry: matches[0] } : {}) } };
  }
  const offset = (query.page - 1) * query.limit;
  if (!Number.isSafeInteger(offset)) throw new AunFsError("INVALID_REQUEST", "名录页码超出范围");
  const page = entries.slice(offset, offset + query.limit);
  return { message: `Owner 名录（第 ${query.page} 页，共 ${entries.length} 项）：\n${page.map(entry => `${entry.aid} ${entry.name ?? ""}`).join("\n")}`, data: { ...base, entries: page, total: entries.length, page: query.page, limit: query.limit, hasMore: offset + page.length < entries.length } };
}
