import assert from "node:assert/strict";
import test from "node:test";
import { ChatgptCdpClient } from "../src-ts/plugins/chatgpt/cdp-client";
import { ChatgptPlugin } from "../src-ts/plugins/chatgpt";
import { builtinLayoutCandidates } from "../src-ts/desktop-layouts/builtin";
import type { LayoutProfile } from "../src-ts/desktop-layouts/profile";

const profile: LayoutProfile = { schema: "agent-bridge.desktop-layout.v1", publisher_aid: "lihui7.agentid.cn", revision: 1, min_plugin_version: "1.0.0",
  identity: { pluginId: "chatgpt", desktopVersion: "1.0.0", platform: "win32", channel: "stable", language: "zh-CN" },
  controls: { input: { attributes: { "data-testid": "current-editor" } }, send: { tag: "button", attributes: { "aria-label": "Send" } } } };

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
