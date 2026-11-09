const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { homedir } = require("node:os");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");
const fs = require("node:fs/promises");

async function main() {
const resultPath = process.env.DSH_BUSY_NEW_RESULT;
assert.ok(resultPath, "必须设置 DSH_BUSY_NEW_RESULT");
const peerAid = "devproj.agentid.cn";
const providerAid = "dshfor246.agentid.cn";
const testId = `dsh-busy-new-${randomUUID()}`;
const marker = `DSH_BUSY_NEW_${randomUUID()}`;
const result = { startedAt: new Date().toISOString(), peerAid, providerAid, testId, mocked: false, checks: {}, passed: false };
const sdk = await import(pathToFileURL(join(process.cwd(), "node_modules/@agentunion/fastaun/dist/index.js")).href);
const aunPath = join(homedir(), ".evolcore");
const store = new sdk.AIDStore({ aunPath, encryptionSeed: "evol", verifySsl: true, rootCaPath: join(aunPath, "CA/root/root.crt"), slotId: testId });
const loaded = store.load(peerAid);
assert.ok(loaded.ok && loaded.data?.aid.isPrivateKeyValid(), "真实 devproj AID 不可用");
const aun = new sdk.AUNClient(loaded.data.aid);
const incoming = [];
aun.on("message.received", raw => incoming.push(raw));
let socket;
let sequence = 0;
let originalSession;
let testSession;
let newSession;
let desktop;
let replyStart = 0;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const call = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++sequence;
  const timer = setTimeout(() => reject(new Error(`CDP ${method} 超时`)), 10_000);
  const handler = event => {
    const message = JSON.parse(event.data);
    if (message.id !== id) return;
    clearTimeout(timer);
    socket.removeEventListener("message", handler);
    if (message.error) reject(new Error(message.error.message));
    else resolve(message.result ?? {});
  };
  socket.addEventListener("message", handler);
  socket.send(JSON.stringify({ id, method, params }));
});
async function state() {
  const expression = `JSON.stringify((()=>{const c=document.querySelector('[data-conversation-content][data-conversation-session]');const e=document.querySelector('[data-composer-input][contenteditable="true"]');const labels=b=>[b.getAttribute('aria-label'),b.title,b.innerText].filter(Boolean).join(' ');return{sessionId:c?.getAttribute('data-conversation-session')||'',busy:[...document.querySelectorAll('button,[role="button"]')].some(b=>/停止|stop|interrupt/i.test(labels(b))&&!b.disabled&&b.getAttribute('aria-disabled')!=='true'),editorText:e?.innerText||'',conversationText:[...(c?.querySelectorAll('[data-chat-flow-kind="user"],[data-chat-flow-kind="assistant-step"]')||[])].map(n=>n.innerText.trim()).join('\\n\\n')}})())`;
  const value = await call("Runtime.evaluate", { expression, returnByValue: true });
  return JSON.parse(value.result.value);
}
async function waitFor(predicate, label, timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await pause(500);
  }
  throw new Error(`等待超时：${label}`);
}
async function waitReply(after, expected, timeoutMs = 180_000) {
  return waitFor(() => incoming.slice(after).find(raw =>
    (raw.from ?? raw.envelope?.from) === providerAid
      && typeof raw.payload?.text === "string" && raw.payload.text.includes(expected)), "DSH 加密 AUN 回复", timeoutMs);
}
try {
  await aun.connect({ background_sync: false, auto_reconnect: false });
  const targets = await (await fetch("http://127.0.0.1:60752/json")).json();
  const pages = targets.filter(item => item.type === "page" && item.url?.startsWith("dsh-app://app/") && item.webSocketDebuggerUrl);
  assert.equal(pages.length, 1, "DSH CDP 目标页面数量异常");
  const wsUrl = pages[0].webSocketDebuggerUrl.replace(":60751/", ":60752/");
  socket = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = () => reject(new Error("DSH CDP WebSocket 连接失败")); });
  await call("Runtime.enable");
  originalSession = (await waitFor(async () => { const value = await state(); return value.sessionId ? value : undefined; }, "当前 DSH 会话")).sessionId;

  const clientModule = require("../../dist/src-ts/plugins/dsh/cdp-client.js");
  desktop = new clientModule.DshCdpClient({
    port: 60752,
    fetchImpl: fetch,
    webSocketFactory: url => new WebSocket(url.replace(":60751/", ":60752/")),
  });
  await desktop.connect();
  testSession = originalSession;
  result.originalSession = originalSession;
  result.testSession = testSession;
  result.checks.testSessionSelected = true;

  const task = `这是 DSH 新建会话等待测试。请从 1 开始，每行输出一个整数，连续输出到 2000，不要跳号，不要省略，不要提前结束；最后单独输出校验码 ${marker}。`;
  await call("Runtime.evaluate", { expression: `(()=>{const e=document.querySelector('[data-composer-input][contenteditable="true"]');if(!e||e.innerText.trim())throw Error('测试输入框不可用或有草稿');e.focus();return true})()`, returnByValue: true, userGesture: true });
  await call("Input.insertText", { text: task });
  await call("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await call("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await waitFor(async () => (await state()).busy, "桌面任务进入生成状态", 20_000);
  result.checks.desktopGenerating = true;
  result.taskMarker = marker;

  replyStart = incoming.length;
  const sent = await aun.call("message.send", { to: providerAid, encrypt: true, payload: { type: "text", text: "/new" } });
  assert.ok(["accepted", "sent", "delivered", "duplicate"].includes(sent.status), `AUN 未确认发送：${JSON.stringify(sent)}`);
  result.aunMessageId = sent.message_id ?? sent.messageId;
  const createdReply = await waitReply(replyStart, "DSH 已创建新会话", 180_000);
  assert.equal(createdReply.encrypted, true, "新会话回包必须加密");
  assert.match(createdReply.payload.text, /DSH 已创建新会话/);
  newSession = (await waitFor(async () => { const value = await state(); return value.sessionId !== testSession && !value.busy ? value : undefined; }, "第二个 DSH 会话创建并切换")).sessionId;
  result.newSession = newSession;
  result.createReply = createdReply.payload.text;
  result.createReplyMessageId = createdReply.message_id ?? createdReply.id;
  result.checks.newSessionWaitedForReply = true;
  result.checks.newSessionDifferent = newSession !== testSession;

  replyStart = incoming.length;
  const followup = `只回复这一行校验码：${marker}`;
  const followupSent = await aun.call("message.send", { to: providerAid, encrypt: true, payload: { type: "text", text: followup } });
  assert.ok(["accepted", "sent", "delivered", "duplicate"].includes(followupSent.status), "AUN 后续消息未确认发送");
  const followupReply = await waitReply(replyStart, marker, 180_000);
  assert.equal(followupReply.encrypted, true, "后续回复必须加密");
  result.followupReply = followupReply.payload.text;
  result.followupReplyMessageId = followupReply.message_id ?? followupReply.id;
  result.checks.followupUsesNewSession = true;

  await waitFor(async () => { const value = await state(); return !value.busy && value.sessionId === newSession ? value : undefined; }, "桌面保持在新会话");
  result.passed = Object.values(result.checks).every(Boolean);
} catch (error) {
  result.error = error.message;
  process.exitCode = 1;
} finally {
  if (desktop && originalSession) {
    try {
      await waitFor(async () => { const value = await state(); return !value.busy && !value.editorText ? value : undefined; }, "测试任务完成后恢复原会话", 180_000);
      await desktop.activateSession(originalSession);
      assert.equal(await desktop.activeSession(), originalSession, "桌面测试清理未恢复原会话");
      result.checks.originalDesktopSessionRestored = true;
      result.passed = !result.error && Object.values(result.checks).every(Boolean);
    } catch (error) {
      result.cleanupError = error.message;
      result.passed = false;
      process.exitCode = 1;
    }
    desktop.close();
  }
  socket?.close();
  await aun.close().catch(() => undefined);
  await store.close();
  result.finishedAt = new Date().toISOString();
  await fs.writeFile(resultPath, JSON.stringify(result, null, 2) + "\n");
  console.log(JSON.stringify({ resultPath, passed: result.passed, error: result.error }));
}
}

main().catch(error => { console.error(error); process.exitCode = 1; });
