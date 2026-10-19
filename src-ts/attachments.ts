import type { AgentAttachment } from "./agent";

export const MAX_ATTACHMENT_BYTES = 32 * 1024 * 1024;
export const MAX_ATTACHMENTS = 8;
export const MAX_TOTAL_ATTACHMENT_BYTES = 64 * 1024 * 1024;

export function detectImageContentType(data: Uint8Array): "image/png" | "image/jpeg" | "image/webp" | undefined {
  if (data.length >= 8 && data.slice(0, 8).every((value, index) => value === [137, 80, 78, 71, 13, 10, 26, 10][index])) return "image/png";
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  if (data.length >= 12 && String.fromCharCode(...data.slice(0, 4)) === "RIFF" && String.fromCharCode(...data.slice(8, 12)) === "WEBP") return "image/webp";
  return undefined;
}

export function attachmentFilename(filename: string): string {
  if (typeof filename !== "string" || /[\u0000-\u001f\u007f]/.test(filename)) throw new Error("附件文件名无效");
  const name = filename.split(/[\\/]/).pop() ?? "";
  if (!name.trim() || name === "." || name === "..") throw new Error("附件文件名无效");
  return name;
}

export function validateAttachment(item: AgentAttachment): void {
  if (!item || !(item.data instanceof Uint8Array) || item.data.byteLength === 0) throw new Error("附件内容不能为空");
  if (item.data.byteLength > MAX_ATTACHMENT_BYTES) throw new Error("单个附件不能超过 32 MiB");
  attachmentFilename(item.filename);
  if (item.kind !== "image" && item.kind !== "file") throw new Error("附件类型无效");
  if (typeof item.contentType !== "string" || !/^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/.test(item.contentType)) throw new Error("附件 MIME 类型无效");
  if (item.kind === "image") {
    const detected = detectImageContentType(item.data);
    if (!detected || detected !== item.contentType.toLowerCase()) throw new Error("图片内容与 MIME 类型不一致");
  }
}

export function validateAttachments(items: readonly AgentAttachment[] | undefined): void {
  if (!items) return;
  if (!Array.isArray(items)) throw new Error("附件列表无效");
  if (items.length > MAX_ATTACHMENTS) throw new Error("单条消息最多包含 8 个附件");
  let total = 0;
  for (const item of items) { validateAttachment(item); total += item.data.byteLength; }
  if (total > MAX_TOTAL_ATTACHMENT_BYTES) throw new Error("单条消息附件总大小不能超过 64 MiB");
}

export function asAttachments(images: readonly { data: Uint8Array; filename: string; contentType: string }[] | undefined): AgentAttachment[] {
  return (images ?? []).map((image) => ({ ...image, kind: "image" as const }));
}
