// 固定旧版布局，验证真实首轮、重载续聊及原页面恢复；--capture 仅采集。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");

const [root, portText, output, savedProfile] = process.argv.slice(2);
assert.ok(root && portText && output && savedProfile, "用法：node 本脚本 候选目录 CDP端口 新输出目录 布局文件或--capture");
const port = Number(portText);
assert.ok(Number.isInteger(port) && port > 0 && port <= 65535, "CDP 端口无效");
const { DoubaoPlugin, doubaoManifest } = require(path.join(root, "dist/src-ts/plugins/doubao/index.js"));
const { DoubaoCdpClient } = require(path.join(root, "dist/src-ts/plugins/doubao/cdp-client.js"));
const { parseLayoutProfile, selectLayoutCandidates, compareDesktopVersion, sha256 } = require(path.join(root, "dist/src-ts/desktop-layouts/profile.js"));
const build = require(path.join(root, "dist/src-ts/build-source.json"));
assert.match(build.commit, /^[a-f0-9]{40}$/);
assert.equal(build.dirty, false, "候选必须来自干净提交");
const report = { sourceCommit: build.commit, pluginVersion: doubaoManifest.version, port, realDesktop: true,
  publicFsPublished: false, rounds: [], resolved: [], applied: [], diagnostics: [], passed: false };
