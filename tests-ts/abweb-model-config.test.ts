import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";

class Element {
  hidden = false;
  disabled = false;
  value = "";
  textContent = "";
  placeholder = "";
  open = false;
  children: Element[] = [];
  options: Element[] = [];
  selectedIndex = 0;
  onclick?: () => void;
  onchange?: () => void;
  onsubmit?: (event: { preventDefault(): void }) => void;
  append(...children: Element[]) { this.children.push(...children); this.options = this.children; }
  replaceChildren(...children: Element[]) { this.children = children; this.options = this.children; }
  setAttribute() {}
  showModal() { this.open = true; }
  close() { this.open = false; }
}

for (const legacyWildcard of [false, true]) test(`ABWeb 个人助理模型设置保留配置，旧通配名单显示为空白（兼容模式：${legacyWildcard}）`, async () => {
  const script = await readFile("src-ts/plugins/abweb/public/app.js", "utf8");
  const nodes = new Map<string, Element>();
  const node = (selector: string) => { if (!nodes.has(selector)) nodes.set(selector, new Element()); return nodes.get(selector)!; };
  const calls: Array<{ path: string; method: string; body?: any }> = [];
  const plugin = { id: "personal-assistant", type: "agent", displayName: "个人助理", status: "ready", version: "1.0.0", path: "/plugins/personal-assistant" };
  const config = { modelProvider: "plugin", modelPlugin: "workbuddy", apiKey: "******", endpoint: "http://127.0.0.1:1234/v1/chat/completions", model: "local", allowedPeers: legacyWildcard ? ["*"] : ["peer.agentid.cn"], allowedAgents: legacyWildcard ? ["*"] : ["dsh"], ownerAid: "owner.agentid.cn", timeoutMs: 120000 };
  runInNewContext(script, {
    document: { querySelector: node, createElement: () => new Element(), hidden: false },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    window: { addEventListener() {} }, setInterval() {}, confirm: () => false, structuredClone,
    fetch: async (path: string, init: any) => {
      calls.push({ path, method: init.method, body: init.body ? JSON.parse(init.body) : undefined });
      const data = path.endsWith("/config") ? config : path === "/api/model-providers" ? { providers: [
        { id: "workbuddy", displayName: "WorkBuddy", status: "failed", available: false, reason: "桌面未连接" },
        { id: "qwenwork", displayName: "千问办公", status: "ready", available: true, reason: "" },
      ] } : { plugins: [plugin], messages: [], sessions: [], mode: "auto-install", config: { providers: {}, plugins: {} } };
      return { ok: true, status: 200, json: async () => data };
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  const buttons = (element: Element): Element[] => [element, ...element.children.flatMap(buttons)];
  const configure = buttons(node("#plugins")).find(item => item.textContent === "配置模型");
  assert.ok(configure, "个人助理应显示配置入口");
  configure.onclick!();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(node("#assistant-config-dialog").open, true);
  assert.equal(node("#assistant-model-provider").value, "plugin:workbuddy");
  const choices = node("#assistant-model-provider").children;
  assert.ok(choices.some(option => option.value === "plugin:qwenwork" && !option.disabled));
  assert.ok(choices.some(option => option.value === "plugin:workbuddy" && option.disabled && /桌面未连接/.test(option.textContent)));
  assert.ok(choices.every(option => option.value !== "claude-cli"), "未安装的 Claude CLI 不应被硬编码为可用来源");
  assert.equal(node("#assistant-api-key").value, "");
  assert.equal(node("#assistant-allowed-peers").value, legacyWildcard ? "" : "peer.agentid.cn");
  assert.equal(node("#assistant-allowed-agents").value, legacyWildcard ? "" : "dsh");
  node("#assistant-model-provider").value = "plugin:qwenwork";
  node("#assistant-config-form").onsubmit!({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  const saved = calls.find(call => call.method === "PATCH" && call.path.endsWith("personal-assistant/config"));
  assert.ok(saved);
  assert.deepEqual(saved.body, { modelPlugin: "qwenwork", ...(legacyWildcard ? { allowedPeers: [], allowedAgents: [] } : {}) });
  assert.ok(calls.some(call => call.path === "/api/model-providers"));
});
