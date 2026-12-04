// 直接调用隔离插件的语义 Ability，核对真实技能标记、零消息及重载复用。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const [root, output, sourceCommit] = process.argv.slice(2);
assert.ok(root && output && /^[a-f0-9]{40}$/.test(sourceCommit), "用法：node 本脚本 插件目录 新证据目录 源码提交");
assert.ok(!fs.existsSync(output), "证据目录已存在，不覆盖");
fs.mkdirSync(output, { recursive: true });
const { QwenworkPlugin } = require(path.resolve(root));
const { QwenCdpClient, inputSelector } = require(path.resolve(root, "dist/src-ts/plugins/qwenwork/cdp-client.js"));
const { qwenSkillTemplate, qwenSkillRoutes } = require(path.resolve(root, "dist/src-ts/plugins/qwenwork/skill-routes.js"));
const sha256 = value => crypto.createHash("sha256").update(value).digest("hex");
const report = { sourceCommit, startedAt: new Date().toISOString(), host: require("node:os").hostname(), runnerSha256: sha256(fs.readFileSync(__filename)), modelCalls: 0, globalInputCalls: 0, rounds: [], passed: false };
const client = new QwenCdpClient({ port: 9228, timeoutMs: 20_000 });
for (const method of ["send", "direct", "complete", "chatHeartbeat"]) client[method] = async () => { report.modelCalls++; throw Error("验收禁止发送模型请求：" + method); };
const cdp = client.cdp.bind(client);
client.cdp = async (method, ...args) => {
  if (method.startsWith("Input.")) { report.globalInputCalls++; throw Error("验收禁止全局输入：" + method); }
  return cdp(method, ...args);
};
const trpc = client.trpc.bind(client);
client.trpc = async (name, ...args) => { if (/submit|generate/i.test(name)) { report.modelCalls++; throw Error("验收禁止模型提交：" + name); } return trpc(name, ...args); };
const plugin = new QwenworkPlugin({ client, httpPort: 0, healthIntervalMs: 60_000 });
const activate = () => plugin.activate({ config: { autoStart: false }, dataDir: path.join(output, "data") });
const snapshot = async () => ({ state: await client.readTaskState(), mentions: await client.evaluate(`(() => {
  const nodes = [...document.querySelectorAll(${JSON.stringify(inputSelector)})].filter(n => n.getClientRects().length > 0 && !n.closest('[hidden],[inert],[aria-hidden="true"]'));
  if (nodes.length !== 1) throw Error('编辑器不唯一');
  return [...nodes[0].querySelectorAll('[data-mention-id]')].map(n => ({ id: n.getAttribute('data-mention-id'), name: n.innerText }));
})()`) });
const save = () => fs.writeFileSync(path.join(output, "result.json"), JSON.stringify(report, null, 2) + "\n");
(async () => {
  try {
    await activate();
    report.desktop = await client.desktopIdentity();
    report.before = await snapshot();
    for (const [index, intent] of ["帮我找到股票查询的 skills", "打开股票查询技能", "写一集短剧剧本", "打开短剧技能", "查 A 股股价的技能", "打开股票 skills"].entries()) {
      if (index === 4) { await plugin.deactivate("reload", { preserveDesktop: true }); await activate(); }
      const ability = plugin.abilities.find(a => a.definition.path === "agent/skill/open");
      assert.ok(ability);
      const result = await ability.handler({ intent }, { providerAid: "qwen.agentid.cn", callerAid: "semantic-test.agentid.cn", path: ability.definition.path, signal: new AbortController().signal });
      const route = qwenSkillRoutes.find(r => r.id === (index === 2 || index === 3 ? "drama" : "stock"));
      assert.equal(result.routeId, route.id); assert.equal(result.modelInvoked, false);
      const initiallyLoaded = report.before.mentions.some(m => m.id === route.mentionId);
      assert.equal(result.status, index % 2 || index === 0 && initiallyLoaded ? "already-open" : "opened");
      const after = await snapshot();
      assert.deepEqual(after.mentions, [{ id: route.mentionId, name: route.name }]);
      assert.equal(after.state.input.trim(), qwenSkillTemplate(route).trim());
      assert.equal(after.state.messages, 0); assert.equal(after.state.generating, false);
      assert.equal(after.state.chatId, null); assert.equal(after.state.subChatId, null);
      report.rounds.push({ intent, reloaded: index === 4, result, after }); save();
      const screenshot = await client.cdp("Page.captureScreenshot", { format: "png" });
      assert.ok(screenshot.result?.data, "截图未返回图像");
      fs.writeFileSync(path.join(output, `round-${index + 1}.png`), Buffer.from(screenshot.result.data, "base64"));
    }
    assert.equal(report.modelCalls, 0); assert.equal(report.globalInputCalls, 0);
    report.passed = true;
  } catch (error) { report.error = error.stack; process.exitCode = 1; }
  finally { report.finishedAt = new Date().toISOString(); save(); await plugin.deactivate("stop", { preserveDesktop: true }); client.close(); }
  console.log(JSON.stringify(report));
})();
