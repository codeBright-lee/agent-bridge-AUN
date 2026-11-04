// 使用真实 devproj 身份验证正式 AID；仅生成独立测试话题，不替换桌面或 AUN 实现。
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { mkdir, writeFile } = require("node:fs/promises");
const { homedir } = require("node:os");
const { join, dirname } = require("node:path");
const { pathToFileURL } = require("node:url");

(async () => {
  const resultPath = process.env.RELEASE_PEER_RESULT;
  assert.ok(resultPath, "必须指定真机证据路径 RELEASE_PEER_RESULT");
  const cases = JSON.parse(process.env.RELEASE_PEER_CASES || "[]");
  assert.ok(cases.length, "必须指定已确认绑定的正式 AID");
  const peerAid = "devproj.agentid.cn";
  const result = { startedAt: new Date().toISOString(), peerAid, mocked: false, cases: [], ok: false };
  result.sdkVersion = JSON.parse(await require("node:fs/promises").readFile(join(process.cwd(), "node_modules/@agentunion/fastaun/package.json"), "utf8")).version;
  assert.equal(result.sdkVersion, "0.5.31", "真机验收必须使用 SDK 0.5.31");
  const sdk = await import(pathToFileURL(join(process.cwd(), "node_modules/@agentunion/fastaun/dist/index.js")).href);
  const aunPath = join(homedir(), ".evolcore");
  const store = new sdk.AIDStore({ aunPath, encryptionSeed: "evol", verifySsl: true, rootCaPath: join(aunPath, "CA/root/root.crt"), slotId: "mab-release-20261104-" + randomUUID() });
  let client;
  const messages = [];
  const save = async () => { await mkdir(dirname(resultPath), { recursive: true }); await writeFile(resultPath, JSON.stringify(result, null, 2) + "\n"); };
  const waitReply = async (aid, thread, after, check, timeoutMs = 180000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      for (const raw of messages.slice(after)) {
        if ((raw.from ?? raw.envelope?.from) !== aid || raw.payload?.thread_id !== thread) continue;
        const text = raw.payload.text || "";
        if (/消息处理失败|请求失败|新建会话失败|API 不可用|MODEL_FAILED|TASK_FAILED/.test(text)) throw new Error(text);
        if (check(text)) { assert.equal(raw.encrypted, true, "必须取得真实加密回包"); return text; }
      }
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    throw new Error("真实 AUN 回复超时；已收到：" + JSON.stringify(messages.slice(after).filter(raw => (raw.from ?? raw.envelope?.from) === aid).map(raw => raw.payload)));
  };
  try {
    const loaded = store.load(peerAid);
    assert.equal(loaded.ok, true, "真实 devproj 身份加载失败");
    assert.equal(loaded.data.aid.isPrivateKeyValid(), true, "devproj 私钥不可用");
    client = new sdk.AUNClient(loaded.data.aid);
    client.on("message.received", raw => messages.push(raw));
    await client.connect();
    for (const item of cases) {
      const entry = { ...item, startedAt: new Date().toISOString(), steps: [], ok: false };
      result.cases.push(entry); await save();
      try {
        const thread = "mab-release-20261104-" + item.id + "-" + randomUUID();
        const marker = "MAB_" + item.id.replace(/-/g, "_").toUpperCase() + "_" + Date.now();
        const tasks = item.command ? [{ text: item.command.replaceAll("$MARKER", marker), check: text => text.includes(item.expected ?? marker) }] : [
          { text: "这是通信验收，只回复以下代码，后续在本话题记住它：" + marker, check: text => text.includes(marker) },
          { text: "上一条要求你记住的验收代码是什么？只回复代码。", check: text => text.includes(marker) },
        ];
        for (const task of tasks) {
          const after = messages.length;
          const sent = await client.call("message.send", { to: item.aid, encrypt: true, payload: { type: "text", text: task.text, thread_id: thread } });
          assert.ok(["accepted", "sent", "delivered", "duplicate"].includes(sent.status), "AUN 未确认发送");
          const reply = await waitReply(item.aid, thread, after, task.check);
          entry.steps.push({ sendResult: sent, sentAt: new Date().toISOString(), task: task.text, reply, thread, encrypted: true });
          await save(); console.log(JSON.stringify({ id: item.id, aid: item.aid, step: entry.steps.length, reply }));
        }
        entry.ok = true;
      } catch (error) { entry.error = error.message; console.error(JSON.stringify({ id: item.id, error: entry.error })); }
      entry.finishedAt = new Date().toISOString(); await save();
    }
    result.ok = result.cases.every(item => item.ok);
  } catch (error) { result.error = error.message; }
  finally {
    try { await client?.close(); await store.close(); } catch (error) { result.cleanupError = error.message; result.ok = false; }
    result.finishedAt = new Date().toISOString(); await save();
    console.log(JSON.stringify({ resultPath, ok: result.ok })); if (!result.ok) process.exitCode = 1;
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
