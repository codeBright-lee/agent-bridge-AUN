// 使用已安装候选的独立副本验证 CLI；不修改 daemon 配置或用户默认模型。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

async function main() {
  const root = process.argv[2];
  assert.ok(root && path.isAbsolute(root), "必须提供真机验证目录");
  const candidate = path.join(root, "isolated-claude-package");
  const meta = JSON.parse(await fs.readFile(path.join(candidate, "package.json"), "utf8"));
  const Plugin = require(candidate).default;
  const configPath = path.join(root, "before/claude-cli-config.json");
  const configBefore = await fs.readFile(configPath);
  const config = JSON.parse(configBefore.toString("utf8"));
  const settings = JSON.parse(await fs.readFile(path.join(process.env.USERPROFILE, ".claude/settings.json"), "utf8"));
  assert.equal(settings.model, "sonnet", "显式模型测试必须使用已核对的用户默认模型");
  const result = { host: "molian@192.168.31.246", version: meta.version, sourceCommit: meta.mabVerification.sourceCommit, startedAt: new Date().toISOString(), steps: [], ok: false };
  try {
    for (const model of ["", settings.model]) {
      const plugin = new Plugin();
      const marker = `CLI_246_${randomUUID().slice(0, 8)}`;
      const sessionId = `verify-${randomUUID()}`;
      try {
        await plugin.activate({ config: { ...config, model }, dataDir: path.join(root, "isolated-state", sessionId), logger: { info() {}, warn() {}, error() {} } });
        const first = await plugin.handle({ task: `仅回复并记住本话题代码：${marker}`, sessionId, timeoutMs: 120000 });
        assert.ok(first.text.includes(marker), "普通 CLI 回包缺少标记");
        const second = await plugin.handle({ task: "上一条让你记住的代码是什么？只回复代码。", sessionId, timeoutMs: 120000 });
        assert.ok(second.text.includes(marker), "CLI 续聊未保持会话");
        const entry = { model: model || "CLI 用户默认模型", marker, replies: [first.text, second.text], ok: true };
        if (model) {
          assert.ok(plugin.modelProvider, "缺少结构化模型入口");
          const reply = await plugin.modelProvider.complete({ prompt: JSON.stringify({ instructions: `仅返回一个 JSON 对象，text 必须是 ${marker}`, responseSchema: { type: "object", additionalProperties: false, required: ["text"], properties: { text: { type: "string" } } } }), sessionId: `model-${randomUUID()}`, timeoutMs: 120000, signal: new AbortController().signal });
          const value = JSON.parse(reply.text);
          assert.equal(value.text, marker, "结构化模型回包不匹配");
          entry.structuredReply = value;
        }
        result.steps.push(entry);
        console.log(JSON.stringify(entry));
      } finally {
        await plugin.deactivate("stop");
      }
    }
    assert.deepEqual(await fs.readFile(configPath), configBefore, "隔离验证不能改动预置配置副本");
    result.configUnchanged = true;
    result.ok = true;
  } catch (error) {
    result.error = error.message;
    throw error;
  } finally {
    result.finishedAt = new Date().toISOString();
    await fs.writeFile(path.join(root, "cli-isolated-result.json"), JSON.stringify(result, null, 2) + "\n");
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