const dataDir = path.join(output, "data");
let client, plugin, before, touched = false;
const state = async () => {
  const value = await client.evaluate(`(() => ({ url: location.href,
    editor: document.querySelector('[data-testid="chat_input_input"]')?.innerText?.trim() ?? null,
    attachments: Boolean(document.querySelector('[data-testid="attachment_area"]')),
    busy: Boolean(window.__mab_doubao_request_id && window.__mab_doubao_result == null) ||
      Boolean(document.querySelector('button[aria-label="停止生成"],[data-testid="stop_button"]')),
    messages: [...document.querySelectorAll('[data-testid="send_message"],[data-testid="receive_message"]')].map(item => item.innerText)
  }))()`);
  const { messages, ...rest } = value;
  return { ...rest, messageCount: messages.length, messageHash: sha256(Buffer.from(JSON.stringify(messages))) };
};
const idle = value => {
  assert.equal(value.busy, false, "页面仍在生成，停止验收");
  assert.equal(value.editor, "", "保留用户草稿，停止验收");
  assert.equal(value.attachments, false, "保留待发附件，停止验收");
  assert.match(value.url, /^chrome:\/\/doubao-chat\/chat(?:\/\d+)?\/?$/, "非豆包原生会话页");
};
const restore = async () => {
  idle(await state());
  await client.cdp("Page.navigate", { url: before.url });
  const deadline = Date.now() + 15000;
  let current;
  while (Date.now() < deadline) {
    try {
      current = await state();
      if (current.url === before.url && current.editor === "" && !current.busy && !current.attachments &&
          current.messageCount === before.messageCount && current.messageHash === before.messageHash && await client.captureLayout()) return current;
    } catch { /* 导航期间上下文尚未就绪，继续只读等待。 */ }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.deepEqual(current, before, "原会话页面恢复失败");
  throw new Error("原页面恢复后布局未就绪");
};

(async () => {
  await fs.mkdir(output, { recursive: false });
  try {
    client = new DoubaoCdpClient({ port, timeoutMs: 90000 });
    await client.connect();
    before = await state(); idle(before); report.before = before;
    report.identity = await client.desktopIdentity();
    assert.ok(report.identity, "无法确认豆包运行版本");
    const controls = await client.captureLayout();
    assert.ok(controls, "豆包布局只读采集失败");
    await fs.writeFile(path.join(output, "layout-before.json"), JSON.stringify({ identity: report.identity, controls }, null, 2) + "\n");
    const bytes = savedProfile === "--capture" ? Buffer.from(JSON.stringify({
      schema: "agent-bridge.desktop-layout.v1", publisher_aid: "local.agentid.cn", identity: report.identity,
      revision: 1, min_plugin_version: doubaoManifest.version, controls,
    }) + "\n") : await fs.readFile(savedProfile);
    const profile = parseLayoutProfile(bytes, "local.agentid.cn");
    assert.equal(profile.identity.pluginId, "doubao");
    const hash = sha256(bytes);
    report.layout = { identity: profile.identity, sha256: hash, source: "本地保存的真机布局" };
    await fs.writeFile(path.join(output, "layout.json"), bytes);
    for (const operation of ["new-session", "chat"]) {
      const probe = await client.probeLayout(profile, operation);
      assert.equal(probe.ok, true, probe.reason);
    }
    if (savedProfile !== "--capture") {
      const entry = { identity: profile.identity, path: `/doubao/${profile.identity.desktopVersion}/r1/layout.json`,
        revision: 1, sha256: hash, size_bytes: bytes.length, min_plugin_version: profile.min_plugin_version, status: "published", compatible_versions: [] };
      const index = { entries: [entry], policies: [{ ...profile.identity, latest_verified_version: profile.identity.desktopVersion }] };
      const context = {
        enabled: async () => true,
        resolve: async identity => {
          report.resolved.push(identity);
          const candidates = selectLayoutCandidates({ identity, index });
          assert.equal(candidates.length, 1, "共享候选选择器未选出旧版布局");
          return { status: "cached", candidates: candidates.map(item => ({ entry: item, profile, sha256: hash, source: "cache" })),
            latestVerifiedVersion: profile.identity.desktopVersion,
            newVersion: compareDesktopVersion("doubao", identity.desktopVersion, profile.identity.desktopVersion) === 1 };
        },
        report: async diagnostic => { report.diagnostics.push(diagnostic); },
        applied: async (identity, appliedHash, operation) => { report.applied.push({ identity, hash: appliedHash, operation }); },
      };
      const activate = async () => {
        plugin = new DoubaoPlugin(client);
        await plugin.activate({ config: { autoStart: false }, dataDir, desktopLayouts: context });
        assert.equal((await plugin.health()).status, "ready");
      };
      await fs.mkdir(dataDir);
      await activate();
      const channel = `doubao-layout-${crypto.randomUUID()}`;
      const marker = `DB_LAYOUT_${crypto.randomBytes(6).toString("hex").toUpperCase()}`;
      touched = true;
      const first = await plugin.handle({ sessionId: channel, newSession: true,
        task: `这是豆包布局兼容性验收。不要调用工具、读取文件或访问网络。请记住口令 ${marker}，本轮只回复该口令。`, signal: AbortSignal.timeout(90000) });
      assert.equal(first.text.trim(), marker); assert.equal(first.sessionId, channel);
      const binding = JSON.parse(await fs.readFile(path.join(dataDir, "sessions.json"), "utf8"))[channel];
      assert.match(binding, /^\d+$/);
      report.rounds.push({ round: 1, nativeSessionId: binding, text: first.text, ok: true });
      await restore();
      await plugin.deactivate("reload", { preserveDesktop: true }); plugin = undefined;
      client = new DoubaoCdpClient({ port, timeoutMs: 90000 });
      await activate();
      const second = await plugin.handle({ sessionId: channel,
        task: "不要调用工具，只回复上一轮记住的测试口令。", signal: AbortSignal.timeout(90000) });
      assert.equal(second.text.trim(), marker); assert.equal(second.sessionId, channel);
      assert.equal(JSON.parse(await fs.readFile(path.join(dataDir, "sessions.json"), "utf8"))[channel], binding);
      report.rounds.push({ round: 2, nativeSessionId: binding, text: second.text, ok: true });
      const history = await client.readHistory(binding, undefined, 100);
      assert.equal(history.complete, true, "原生会话历史读取不完整");
      assert.ok(history.messages.filter(item => item.role === "assistant" && item.text.trim() === marker).length >= 2, "原生历史未确认两轮回复");
      report.nativeHistoryVerified = true;
      assert.equal(report.applied.filter(item => item.operation === "chat" && item.hash === hash).length, 2);
      assert.equal(report.applied.filter(item => item.operation === "new-session" && item.hash === hash).length, 1);
      if (report.identity.desktopVersion !== profile.identity.desktopVersion) {
        assert.ok(report.diagnostics.some(item => item.kind === "compatible-new-version" && item.profileHashes.includes(hash)));
      }
      const after = await client.captureLayout(); assert.ok(after);
      await fs.writeFile(path.join(output, "layout-after.json"), JSON.stringify({ identity: await client.desktopIdentity(), controls: after }, null, 2) + "\n");
    }
    report.passed = true;
  } catch (error) { report.error = error.stack; report.passed = false; process.exitCode = 1; }
  finally {
    if (touched && before) {
      try { await restore(); report.originalRestored = true; }
      catch (error) { report.originalRestored = false; report.cleanupError = error.message; report.passed = false; process.exitCode = 1; }
    }
    if (plugin) await plugin.deactivate("reload", { preserveDesktop: true });
    // 只读采集或前置拒绝时仅断开连接，不能取消常驻实例的页面任务。
    else client?.socket?.close();
    report.finishedAt = new Date().toISOString();
    await fs.writeFile(path.join(output, "result.json"), JSON.stringify(report, null, 2) + "\n");
    console.log(JSON.stringify(report, null, 2));
  }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
