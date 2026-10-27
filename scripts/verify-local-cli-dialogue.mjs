import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { PluginManager } = require("../dist/src-ts/plugin-manager.js");
const { ControlServer } = require("../dist/src-ts/control-server.js");
const root = await mkdtemp(join(tmpdir(), "mab-cli-dialogue-"));
const ids = ["codex-cli", "claude-cli"];
const report = { time: new Date().toISOString(), environment: process.platform, cwd: process.cwd(), transport: "本机 HTTP → ControlServer → PluginManager → 独立插件包 → 真实 CLI", plugins: [], error: undefined };
let manager, server, base;
async function start() {
  manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state"), publisherResolver: async () => undefined });
  await manager.discover();
  server = new ControlServer({ manager, host: "127.0.0.1", port: 0 });
  const address = await server.start(); base = `http://${address.host}:${address.port}`;
  for (const id of ids) await manager.start(id);
}
async function stop() {
  for (const id of ids) if (manager?.get(id)?.instance) await manager.stop(id);
  await server?.stop();
  await manager?.logs.flush();
}
async function turn(id, peer, session, prompt, expected) {
  const started = Date.now();
  const response = await fetch(`${base}/api/agents/${id}/v1/chat/completions`, {
    method: "POST", headers: { "content-type": "application/json", "x-evolcore-session-id": session, "x-aun-peer": `${peer}.agentid.cn`, "x-evolcore-agent-aid": `${id}.agentid.cn` },
    body: JSON.stringify({ model: id, messages: [{ role: "user", content: prompt }] }), signal: AbortSignal.timeout(180000),
  });
  const body = await response.json();
  assert.equal(response.status, 200, `HTTP 通信失败：${JSON.stringify(body)}`);
  const text = body.choices?.[0]?.message?.content;
  assert.equal(typeof text, "string", "HTTP 接口必须返回助手正文");
  assert.equal(text.trim(), expected, `${id}/${peer} 回复不正确`);
  console.log(`${id} · ${peer} · ${text.trim()} · ${Date.now() - started}ms`);
  return { peer, session, prompt, response: text, status: response.status, durationMs: Date.now() - started };
}
try {
  for (const id of ids) {
    await cp(resolve("packages", id), join(root, "plugins", id), { recursive: true });
    await mkdir(join(root, "state", id), { recursive: true });
    await writeFile(join(root, "state", id, "config.json"), JSON.stringify({ cwd: process.cwd(), timeoutMs: 150000 }));
  }
  await start();
  for (const id of ids) {
    const a = `A_${randomUUID().replaceAll("-", "").slice(0, 10)}`, b = `B_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    const entry = { id, version: manager.get(id).record.version, health: await manager.health(id), turns: [], success: false };
    report.plugins.push(entry);
    const remember = marker => `这是通信验证，请勿调用工具或修改文件。本会话的标记是 ${marker}。记住这个标记，只回复该标记，不要添加其他内容。`;
    entry.turns.push(await turn(id, "peer-a", "same-logical-session", remember(a), a));
    entry.turns.push(await turn(id, "peer-b", "same-logical-session", remember(b), b));
    // 重建管理器和 HTTP 服务，验证从磁盘恢复，而非仅使用内存缓存。
    await stop(); await start();
    const recall = "不要调用工具。只回复本会话前面记住的标记，不要添加其他内容。";
    entry.turns.push(await turn(id, "peer-a", "same-logical-session", recall, a));
    entry.turns.push(await turn(id, "peer-b", "same-logical-session", recall, b));
    entry.turns.push(await turn(id, "peer-a", "new-logical-session", "不要调用工具。这是全新会话。如果本会话前面没有用户消息，只回复 NEW_SESSION；有则只回复 OLD_SESSION。", "NEW_SESSION"));
    const mappings = JSON.parse(await readFile(join(root, "state", id, "cli-sessions.json"), "utf8"));
    assert.equal(mappings.sessions.length, 3, "两个 peer 和新会话必须分别保存映射");
    assert.equal(new Set(mappings.sessions.map(pair => pair[1])).size, 3, "原生会话 ID 必须独立");
    await manager.logs.flush();
    const logs = await manager.logs.page(1, 100);
    entry.logSummary = { completedTasks: logs.logs.filter(log => log.source === id && log.message === "本地 CLI 任务完成").length, failures: logs.logs.filter(log => log.source === id && log.level === "error").length };
    assert.equal(entry.logSummary.failures, 0, "插件日志不能有通信失败");
    entry.success = true;
  }
} catch (error) {
  report.error = String(error);
  console.error(report.error);
  process.exitCode = 1;
} finally {
  await stop();
  await mkdir("docs/verification", { recursive: true });
  const file = "docs/verification/2026-10-26-local-cli-dialogue.json";
  await writeFile(file, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`验证记录：${file}`);
  await rm(root, { recursive: true, force: true });
}
