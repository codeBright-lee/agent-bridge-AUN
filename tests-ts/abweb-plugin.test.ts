import assert from "node:assert/strict";
import test from "node:test";
import { AbwebPlugin, type AbwebPluginContext, type HttpRouteResponse } from "../src-ts/plugins/abweb/index";
import { ControlApiClient } from "../src-ts/plugins/abweb/control-client";

function createContext(config: Record<string, unknown> = {}) {
  const routes = new Map<string, (request: import("../src-ts/plugins/abweb/index").HttpRouteRequest) => Promise<HttpRouteResponse> | HttpRouteResponse>();
  const context: AbwebPluginContext = {
    dataDir: "C:/tmp/agent-bridge-abweb",
    config,
    logger: { info() {}, warn() {}, error() {} },
    http: {
      registerRoute(path, handler) {
        routes.set(path, handler);
        return () => routes.delete(path);
      },
    },
  };
  return { context, routes };
}

test("abweb manifest and lifecycle expose a ready management plugin", async () => {
  const plugin = new AbwebPlugin();
  assert.equal(plugin.manifest.id, "abweb");
  assert.deepEqual(plugin.manifest.capabilities, ["web", "management", "health"]);
  const { context, routes } = createContext();

  await plugin.activate(context);
  const health = await plugin.health();
  assert.equal(health.status, "ready");
  assert.ok(routes.has("/abweb"));
  assert.ok(routes.has("/abweb/index.html"));
  await plugin.deactivate("stop");
  assert.equal((await plugin.health()).status, "stopped");
  assert.equal(routes.size, 0);
});

