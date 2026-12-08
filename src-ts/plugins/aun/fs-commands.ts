import { AunFsError, MAX_AUN_FS_CLI_CAT_BYTES, type AunFsRequest } from "./fs";

export const AUN_FS_USAGE = "用法：aba fs <ls|stat|lstat|cat|cp|mv|rm|mkdir|ln|chmod|setfacl|getfacl|token|find|df|link|mount|approve|reject|umount|unmount> [参数...] [--as <aid>] [--json]\ncat 支持 --authoritative 和 --max-bytes <n>；预算默认及最高 131072 字节，超限不返回截断正文。";
export const AUN_FS_READ_COMMANDS = new Set(["ls", "stat", "lstat", "cat", "find", "df"]);

export function parseAunFsCommand(argv: string[]): { request: AunFsRequest; asAid?: string } {
  const [command, ...args] = argv;
  const fields: Record<string, string> = {
    "--as": "asAid", "--page": "page", "--page-size": "pageSize", "--name": "name", "--pattern": "name", "--type": "nodeType", "--node-type": "nodeType", "--size": "size", "--mtime": "mtime",
    "--token": "token", "--expires-at": "expiresAt", "--max-reads": "maxReads", "--allowed-aids": "allowedAids", "--expire-in-seconds": "expireInSeconds",
    "--source": "source", "--volume": "volumeId", "--source-bucket": "sourceBucket", "--mount-id": "mountId", "--request-id": "requestId", "--allow-roles": "allowRoles", "--max-uses": "maxUses", "--max-bytes": "maxBytes",
  };
  const flags: Record<string, string> = { "-r": "recursive", "--recursive": "recursive", "-p": "parents", "--parents": "parents", "-L": "followSymlinks", "--follow": "followSymlinks", "--follow-symlinks": "followSymlinks", "--overwrite": "overwrite", "--force": "overwrite", "--authoritative": "authoritative", "--readonly": "readonly", "--require-approval": "requireApproval" };
  const allowed: Record<string, string[]> = {
    ls: ["page", "pageSize", "token"], stat: ["followSymlinks", "token"], lstat: ["token"], cat: ["authoritative", "token", "maxBytes"], cp: ["recursive", "followSymlinks", "overwrite"], mv: ["overwrite"], rm: ["recursive"], mkdir: ["parents"], ln: ["overwrite"],
    chmod: ["allowRoles"], setfacl: ["expiresAt", "maxUses"], getfacl: [], token: ["token", "expiresAt", "maxReads", "allowedAids"], find: ["name", "nodeType", "size", "mtime", "page", "pageSize", "token"], df: [], link: ["expireInSeconds", "allowedAids"],
    mount: ["source", "volumeId", "sourceBucket", "readonly", "requireApproval", "expiresAt"], approve: ["mountId", "requestId"], reject: ["mountId", "requestId"], umount: [], unmount: [],
  };
  if (!allowed[command]) throw new AunFsError("UNKNOWN_COMMAND", `未知 FS 子命令：${command ?? ""}`);
  const request: AunFsRequest = { command };
  const positional: string[] = [];
  const used = new Set<string>();
  let asAid: string | undefined;
  let acl: string | undefined;
  let aclRemove = false;
  let symbolic = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (command === "ln" && arg === "-s" && !symbolic) { symbolic = true; continue; }
    if (command === "setfacl" && ["-m", "-x"].includes(arg) && acl === undefined) {
      aclRemove = arg === "-x";
      acl = args[++index];
      if (!acl) throw new AunFsError("INVALID_REQUEST", `${arg} 需要参数`);
      continue;
    }
    if (!arg.startsWith("-") || command === "chmod" && ["+r", "o-r"].includes(arg)) { positional.push(arg); continue; }
    const field = fields[arg] ?? flags[arg];
    if (!field || field !== "asAid" && !allowed[command].includes(field) || used.has(field)) throw new AunFsError("INVALID_REQUEST", `不支持的 FS 参数：${arg}`);
    used.add(field);
    let value: unknown = true;
    if (fields[arg]) {
      value = args[++index];
      if (typeof value !== "string" || !value || value.startsWith("--")) throw new AunFsError("INVALID_REQUEST", `${arg} 需要参数`);
      if (["page", "pageSize", "expiresAt", "maxReads", "maxUses", "expireInSeconds", "maxBytes"].includes(field)) {
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1) throw new AunFsError("INVALID_REQUEST", `${arg} 需要正整数`);
        value = Number(value);
      } else if (["allowRoles", "allowedAids"].includes(field)) {
        value = value.split(",");
        if ((value as string[]).some(item => !item || item.trim() !== item)) throw new AunFsError("INVALID_REQUEST", `${arg} 需要逗号分隔的非空值`);
      }
    }
    if (field === "asAid") asAid = String(value);
    else Object.assign(request, { [field]: value });
  }
  if (command === "cat") {
    request.maxBytes ??= MAX_AUN_FS_CLI_CAT_BYTES;
    if (request.maxBytes > MAX_AUN_FS_CLI_CAT_BYTES) throw new AunFsError("INVALID_REQUEST", `--max-bytes 必须是 1 到 ${MAX_AUN_FS_CLI_CAT_BYTES} 的整数`);
  }
  if (request.authoritative && request.token) throw new AunFsError("INVALID_REQUEST", "--authoritative 不能与 --token 同时使用");
  if (["cp", "mv"].includes(command)) {
    if (positional.length !== 2) throw new AunFsError("INVALID_REQUEST", `${command} 需要来源和目标路径`);
    [request.source, request.destination] = positional;
    request.path = request.destination;
  } else if (command === "mount") {
    if (positional.length === 2 && !request.source && !request.volumeId) {
      [request.source, request.destination] = positional;
      request.path = request.destination;
    } else if (positional.length === 1 && !(request.source && request.volumeId)) request.path = positional[0];
    else throw new AunFsError("INVALID_REQUEST", "mount 需要目标路径和唯一的 --source/--volume，或来源与目标路径");
  } else if (command === "ln") {
    if (!symbolic || positional.length !== 2) throw new AunFsError("INVALID_REQUEST", "ln 需要 -s、目标和软链路径");
    [request.target, request.path] = positional;
  } else if (command === "chmod") {
    if (positional.length !== 2 || !["public", "private", "+r", "o-r"].includes(positional[0])) throw new AunFsError("INVALID_REQUEST", "chmod 需要 public/private 和目标路径");
    request.visibility = ["public", "+r"].includes(positional[0]) ? "public" : "private";
    request.path = positional[1];
  } else if (command === "token") {
    if (positional.length !== 2 || !["issue", "revoke", "ls"].includes(positional[0]) || positional[0] === "revoke" && !request.token) throw new AunFsError("INVALID_REQUEST", "token 需要 issue/revoke/ls、路径；revoke 还需要 --token");
    [request.action, request.path] = positional;
  } else {
    if (positional.length !== 1) throw new AunFsError("INVALID_REQUEST", `${command} 需要一个远端路径`);
    request.path = positional[0];
    if (command === "df" && /^[^:]+:$/.test(request.path)) request.path += "/";
  }
  if (command === "setfacl") {
    const match = acl?.match(aclRemove ? /^(aid:[^:]+|role:(?:member|admin))$/ : /^(aid:[^:]+|role:(?:member|admin)):([^:]+)$/);
    if (!match) throw new AunFsError("INVALID_REQUEST", "setfacl 需要 -m aid:<AID>:<权限>/role:member:<权限>/role:admin:<权限>，或 -x <授权对象>");
    request.action = aclRemove ? "remove" : "set";
    request.granteeAid = match[1].startsWith("aid:") ? match[1].slice(4) : match[1];
    if (!aclRemove) request.perms = match[2];
  }
  return { request, ...(asAid ? { asAid } : {}) };
}
