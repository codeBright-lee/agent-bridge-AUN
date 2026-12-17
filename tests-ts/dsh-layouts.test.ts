import assert from "node:assert/strict";
import test from "node:test";
import { DshCdpClient } from "../src-ts/plugins/dsh/cdp-client";
import type { LayoutProfile } from "../src-ts/desktop-layouts/profile";
import { runInNewContext } from "node:vm";

const profile: LayoutProfile = { schema: "agent-bridge.desktop-layout.v1", publisher_aid: "lihui7.agentid.cn", revision: 1, min_plugin_version: "1.0.0",
  identity: { pluginId: "dsh", desktopVersion: "0.2.1-rc.3", platform: "win32", channel: "stable", language: "zh-CN" },
  controls: { input: { attributes: { "data-composer-input": "", contenteditable: "true" } }, composer: { attributes: { "data-composer-seat": "" } }, session: { attributes: { "data-conversation-content": "" } } },
};

test("DSH 布局身份识别旧版和 NEXT 页面完整版本", async () => {
  for (const [product, version] of [["@deepseek-ai/dsh-desktop", "0.2.2-rc.5"], ["dsh-desktop-next", "2.0.24-next"], ["DSHNEXT", "2.0.24-next"]]) {
    const client = new DshCdpClient() as any;
    client.connected = () => true;
    client.evaluate = async () => `Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${product}/${version} Chrome/150.0.0.0 Electron/44.7.0`;
    assert.deepEqual(await client.desktopIdentity(), { ...profile.identity, desktopVersion: version });
  }
});

test("DSH 布局保留原生会话、草稿、附件和问题等待检查", async () => {
  for (const issue of ["ok", "draft", "busy", "attachments", "session", "question", "ambiguous"] as const) {
    const client = new DshCdpClient() as any;
    client.connected = () => true;
    client.state = async () => ({ sessionId: issue === "session" ? "" : "session-1", editorText: issue === "draft" ? "草稿" : "", busy: issue === "busy", pendingAttachments: issue === "attachments" ? ["草稿.txt"] : [] });
    client.question = async () => issue === "question" ? { key: "question-1" } : undefined;
    const expressions: string[] = [];
    client.evaluate = async (expression: string) => { expressions.push(expression); return { matches: issue === "ambiguous" ? 2 : 1, visible: true, blocked: false }; };
    assert.equal((await client.probeLayout(profile, "chat")).ok, issue === "ok", issue);
    assert.ok(expressions.every(value => !/\.click\(|Input\.|dispatchEvent/.test(value)));
  }
});

test("DSH 0.2.1 真机输入属性为 true 时采集正确描述，同时兼容旧空属性", async () => {
  for (const attribute of ["true", ""]) {
    const client = new DshCdpClient() as any;
    client.connected = () => true;
    client.desktopIdentity = async () => profile.identity;
    client.state = async () => ({ sessionId: "session-1", editorText: "", busy: false, pendingAttachments: [] });
    client.question = async () => undefined;
    const element = { getClientRects: () => [1], closest: () => null };
    client.evaluate = async (expression: string) => runInNewContext(expression, {
      getComputedStyle: () => ({ visibility: "visible" }),
      document: { querySelectorAll: (selector: string) => selector.includes('data-conversation-content') || selector.includes(`[data-composer-input="${attribute}"]`) ? [element] : [] },
    });
    const controls = await client.captureLayout();
    assert.equal(controls.input.attributes["data-composer-input"], attribute);
    assert.equal((await client.probeLayout({ ...profile, controls }, "chat")).ok, true);
  }
});

test("DSH 动态定位仅改写固定模板，不改写任务正文中的选择器字面量", async () => {
  const client = new DshCdpClient() as any;
  client.layoutProfile = { ...profile, controls: { ...profile.controls, input: { attributes: { "data-testid": "new-editor" } } } };
  const expression = `JSON.stringify("请解释 '[data-composer-input][contenteditable=\"true\"]'")`;
  let received: unknown;
  client.cdp = async (_method: string, params: { expression: string }) => { received = params.expression; return { result: { value: "原正文" } }; };
  await client.evaluate(expression);
  assert.equal(received, expression);
});


test("DSH Chrome 复用后台布局机制，浏览器身份与 DSH EXE 隔离", async () => {
  const { DshChromePlugin } = await import("../src-ts/plugins/dsh-chrome");
  const plugin = new DshChromePlugin();
  assert.ok(plugin.desktopLayoutAdapter);
  const client = new DshCdpClient({ pageUrlPrefix: "http://100.103.16.41:64220/" }) as any;
  client.connected = () => true;
  client.evaluate = async () => "Mozilla/5.0 Windows NT Chrome/140.0.7339.41 Safari/537.36";
  client.cdp = async () => ({ product: "Chrome/140.0.7339.41" });
  const identity = await client.desktopIdentity();
  assert.equal(identity?.pluginId, "dsh-chrome");
  assert.equal(identity?.desktopVersion, "140.0.7339.41");
  assert.equal(identity?.channel, "browser");
});

test("DSH Chrome 使用 CDP 完整版本，拒绝用缩减 UA 代替", async () => {
  const client = new DshCdpClient({ pageUrlPrefix: "http://localhost:64220/" }) as any;
  client.connected = () => true;
  client.evaluate = async () => "Mozilla/5.0 Windows NT Chrome/155.0.0.0 Safari/537.36";
  const methods: string[] = [];
  client.cdp = async (method: string) => { methods.push(method); return { product: "Chrome/155.0.8123.42" }; };
  assert.equal((await client.desktopIdentity())?.desktopVersion, "155.0.8123.42");
  assert.deepEqual(methods, ["Browser.getVersion"]);
  client.cdp = async () => ({});
  assert.equal(await client.desktopIdentity(), undefined);
});
