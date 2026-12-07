import { assertIndependentAunStore } from "../dist/src-ts/plugins/aun/identity-paths.js";
// 真实豆包媒体验证：只连接显式指定的 CDP 与会话，不修改正式配置。
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, join, resolve } from "node:path";

const require = createRequire(import.meta.url);
const { DoubaoCdpClient } = require("../dist/src-ts/plugins/doubao/cdp-client.js");
const { uploadAunAttachments, downloadAunAttachments, parseAunAttachment } = require("../dist/src-ts/plugins/aun/attachments.js");
const mode = process.argv[2];
assert.ok(["text", "image", "generate"].includes(mode), "用法：node scripts/verify-doubao-media.mjs text|image 图片路径|generate");
assert.ok(process.env.DOUBAO_CDP_PORT && process.env.DOUBAO_CONVERSATION_ID, "必须显式设置 DOUBAO_CDP_PORT 与 DOUBAO_CONVERSATION_ID");
const digest = data => createHash("sha256").update(data).digest("hex");
const describe = item => ({ filename: item.filename, contentType: item.contentType, size: item.data.byteLength, sha256: digest(item.data) });
let storageClient;
let store;
const client = new DoubaoCdpClient({ port: Number(process.env.DOUBAO_CDP_PORT), conversationId: process.env.DOUBAO_CONVERSATION_ID, timeoutMs: 240_000 });

async function roundtrip(items) {
  if (!storageClient) return items;
  const refs = await uploadAunAttachments(storageClient, process.env.AUN_TEST_AID, process.env.AUN_TEST_AID, items);
  const downloaded = await downloadAunAttachments(storageClient, refs.map(parseAunAttachment));
  assert.deepEqual(downloaded.map(describe), items.map(describe));
  console.log(JSON.stringify({ phase: "AUN 上传下载一致", attachments: downloaded.map(describe) }));
  return downloaded;
}

try {
  if (process.env.AUN_TEST_AID) {
    assert.ok(process.env.AUN_TEST_PATH && process.env.AUN_TEST_SEED, "AUN 验证需要 AUN_TEST_PATH 与 AUN_TEST_SEED");
    const { AIDStore, AUNClient } = await import("@agentunion/fastaun");
    assertIndependentAunStore(process.env.AUN_TEST_PATH);
    process.env.AUN_LOG_INI_DISABLE = "1";
    store = new AIDStore({ aunPath: process.env.AUN_TEST_PATH, encryptionSeed: process.env.AUN_TEST_SEED, verifySsl: true, rootCaPath: join(process.env.AUN_TEST_PATH, "CA/root/root.crt"), slotId: `doubao-media-${randomUUID()}` });
    const loaded = store.load(process.env.AUN_TEST_AID);
    assert.ok(loaded.ok && loaded.data, "测试身份加载失败");
    storageClient = new AUNClient(loaded.data.aid);
    await storageClient.connect({ background_sync: false, auto_reconnect: false });
  }
  await client.connect();
  let attachments;
  let marker;
  let prompt;
  if (mode === "text") {
    marker = `DOUBAO_${randomUUID().replaceAll("-", "")}`;
    attachments = [{ kind: "file", data: Buffer.from(marker), filename: "doubao-marker.txt", contentType: "text/plain" }];
    prompt = "仅回复附件文件中的完整校验标记，不要添加其他内容。";
  } else if (mode === "image") {
    assert.ok(process.argv[3], "图片模式需要 PNG 文件路径");
    attachments = [{ kind: "image", data: await readFile(process.argv[3]), filename: basename(process.argv[3]), contentType: "image/png" }];
    prompt = "只回复这张图片左右两半各是什么颜色，不要推测其他内容。";
  } else prompt = "请生成一张简单图片：纯白背景中央一个蓝色圆形，没有文字。";
  if (attachments) {
    attachments = await roundtrip(attachments);
    console.log(JSON.stringify({ phase: "输入", attachments: attachments.map(describe) }));
  }
  const result = await client.complete(prompt, undefined, attachments);
  if (marker) assert.ok(result.text.includes(marker), "回复未包含附件中的随机标记");
  if (mode === "image") assert.match(result.text, /左.*红.*右.*蓝/, "需要使用左红右蓝的验证图片");
  const outputs = result.attachments ?? (result.images ?? []).map(image => ({ ...image, kind: "image" }));
  if (mode === "generate") assert.ok(outputs.some(item => item.kind === "image"), "平台未返回生成图片");
  if (outputs.length) {
    const outputDir = resolve(process.env.DOUBAO_TEST_OUTPUT_DIR ?? "/tmp/doubao-media-verification");
    await mkdir(outputDir, { recursive: true });
    for (const item of outputs) await writeFile(join(outputDir, basename(item.filename)), item.data);
    await roundtrip(outputs.slice(0, 1));
  }
  console.log(JSON.stringify({ phase: "结果", mode, text: result.text, attachments: outputs.map(describe) }));
} finally {
  await client.close();
  await storageClient?.close();
  store?.close();
}
