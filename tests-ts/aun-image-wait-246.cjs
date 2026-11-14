// .246 隔离验收：从已安装候选包落盘图片，交给真实 WorkBuddy 文件工具；不连接 AUN 身份、不重启服务。
const assert = require("node:assert/strict");
const { createHash, randomUUID } = require("node:crypto");
const fs = require("node:fs/promises");
const { join, resolve, relative } = require("node:path");
const { deflateSync } = require("node:zlib");

const root = resolve(process.argv[2]);
const sourceCommit = process.argv[3];
assert.match(sourceCommit || "", /^[a-f0-9]{40}$/);
assert.ok(process.env.TMPDIR, "需要本会话 TMPDIR");
assert.ok(!relative(resolve(process.env.TMPDIR), root).startsWith(".."), "隔离目录必须位于本会话 TMPDIR");
const report = { sourceCommit, startedAt: new Date().toISOString(), checks: [], warnings: [], messages: [] };
const candidate = name => join(root, "node_modules", `agent-bridge-${name}`);

// 生成普通的 24×16 RGB PNG，校验块包含标准 CRC，不依赖外部图片。
function png() {
  const crc = bytes => { let value = 0xffffffff; for (const byte of bytes) { value ^= byte; for (let i = 0; i < 8; i++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0); } return (value ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const body = Buffer.concat([Buffer.from(type), data]); const size = Buffer.alloc(4), checksum = Buffer.alloc(4); size.writeUInt32BE(data.length); checksum.writeUInt32BE(crc(body)); return Buffer.concat([size, body, checksum]); };
  const header = Buffer.alloc(13); header.writeUInt32BE(24, 0); header.writeUInt32BE(16, 4); header[8] = 8; header[9] = 2;
  const rows = Buffer.alloc(16 * (1 + 24 * 3));
  for (let y = 0; y < 16; y++) for (let x = 0; x < 24; x++) { const offset = y * 73 + 1 + x * 3; rows[offset] = 40; rows[offset + 1] = 200; rows[offset + 2] = 80; }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

async function main() {
  let client, original;
  try {
    await fs.mkdir(root, { recursive: true });
    for (const name of ["aun", "workbuddy"]) {
      const pkg = JSON.parse(await fs.readFile(join(candidate(name), "package.json"), "utf8"));
      const manifest = JSON.parse(await fs.readFile(join(candidate(name), "plugin.json"), "utf8"));
      assert.equal(pkg.version, manifest.version);
      report[name] = { version: pkg.version };
    }
    const { prepareAunModelInput } = require(join(candidate("aun"), "dist/src-ts/plugins/aun/attachments.js"));
    const { AunPlugin } = require(join(candidate("aun"), "dist/src-ts/plugins/aun/index.js"));
    assert.equal(new AunPlugin().manifest.version, report.aun.version);
    const { WorkbuddyPlugin } = require(join(candidate("workbuddy"), "dist/src-ts/plugins/workbuddy/index.js"));
    assert.equal(new WorkbuddyPlugin().manifest.version, report.workbuddy.version);
    report.checks.push("隔离安装入口及运行时清单版本一致");

    const bytes = png();
    const token = `IMAGE_PATH_${randomUUID().replaceAll("-", "")}`;
    const prepared = await prepareAunModelInput("请读取本轮图片", [{ kind: "image", filename: "验收图片.png", contentType: "image/png", data: bytes }], join(root, "data", "received-images"));
    assert.deepEqual(prepared.attachments, []);
    const file = JSON.parse(/：(".*")$/.exec(prepared.text)[1]);
    assert.deepEqual(await fs.readFile(file), bytes);
    report.file = { path: file, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    report.checks.push("图片仅在正文提供绝对路径，落盘字节与原图一致");

    const { WorkbuddyCdpClient, editorSelector } = require(join(candidate("workbuddy"), "dist/src-ts/plugins/workbuddy/cdp-client.js"));
    const healthResponse = await fetch("http://127.0.0.1:26107/api/plugins/workbuddy/health");
    assert.equal(healthResponse.ok, true);
    const health = await healthResponse.json();
    assert.equal(health.status, "ready");
    assert.ok(Number.isSafeInteger(health.details?.port), "健康接口必须提供实际 CDP 端口");
    report.cdpPort = health.details.port;
    client = new WorkbuddyCdpClient({ port: report.cdpPort, timeoutMs: 30000 });
    await client.connect();
    const snapshot = await client.evaluate(`(() => { const editor = document.querySelector(${JSON.stringify(editorSelector)}); const text = editor?.cloneNode(true); text?.querySelectorAll('[data-slate-placeholder="true"],[data-slate-zero-width]').forEach(item => item.remove()); const active = [...document.querySelectorAll('[aria-busy="true"]')].some(item => !item.closest('.cr-message-list__hydration-skeleton-content')); return { draft: text?.textContent?.replace(/[\\uFEFF\\u200B]/g, '').trim() || '', busy: Boolean(document.querySelector('button[aria-label="停止"],button[aria-label="停止生成"],button[aria-label="Stop generating"]')) || active, pending: Boolean(document.querySelector('[role="dialog"],.pending-sandbox-panel,.conversation-high-credit-approval')) }; })()`);
    assert.equal(snapshot.draft, "", "真实桌面有草稿时停止验收");
    assert.equal(snapshot.busy, false, "真实桌面仍在生成时停止验收");
    assert.equal(snapshot.pending, false, "真实桌面有待确认操作时停止验收");
    original = await client.conversationId();
    const started = Date.now();
    const response = await client.complete({ task: `${prepared.text}\n\n这是本机临时验收图片。请实际用文件工具读取图片后，回复“${token}”，并报告图片宽高和主要颜色。不要修改任何文件，不要运行其他操作。`, timeoutMs: 90000, onMessage: async text => { report.messages.push(text); } }, undefined, true);
    const output = [...report.messages, response.text].join("\n");
    assert.ok(output.includes(token), "真实后端回复缺少本轮标记");
    assert.match(output, /24/); assert.match(output, /16/); assert.match(output, /绿|green/i);
    assert.ok(report.messages.every(text => !/WorkBuddy 已等待.*秒/.test(text)), "不得回传周期等待聊天消息");
    report.elapsedMs = Date.now() - started;
    report.output = output;
    report.checks.push("真实 WorkBuddy 从绝对路径读取图片并报告宽高、颜色，未接收图片字节参数");
    report.checks.push("真实桌面调用未发送周期等待聊天消息");
    report.ok = true;
  } catch (error) { report.ok = false; report.error = error.stack || String(error); process.exitCode = 1; }
  finally {
    if (client) {
      if (original) {
        try { await client.activateConversation(original, true); report.restoredConversationId = original; }
        catch (error) { report.restoreError = String(error); report.ok = false; process.exitCode = 1; }
      }
      client.close();
    }
    report.finishedAt = new Date().toISOString();
    await fs.writeFile(join(root, "verification.json"), JSON.stringify(report, null, 2) + "\n");
    console.log(JSON.stringify(report, null, 2));
  }
}
void main();
