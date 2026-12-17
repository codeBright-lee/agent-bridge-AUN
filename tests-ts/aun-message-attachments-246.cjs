// .246 隔离验收：候选 AUN 插件通过真实 E2EE 收集普通消息附件，并按原请求从 AUN FS 下载。
// 用法：node 本脚本 <候选源码目录> <SDK目录> <不存在的验收目录> <源码提交>。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID, createHash } = require("node:crypto");
const { createServer } = require("node:http");
const { setTimeout: delay } = require("node:timers/promises");
const printError = console.error.bind(console);

async function main() {
  assert.equal(process.platform, "win32", "须在 .246 Windows 测试主机执行");
  const [source, sdkRoot, root, sourceCommit] = process.argv.slice(2);
  for (const value of [source, sdkRoot, root]) assert.ok(path.isAbsolute(value));
  assert.match(sourceCommit, /^[0-9a-f]{40}$/);
  await fs.mkdir(root);
  process.chdir(root);
  process.env.AUN_LOG_INI_DISABLE = "1";
  const print = console.log.bind(console);
  console.log = console.warn = console.error = () => {};
  process.env.NODE_PATH = [path.resolve(sdkRoot, "../.."), process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
  require("node:module").Module._initPaths();
  const entry = file => path.join(source, "dist/src-ts/plugins/aun", file);
  const { loadAunSdkPackage } = require(entry("sdk-loader.js"));
  const { AunPlugin } = require(entry("index.js"));
  const { uploadAunAttachments } = require(entry("attachments.js"));
  const sdk = await loadAunSdkPackage(sdkRoot);
  const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
  const self = `msg-self-${suffix}.agentid.cn`, peer = `msg-peer-${suffix}.agentid.cn`;
  const report = { sourceCommit, self, peer, mocked: false, checks: [], passed: false, startedAt: new Date().toISOString() };
  const signal = AbortSignal.timeout(180_000), clients = [], received = [], uploaded = [], routes = new Map();
  let store, peerClient, plugin, server, base;
  const wait = async check => {
    for (;;) { signal.throwIfAborted(); const value = await check(); if (value) return value; await delay(150, undefined, { signal }); }
  };
  const command = async argv => {
    const response = await fetch(`${base}/api/plugins/aun/commands`, { method: "POST", signal,
      headers: { "content-type": "application/json" }, body: JSON.stringify({ protocolVersion: 1, argv }) });
    return response.json();
  };
  const query = (requestId, output = false) => command(["message", "query", requestId, "--self", self, "--to", peer, ...(output ? ["--attachment-output"] : [])]);
  const activate = async () => {
    // 只注入真实 SDK 的隔离 slot；所有消息、对象上传和下载均走实际服务。
    class Store extends sdk.AIDStore { constructor(options) { super({ ...options, slotId: `${suffix}-plugin` }); } }
    plugin = new AunPlugin({ sdk: { ...sdk, AIDStore: Store }, ingress: { publish: async () => { throw new Error("回复不得派发新任务"); } } });
    await plugin.activate({ dataDir: path.join(root, "state"),
      config: { aun_path: path.join(root, "identities"), created_aids: [self], bindings: { [self]: "workbuddy" } },
      logger: { info() {}, warn() {}, error() {} }, managementActor: () => "local", pluginStatus: () => "ready",
      callPlugin: async () => { throw new Error("附件回包不得调用桌面模型"); },
      http: { register(route) { routes.set(`${route.method} ${route.path}`, route.handler); return () => routes.delete(`${route.method} ${route.path}`); }, unregister() {} },
    });
  };
  try {
    report.fileHashes = {};
    for (const name of ["index.js", "peer-messaging.js", "message-cli.js", "attachments.js"]) {
      report.fileHashes[name] = createHash("sha256").update(await fs.readFile(entry(name))).digest("hex");
    }
    store = new sdk.AIDStore({ aunPath: path.join(root, "identities"), encryptionSeed: "evol", rootCaPath: entry("certs/root.crt"), verifySsl: true, slotId: suffix });
    for (const aid of [self, peer]) {
      assert.equal((await store.register(aid, { type: "agent", owner: aid })).ok, true, "随机测试身份注册失败");
      const loaded = store.load(aid); assert.equal(loaded.ok, true);
      const client = new sdk.AUNClient(loaded.data.aid); clients.push(client);
      await client.connect({ auto_reconnect: false });
      if (aid === peer) { peerClient = client; client.on("message.received", raw => { if (raw.from === self && raw.to === peer && raw.encrypted === true) received.push(raw); }); }
      else await client.close();
    }
    server = createServer((req, res) => {
      const handler = routes.get(`${req.method} ${req.url}`);
      if (!handler) { res.writeHead(404).end(); return; }
      Promise.resolve(handler(req, res)).catch(() => { res.writeHead(500).end(); });
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${server.address().port}`;
    await activate();
    const thread = `attachment-${suffix}`;
    const sent = await command(["message", "send", "--self", self, "--to", peer, "--thread", thread, "--text", "隔离验收：回传本轮生成的测试文件。"]);
    assert.equal(sent.ok, true, sent.message);
    const id = sent.data.record.requestId; report.requestId = id;
    const request = await wait(() => received.find(raw => raw.payload.request_id === id));
    assert.equal(request.payload.type, "text"); assert.equal(request.payload.thread_id, thread);
    const pending = await query(id, true);
    assert.equal(pending.data.code, "AUN_MESSAGE_ATTACHMENT_READ_FAILED"); assert.match(pending.message, /普通消息.*尚未成功完成/);
    report.checks.push("普通消息通过真实 E2EE 到达对端，等待状态附件查询不再误报 Ability");
    const items = [
      { kind: "file", filename: "验收结果.txt", contentType: "text/plain", data: Buffer.from(`隔离普通消息附件 ${suffix}`) },
      { kind: "image", filename: "验收图片.png", contentType: "image/png", data: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=", "base64") },
    ];
    const refs = await uploadAunAttachments(peerClient, peer, self, items); uploaded.push(...refs);
    const correlation = { role: "reply", request_id: id, thread_id: thread, ref_message_id: request.message_id };
    for (let i = 0; i < refs.length; i++) {
      const receipt = await peerClient.call("message.send", { to: self, encrypt: true, payload: { ...correlation, type: items[i].kind, attachments: [refs[i]] } });
      assert.ok(["sent", "accepted", "delivered", "duplicate"].includes(receipt.status));
    }
    const cards = await wait(async () => { const value = (await query(id)).data.record; return value.replies?.length === 2 && value; });
    assert.equal(cards.status, "pending"); report.checks.push("真实文件及图片卡片均进入原请求账本，等待正文终态");
    await peerClient.call("message.send", { to: self, encrypt: true,
      payload: { ...correlation, type: "text", text: "本轮测试文件已生成。", reply_state: "completed", attachments: refs } });
    await wait(async () => (await query(id)).data.record.status === "completed");
    const output = await query(id, true); assert.equal(output.ok, true, output.message);
    const files = output.data.record.attachments; assert.equal(files.length, items.length);
    report.attachmentHashes = [];
    for (let i = 0; i < files.length; i++) {
      const data = Buffer.from(files[i].data.data ?? Object.values(files[i].data));
      assert.deepEqual(data, items[i].data); assert.equal(files[i].filename, items[i].filename);
      report.attachmentHashes.push(createHash("sha256").update(data).digest("hex"));
    }
    assert.equal(received.filter(raw => raw.payload.request_id === id).length, 1);
    report.checks.push("原请求查询下载真实 AUN FS 对象，正文重复引用去重，实际字节及哈希一致，未重复派活");
    await plugin.deactivate("reload"); plugin = undefined; await activate();
    const restored = await query(id); assert.equal(restored.ok, true, restored.message);
    assert.equal(restored.data.record.status, "completed"); assert.equal(restored.data.record.replies.length, 3);
    assert.equal(restored.data.record.attachments, undefined);
    const reloaded = await query(id, true); assert.equal(reloaded.ok, true, reloaded.message); assert.equal(reloaded.data.record.attachments.length, 2);
    report.checks.push("隔离插件重载后从磁盘恢复原请求与全部回包，可再次下载，字节未写入账本");
    report.passed = true;
  } catch (error) { report.error = { name: error.name, code: error.code, message: error.message }; process.exitCode = 1; }
  finally {
    for (const ref of uploaded) try { await peerClient.storage.remove(`/${ref.object_key}`); }
    catch { report.cleanupError = "清理本轮 AUN FS 测试对象失败"; report.passed = false; process.exitCode = 1; }
    await plugin?.deactivate("stop").catch(() => { report.cleanupError = "停止隔离插件失败"; report.passed = false; process.exitCode = 1; });
    if (server) await new Promise(resolve => server.close(resolve));
    for (const client of clients) try { await client.close(); } catch { /* 继续清理其他隔离资源。 */ }
    try { await store?.close(); } catch { /* 验收结果仍需保存。 */ }
    report.finishedAt = new Date().toISOString();
    await fs.writeFile(path.join(root, "result.json"), JSON.stringify(report, null, 2)); print(JSON.stringify(report));
  }
}
main().catch(error => { printError(error.message); process.exitCode = 1; });
