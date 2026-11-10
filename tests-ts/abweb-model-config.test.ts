import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import Ajv2020 from "ajv/dist/2020";

class Element {
  hidden = false;
  disabled = false;
  checked = false;
  value = "";
  textContent = "";
  title = "";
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

async function openAssistant(config: Record<string, unknown>, providers = [
  { id: "workbuddy", displayName: "WorkBuddy", status: "failed", available: false, reason: "桌面未连接" },
  { id: "qwenwork", displayName: "千问办公", status: "ready", available: true, reason: "" },
]) {
  const script = await readFile("src-ts/plugins/abweb/public/app.js", "utf8");
  const nodes = new Map<string, Element>();
  const node = (selector: string) => { if (!nodes.has(selector)) nodes.set(selector, new Element()); return nodes.get(selector)!; };
  const calls: Array<{ path: string; method: string; body?: any }> = [];
  const plugin = { id: "personal-assistant", type: "agent", displayName: "个人助理", status: "ready", version: "1.0.0", path: "/plugins/personal-assistant" };
  runInNewContext(script, {
    document: { querySelector: node, createElement: () => new Element(), hidden: false },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    window: { addEventListener() {} }, setInterval() {}, confirm: () => false, structuredClone,
    fetch: async (path: string, init: any) => {
      calls.push({ path, method: init.method, body: init.body ? JSON.parse(init.body) : undefined });
      const data = path.endsWith("/config") ? config : path === "/api/model-providers" ? { providers } : { plugins: [plugin], messages: [], sessions: [], mode: "auto-install", config: { providers: {}, plugins: {} } };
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
  return { node, calls, providers };
}

for (const legacyWildcard of [false, true]) test(`ABWeb 个人助理动态列出模型来源，保留配置与旧通配名单（兼容模式：${legacyWildcard}）`, async () => {
  const { node, calls } = await openAssistant({ modelProvider: "plugin", modelPlugin: "workbuddy", apiKey: "******", endpoint: "http://127.0.0.1:1234/v1/chat/completions", model: "local", allowedPeers: legacyWildcard ? ["*"] : ["peer.agentid.cn"], allowedAgents: legacyWildcard ? ["*"] : ["dsh"], ownerAid: "owner.agentid.cn", timeoutMs: 120000 });
  assert.equal(node("#assistant-model-provider").value, "plugin:workbuddy");
  const choices = node("#assistant-model-provider").children;
  assert.ok(choices.some(option => option.value === "plugin:qwenwork" && !option.disabled));
  assert.ok(choices.some(option => option.value === "plugin:workbuddy" && option.disabled && option.textContent === "WorkBuddy（未就绪）"));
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

test("ABWeb 个人助理将 Claude CLI 和 Codex CLI 作为默认模型来源且不重复显示插件来源", async () => {
  const { node } = await openAssistant({ modelProvider: "codex-cli", allowedPeers: [], allowedAgents: [] }, [
    { id: "claude-cli", displayName: "Claude Code CLI", status: "ready", available: true, reason: "" },
    { id: "codex-cli", displayName: "Codex CLI", status: "failed", available: false, reason: "CLI 未配置" },
  ]);
  const values = node("#assistant-model-provider").children.map(option => option.value);
  assert.ok(values.includes("claude-cli"));
  assert.ok(values.includes("codex-cli"));
  assert.equal(values.includes("plugin:claude-cli"), false);
  assert.equal(values.includes("plugin:codex-cli"), false);
  assert.equal(node("#assistant-model-provider").value, "codex-cli");
  assert.equal(node("#assistant-model-provider").children.find(option => option.value === "codex-cli")?.disabled, true);
});

test("ABWeb 保留未就绪的 CLI 当前来源，修改其他设置时不误改默认模型", async () => {
  const { node, calls } = await openAssistant({ modelProvider: "claude-cli", allowedPeers: [], allowedAgents: [] });
  assert.equal(node("#assistant-model-provider").value, "claude-cli");
  assert.equal(node("#assistant-model-provider").children.find(option => option.value === "claude-cli")?.disabled, true);
  node("#assistant-memory-mode").value = "off";
  node("#assistant-config-form").onsubmit!({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  const saved = calls.find(call => call.method === "PATCH" && call.path.endsWith("personal-assistant/config"));
  assert.deepEqual(saved?.body, { memory: { mode: "off" } });
});

test("ABWeb 技能与习惯在旧配置使用默认值，未修改时不提交配置", async () => {
  const html = await readFile("src-ts/plugins/abweb/public/index.html", "utf8");
  assert.ok(html.includes("<h3>技能与习惯</h3>"));
  assert.ok(html.includes("桌面AI管理配置"), "个人助理设置标题应使用新显示名");
  assert.equal(html.includes("个人助理配置"), false, "不应保留旧显示名");
  for (const id of ["assistant-skills-enabled", "assistant-skills-learn-mode", "assistant-skills-read-dirs", "assistant-skills-share-dir", "assistant-memory-mode"]) {
    assert.ok(html.includes('id="' + id + '"'), id);
    assert.ok(html.includes('for="' + id + '"'), id);
  }
  const { node, calls } = await openAssistant({ allowedPeers: [], allowedAgents: [] });
  assert.equal(node("#assistant-skills-enabled").checked, true);
  assert.equal(node("#assistant-skills-learn-mode").value, "draft");
  assert.equal(node("#assistant-skills-read-dirs").value, "");
  assert.equal(node("#assistant-memory-mode").value, "stated");
  node("#assistant-config-form").onsubmit!({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.filter(call => call.method === "PATCH").length, 0);
});

test("ABWeb 技能与习惯回填已有配置，未修改的对象不随模型保存提交", async () => {
  const dirs = ["C:\\Users\\用户\\my skills", "/opt/my skills"];
  const { node, calls } = await openAssistant({ modelProvider: "plugin", modelPlugin: "workbuddy", allowedPeers: [], allowedAgents: [], skills: { enabled: false, learnMode: "auto", readDirs: dirs }, memory: { mode: "off" } });
  assert.equal(node("#assistant-skills-enabled").checked, false);
  assert.equal(node("#assistant-skills-learn-mode").value, "auto");
  assert.equal(node("#assistant-skills-read-dirs").value, dirs.join("\n"));
  assert.equal(node("#assistant-memory-mode").value, "off");
  node("#assistant-model-provider").value = "plugin:qwenwork";
  node("#assistant-config-form").onsubmit!({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.find(call => call.method === "PATCH")?.body, { modelPlugin: "qwenwork" });
});

test("ABWeb 修改技能开关时保留学习模式和目录，保留模型来源、密钥与习惯配置", async () => {
  const { node, calls } = await openAssistant({ modelProvider: "plugin", modelPlugin: "workbuddy", apiKey: "******", allowedPeers: [], allowedAgents: [], skills: { enabled: false, learnMode: "auto", readDirs: ["/opt/my skills"] }, memory: { mode: "off" } });
  node("#assistant-skills-enabled").checked = true;
  node("#assistant-config-form").onsubmit!({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.find(call => call.method === "PATCH")?.body, { skills: { enabled: true, learnMode: "auto", readDirs: ["/opt/my skills"] } });
});

test("ABWeb 保存学习模式、逐行目录和习惯模式，保留路径中的空格", async () => {
  const { node, calls } = await openAssistant({ allowedPeers: [], allowedAgents: [] });
  const dirs = ["C:\\Users\\用户\\my skills", "/opt/my skills"];
  node("#assistant-skills-learn-mode").value = "off";
  node("#assistant-skills-read-dirs").value = "  " + dirs[0] + "  \n\n" + dirs[1] + "\r\n";
  node("#assistant-memory-mode").value = "off";
  node("#assistant-config-form").onsubmit!({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.find(call => call.method === "PATCH")?.body, { skills: { enabled: true, learnMode: "off", readDirs: dirs }, memory: { mode: "off" } });
});

test("ABWeb 回填并清空技能分享目录，同时保留其他技能设置", async () => {
  const { node, calls } = await openAssistant({ allowedPeers: [], allowedAgents: [], skills: { enabled: false, learnMode: "auto", readDirs: ["/opt/read"], shareDir: "/opt/share skills" } });
  assert.equal(node("#assistant-skills-share-dir").value, "/opt/share skills");
  node("#assistant-skills-share-dir").value = "  ";
  node("#assistant-config-form").onsubmit!({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.find(call => call.method === "PATCH")?.body, { skills: { enabled: false, learnMode: "auto", readDirs: ["/opt/read"], shareDir: "" } });
});

test("ABWeb 只修改习惯模式时不提交技能对象", async () => {
  const { node, calls } = await openAssistant({ allowedPeers: [], allowedAgents: [], skills: { learnMode: "auto" } });
  assert.equal(node("#assistant-skills-enabled").checked, true);
  assert.equal(node("#assistant-skills-read-dirs").value, "");
  node("#assistant-memory-mode").value = "off";
  node("#assistant-config-form").onsubmit!({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.find(call => call.method === "PATCH")?.body, { memory: { mode: "off" } });
});

test("个人助理两份配置 Schema 声明技能与习惯默认值并拒绝无效配置", async () => {
  const schemas = await Promise.all(["plugins", "packages"].map(async root => JSON.parse(await readFile(root + "/personal-assistant/config.schema.json", "utf8"))));
  assert.deepEqual(schemas[0], schemas[1]);
  for (const schema of schemas) {
    const validate = new Ajv2020({ strict: false, allErrors: true }).compile(schema);
    const base = { allowedPeers: [], allowedAgents: [] };
    assert.deepEqual(schema.properties.skills.default, { enabled: true, learnMode: "draft", readDirs: [] });
    assert.deepEqual(schema.properties.memory.default, { mode: "stated" });
    assert.equal(validate(base), true);
    assert.equal(validate({ ...base, modelProvider: "codex-cli" }), true);
    assert.equal(validate({ ...base, modelProvider: "unknown-cli" }), false);
    assert.equal(validate({ ...base, skills: {}, memory: {} }), true);
    assert.equal(validate({ ...base, skills: { shareDir: "" } }), true);
    assert.equal(validate({ ...base, skills: { enabled: false, learnMode: "auto", readDirs: ["C:\\Users\\用户\\my skills", "/opt/my skills"] }, memory: { mode: "off" } }), true);
    for (const patch of [
      { skills: { enabled: "true" } }, { skills: { learnMode: "unknown" } },
      { skills: { readDirs: [""] } }, { skills: { readDirs: ["  "] } },
      { skills: { readDirs: Array.from({ length: 9 }, (_, i) => "/skills/" + i) } },
      { skills: { readDirs: [3] } }, { skills: { readDirs: "目录" } }, { skills: { shareDir: 4 } }, { skills: { shareDir: "x".repeat(2049) } }, { skills: { unknown: true } }, { skills: null },
      { memory: { mode: "auto" } }, { memory: { unknown: true } }, { memory: null },
    ]) assert.equal(validate({ ...base, ...patch }), false, JSON.stringify(patch));
  }
});

test("ABWeb 个人助理设置对话框与工具栏使用“桌面AI管理”显示名", async () => {
  const [html, script] = await Promise.all([
    readFile("src-ts/plugins/abweb/public/index.html", "utf8"),
    readFile("src-ts/plugins/abweb/public/app.js", "utf8"),
  ]);
  assert.match(html, /<h2 id="assistant-config-title">桌面AI管理配置<\/h2>/);
  assert.ok(script.includes("配置桌面AI管理模型来源"), "配置按钮标题应使用新显示名");
  assert.ok(script.includes("桌面AI管理配置已保存"), "保存提示应使用新显示名");
  assert.equal(script.includes("个人助理配置已保存"), false, "不应保留旧显示名提示");
});


test("ABWeb 模型来源只显示名称和简短状态，不把启动异常放进选项", async () => {
  const reason = "DESKTOP_EXECUTABLE_NOT_FOUND：未找到 ChatGPT.exe；原因：fetch failed；原因：connect ECONNREFUSED 127.0.0.1:9230";
  const { node } = await openAssistant({ modelProvider: "claude-cli", allowedPeers: [], allowedAgents: [] }, [
    { id: "claude-cli", displayName: "Claude Code CLI", status: "ready", available: true, reason: "" },
    { id: "chatgpt", displayName: "ChatGPT（Codex）", status: "failed", available: false, reason },
    { id: "codex-cli", displayName: "Codex CLI", status: "failed", available: false, reason: "Error: 请配置已存在的绝对工作目录 cwd" },
  ]);
  const choices = node("#assistant-model-provider").children;
  assert.equal(choices.find(option => option.value === "plugin:chatgpt")?.textContent, "ChatGPT（Codex）（未就绪）");
  assert.equal(choices.find(option => option.value === "codex-cli")?.textContent, "Codex CLI（未就绪）");
  assert.ok(choices.every(option => !/DESKTOP_EXECUTABLE_NOT_FOUND|fetch failed|ECONNREFUSED|Error:|cwd/.test(option.textContent)));
  assert.equal(node("#assistant-model-provider").value, "claude-cli");
});

test("ABWeb 刷新模型来源读取当前状态并保留选择及未保存字段", async () => {
  const { node, calls, providers } = await openAssistant({ modelProvider: "plugin", modelPlugin: "workbuddy", allowedPeers: [], allowedAgents: [] });
  node("#assistant-model-provider").value = "plugin:qwenwork";
  node("#assistant-timeout").value = "90000";
  node("#assistant-allowed-peers").value = "devproj.agentid.cn";
  providers[0] = { id: "workbuddy", displayName: "WorkBuddy", status: "ready", available: true, reason: "" };
  const refresh = node("#assistant-model-refresh");
  assert.equal(typeof refresh.onclick, "function");
  refresh.onclick!();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.filter(call => call.path === "/api/model-providers").length, 2);
  assert.equal(node("#assistant-model-provider").children.find(option => option.value === "plugin:workbuddy")?.disabled, false);
  assert.equal(node("#assistant-model-provider").value, "plugin:qwenwork");
  assert.equal(node("#assistant-timeout").value, "90000");
  assert.equal(node("#assistant-allowed-peers").value, "devproj.agentid.cn");
  assert.equal(calls.filter(call => call.method === "PATCH").length, 0);
  assert.equal(refresh.disabled, false);
});

test("ABWeb 刷新后已选来源消失也保留原值，不误用其他模型", async () => {
  const { node, providers } = await openAssistant({ modelProvider: "plugin", modelPlugin: "workbuddy", allowedPeers: [], allowedAgents: [] });
  providers.splice(0, 1);
  node("#assistant-model-refresh").onclick!();
  await new Promise(resolve => setImmediate(resolve));
  const selected = node("#assistant-model-provider").children.find(option => option.value === "plugin:workbuddy");
  assert.equal(node("#assistant-model-provider").value, "plugin:workbuddy");
  assert.equal(selected?.disabled, true);
  assert.equal(selected?.textContent, "workbuddy（当前配置，未就绪）");
});
