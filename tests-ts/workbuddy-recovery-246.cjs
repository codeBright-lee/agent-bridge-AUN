// 在 .246 的真实 WorkBuddy 上验证，只断开本探针的连接，并使用独立原生任务。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { randomUUID } = require("node:crypto");
const { join, resolve } = require("node:path");
const { homedir } = require("node:os");

const candidate = resolve(process.argv[2]);
const { DesktopCdp } = require(join(candidate, "dist/src-ts/desktop-cdp.js"));
const { WorkbuddyCdpClient } = require(join(candidate, "dist/src-ts/plugins/workbuddy/cdp-client.js"));
const { WorkbuddyPlugin } = require(join(candidate, "dist/src-ts/plugins/workbuddy/index.js"));
const report = { checks: [], connections: 0, clicks: 0, replies: [] };
const lifecycle = new AbortController();
const requests = new AbortController();
let phase = "idle", client, plugin, original, nativeId;

async function api(path) {
  const token = (await fs.readFile(join(homedir(), ".agent-bridge/token.txt"), "utf8")).trim();
  const response = await fetch(`http://127.0.0.1:26107${path}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
  assert.equal(response.status, 200, `无法读取 ${path}`);
  return response.json();
}

async function main() {
  const health = await api("/api/plugins/workbuddy/health");
  assert.equal(health.status, "ready");
  const port = health.details.port;
  assert.ok(Number.isInteger(port));
  const config = await api("/api/plugins/workbuddy/config");
  const { findExecutable } = require(join(candidate, "dist/src-ts/plugins/workbuddy/executable.js"));
  client = new WorkbuddyCdpClient({ port, timeoutMs: 8_000, windowsExecutable: () => findExecutable(config.executablePath), createCdp: options => new DesktopCdp({
    ...options,
    webSocket(url) {
      const socket = new WebSocket(url);
      const send = socket.send.bind(socket);
      socket.send = data => {
        const command = JSON.parse(data);
        const expression = command.params?.expression ?? "";
        if (phase === "before" && expression.includes("editor.insertText(")) {
          report.checks.push("填写前关闭真实 WebSocket");
          phase = "submitted";
          socket.close();
          return;
        }
        if (phase !== "idle" && expression.includes("button.click(); return true;")) report.clicks++;
        if (phase === "submitted" && expression.includes("finished: finished")) {
          report.checks.push("屏蔽首次回复读取命令，等待共享 CDP 超时");
          phase = "read";
          return;
        }
        send(data);
      };
      return socket;
    },
  }, lifecycle.signal, (stage, fields) => {
    if (stage === "CDP 连接成功") report.connections++;
    if (stage === "CDP 命令超时") report.timeoutMethod = fields.method;
  }) });
  plugin = new WorkbuddyPlugin({ client, desktopRecoveryWatch: false, expertSelection: false });
  await plugin.activate({ config: { transport: "cdp", dailyPoints: false, autoStart: false }, signal: lifecycle.signal,
    logger: { info() {}, warn(message) { if (message.includes("保留原请求")) report.checks.push(message); }, error() {} } });
  original = await client.conversationId();
  const state = await client.historyAvailability();
  assert.ok(original && !state.draft && !state.waiting && !state.generating, "WorkBuddy 正在使用或有未发送草稿");
  const logicalId = randomUUID();
  nativeId = await client.createCollaborationTask(`连接恢复验收 ${logicalId.slice(0, 8)}`);
  await plugin.bindHistorySession(logicalId, nativeId);
  report.nativeSessionId = nativeId;
  const nonce = randomUUID().slice(0, 8);
  const tokens = [`WB_RECOVERY_${nonce}_A`, `WB_RECOVERY_${nonce}_B`];
  const prompts = tokens.map(code => `这是连接恢复验收。只回复 ${code}，无需执行任何操作。`);
  const signal = AbortSignal.any([requests.signal, lifecycle.signal, AbortSignal.timeout(150_000)]);
  phase = "before";
  const responses = await Promise.all(prompts.map((task, index) => plugin.handle({ task, sessionId: logicalId, timeoutMs: 45_000, signal,
    aunExecution: { requestId: `wb-recovery-${nonce}-${index}`, providerAid: "workbuddy246.agentid.cn", callerAid: "validation.agentid.cn" },
    onMessage: async text => { report.replies.push(text); },
  })));
  for (const [index, response] of responses.entries()) assert.ok(response.text.includes(tokens[index]), `第 ${index + 1} 条消息未收到对应校验码`);
  assert.equal(await client.conversationId(), nativeId);
  const counts = await client.evaluate(`(async () => {
    const id = ${JSON.stringify(nativeId)};
    const task = await globalThis.wb.conversations.get(id);
    if (task.info.id !== id || task.info.transport !== 'local') throw new Error('验收会话身份不匹配');
    const history = await task.requests({ resultScope: 'all' });
    return ${JSON.stringify(prompts)}.map(prompt => history.items.filter(item => JSON.stringify(item.userMessage).includes(prompt)).length);
  })()`);
  assert.deepEqual(counts, [1, 1], "原任务中每条用户消息只允许出现一次");
  report.nativeRequestCounts = counts;
  assert.equal(report.clicks, 2);
  assert.ok(report.connections >= 3);
  assert.equal(report.timeoutMethod, "Runtime.evaluate");
  assert.ok(report.replies.every(text => !/CDP|协作宿主连接已失效/.test(text)));
  report.checks.push("原会话中的两条用户消息各出现一次，均返回对应校验码，输出无连接错误");
}

main().catch(error => { requests.abort(); report.error = error.stack; process.exitCode = 1; }).finally(async () => {
  try {
    phase = "idle";
    if (original && nativeId && await client.conversationId() === nativeId) await client.activateConversation(original, true);
  } catch (error) { report.restoreError = error.message; process.exitCode = 1; }
  try { await plugin?.deactivate("reload", { preserveDesktop: true }); }
  finally { lifecycle.abort(); console.log(JSON.stringify(report, null, 2)); }
});
