import assert from "node:assert/strict";
import test from "node:test";
import { ZcodeCdpClient } from "../src-ts/plugins/zcode/cdp-client";
import type { LayoutProfile } from "../src-ts/desktop-layouts/profile";

const profile: LayoutProfile = { schema: "agent-bridge.desktop-layout.v1", publisher_aid: "lihui7.agentid.cn", revision: 1, min_plugin_version: "1.0.0", identity: { pluginId: "zcode", desktopVersion: "3.16.3", platform: "win32", channel: "stable", language: "zh-CN" },
  controls: { input: { attributes: { "data-testid": "new-input" } }, send: { attributes: { "data-testid": "new-send" } }, session: { attributes: { "data-testid": "new-session" } }, "zcode-workspace": { attributes: { "data-testid": "new-workspace" } } } };

test("ZCode 动态布局仍拒绝设置页、草稿、附件、运行任务及控件歧义", async () => {
  for (const issue of ["ok", "inert", "draft", "attachments", "running", "account", "ambiguous"] as const) {
    const client = new ZcodeCdpClient() as any;
    client.connected = () => true;
    const expressions: string[] = [];
    client.evaluate = async (expression: string) => {
      expressions.push(expression);
      return expression.includes("const matches") ? { matches: issue === "ambiguous" ? 2 : 1, visible: true, blocked: false }
        : { unavailable: issue === "inert", draft: issue === "draft" ? "用户草稿" : "", attachments: issue === "attachments" ? [{}] : [], running: issue === "running", error: issue === "account" ? "无可用模型" : "", editor: true, rows: [], sessionId: "session-1" };
    };
    assert.equal((await client.probeLayout(profile, "chat")).ok, issue === "ok", issue);
    assert.ok(expressions.some(value => value.includes("new-workspace") && value.includes("data-session-id")));
    assert.ok(expressions.every(value => !/\.click\(|dispatchEvent|Input\./.test(value)));
  }
});

test("ZCode 只允许有原生 draft 标记且没有历史消息的空白首页", async () => {
  const client = new ZcodeCdpClient() as any;
  client.connected = () => true;
  for (const issue of ["blank", "unknown", "old-rows"] as const) {
    client.evaluate = async (expression: string) => expression.includes("const matches") ? { matches: 1, visible: true, blocked: false }
      : { draftSession: issue !== "unknown", draft: "", attachments: [], running: false, error: "", editor: true, rows: issue === "old-rows" ? [{ id: "old", role: "user", text: "历史消息" }] : [] };
    assert.equal((await client.probeLayout(profile, "chat")).ok, issue === "blank", issue);
  }
});

test("ZCode 空白输入禁用发送按钮时可采集布局，其他控件保护仍有效", async () => {
  for (const issue of ["empty-send", "input-disabled", "send-hidden", "send-ambiguous"] as const) {
    const client = new ZcodeCdpClient() as any;
    client.connected = () => true;
    client.desktopIdentity = async () => profile.identity;
    client.evaluate = async (expression: string) => {
      if (expression.includes("const matches")) {
        const send = expression.includes("v4-composer-send");
        return { matches: send && issue === "send-ambiguous" ? 2 : 1,
          visible: !(send && issue === "send-hidden"), blocked: send || issue === "input-disabled" && expression.includes("v4-composer-input") };
      }
      return { draftSession: true, draft: "", attachments: [], running: false, error: "", editor: true, rows: [] };
    };
    assert.equal(Boolean(await client.captureLayout()), issue === "empty-send", issue);
  }
});
