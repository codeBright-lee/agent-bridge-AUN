import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createContext, runInContext } from "node:vm";
import { DoubaoCdpClient } from "../src-ts/plugins/doubao/cdp-client";
import { DoubaoPlugin } from "../src-ts/plugins/doubao";
import { ZcodeCdpClient } from "../src-ts/plugins/zcode/cdp-client";
import { WorkbuddyPlugin } from "../src-ts/plugins/workbuddy";
import type { LayoutProfile } from "../src-ts/desktop-layouts/profile";

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

async function fixture(t: TestContext, pluginId: "doubao" | "zcode") {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const state = { mounted: false, native: false, draft: "", running: false, ambiguous: false, reads: 0 };
  const profile: LayoutProfile = {
    schema: "agent-bridge.desktop-layout.v1", publisher_aid: "local.agentid.cn", revision: 1, min_plugin_version: "0.0.0",
    identity: { pluginId, desktopVersion: "2.40.20", platform: "win32", channel: "stable", language: "zh-CN" },
    controls: { input: { attributes: { "data-testid": "current-editor" } }, ...(pluginId === "zcode" ? {
      send: { attributes: { "data-testid": "current-send" } }, session: { attributes: { "data-testid": "current-session" } },
      "zcode-workspace": { attributes: { "data-testid": "current-pane" } },
    } : {}) },
  };
  const node = { getClientRects: () => [1], closest: () => null };
  const editor = { ...node, get innerText() { return state.draft; }, getAttribute: () => "true" };
  const session = { ...node, getAttribute: () => state.native ? "native-session" : null };
  const querySelector = (selector: string): any => !state.mounted ? null : selector.includes("current-editor") ? editor
    : selector.includes("current-pane") ? pane : selector.includes("current-session") ? session
      : selector.includes("current-send") ? node : selector.includes("停止") && state.running ? node : null;
  const pane = { ...node, querySelector, querySelectorAll: () => [] };
  const context = createContext({
    location: { pathname: "/chat/123" }, navigator: { userAgent: `Windows NT ${pluginId === "doubao" ? "SamanthaDoubao" : "ZCode"}/2.40.20` },
    window: { get "chunk_@flow-web/desktop"() { return state.native ? [] : undefined; } },
    getComputedStyle: () => ({ visibility: "visible" }),
    document: { querySelector, querySelectorAll: (selector: string) => {
      const match = querySelector(selector);
      return match ? state.ambiguous && match === editor ? [editor, editor] : [match] : [];
    } },
  });
  const original = globalThis.WebSocket;
  class Socket {
    static OPEN = 1;
    readyState = 1;
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    constructor() { queueMicrotask(() => this.onopen?.()); }
    send(raw: string) {
      const { id, method, params } = JSON.parse(raw);
      assert.equal(method, "Runtime.evaluate");
      if (!params.expression.includes("__mab_doubao_controller?.abort()")) {
        state.reads++;
        assert.doesNotMatch(params.expression, /\.click\(|dispatchEvent|Input\.insertText|\.push\(/);
      }
      const value = runInContext(params.expression, context);
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id, result: { result: { value } } }) }));
    }
    close() { this.readyState = 3; }
  }
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  const Client = pluginId === "doubao" ? DoubaoCdpClient : ZcodeCdpClient;
  const client = new Client({ timeoutMs: 1000, fetchImpl: async () => new Response(JSON.stringify([
    { type: "page", title: "ZCode", url: "https://www.doubao.com/chat/123", webSocketDebuggerUrl: "ws://localhost/page" },
  ])) });
  t.after(async () => { try { await client.close(); } finally { globalThis.WebSocket = original; } });
  await client.connect();
  assert.equal(state.reads, 0, "通用连接不应等待或读取聊天界面");
  return { client, state, profile };
}

for (const pluginId of ["doubao", "zcode"] as const) {
  test(`${pluginId} 冷启动首条消息按候选等待控件及原生身份就绪`, async t => {
    const { client, state, profile } = await fixture(t, pluginId);
    const layouts = { resolve: async () => ({ status: "synced", candidates: [{ profile, sha256: "a".repeat(64), source: "local" }] }),
      report: async () => assert.fail("页面挂载期间不能报告布局不兼容") };
    let finished = false;
    let result: Promise<unknown>;
    if (pluginId === "doubao") {
      const plugin = new DoubaoPlugin() as any;
      plugin.client = client; plugin.layouts = layouts;
      result = plugin.prepareLayout("chat");
    } else {
      const plugin = new WorkbuddyPlugin({ client: client as ZcodeCdpClient });
      await plugin.activate({ config: { transport: "cdp", dailyPoints: false }, desktopLayouts: layouts,
        logger: { info() {}, warn() {}, error() {} } } as any);
      t.mock.method(client as ZcodeCdpClient, "complete", async () => ({ text: "首条消息完成" }));
      result = plugin.handle({ task: "首条消息" });
    }
    result = result.finally(() => { finished = true; });
    void result.catch(() => undefined);
    await flush();
    assert.equal(finished, false, "不能在冷启动页面挂载前返回布局失败");
    state.mounted = true;
    t.mock.timers.tick(200); await flush();
    assert.equal(finished, false, "控件存在仍须等待原生模块或会话身份");
    state.native = true;
    t.mock.timers.tick(200); await flush();
    await result;
    state.draft = "用户新草稿";
    let checked = false;
    const rejected = client.probeLayout(profile, "chat").then(value => { checked = true; return value; });
    await flush();
    assert.equal(checked, true, "成功后不再等待草稿消失");
    assert.equal((await rejected).ok, false);
  });

  test(`${pluginId} 冷启动等待有界且不放宽草稿、运行任务或控件唯一性`, async t => {
    const { client, state, profile } = await fixture(t, pluginId);
    state.mounted = state.native = true;
    state.draft = "用户草稿"; state.running = state.ambiguous = true;
    let finished = false;
    const result = client.probeLayout(profile, "chat").then(value => { finished = true; return value; });
    await flush();
    assert.equal(finished, false, "新连接应在原截止时间内重试只读探测");
    for (let i = 0; i < 5; i++) { t.mock.timers.tick(200); await flush(); }
    assert.equal((await result).ok, false);
    assert.equal(state.draft, "用户草稿");
    state.draft = ""; state.running = state.ambiguous = false;
    assert.equal((await client.probeLayout(profile, "chat")).ok, true);
  });

  test(`${pluginId} 冷启动布局等待可取消且关闭会重置`, async t => {
    const { client, profile } = await fixture(t, pluginId);
    const controller = new AbortController();
    const result = client.probeLayout(profile, "chat", controller.signal);
    void result.catch(() => undefined);
    await flush();
    controller.abort(new Error("取消布局等待"));
    t.mock.timers.tick(200); await flush();
    await assert.rejects(result, /取消/);
    await client.close();
    assert.equal((await client.probeLayout(profile, "chat")).ok, false);
  });
}