test("abweb serves its own static management page", async () => {
  const plugin = new AbwebPlugin();
  const { context, routes } = createContext();
  await plugin.activate(context);
  const handler = routes.get("/abweb/index.html");
  assert.ok(handler);
  const response = await handler({ method: "GET", path: "/abweb/index.html" });
  assert.equal(response.status, 200);
  assert.match(String(response.body), /mab 管理/);
  assert.match(String(response.body), /role="tablist"/);
  assert.match(String(response.body), /插件设置/);
  assert.match(String(response.body), /通信记录/);
  assert.match(String(response.body), /<th scope="col">来源 Peer<\/th>/);
  assert.match(String(response.body), /id="catalog" class="catalog" aria-live="polite"/);
  assert.match(String(response.body), /id="plugins"/);
  assert.match(String(response.body), /<details id="installed-plugins" open><summary><h2>已安装插件<\/h2><\/summary>/);
  assert.match(String(response.body), /<th scope="col">名称<\/th>/);
  assert.doesNotMatch(String(response.body), /id="plugin-picker"/);
  assert.match(String(response.body), /id="channel-tabs"/);
  assert.match(String(response.body), /id="channel-panel"/);
  assert.match(String(response.body), /id="plugin-trust"/);
  assert.match(String(response.body), /自动升级信任/);
  assert.match(String(response.body), /class="logs-table"/);
  assert.match(String(response.body), /class="version-toolbar"><div class="version-actions"><button id="check-versions"[\s\S]*?<button id="update-core"[\s\S]*?<label for="update-policy">插件更新策略<\/label>[\s\S]*?<select id="update-policy"[\s\S]*?<button id="save-update-policy"[\s\S]*?<span id="update-policy-status"/);
  assert.match(String(response.body), /class="trust-toolbar"><button id="save-plugin-trust"[\s\S]*?<p class="muted">默认信任 m2lihui；未知提供者默认禁止自动升级。插件设置优先于提供者设置。<\/p><\/div>/);
  assert.match(String(response.body), /id="pair-code"/);
  assert.doesNotMatch(String(response.body), /id="access-token"|访问令牌/);
  assert.doesNotMatch(String(response.body), /id="create-aid-form"/);
  assert.doesNotMatch(String(response.body), /id="package-name"/);
  const scriptHandler = routes.get("/abweb/app.js");
  assert.ok(scriptHandler);
  const script = await scriptHandler({ method: "GET", path: "/abweb/app.js" });
  assert.match(String(script.body), /"升级"/);
  assert.match(String(script.body), /"已安装"/);
  assert.match(String(script.body), /\/update/);
  assert.match(String(script.body), /managementPage/);
  assert.match(String(script.body), /\/api\/plugin-trust/);
  assert.doesNotMatch(String(script.body), /mab-token/);
  assert.match(String(script.body), /setInterval/);
  assert.match(String(script.body), /300000/);
  assert.equal(response.headers["content-type"], "text/html; charset=utf-8");
  const styleHandler = routes.get("/abweb/style.css");
  assert.ok(styleHandler);
  const style = await styleHandler({ method: "GET", path: "/abweb/style.css" });
  assert.match(String(style.body), /\.shell \{ min-height: 100vh; display: flex; flex-direction: column; padding: 24px; \}/);
  assert.match(String(style.body), /\.logs-table th:nth-child\(4\) \{ width: 320px; \}/);
  assert.match(String(style.body), /\.logs-table th:nth-child\(5\) \{ width: auto; \}/);
  assert.match(String(style.body), /\.version-toolbar, \.version-actions, \.trust-toolbar \{ display: flex; align-items: center; gap: 8px; flex-wrap: wrap; \}/);
  assert.match(String(style.body), /\.trust-toolbar p \{ margin: 0; \}/);
  assert.match(String(style.body), /#settings-panel \{ flex: 1; display: flex; flex-direction: column; \}/);
  assert.match(String(style.body), /#settings-panel > section:last-child, #channel-settings, #channel-panel \{ flex: 1; display: flex; flex-direction: column; min-height: 0; \}/);
  assert.match(String(style.body), /\.channel-frame \{ width: 100%; height: 100%; min-height: 0; flex: 1; border: 0; background: #fff; \}/);
});

test("插件设置的所有一级区块可独立折叠且默认展开，操作保留在各自区块内", async () => {
  const plugin = new AbwebPlugin();
  const { context, routes } = createContext();
  await plugin.activate(context);
  const response = await routes.get("/abweb/index.html")!({ method: "GET", path: "/abweb/index.html" });
  const html = String(response.body);
  for (const [id, title, controls] of [
    ["version-management", "版本管理", ["check-versions", "update-core", "save-update-policy"]],
    ["plugin-trust-details", "自动升级信任", ["save-plugin-trust", "trust-providers", "trust-plugins"]],
    ["installed-plugins", "已安装插件", ["plugins", "catalog", "install-local-form"]],
    ["channel-settings", "Channel 设置", ["channel-tabs", "channel-panel"]],
  ] as const) {
    const block = html.match(new RegExp(`<details id="${id}" open><summary><h2>${title}</h2></summary>([\\s\\S]*?)</details>`));
    assert.ok(block, `${title}应使用默认展开的原生折叠区块`);
    for (const control of controls) assert.ok(block[1].includes(`id="${control}"`), `${control}应随所属区块收起`);
    assert.doesNotMatch(block[1], /<details/);
  }
  assert.equal((html.match(/<details /g) ?? []).length, 4);
  await plugin.deactivate("stop");
});

test("abweb returns 404 for unknown static assets", async () => {
  const plugin = new AbwebPlugin();
  const { context, routes } = createContext();
  await plugin.activate(context);
  const handler = routes.get("/abweb");
  assert.ok(handler);
  const response = await handler({ method: "GET", path: "/abweb/unknown.js" });
  assert.equal(response.status, 404);
});

test("control client sends bearer token and decodes plugin actions", async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const fakeFetch = async (url: string | URL, init?: RequestInit): Promise<Response> => {
    requests.push({ url: String(url), init });
    return new Response(JSON.stringify({ ok: true, plugins: [{ id: "qwenwork" }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const client = new ControlApiClient("http://127.0.0.1:49100", "secret", fakeFetch);
  const result = await client.listPlugins();
  assert.equal(result.ok, true);
  assert.equal(result.plugins[0].id, "qwenwork");
  assert.equal(requests[0].url, "http://127.0.0.1:49100/api/plugins");
  assert.equal(new Headers(requests[0].init?.headers).get("authorization"), "Bearer secret");
});

test("control client exposes actionable API errors", async () => {
  const fakeFetch = async (): Promise<Response> => new Response(JSON.stringify({ error: "denied" }), {
    status: 403,
    headers: { "content-type": "application/json" },
  });
  const client = new ControlApiClient("http://127.0.0.1:49100", undefined, fakeFetch);
  await assert.rejects(() => client.startPlugin("qwenwork"), /denied/);
});
