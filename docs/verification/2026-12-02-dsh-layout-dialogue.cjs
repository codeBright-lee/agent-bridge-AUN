// 从 .246 未升级 DSH 保存固定布局，验证真实首轮及重载续聊；保留原会话。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");

const [packageRoot, profileRoot, dataDir, sourceCommit, publisherAid, outputDir] = process.argv.slice(2);
assert.ok(packageRoot && profileRoot && dataDir && sourceCommit && publisherAid && outputDir, "缺少验收参数");
const { DshPlugin } = require(path.join(packageRoot, "dist/src-ts/plugins/dsh/index.js"));
const { DshCdpClient } = require(path.join(packageRoot, "dist/src-ts/plugins/dsh/cdp-client.js"));
const { parseLayoutProfile, sha256 } = require(path.join(profileRoot, "desktop-layouts/profile.js"));

const report = { sourceCommit, publisherAid, mocked: false, packageVersion: require(path.join(packageRoot, "package.json")).version,
  desktopVersion: undefined, layout: {}, marker: `DSH_LAYOUT_${crypto.randomBytes(6).toString("hex").toUpperCase()}`, rounds: [], created: [], passed: false };
const resultPath = path.join(outputDir, "result.json");
const save = () => fs.writeFile(resultPath, JSON.stringify(report, null, 2) + "\n");

(async () => {
  await fs.mkdir(dataDir, { recursive: true });
  await fs.mkdir(outputDir, { recursive: true });
  let entry, profile;
  let plugin, client, before;
  const resolved = [];
  const applied = [];
  const context = {
    enabled: async () => true,
    resolve: async identity => {
      resolved.push(identity);
      return { status: "cached", candidates: [{ entry, profile, sha256: entry.sha256, source: "cache" }] };
    },
    report: async diagnostic => { report.layout.diagnostic = diagnostic; },
    applied: async (identity, hash, operation) => { applied.push({ identity, hash, operation }); },
  };
  const connect = async () => {
    client = new DshCdpClient({ port: 9226, connectionTimeoutMs: 5000 });
    const create = client.createSession.bind(client);
    client.createSession = async force => { const id = await create(force); report.created.push(id); return id; };
    plugin = new DshPlugin({ client });
    await plugin.activate({ config: { autoStart: false }, dataDir, desktopLayouts: context, logger: {
      info(message, fields) { report.logs ??= []; report.logs.push({ message, ...fields }); },
      error(message) { report.logs ??= []; report.logs.push({ error: message }); },
    } });
  };
  try {
    const missing = `session-missing-${crypto.randomUUID()}`;
    await fs.writeFile(path.join(dataDir, "desktop-selection.json"), JSON.stringify({ version: 1, bindings: { [missing]: { selected: missing, aliases: [missing] } } }));
    await connect();
    before = await client.state();
    report.before = before;
    report.desktopVersion = (await client.desktopIdentity()).desktopVersion;
    assert.equal(before.busy, false, "桌面生成中，不能验收");
    assert.equal(before.editorText, "", "保留用户草稿，不执行验收");
    assert.deepEqual(before.pendingAttachments, [], "保留待发附件，不执行验收");
    const initialLayout = await client.captureLayout();
    assert.ok(initialLayout, "当前 DSH 未通过布局只读采集");
    const savedProfile = process.argv[8];
    const identity = await client.desktopIdentity();
    const bytes = savedProfile ? await fs.readFile(savedProfile) : Buffer.from(JSON.stringify({
      schema: "agent-bridge.desktop-layout.v1", publisher_aid: publisherAid, identity,
      revision: 1, min_plugin_version: "1.0.47", controls: initialLayout,
    }) + "\n");
    profile = parseLayoutProfile(bytes, publisherAid);
    entry = { identity: profile.identity, path: `/dsh/${profile.identity.desktopVersion}/r1/layout.json`, revision: profile.revision,
      sha256: sha256(bytes), size_bytes: bytes.length, min_plugin_version: profile.min_plugin_version, status: "published", compatible_versions: [] };
    report.layout = { identity: profile.identity, sha256: entry.sha256, source: "保存的本地真机基线", publicFsPublished: false };
    await fs.writeFile(path.join(outputDir, "layout.json"), bytes);

    await fs.writeFile(path.join(outputDir, "layout-before.json"), JSON.stringify({ identity: await client.desktopIdentity(), controls: initialLayout }, null, 2) + "\n");
    const first = await plugin.handle({ sessionId: missing, task: `这是 DSH 未升级跨版本布局验收。不要调用工具、读取文件或访问网络。请记住口令 ${report.marker}，本轮只回复该口令。`, timeoutMs: 60000 });
    assert.equal(first.text.trim(), report.marker);
    assert.match(first.sessionId, /^session-/);
    assert.equal(report.created.length, 1);
    report.rounds.push({ round: 1, sessionId: first.sessionId, text: first.text, ok: true });
    assert.ok(resolved.some(identity => identity.pluginId === "dsh" && identity.desktopVersion === report.desktopVersion));
    assert.ok(applied.some(item => item.operation === "chat" && item.hash === entry.sha256));
    await plugin.desktopSelection.release();
    await client.activateSession(before.sessionId);
    await plugin.deactivate("reload", { preserveDesktop: true });
    await connect();
    const second = await plugin.handle({ sessionId: missing, task: "不要调用工具，只回复上一轮记住的测试口令。", timeoutMs: 60000 });
    assert.equal(second.sessionId, first.sessionId);
    assert.equal(second.text.trim(), report.marker);
    assert.equal(report.created.length, 1);
    report.rounds.push({ round: 2, sessionId: second.sessionId, text: second.text, ok: true });
    const after = await client.state();
    assert.equal(after.busy, false); assert.equal(after.editorText, "");
    const finalLayout = await client.captureLayout(); assert.ok(finalLayout);
    await fs.writeFile(path.join(outputDir, "layout-after.json"), JSON.stringify({ identity: await client.desktopIdentity(), controls: finalLayout }, null, 2) + "\n");
    report.resolvedCount = resolved.length; report.applied = applied; report.after = after; report.passed = true;
  } catch (error) {
    report.error = error instanceof Error ? error.message : String(error);
    process.exitCode = 1;
  } finally {
    if (client?.connected() && before) {
      try {
        const current = await client.state();
        assert.equal(current.busy, false, "测试任务仍在执行，保留当前页面");
        assert.equal(current.editorText, "", "测试后有草稿，保留当前页面");
        await plugin.desktopSelection.release();
        await client.activateSession(before.sessionId);
        const restored = await client.state();
        report.originalRestored = restored.sessionId === before.sessionId && restored.turnCount === before.turnCount && restored.conversationText === before.conversationText;
        assert.equal(report.originalRestored, true);
      } catch (error) { report.originalRestored = false; report.cleanupError = error instanceof Error ? error.message : String(error); report.passed = false; process.exitCode = 1; }
    }
    await plugin?.deactivate("reload", { preserveDesktop: true });
    report.finishedAt = new Date().toISOString();
    await save();
    console.log(JSON.stringify(report, null, 2));
  }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
