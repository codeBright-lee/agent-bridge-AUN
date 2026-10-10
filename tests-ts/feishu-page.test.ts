import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

test("飞书密码掩码在刷新和重连后保留，掩码不提交为真实密钥", async () => {
  const field = () => ({ value: "", required: false, placeholder: "", addEventListener() {}, replaceChildren() {} });
  const button = { disabled: false };
  const credentials: any = { elements: { app_id: field(), app_secret: field() }, querySelector: () => button };
  const nodes: Record<string, any> = {
    "#credentials": credentials,
    "#binding": { elements: { pluginId: field() } },
    "#settings": { elements: { agent_plugin: field(), allow_from: field(), allow_chats: field() } },
  };
  const submitted: any[] = [];
  let status = "ready";
  const source = await readFile(join(__dirname, "../src-ts/plugins/feishu/public/app.js"), "utf8");
  runInNewContext(source, {
    document: { querySelector: (id: string) => nodes[id] ??= {} },
    localStorage: { getItem: () => null }, sessionStorage: { getItem: () => null },
    window: { addEventListener() {} }, AbortSignal, setTimeout, clearTimeout,
    Option: function () {},
    fetch: async (path: string, init: any) => {
      if (path.endsWith("/bot")) submitted.push(JSON.parse(init.body));
      return { ok: true, json: async () => path.endsWith("/status") ? { app_id: "cli_1", configured: true, status, message: status === "ready" ? "已连接" : "连接失败" } : { plugins: [] } };
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(credentials.elements.app_secret.value, "********");
  await credentials.onsubmit({ preventDefault() {} });
  assert.equal(submitted[0].app_secret, "");
  assert.equal(credentials.elements.app_secret.value, "********");
  status = "degraded";
  await credentials.onsubmit({ preventDefault() {} });
  assert.match(nodes["#notice"].textContent, /连接失败/);
  assert.equal(credentials.elements.app_secret.value, "********");
  credentials.elements.app_id.value = "cli_2";
  credentials.elements.app_id.oninput();
  assert.equal(credentials.elements.app_secret.value, "");
  assert.equal(credentials.elements.app_secret.required, true);
});
