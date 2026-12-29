import assert from "node:assert/strict";
import test from "node:test";
import { ChatgptCdpClient } from "../src-ts/plugins/chatgpt/cdp-client";
import { ChatgptPlugin } from "../src-ts/plugins/chatgpt";
import { builtinLayoutCandidates } from "../src-ts/desktop-layouts/builtin";
import type { LayoutProfile } from "../src-ts/desktop-layouts/profile";
import { runInNewContext } from "node:vm";

const profile: LayoutProfile = { schema: "agent-bridge.desktop-layout.v1", publisher_aid: "lihui7.agentid.cn", revision: 1, min_plugin_version: "1.0.0",
  identity: { pluginId: "chatgpt", desktopVersion: "1.0.0", platform: "win32", channel: "stable", language: "zh-CN" },
  controls: { input: { attributes: { "data-testid": "current-editor" } }, send: { tag: "button", attributes: { "aria-label": "Send" } } } };

test("Codex 普通浏览器 UA 从原生桥读取桌面版本，保留旧 UA 兼容", async () => {
  for (const native of [true, false]) {
    const client = new ChatgptCdpClient() as any;
    client.connected = () => true;
    client.evaluate = async (expression: string) => runInNewContext(expression, {
      navigator: { userAgent: native ? "Mozilla/5.0 (Windows NT 10.0) Chrome/159.0.0.0" : "ChatGPT/1.2.3 (Windows NT 10.0)" },
      window: native ? { electronBridge: { desktopUserAgent: "Codex Desktop/26.1218.102019 (Windows NT 10.0; x64)" } } : {},
    });
    assert.equal((await client.desktopIdentity())?.desktopVersion, native ? "26.1218.102019" : "1.2.3");
  }
});

test("ChatGPT 中文发送控件参与内置及本机布局探测", async () => {
  assert.ok(builtinLayoutCandidates(profile.identity).some(item => item.profile.controls.send.attributes["aria-label"] === "发送"));
  const client = new ChatgptCdpClient() as any;
  client.desktopIdentity = async () => profile.identity;
  client.probeLayout = async (candidate: LayoutProfile) => ({ ok: candidate.controls.send.attributes["aria-label"] === "发送" });
  assert.equal((await client.captureLayout())?.send.attributes["aria-label"], "发送");
});

test("Codex 在项目外开启新聊天入口按单个标签匹配", async () => {
  const client = new ChatgptCdpClient() as any;
  let clicked = 0;
  client.activeSession = async () => undefined;
  client.waitFor = async () => undefined;
  const button = { getAttribute: (name: string) => name === "aria-label" ? "在项目外开启新聊天" : name === "title" ? "新聊天 Ctrl+N" : null, textContent: "", click: () => { clicked++; } };
  client.evaluate = async (expression: string) => runInNewContext(expression, { document: {
    querySelector: (selector: string) => selector.includes("contenteditable") ? { innerText: "" } : null,
    querySelectorAll: () => [button],
  } });
  await client.createSession(undefined, true);
  assert.equal(clicked, 1);
});

test("ChatGPT 布局只读检查保留草稿、生成状态和原生侧栏身份", async () => {
  for (const issue of ["ok", "draft", "busy", "identity", "ambiguous"] as const) {
    const client = new ChatgptCdpClient() as any;
    client.connected = () => true;
    client.activeSession = async () => ({ id: "session-1", host: "host-1", title: "测试任务" });
    const expressions: string[] = [];
    client.evaluate = async (expression: string) => {
      expressions.push(expression);
      return expression.includes("const matches") ? { matches: issue === "ambiguous" ? 2 : 1, visible: true, blocked: false }
        : { matches: 1, draft: issue === "draft" ? "用户草稿" : "", busy: issue === "busy", identity: issue !== "identity", attachments: false };
    };
    assert.equal((await client.probeLayout(profile, "chat")).ok, issue === "ok", issue);
    assert.ok(expressions.some(value => value.includes("data-app-action-sidebar-thread-host-id")));
    assert.ok(expressions.every(value => !/\.click\(|dispatchEvent|Input\./.test(value)));
  }
});

test("Codex 首页保留隐藏旧会话时只探测当前控件并确认空白任务", async () => {
  const client = new ChatgptCdpClient() as any;
  const hidden = { innerText: "旧会话草稿", getClientRects: () => [], closest: () => null };
  const editor = { innerText: "", getClientRects: () => [{}], closest: () => null };
  const send = { getClientRects: () => [{}], closest: () => null };
  const document = {
    querySelectorAll: (selector: string) => {
      const current = selector.includes('[style*="display: none"]');
      if (selector.includes("contenteditable") || selector.includes("current-editor")) return current ? [editor] : [hidden, editor];
      if (selector.includes("Send")) return current ? [send] : [hidden, send];
      if (selector.includes("conversation-turn") || selector.includes("data-content-search-turn-key")) return current ? [] : [hidden];
      return [];
    },
    querySelector: (selector: string) => document.querySelectorAll(selector)[0] ?? null,
    addEventListener() {}, removeEventListener() {},
  };
  client.connected = () => true;
  client.evaluate = async (expression: string) => runInNewContext(expression, { document, getComputedStyle: () => ({ visibility: "visible" }) });
  assert.equal((await client.probeLayout(profile, "chat")).ok, true);
  assert.ok(await client.blankTaskToken());
  editor.innerText = "当前用户草稿";
  assert.equal((await client.probeLayout(profile, "chat")).ok, false);
  assert.equal(await client.blankTaskToken(), undefined);
});

test("ChatGPT 切换前后使用同一布局，切换后不符时不登记验收也不发送", async () => {
  for (const changed of [false, true]) {
    const plugin = new ChatgptPlugin() as any;
    const events: string[] = [], candidate = builtinLayoutCandidates(profile.identity)[0];
    plugin.client = {
      connected: () => true, desktopIdentity: async () => profile.identity, setLayoutProfile() {},
      probeLayout: async (value: LayoutProfile) => { assert.equal(value, candidate.profile); events.push("probe"); return { ok: !(changed && events.includes("switch")) }; },
      listSessions: async () => [{ id: "target", host: "h1", title: "目标" }], createSession() {},
      switchSession: async () => { events.push("switch"); }, activeSession: async () => ({ id: "target", host: "h1", title: "目标" }),
    };
    plugin.layouts = { resolve: async () => ({ status: "synced", candidates: [candidate] }), report() {}, applied: async () => { events.push("applied"); } };
    const work = plugin.selectAbilityTask(JSON.stringify(["h1", "target"]), { signal: new AbortController().signal });
    if (changed) await assert.rejects(work, /布局或原生身份发生变化/);
    else await work;
    assert.deepEqual(events, changed ? ["probe", "switch", "probe"] : ["probe", "switch", "probe", "applied"]);
  }
});
