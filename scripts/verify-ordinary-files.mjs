import { assertIndependentAunStore } from "../dist/src-ts/plugins/aun/identity-paths.js";
// 真实 AID 普通文件读写验收；运行前须通过 CLI/CDP 确认目标桌面空闲、无草稿及附件。
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AIDStore, AUNClient } from "@agentunion/fastaun";

const require = createRequire(import.meta.url);
const { uploadAunAttachments, downloadAunAttachments, parseAunAttachment } = require("../dist/src-ts/plugins/aun/attachments.js");
const target = process.argv[2];
assert.match(target ?? "", /^[a-zA-Z0-9.-]+\.agentid\.cn$/, "用法：node scripts/verify-ordinary-files.mjs 目标.agentid.cn");
const { AUN_TEST_AID: peer, AUN_TEST_PATH: aunPath, AUN_TEST_SEED: seed } = process.env;
assert.ok(peer && aunPath && seed, "必须设置 AUN_TEST_AID、AUN_TEST_PATH 和 AUN_TEST_SEED，且使用已有测试身份");
assert.notEqual(peer, target, "测试发送身份和目标身份不能相同");
const thread = `ordinary-file-${randomUUID()}`;
const directory = join(tmpdir(), thread);
const marker = `FILE_READ_${randomUUID()}`;
const input = { kind: "file", filename: "读写输入.txt", contentType: "text/plain", data: Buffer.from(`${marker}\n中文文件读写验证\n`, "utf8") };
const expected = Buffer.concat([input.data, Buffer.from("写入校验=完成\n", "utf8")]);
const describe = (item) => ({ filename: item.filename, contentType: item.contentType, kind: item.kind, size: item.data.byteLength, sha256: createHash("sha256").update(item.data).digest("hex") });
const prompt = "本轮仅做一个很小的普通文本文件读写测试，不要生成图片或视频。请用真实文件工具读取本次附件“读写输入.txt”，在最终正文中用 Markdown 代码块原样报告附件第一行的完整随机校验串。用真实文件写入工具创建一个新的 UTF-8（无 BOM、LF 换行）文件“读写结果.txt”：完整保留输入文件的全部原始文本与末尾换行，再追加一行“写入校验=完成”及一个 LF 换行。用你当前平台的正式文件交付工具把“读写结果.txt”作为可下载的文件附件回传，不能只输出正文、代码块或路径；无需回传原输入文件。如果平台没有创建或交付普通文件的工具，请明确说明限制，不要声称已经发出文件。";
assert.ok(!prompt.includes(marker), "提示词不能泄露文件内的随机串");
await mkdir(directory, { mode: 0o700 });
await writeFile(join(directory, input.filename), input.data, { mode: 0o600 });
const evidence = { peer, target, thread, startedAt: new Date().toISOString(), input: describe(input), expected: describe({ ...input, filename: "读写结果.txt", data: expected }), replies: [], passed: false };
const save = () => writeFile(join(directory, "result.json"), JSON.stringify(evidence, null, 2) + "\n", { mode: 0o600 });
assertIndependentAunStore(aunPath);
process.env.AUN_LOG_INI_DISABLE = "1";
const store = new AIDStore({ aunPath, encryptionSeed: seed, verifySsl: true, rootCaPath: join(aunPath, "CA/root/root.crt"), slotId: thread });
let client;
let queue = Promise.resolve();
let failure;
let verified = false;
let textMarkerReturned = false;
let accepting = true;
const seen = new Set();
try {
  const loaded = store.load(peer);
  assert.ok(loaded.ok && loaded.data, "已有测试身份加载失败");
  client = new AUNClient(loaded.data.aid);
  client.on("message.received", (message) => {
    if (!accepting || message.from !== target || message.payload?.thread_id !== thread) return;
    const id = message.message_id ?? message.id;
    if (id && seen.has(id)) return;
    if (id) seen.add(id);
    queue = queue.then(async () => {
      const payload = message.payload;
      const outputs = await downloadAunAttachments(client, (payload.attachments ?? []).map(parseAunAttachment));
      const text = String(payload.text ?? "");
      textMarkerReturned ||= payload.type === "text" && text.includes(marker);
      evidence.replies.push({ id, type: payload.type, textLength: text.length, codeBlockReturned: payload.type === "text" && text.includes("```"), textMarkerReturned: payload.type === "text" && text.includes(marker), receivedAt: new Date().toISOString(), attachments: outputs.map(describe) });
      for (const item of outputs) {
        if (item.filename !== "读写结果.txt") continue;
        assert.equal(payload.type, "file", "AUN 消息类型必须是普通文件");
        assert.equal(item.kind, "file", "插件附件类型必须是普通文件");
        assert.ok(["text/plain", "application/octet-stream"].includes(item.contentType.split(";")[0]), "TXT 的 MIME 类型不符");
        assert.ok(Buffer.from(item.data).equals(expected), "回传字节与输入原文加追加行不一致");
        await writeFile(join(directory, "读写结果.txt"), item.data, { mode: 0o600 });
        verified = true;
      }
      await save();
      console.log(JSON.stringify({ event: "收到同话题回复", type: payload.type, attachments: outputs.map(describe), verified, textMarkerReturned }));
      if (/^(附件接收失败|附件处理失败|附件回传失败|消息处理失败)/.test(text)) throw new Error("正式路由返回附件处理失败，未自动重发");
    }).catch((error) => { failure = error; });
  });
  await client.connect({ background_sync: false, auto_reconnect: false });
  const refs = await uploadAunAttachments(client, peer, target, [input]);
  await client.call("message.send", { to: target, encrypt: true, payload: { type: "file", text: prompt, thread_id: thread, attachments: refs } });
  evidence.sentAt = new Date().toISOString();
  await save();
  console.log(JSON.stringify({ event: "已发送普通文件", peer, target, thread, resultPath: join(directory, "result.json") }));
  const deadline = Date.now() + 240_000;
  while (Date.now() < deadline && !(verified && textMarkerReturned) && !failure) await new Promise((resolve) => setTimeout(resolve, 1000));
  accepting = false;
  await queue;
  if (failure) throw failure;
  assert.ok(verified, "未收到字节校验通过的新建文件附件，未自动重发或重启服务");
  assert.ok(textMarkerReturned, "未收到含正确校验串的独立正文，文件卡片内的文字不能替代聊天正文");
  // 新文件完整包含仅在输入附件中的随机串与中文文本，可独立证明读取和写入。
  evidence.passed = true;
  evidence.textMarkerReturned = textMarkerReturned;
  evidence.finishedAt = new Date().toISOString();
  console.log(JSON.stringify({ event: "普通文件读写闭环通过", target, thread, textMarkerReturned, resultPath: join(directory, "result.json") }));
} catch (error) {
  evidence.failure = String(error.message).replace(/https?:\/\/\S+/g, "[地址已隐藏]");
  console.error(JSON.stringify({ event: "普通文件读写未通过", target, thread, error: evidence.failure }));
  process.exitCode = 1;
} finally {
  accepting = false;
  try { await client?.close(); await queue; await save(); }
  finally { store.close(); }
}
