import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { basename, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentAttachment } from "../../agent";
import { detectImageContentType, MAX_ATTACHMENTS, MAX_ATTACHMENT_BYTES, MAX_TOTAL_ATTACHMENT_BYTES } from "../../attachments";
import type { PluginAbilityInvocation } from "../../plugin";

interface FileLink { start: number; end: number; label: string; target: string }
function links(text: string): FileLink[] {
  const found: FileLink[] = [];
  for (let i = 0; i < text.length; i++) {
    if (i === 0 || text[i - 1] === "\n") {
      const fence = /^ {0,3}(`{3,}|~{3,})[^\n]*(?:\n|$)/.exec(text.slice(i));
      if (fence) {
        const closing = new RegExp(`^ {0,3}${fence[1][0]}{${fence[1].length},}[ \\t]*$`, "m");
        const rest = text.slice(i + fence[0].length), end = closing.exec(rest);
        i = end ? i + fence[0].length + end.index + end[0].length : text.length;
        continue;
      }
    }
    if (text[i] === "\\") { i++; continue; }
    if (text[i] === "`") {
      const ticks = /^`+/.exec(text.slice(i))![0], end = text.indexOf(ticks, i + ticks.length);
      i = end >= 0 ? end + ticks.length - 1 : i + ticks.length - 1;
      continue;
    }
    const start = i, image = text[i] === "!" && text[i + 1] === "[";
    if (image) i++;
    if (text[i] !== "[") continue;
    let close = i + 1, depth = 1;
    for (; close < text.length && text[close] !== "\n"; close++) {
      if (text[close] === "\\") { close++; continue; }
      if (text[close] === "[") depth++;
      if (text[close] === "]" && --depth === 0) break;
    }
    if (depth || text[close + 1] !== "(") continue;
    let end = close + 2, nested = 1, angle = false;
    for (; end < text.length && text[end] !== "\n"; end++) {
      if (text[end] === "\\" && /[()<>]/.test(text[end + 1] ?? "")) { end++; continue; }
      if (text[end] === "<") angle = true;
      if (text[end] === ">") angle = false;
      if (!angle && text[end] === "(") nested++;
      if (!angle && text[end] === ")" && --nested === 0) break;
    }
    if (nested) continue;
    const raw = text.slice(close + 2, end).trim();
    const target = raw.startsWith("<") ? /^<([^>]+)>/.exec(raw)?.[1] : raw.replace(/\s+["'][^\n]*["']$/, "");
    const local = target && (/^file:/i.test(target) || !/^(?:#|\/\/|[a-z][a-z\d+.-]*:)/i.test(target.replace(/^[a-z]:[\\/]/i, "/")));
    if (local) {
      found.push({ start, end: end + 1, label: text.slice(start, close + 1), target });
    }
    i = end;
  }
  return found;
}

const failure = (code: string, message: string) => Object.assign(new Error(`${code}：${message}`), { code });
function protectedPath(path: string): boolean {
  return path.split(/[\\/]/).some(part => /^(?:\.git|\.ssh|\.gnupg|\.aws|\.kube|\.azure)$/i.test(part))
    || /^(?:\.env(?:\..*)?|\.npmrc|\.pypirc|credentials(?:\.json)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?)$|\.(?:pem|key|p12|pfx)$/i.test(basename(path));
}
function mime(path: string, data: Uint8Array): string {
  return detectImageContentType(data) ?? ({ ".md": "text/markdown", ".txt": "text/plain", ".json": "application/json", ".csv": "text/csv", ".html": "text/html", ".pdf": "application/pdf", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ".mp4": "video/mp4" }[extname(path).toLowerCase()] ?? "application/octet-stream");
}

export async function publishLocalFileLinks(text: string, cwd: string, invocation: PluginAbilityInvocation, check: () => void): Promise<{ text: string; attachments?: Array<Record<string, unknown>> }> {
  const matches = links(text);
  if (!matches.length) return { text };
  const root = await realpath(cwd);
  const cache = new Map<string, { url?: string; error?: string }>();
  const attachments: Array<Record<string, unknown>> = [];
  const notices: string[] = [];
  let result = "", offset = 0, total = 0, attempted = 0;
  for (const link of matches) {
    check();
    let entry: { url?: string; error?: string }, fragment = "";
    try {
      let target = link.target.replace(/\\([()<> ])/g, "$1");
      const hash = target.indexOf("#");
      if (hash >= 0) { fragment = target.slice(hash); target = target.slice(0, hash); }
      const line = /:(\d+)(?::\d+)?$/.exec(target);
      if (line) { target = target.slice(0, line.index); fragment ||= `#L${line[1]}`; }
      target = /^file:/i.test(target) ? fileURLToPath(target) : target.replace(/(?:%[\da-f]{2})+/gi, encoded => decodeURIComponent(encoded));
      if (/[\u0000-\u001f\u007f]/.test(target) || /^\\\\/.test(target)) throw failure("CODEX_FILE_PATH_INVALID", "文件路径无效");
      const path = resolve(root, target), lexical = relative(root, path);
      if (lexical === ".." || lexical.startsWith(`..${sep}`) || isAbsolute(lexical)) throw failure("CODEX_FILE_OUTSIDE_WORKSPACE", "仅交付当前话题工作目录内的文件");
      if (protectedPath(path)) throw failure("CODEX_FILE_PROTECTED", "内部数据或凭据文件不自动上传");
      const actual = await realpath(path).catch(error => { if (error.code === "ENOENT") throw failure("CODEX_FILE_NOT_FOUND", "文件不存在"); throw error; });
      const resolved = relative(root, actual);
      if (resolved === ".." || resolved.startsWith(`..${sep}`) || isAbsolute(resolved)) throw failure("CODEX_FILE_OUTSIDE_WORKSPACE", "文件实际位置不在当前话题工作目录内");
      if (protectedPath(actual)) throw failure("CODEX_FILE_PROTECTED", "内部数据或凭据文件不自动上传");
      const cached = cache.get(actual);
      if (cached) entry = cached;
      else {
        entry = {};
        cache.set(actual, entry);
        try {
          if (++attempted > MAX_ATTACHMENTS) throw failure("CODEX_FILE_COUNT_LIMIT", "单段最多交付 8 个文件");
          const file = await open(actual, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
          let data: Buffer;
          try {
            const before = await file.stat();
            if (!before.isFile()) throw failure("CODEX_FILE_NOT_REGULAR", "目标不是普通文件");
            if (before.size > MAX_ATTACHMENT_BYTES || total + before.size > MAX_TOTAL_ATTACHMENT_BYTES) throw failure("CODEX_FILE_TOO_LARGE", "单文件最多 32 MiB，单段总计最多 64 MiB");
            if (!before.size) throw failure("CODEX_FILE_EMPTY", "文件内容为空");
            const buffer = Buffer.alloc(before.size + 1);
            let size = 0;
            while (size < buffer.length) { check(); const read = await file.read(buffer, size, buffer.length - size, null); if (!read.bytesRead) break; size += read.bytesRead; }
            const after = await file.stat();
            if (size !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || await realpath(path) !== actual) throw failure("CODEX_FILE_CHANGED", "读取期间文件发生变化，请重新交付");
            data = buffer.subarray(0, size);
          } finally { await file.close(); }
          check(); total += data.byteLength;
          if (!invocation.uploadAttachments) throw failure("CODEX_FILE_UPLOAD_UNAVAILABLE", "宿主未提供认证 FS 上传入口，请更新 AUN 插件及后台");
          const contentType = mime(actual, data), sha256 = createHash("sha256").update(data).digest("hex");
          const item: AgentAttachment = { kind: detectImageContentType(data) ? "image" : "file", data, filename: basename(actual), contentType };
          const refs = await invocation.uploadAttachments([item]).catch(error => { throw failure("CODEX_FILE_UPLOAD_FAILED", error instanceof Error ? error.message : String(error)); });
          check();
          const ref = refs?.[0];
          if (refs?.length !== 1 || ref?.owner_aid !== invocation.providerAid || typeof ref.object_key !== "string" || !/^[a-z\d._-]+(?:\/[a-z\d._-]+)*$/i.test(ref.object_key) || ref.object_key.split("/").some(p => p === "." || p === "..")
            || ref.sha256 !== sha256 || ref.size_bytes !== data.byteLength || ref.filename !== item.filename || ref.content_type !== contentType) throw failure("CODEX_FILE_UPLOAD_INVALID", "FS 引用与交付文件不一致");
          entry.url = `https://${invocation.providerAid}/${ref.object_key.split("/").map(encodeURIComponent).join("/")}`;
          attachments.push(ref);
        } catch (error) { check(); entry.error = error instanceof Error ? error.message : String(error); }
      }
    } catch (error) { check(); entry = { error: error instanceof Error ? error.message : String(error) }; }
    result += text.slice(offset, link.start);
    if (entry.url) result += `${link.label}(${entry.url}${fragment})`;
    else {
      const label = link.label.replace(/^!?\[/, "").replace(/\]$/, "");
      result += `${label}（文件未交付）`;
      const notice = `${label}：${entry.error ?? "CODEX_FILE_DELIVERY_FAILED：文件未交付"}`;
      if (!notices.includes(notice)) notices.push(notice);
    }
    offset = link.end;
  }
  return { text: result + text.slice(offset) + (notices.length ? `\n\n文件交付说明：\n${notices.join("\n")}` : ""), ...(attachments.length ? { attachments } : {}) };
}
