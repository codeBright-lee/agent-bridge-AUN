import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WorkbuddyPlugin, workbuddyManifest, extractExpertQuery } from "../src-ts/plugins/workbuddy";
import { WorkbuddyCdpClient } from "../src-ts/plugins/workbuddy/cdp-client";

test("workbuddy CDP 拒绝连接其他应用的调试页面", async () => {
  const client = new WorkbuddyCdpClient({ fetchImpl: async () => new Response(JSON.stringify([{ type: "page", title: "Other App", webSocketDebuggerUrl: "ws://127.0.0.1:9229/devtools/page/1" }])) });
  await assert.rejects(() => client.connect(), /未找到 WorkBuddy 页面 target/);
});

test("workbuddy 插件通过已连接 CDP 返回桌面端回复", async () => {
  const calls: string[] = [];
  const plugin = new WorkbuddyPlugin({ client: { connect: async () => undefined, close() {}, connected: () => true, direct: async (text) => { calls.push(text); return "WB_DESKTOP_REPLY"; } } });
  await plugin.activate({ config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } });
  assert.deepEqual(await plugin.handle({ task: "请回复固定文本", sessionId: "aun:peer.agentid.cn" }), { text: "WB_DESKTOP_REPLY", sessionId: "aun:peer.agentid.cn" });
  assert.deepEqual(calls, ["请回复固定文本"]);
  assert.equal((await plugin.health()).status, "ready");
  await plugin.deactivate("stop");
});

test("workbuddy 清单使用 CDP 插件能力", () => {
  assert.equal(workbuddyManifest.id, "workbuddy");
  assert.deepEqual(workbuddyManifest.capabilities, ["chat", "health"]);
});

test("workbuddy 保留 CLI 会话调用", async () => {
  const root = await mkdtemp(join(tmpdir(), "wb-cli-"));
  const cliPath = join(root, "codebuddy.cjs");
  const plugin = new WorkbuddyPlugin();
  try {
    await writeFile(cliPath, "const a=process.argv;console.log(a[a.indexOf('--session-id')+1])");
    await plugin.activate({ config: { transport: "cli", cliPath }, logger: { info() {}, warn() {}, error() {} } });
    assert.equal((await plugin.handle({ task: "你好", sessionId: "aun:peer.agentid.cn" })).text, "aun-peer-agentid-cn");
    await plugin.deactivate("stop");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("workbuddy auto 不会在 CLI 未登录时切换到 CDP", async () => {
  const root = await mkdtemp(join(tmpdir(), "wb-cli-auth-"));
  const cliPath = join(root, "codebuddy.cjs");
  let cdpCalls = 0;
  const plugin = new WorkbuddyPlugin({ client: { connect: async () => undefined, close() {}, connected: () => true, direct: async () => { cdpCalls++; return "桌面端回复"; } } });
  try {
    await writeFile(cliPath, "console.error('Authentication required. Please use /login command to sign in to your account')");
    await plugin.activate({ config: { transport: "auto", cliPath }, logger: { info() {}, warn() {}, error() {} } });
    await assert.rejects(() => plugin.handle({ task: "你好" }), /CodeBuddy CLI 尚未登录/);
    assert.equal(cdpCalls, 0);
    await plugin.deactivate("stop");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("workbuddy 从用户提示识别专家名称", () => {
  assert.equal(extractExpertQuery("只要ＡＩ短剧剧本专家，帮我写开场"), "AI短剧剧本专家");
  assert.equal(extractExpertQuery("请调用视频生成专家制作分镜"), "视频生成专家");
  assert.equal(extractExpertQuery("请解释什么是专家技能"), undefined);
});

test("workbuddy 专家请求使用 CDP，普通请求保留 CLI", async () => {
  const root = await mkdtemp(join(tmpdir(), "wb-expert-"));
  const cliPath = join(root, "codebuddy.cjs");
  const calls: Array<{ task: string; expert?: string }> = [];
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    direct: async (task: string, _timeout?: number, expert?: string) => { calls.push({ task, expert }); return "专家回复"; },
  } });
  try {
    await writeFile(cliPath, "console.log('CLI_REPLY')");
    await plugin.activate({ config: { transport: "auto", cliPath }, logger: { info() {}, warn() {}, error() {} } });
    const task = "只要AI短剧剧本专家，帮我写开场";
    assert.equal((await plugin.handle({ task })).text, "专家回复");
    assert.deepEqual(calls, [{ task, expert: "AI短剧剧本专家" }]);
    assert.equal((await plugin.handle({ task: "你好" })).text, "CLI_REPLY");
    await plugin.deactivate("stop");
  } finally { await rm(root, { recursive: true, force: true }); }
});
