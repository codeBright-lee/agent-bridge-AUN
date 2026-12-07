import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import test from "node:test";

class Element {
  hidden = false; open = false; value = ""; textContent = ""; children: Element[] = []; options = []; selectedIndex = 0;
  onclick?: () => Promise<void> | void;
  onsubmit?: (event: { preventDefault(): void }) => void;
  append(...children: Element[]) { this.children.push(...children); }
  replaceChildren(...children: Element[]) { this.children = children; }
  setAttribute() {}
  showModal() { this.open = true; }
  close() { this.open = false; }
}

test("版本表格按发布时间倒序排列，后台参与排序，同时间保序且未知时间置后", async () => {
  const nodes = new Map<string, Element>();
  const node = (selector: string) => { if (!nodes.has(selector)) nodes.set(selector, new Element()); return nodes.get(selector)!; };
  runInNewContext(await readFile("src-ts/plugins/abweb/public/app.js", "utf8"), {
    document: { querySelector: node, createElement: () => new Element(), hidden: false },
    localStorage: { getItem: () => null, removeItem() {} }, window: { addEventListener() {} },
    structuredClone, setInterval() {}, confirm: () => false,
    fetch: async (path: string) => ({ ok: true, status: 200, json: async () => path === "/api/versions" ? { core: { packageName: "agent-bridge-aun", currentVersion: "1.0.101", state: "latest", latestPublishedAt: "2026-11-19T00:00:00Z" }, plugins: [
      { versionStatus: { packageName: "agent-bridge-manager", currentVersion: "1.0.4", latestVersion: "1.0.5", state: "update-available", latestPublishedAt: "2026-11-18T03:00:00.000Z" } },
      { versionStatus: { packageName: "agent-bridge-auncore", currentVersion: "1.0.75", state: "latest" } },
      { versionStatus: { packageName: "agent-bridge-abweb", currentVersion: "1.0.29", state: "latest", latestPublishedAt: "2026-11-24T04:00:00Z" } },
      { versionStatus: { packageName: "agent-bridge-doubao", currentVersion: "1.0.54", state: "latest", latestPublishedAt: "2026-11-18T11:00:00+08:00" } },
      { versionStatus: { packageName: "local-plugin", currentVersion: "1.0.0", state: "error", latestPublishedAt: "无效时间", error: "暂时无法检查" } },
    ] } : {} }),
  });
  await new Promise(resolve => setImmediate(resolve));
  const rows = node("#versions").children;
  assert.deepEqual(rows.map(row => row.children[0].textContent), ["agent-bridge-abweb", "agent-bridge-aun", "agent-bridge-manager", "agent-bridge-doubao", "agent-bridge-auncore", "local-plugin"]);
  assert.ok(rows.every(row => row.children.length === 6), "每行应有六列对齐字段");
  assert.match(rows[0].children[3].textContent, /2026/);
  assert.equal(rows[2].children[2].textContent, "1.0.5");
  assert.equal(rows[2].children[4].textContent, "可更新");
  assert.equal(rows[4].children[2].textContent, "未知");
  assert.equal(rows[4].children[3].textContent, "未知");
  assert.equal(rows[5].children[3].textContent, "未知");
  assert.equal(rows[5].children[5].textContent, "暂时无法检查");
});
test("abweb CLI 配置入口读取、保存配置且保留通道关联", async () => {
  const nodes = new Map<string, Element>();
  const node = (selector: string) => { if (!nodes.has(selector)) nodes.set(selector, new Element()); return nodes.get(selector)!; };
  let saved: any;
  runInNewContext(await readFile("src-ts/plugins/abweb/public/app.js", "utf8"), {
    document: { querySelector: node, createElement: () => new Element(), hidden: false },
    localStorage: { getItem: () => null, removeItem() {} }, window: { addEventListener() {} },
    structuredClone, setInterval() {}, confirm: () => false,
    fetch: async (path: string, options: any) => {
      let data: any = {};
      if (path === "/api/plugins") data = { plugins: [
        { id: "codex-cli", displayName: "Codex CLI", type: "agent", version: "1.0.0", status: "installed", path: "plugins/codex-cli", manifest: { executionMode: "cli" } },
        { id: "qwenwork", displayName: "千问办公", type: "agent", version: "1.0.0", status: "ready", path: "plugins/qwenwork" },
        { id: "doubao", displayName: "豆包", type: "agent", version: "1.0.0", status: "ready", path: "plugins/doubao", manifest: { executionMode: "cdp" } },
        { id: "aun", displayName: "AUN", type: "channel", version: "1.0.0", status: "ready", path: "plugins/aun" },
      ] };
      if (path.endsWith("/config")) { if (options.method === "PATCH") saved = JSON.parse(options.body); data = { cwd: "/原目录", model: "deepseek-v4.1-flash", aid: "existing.agentid.cn" }; }
      return { ok: true, status: 200, json: async () => data };
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  const row = node("#plugins").children[0];
  assert.equal(row.children[1].textContent, "Agent · CLI");
  assert.equal(node("#plugins").children[1].children[1].textContent, "Agent · 桌面");
  assert.equal(node("#plugins").children[2].children[1].textContent, "Agent · 桌面");
  assert.equal(node("#plugins").children[3].children[1].textContent, "Channel");
  const configure = row.children.at(-1)!.children.find(child => child.textContent === "配置");
  assert.ok(configure, "CLI 插件必须提供配置按钮");
  await configure.onclick!();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(node("#cli-config-cwd").value, "/原目录");
  assert.equal(node("#cli-config-model").value, "deepseek-v4.1-flash");
  node("#cli-config-cwd").value = "/新目录";
  node("#cli-config-executable").value = "/路径 空格/codex";
  node("#cli-config-model").value = "deepseek-v4.1-flash";
  node("#cli-config-timeout").value = "240000";
  node("#cli-config-form").onsubmit!({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(saved.cwd, "/新目录");
  assert.equal(saved.executablePath, "/路径 空格/codex");
  assert.equal(saved.model, "deepseek-v4.1-flash");
  assert.equal(saved.timeoutMs, 240000);
  assert.equal(saved.aid, undefined, "通过 PATCH 合并配置，不能改写通道关联 AID");
  assert.equal(node("#cli-config-dialog").open, false);
});

test("客户端下载入口只在客户端可执行文件确实缺失时显示", async () => {
  const script = await readFile("src-ts/plugins/abweb/public/app.js", "utf8");
  const render = async (error: string) => {
    const nodes = new Map<string, Element>();
    const node = (selector: string) => { if (!nodes.has(selector)) nodes.set(selector, new Element()); return nodes.get(selector)!; };
    runInNewContext(script, {
      document: { querySelector: node, createElement: () => new Element(), hidden: false },
      localStorage: { getItem: () => null, removeItem() {} }, window: { addEventListener() {} },
      structuredClone, setInterval() {}, confirm: () => false,
      fetch: async (path: string) => {
        const values: Record<string, unknown> = {
          "/api/health": { plugins: 1 },
          "/api/plugins": { plugins: [{ id: "doubao", displayName: "豆包", type: "agent", version: "1.0.21", status: "failed", error, path: "plugins/doubao", manifest: { clientDownloadUrl: "https://www.doubao.com/chat/" } }] },
          "/api/messages": { messages: [] }, "/api/versions": { plugins: [] },
          "/api/update-policy": { mode: "auto-install" }, "/api/sessions": { sessions: [] },
          "/api/plugin-trust": { config: { providers: {}, plugins: {} }, providers: [], entries: [] },
          "/api/plugins/catalog?q=": { plugins: [] },
        };
        return { ok: true, status: 200, json: async () => values[path] ?? {} };
      },
    });
    await new Promise(resolve => setImmediate(resolve));
    const state = node("#plugins").children[0].children[3];
    return state.children.some(child => child.textContent === "下载客户端");
  };
  assert.equal(await render("已启动豆包，但 CDP 9227 未就绪：fetch failed"), false);
  assert.equal(await render("未找到 Doubao.exe，请配置 executablePath"), true);
});
