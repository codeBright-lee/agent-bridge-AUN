// .246 真机验收：使用隔离候选 PA 和已登录的真实 Claude CLI；无业务工具实际派发。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { join, resolve } = require("node:path");
const { randomUUID } = require("node:crypto");

const root = resolve(process.argv[2]);
const sourceCommit = process.argv[3];
assert.match(sourceCommit || "", /^[a-f0-9]{40}$/);
const state = join(process.env.APPDATA, "agent-bridge", "state");
const candidate = join(root, "node_modules", "agent-bridge-pa");
const { PersonalAssistantPlugin } = require(join(candidate, "dist/src-ts/plugins/personal-assistant/index.js"));
const { ClaudeCliPlugin } = require(join(state, "npm/agent-bridge-claude-cli/node_modules/agent-bridge-claude-cli/dist/src-ts/plugins/claude-cli/index.js"));
const report = { sourceCommit, startedAt: new Date().toISOString(), checks: [] };
const logger = { info() {}, warn() {}, error() {} };

async function main() {
  const cli = new ClaudeCliPlugin();
  try {
    const config = JSON.parse(await fs.readFile(join(state, "claude-cli/config.json"), "utf8"));
    const cliData = join(root, "cli-data");
    await fs.mkdir(cliData, { recursive: true });
    await cli.activate({ config: { ...config, cwd: root }, dataDir: cliData, logger });
    assert.equal(cli.modelInput, true, "真实 Claude CLI 必须就绪且支持结构化模型请求");
    for (const previousAction of [false, true]) {
      const plugin = new PersonalAssistantPlugin();
      let rounds = 0, actions = 0, realCalls = 0;
      const marker = previousAction ? "PA_EXISTING_RESULT_OK" : "PA_MODEL_RECOVERY_OK";
      const dataDir = join(root, `pa-data-${previousAction}`);
      const logs = [];
      await fs.mkdir(dataDir, { recursive: true });
      await plugin.activate({ dataDir, modelInputGuard: true, config: { modelProvider: "claude-cli", allowedPeers: [], allowedAgents: [] }, logger: { ...logger, warn: (message, fields) => logs.push({ message, ...fields }) }, callPlugin: async (_id, request) => {
        rounds++;
        if (previousAction && rounds === 1) return { text: JSON.stringify({ role: "assistant", content: null, tool_calls: [{ id: "original", type: "function", function: { name: "agents_call", arguments: '{"id":"qwenwork","task":"隔离验收，不派发真实任务"}' } }] }) };
        if (rounds === (previousAction ? 2 : 1)) return { text: JSON.stringify({ role: "assistant", content: null, tool_calls: [{ id: "invalid", type: "function", function: { name: "agents_call", arguments: '{"id":"qwenwork","task":42}' } }] }) };
        assert.match(request.task, /字段 task.*type/);
        if (previousAction) assert.match(request.task, /verification-original-request/);
        realCalls++;
        return cli.handle({ ...request, sessionId: randomUUID() });
      } });
      try {
        const result = await plugin.handle({ task: `这是本机格式纠正验收；如已有工具结果则沿用，不要再次派发任务。最终只回复 ${marker}。`, sessionId: randomUUID(), management: { callAgent: async () => { actions++; return { text: "原任务已完成，请求号 verification-original-request" }; } } });
        assert.equal(result.text.trim(), marker);
        assert.equal(actions, previousAction ? 1 : 0);
        assert.equal(rounds, previousAction ? 3 : 2);
        assert.equal(realCalls, 1);
        assert.equal(logs.length, 1);
        assert.equal(logs[0].code, "PA_MODEL_TOOL_ARGS_INVALID");
        assert.match(logs[0].error, /agents_call.*task.*type/);
        report.checks.push({ previousAction, rounds, actions, realCalls, response: result.text, diagnosis: logs[0].error });
      } finally { await plugin.deactivate("stop"); }
    }
    report.version = new PersonalAssistantPlugin().manifest.version;
    report.ok = true;
  } catch (error) { report.ok = false; report.error = String(error); process.exitCode = 1; }
  finally {
    await cli.deactivate("stop");
    await fs.writeFile(join(root, "verification.json"), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
  }
}
main().catch(error => { console.error(String(error)); process.exitCode = 1; });
