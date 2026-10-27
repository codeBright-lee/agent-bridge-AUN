import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

test("飞书密码掩码在刷新和重连后保留，掩码不提交为真实密钥", async () => {
  const element = () => ({ children: [] as any[], value: "", required: false, placeholder: "", textContent: "", addEventListener() {}, setAttribute() {}, append(...items: any[]) { this.children.push(...items); }, replaceChildren(...items: any[]) { this.children = items; } });
  const field = element;
  const button = { disabled: false };
  const credentials: any = { elements: { app_id: field(), app_secret: field(), agent_plugin: field() }, querySelector: () => button };
  const nodes: Record<string, any> = {
    "#credentials": credentials,
    "#binding": { elements: { pluginId: field() } },
    "#settings": { elements: { agent_plugin: field(), allow_from: field(), allow_chats: field() } },
  };
  const submitted: any[] = [];
  let status = "ready";
  const source = await readFile(join(__dirname, "../src-ts/plugins/feishu/public/app.js"), "utf8");
  runInNewContext(source, {
    document: { querySelector: (id: string) => nodes[id] ??= element(), createElement: element },
    localStorage: { getItem: () => null }, sessionStorage: { getItem: () => null },
    window: { addEventListener() {} }, AbortSignal, setTimeout, clearTimeout, setInterval() {}, clearInterval() {},
    Option: function (this: any, text: string, value: string) { this.text = text; this.value = value; },
    fetch: async (path: string, init: any) => {
      if (path.endsWith("/bot") || path.endsWith("/bind")) submitted.push(JSON.parse(init.body));
      return { ok: true, json: async () => path.endsWith("/status") ? { app_id: "cli_1", configured: true, status, message: status === "ready" ? "已连接" : "连接失败", bots: [{ app_id: "cli_1", configured: true, status, message: "连接失败" }, { app_id: "cli_2", configured: true, status: "ready", pluginId: "dsh", binding_time: "2026-10-10T10:00:00Z" }] } : { agents: [{ id: "dsh", displayName: "DSH", available: true }, { id: "workbuddy", displayName: "WorkBuddy", available: false, reason: "未找到可执行文件" }] } };
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(nodes["#bots"].children.length, 2);
  assert.equal(credentials.elements.agent_plugin.children[2].disabled, true);
  assert.match(credentials.elements.agent_plugin.children[2].text, /未找到可执行文件/);
  assert.equal(credentials.elements.agent_plugin.children[1].disabled, false);
  assert.equal(nodes["#bots"].children[0].children[0].textContent, "cli_2");
  await nodes["#bots"].children[0].children[4].children[1].onclick();
  assert.equal(submitted[0].app_id, "cli_2");
  assert.equal(submitted[0].pluginId, "dsh");
  assert.equal(credentials.elements.app_secret.value, "********");
  await credentials.onsubmit({ preventDefault() {} });
  assert.equal(submitted[1].app_secret, "");
  assert.equal(credentials.elements.app_secret.value, "********");
  credentials.elements.agent_plugin.value = "dsh";
  await credentials.onsubmit({ preventDefault() {} });
  assert.equal(submitted.at(-1).pluginId, "dsh");
  assert.equal(submitted.at(-1).app_id, "cli_1");
  status = "degraded";
  await credentials.onsubmit({ preventDefault() {} });
  assert.match(nodes["#notice"].textContent, /连接失败/);
  assert.equal(credentials.elements.app_secret.value, "********");
  credentials.elements.app_id.value = "cli_2";
  credentials.elements.app_id.oninput();
  assert.equal(credentials.elements.app_secret.value, "");
  assert.equal(credentials.elements.app_secret.required, true);
});
