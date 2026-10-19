import assert from "node:assert/strict";
import test from "node:test";
import { validateAttachments } from "../src-ts/attachments";
import type { AgentAttachment } from "../src-ts/agent";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const attachment = (data: Uint8Array, extra: Partial<AgentAttachment> = {}): AgentAttachment => ({
  kind: "file", data, filename: "资料.bin", contentType: "application/octet-stream", ...extra,
});

test("附件校验保留中文文件名并拒绝空文件", () => {
  const item = attachment(new Uint8Array([1]), { filename: "报告.bin" });
  assert.doesNotThrow(() => validateAttachments([item]));
  assert.throws(() => validateAttachments([attachment(new Uint8Array())]), /不能为空/);
});

test("图片 MIME 必须与 PNG 字节签名一致", () => {
  const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0]);
  assert.doesNotThrow(() => validateAttachments([attachment(png, { kind: "image", filename: "图.png", contentType: "image/png" })]));
  assert.throws(() => validateAttachments([attachment(png, { kind: "image", filename: "图.jpg", contentType: "image/jpeg" })]), /MIME|图片/);
});

test("附件限制单项 32 MiB、单条 8 项和总计 64 MiB", () => {
  const one = new Uint8Array(32 * 1024 * 1024);
  assert.doesNotThrow(() => validateAttachments([attachment(one)]));
  assert.throws(() => validateAttachments([attachment(new Uint8Array(32 * 1024 * 1024 + 1))]), /32/);
  const eight = Array.from({ length: 8 }, (_, index) => attachment(new Uint8Array(8 * 1024 * 1024), { filename: `${index}.bin` }));
  assert.doesNotThrow(() => validateAttachments(eight));
  assert.throws(() => validateAttachments([...eight, attachment(new Uint8Array([1]), { filename: "9.bin" })]), /8/);
  const overTotal = Array.from({ length: 8 }, (_, index) => attachment(new Uint8Array(8 * 1024 * 1024), { filename: `${index}.bin` }));
  overTotal[7] = attachment(new Uint8Array(8 * 1024 * 1024 + 1), { filename: "7.bin" });
  assert.throws(() => validateAttachments(overTotal), /64/);
});

test("带附件的会话命令按普通任务处理", async () => {
  const { ChannelSessions } = await import("../src-ts/channel-sessions");
  const directory = await mkdtemp(join(tmpdir(), "mab-attachment-session-"));
  const sessions = new ChannelSessions(directory);
  let called = false;
  let controlled = false;
  const message = { channel: "aun", peerId: "peer", text: "/new", attachments: [attachment(new Uint8Array([1]))], reply: async () => undefined };
  try {
    await sessions.run(message, "agent", async () => { called = true; return { text: "ok" }; }, async () => { controlled = true; return { text: "new", sessionId: "new" }; });
    assert.equal(called, true);
    assert.equal(controlled, false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("文件名拒绝只有路径的值、控制字符和非法 MIME", () => {
  for (const filename of [".", "..", "a/", "a\\", "a\nb.txt"]) assert.throws(() => validateAttachments([attachment(new Uint8Array([1]), { filename })]), /文件名/);
  assert.throws(() => validateAttachments([attachment(new Uint8Array([1]), { contentType: "text/plain\r\nHeader: value" })]), /MIME/);
});
