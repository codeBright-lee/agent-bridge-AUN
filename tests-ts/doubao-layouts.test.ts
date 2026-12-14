import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { DoubaoCdpClient } from "../src-ts/plugins/doubao/cdp-client";
import type { LayoutProfile } from "../src-ts/desktop-layouts/profile";

const profile: LayoutProfile = {
  schema: "agent-bridge.desktop-layout.v1", publisher_aid: "lihui7.agentid.cn", revision: 1, min_plugin_version: "1.0.0",
  identity: { pluginId: "doubao", desktopVersion: "2.35.8", platform: "win32", channel: "stable", language: "zh-CN" },
  controls: { input: { attributes: { "data-testid": "current-editor" } }, "new-session": { attributes: { role: "button" }, ancestor: { attributes: { "data-testid": "current-new" } } } },
};

test("豆包布局只读检查保留页面、草稿、运行任务及原生模块边界", async () => {
  for (const issue of ["ok", "draft", "ambiguous", "generating", "page", "native"] as const) {
    const client = new DoubaoCdpClient() as any;
    client.connected = () => true;
    const expressions: string[] = [];
    const editor = { innerText: issue === "draft" ? "用户草稿" : "", getClientRects: () => [1], closest: () => null };
    const context = {
      window: { "@flow-web/desktop:stable": issue === "native" ? undefined : [], __mab_doubao_request_id: issue === "generating" ? "request-1" : undefined, __mab_doubao_result: null },
      location: { pathname: issue === "page" ? "/settings" : "/chat/123" }, getComputedStyle: () => ({ visibility: "visible" }),
      document: { querySelectorAll: (selector: string) => selector.includes("current-editor") ? issue === "ambiguous" ? [editor, editor] : [editor] : [] },
    };
    client.evaluate = async (expression: string) => { expressions.push(expression); return runInNewContext(expression, context); };
    assert.equal((await client.probeLayout(profile, "chat")).ok, issue === "ok", issue);
    assert.equal((await client.probeLayout(profile, "chat", undefined, true)).ok, ["ok", "draft"].includes(issue), `草稿预检：${issue}`);
    assert.ok(expressions.every(value => !/\.click\(|dispatchEvent|\.push\(/.test(value)));
    assert.throws(() => client.setLayoutProfile({ ...profile, identity: { ...profile.identity, pluginId: "qwenwork" } }), /其他插件/);
  }
});
