import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { DesktopLayoutService } from "../src-ts/desktop-layouts/service";
import { sha256, type LayoutIdentity, type LayoutIndex, type LayoutProfile } from "../src-ts/desktop-layouts/profile";
import { PluginManager } from "../src-ts/plugin-manager";

const tempBase = process.env.TMPDIR;
assert.ok(tempBase, "测试临时目录必须由当前会话 TMPDIR 提供");
const publisherAid = "lihui7.agentid.cn";
const identity: LayoutIdentity = { pluginId: "qwenwork", desktopVersion: "2.1.0", platform: "win32", channel: "stable", language: "zh-CN" };

function fixtureBytes(): { index: Uint8Array; profile: Uint8Array } {
  const profileValue: LayoutProfile = {
    schema: "agent-bridge.desktop-layout.v1", publisher_aid: publisherAid, identity, revision: 1,
    min_plugin_version: "1.0.0", controls: { input: { attributes: { role: "textbox" } } },
  };
  const profile = new TextEncoder().encode(JSON.stringify(profileValue));
  const indexValue: LayoutIndex = {
    schema: "agent-bridge.desktop-layout-index.v1", publisher_aid: publisherAid, revision: 1,
    entries: [{ identity, path: "/qwenwork/2.1.0/r1/layout.json", revision: 1, sha256: sha256(profile), size_bytes: profile.byteLength, min_plugin_version: "1.0.0", status: "published", compatible_versions: [] }],
    policies: [],
  };
  return { index: new TextEncoder().encode(JSON.stringify(indexValue)), profile };
}

test("布局服务只允许自身插件读取并在停止后撤销旧调用", async () => {
  const root = await mkdtemp(join(tempBase!, "desktop-layout-service-"));
  const bytes = fixtureBytes();
  const calls: string[] = [];
  const service = new DesktopLayoutService({
    stateDir: root,
    port: () => ({
      readPublic: async (_aid: string, path: string) => { calls.push(path); return path.endsWith("index.json") ? bytes.index : bytes.profile; },
      publish: async () => undefined,
      notify: async () => ({ requestId: "n/a", status: "unsupported" }),
      queryNotification: async requestId => ({ requestId, status: "unsupported" }),
    }),
  });
  try {
    const state = await service.getConfigState();
    const initiallyDisabled = service.bind("workbuddy", join(root, "disabled-data"));
    assert.equal(await initiallyDisabled.context.enabled?.(), false);
    await service.saveConfig({ layoutPublisherAid: publisherAid, layoutOwnerAid: publisherAid }, state.revision);
    const binding = service.bind("qwenwork", join(root, "plugin-data"));
    assert.equal(await binding.context.enabled?.(), true);
    await mkdir(join(root, "plugin-data"));
    const result = await binding.context.resolve(identity);
    assert.equal(result.candidates.length, 3);
    assert.equal(result.candidates[0].source, "network");
    assert.ok(result.candidates.slice(1).every(candidate => candidate.source === "builtin"));
    assert.deepEqual(calls, ["/bridge/desktop-layouts/v1/index.json", "/bridge/desktop-layouts/v1/qwenwork/2.1.0/r1/layout.json"]);
    await assert.rejects(binding.context.resolve({ ...identity, pluginId: "workbuddy" } as LayoutIdentity), /自身 plugin ID/);
    await assert.rejects(binding.context.report({ identity, kind: "version-unknown", profileHashes: [], missingControls: [], errorCode: "OK", extra: "拒绝" } as any), /未知字段/);
    binding.revoke();
    await assert.rejects(binding.context.resolve(identity), /旧桌面布局调用已失效/);
  } finally { service.close(); await rm(root, { recursive: true, force: true }); }
});

test("布局配置使用条件版本并原子落盘，旧来源同步被取消", async () => {
  const root = await mkdtemp(join(tempBase!, "desktop-layout-config-"));
  const service = new DesktopLayoutService({ stateDir: root });
  try {
    const initial = await service.getConfigState();
    const saved = await service.saveConfig({ publisherEnabled: true, layoutPublisherAid: publisherAid }, initial.revision);
    assert.equal(saved.config.publisherEnabled, true);
    await assert.rejects(service.saveConfig({ publisherEnabled: false }, initial.revision), /已变更/);
    const persisted = await import("node:fs/promises").then(fs => fs.readFile(join(root, "desktop-layouts", "config.json"), "utf8"));
    assert.match(persisted, /lihui7\.agentid\.cn/);
  } finally { service.close(); await rm(root, { recursive: true, force: true }); }
});

test("布局报告加载状态期间停止插件后不写入诊断", async () => {
  const root = await mkdtemp(join(tempBase!, "desktop-layout-revoke-"));
  const service = new DesktopLayoutService({ stateDir: root });
  try {
    const binding = service.bind("qwenwork", join(root, "plugin-data"));
    const report = binding.context.report({ identity, kind: "version-unknown", profileHashes: [], missingControls: [], errorCode: "LAYOUT_UNKNOWN" });
    binding.revoke();
    await assert.rejects(report, /旧桌面布局调用已失效/);
    assert.deepEqual((await service.stateSnapshot()).statuses, []);
  } finally { service.close(); await rm(root, { recursive: true, force: true }); }
});

test("布局状态在服务重启后恢复并可由管理器读取", async () => {
  const root = await mkdtemp(join(tempBase!, "desktop-layout-state-"));
  const service = new DesktopLayoutService({ stateDir: root });
  const binding = service.bind("qwenwork", join(root, "plugin-data"));
  const diagnostic = { identity, kind: "version-unknown" as const, profileHashes: [], missingControls: [], errorCode: "LAYOUT_UNKNOWN" };
  try {
    await binding.context.report(diagnostic);
    const config = await service.getConfigState();
    await service.saveConfig({ publisherEnabled: true }, config.revision);
    let versionReads = 0;
    service.bind("qwenwork", join(root, "plugin-data"), {
      operations: ["chat"],
      versions: async () => { versionReads += 1; return { installed: identity, running: identity }; },
      inspect: async () => { throw new Error("定时扫描不能操作页面"); },
      probe: async () => { throw new Error("定时扫描不能探测页面"); },
    });
    await service.tick();
    assert.equal(versionReads, 1);
    service.close();
    const restarted = new DesktopLayoutService({ stateDir: root });
    try {
      const state = await restarted.stateSnapshot();
      assert.deepEqual(state.statuses, [{ pluginId: "qwenwork", updatedAt: state.statuses[0].updatedAt, diagnostic, reportCount: 1 }]);
      assert.deepEqual(state.versions, [{ pluginId: "qwenwork", versions: { installed: identity, running: identity } }]);
    } finally { restarted.close(); }
    const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: root });
    assert.equal(((await manager.desktopLayoutState()).statuses as unknown[]).length, 1);
    manager.desktopLayouts.close();
  } finally { service.close(); await rm(root, { recursive: true, force: true }); }
});

test("插件管理器只向声明 desktop-layouts 的插件注入入口", async () => {
  const root = await mkdtemp(join(tempBase!, "desktop-layout-manager-"));
  const plugins = join(root, "plugins");
  const seen = join(root, "seen.json");
  try {
    for (const [id, capability] of [["qwenwork", true], ["ordinary", false]] as const) {
      const dir = join(plugins, id); await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, version: "1.0.0", entry: "index.js", apiVersion: "1", type: "agent", capabilities: ["chat", ...(capability ? ["desktop-layouts"] : [])] }));
      await writeFile(join(dir, "index.js"), `module.exports={manifest:require('./plugin.json'),activate:async c=>{require('node:fs').appendFileSync(${JSON.stringify(seen)},JSON.stringify({id:${JSON.stringify(id)},has:Boolean(c.desktopLayouts)})+'\\n')},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async()=>({text:''})};`);
    }
    const manager = new PluginManager({ pluginsDir: plugins, stateDir: join(root, "state") });
    await manager.discover(); await manager.start("qwenwork"); await manager.start("ordinary");
    const lines = (await import("node:fs/promises")).readFile(seen, "utf8");
    assert.deepEqual((await lines).trim().split("\n").map(line => JSON.parse(line)), [{ id: "qwenwork", has: true }, { id: "ordinary", has: false }]);
    await manager.stop("qwenwork"); await manager.stop("ordinary");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("维护待办重启后仍在管理状态中，非法诊断不落盘", async () => {
  const root = await mkdtemp(join(tempBase!, "desktop-layout-maintenance-"));
  const service = new DesktopLayoutService({ stateDir: root });
  try {
    await service.saveConfig({ publisherEnabled: true }, (await service.getConfigState()).revision);
    const diagnostic = { identity, kind: "adaptation-needed" as const, profileHashes: [], missingControls: ["input"], errorCode: "LAYOUT_PROBE_FAILED" };
    await service.publicationHost.receiveDiagnostic(diagnostic);
    await assert.rejects(service.publicationHost.receiveDiagnostic({ ...diagnostic, extra: "未知字段" } as any), /未知字段/);
    service.close();
    const restarted = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: root });
    try { assert.deepEqual((await restarted.desktopLayoutState()).maintenance, [diagnostic]); }
    finally { restarted.desktopLayouts.close(); }
  } finally { service.close(); await rm(root, { recursive: true, force: true }); }
});

test("本机布局无需发布 AID 即可生成并在重启后优先读取", async () => {
  const root = await mkdtemp(join(tempBase!, "desktop-layout-local-"));
  const localIdentity: LayoutIdentity = { ...identity, pluginId: "doubao", desktopVersion: "2.40.20" };
  const controls = { input: { attributes: { "data-testid": "chat_input_input" } }, "new-session": { attributes: { role: "button" }, ancestor: { attributes: { "data-testid": "create_office_task_button" } } } };
  let networkReads = 0;
  const service = new DesktopLayoutService({ stateDir: root, pluginVersion: () => "1.0.58", port: () => ({
    readPublic: async () => { networkReads++; throw new Error("本机布局不能访问公共源"); },
    publish: async () => { throw new Error("本机布局不能上传"); },
    notify: async () => { throw new Error("本机布局不能发送通知"); },
    queryNotification: async () => { throw new Error("本机布局不能查询通知"); },
  }) });
  const dataDir = join(root, "plugin-data");
  const binding = service.bind("doubao", dataDir, {
    operations: ["chat", "new-session"], versions: async () => ({ running: localIdentity }),
    inspect: async () => ({ state: "idle", identity: localIdentity, controls }),
    probe: async () => ({ ok: true, reason: "只读匹配通过", controls: {} }),
  });
  try {
    assert.equal(typeof (service as any).captureLocal, "function", "缺少本机布局采集入口");
    const captured = await (service as any).captureLocal("doubao");
    assert.equal(captured.validation, "read-only");
    assert.equal(await binding.context.enabled?.(), true);
    const result = await binding.context.resolve(localIdentity);
    assert.equal(result.candidates[0].source, "local");
    assert.equal(result.candidates[0].sha256, captured.sha256);
    assert.deepEqual(result.candidates[0].profile.controls, controls);
    await service.saveConfig({ layoutPublisherAid: publisherAid }, (await service.getConfigState()).revision);
    assert.equal((await binding.context.resolve(localIdentity)).candidates[0].source, "local");
    await service.saveConfig({ layoutPublisherAid: null }, (await service.getConfigState()).revision);
    assert.equal((await service.getConfig()).layoutPublisherAid, undefined);
    await binding.context.applied?.(localIdentity, captured.sha256, "chat");
    service.close();
    const restarted = new DesktopLayoutService({ stateDir: root, pluginVersion: () => "1.0.58" });
    try {
      const next = restarted.bind("doubao", dataDir);
      assert.equal(await next.context.enabled?.(), true);
      assert.equal((await next.context.resolve(localIdentity)).candidates[0].sha256, captured.sha256);
      assert.equal((await restarted.stateSnapshot()).resolutions[0].profiles[0].source, "local");
      assert.equal((await next.context.resolve({ ...localIdentity, desktopVersion: "2.41.0" })).status, "disabled");
      next.revoke();
      await assert.rejects(next.context.resolve(localIdentity), /旧桌面布局调用已失效/);
    } finally { restarted.close(); }
    assert.equal(networkReads, 0);
  } finally { service.close(); await rm(root, { recursive: true, force: true }); }
});

test("本机采集期间停止插件不保存候选，低版本插件不读取新布局", async () => {
  const root = await mkdtemp(join(tempBase!, "desktop-layout-local-revoke-"));
  const dataDir = join(root, "plugin-data");
  const service = new DesktopLayoutService({ stateDir: root, pluginVersion: () => "1.0.58" });
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const binding = service.bind("qwenwork", dataDir, {
    operations: ["chat"], versions: async () => ({ running: identity }),
    inspect: async () => { entered(); await gate; return { state: "idle", identity, controls: { input: { attributes: { role: "textbox" } } } }; },
    probe: async () => ({ ok: true, reason: "通过", controls: {} }),
  });
  try {
    const rejected = assert.rejects(service.captureLocal("qwenwork"), /失效|取消/);
    await started; binding.revoke(); release(); await rejected;
    await assert.rejects(readFile(join(dataDir, "desktop-layouts", "local.json")), { code: "ENOENT" });
    await mkdir(join(dataDir, "desktop-layouts"), { recursive: true });
    const profile = JSON.parse(Buffer.from(fixtureBytes().profile).toString("utf8"));
    profile.publisher_aid = "local.agentid.cn"; profile.min_plugin_version = "2.0.0";
    await writeFile(join(dataDir, "desktop-layouts", "local.json"), JSON.stringify(profile));
    const next = service.bind("qwenwork", dataDir);
    await assert.rejects(next.context.resolve(identity), /更高的插件版本/);
  } finally { release(); service.close(); await rm(root, { recursive: true, force: true }); }
});

test("本机采集失败保留原布局，成功更新保留上一份", async () => {
  const root = await mkdtemp(join(tempBase!, "desktop-layout-local-update-"));
  const dataDir = join(root, "plugin-data");
  const service = new DesktopLayoutService({ stateDir: root, pluginVersion: () => "1.0.58" });
  let busy = false, probeOk = true, label = "旧输入框";
  service.bind("qwenwork", dataDir, {
    operations: ["chat"], versions: async () => ({ running: identity }),
    inspect: async () => busy ? { state: "busy" } : { state: "idle", identity, controls: { input: { attributes: { "aria-label": label } } } },
    probe: async () => ({ ok: probeOk, reason: "当前控件不匹配", controls: {} }),
  });
  try {
    assert.equal(typeof (service as any).captureLocal, "function", "缺少本机布局采集入口");
    await (service as any).captureLocal("qwenwork");
    const file = join(dataDir, "desktop-layouts", "local.json"), original = await readFile(file);
    busy = true;
    await assert.rejects((service as any).captureLocal("qwenwork"), /空闲/);
    busy = false; probeOk = false; label = "新输入框";
    await assert.rejects((service as any).captureLocal("qwenwork"), /匹配/);
    assert.deepEqual(await readFile(file), original);
    probeOk = true;
    await (service as any).captureLocal("qwenwork");
    assert.deepEqual(await readFile(file + ".previous"), original);
    assert.equal(JSON.parse(await readFile(file, "utf8")).controls.input.attributes["aria-label"], "新输入框");
  } finally { service.close(); await rm(root, { recursive: true, force: true }); }
});

test("损坏本机布局不阻断原生流程并可重新采集，损坏内容保留备份", async () => {
  const root = await mkdtemp(join(tempBase!, "desktop-local-corrupt-"));
  const dataDir = join(root, "plugin-data"), directory = join(dataDir, "desktop-layouts");
  const service = new DesktopLayoutService({ stateDir: root, pluginVersion: () => "1.0.58" });
  const binding = service.bind("qwenwork", dataDir, {
    operations: ["chat"], versions: async () => ({ running: identity }),
    inspect: async () => ({ state: "idle", identity, controls: { input: { attributes: { role: "textbox" } } } }),
    probe: async () => ({ ok: true, reason: "通过", controls: {} }),
  });
  try {
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "local.json"), "{未完整写入");
    assert.equal((await binding.context.resolve(identity)).status, "disabled");
    const captured = await service.captureLocal("qwenwork");
    assert.equal((await binding.context.resolve(identity)).candidates[0].sha256, captured.sha256);
    assert.equal(await readFile(join(directory, "local.json.previous"), "utf8"), "{未完整写入");
  } finally { service.close(); await rm(root, { recursive: true, force: true }); }
});

test("本机布局优先后仍提供内置候选供控件失效回退", async () => {
  const root = await mkdtemp(join(tempBase!, "desktop-local-fallback-"));
  const service = new DesktopLayoutService({ stateDir: root, pluginVersion: () => "1.0.59" });
  const current = { ...identity, pluginId: "doubao", desktopVersion: "2.40.20" } as LayoutIdentity;
  const binding = service.bind("doubao", join(root, "data"), {
    operations: ["new-session"], versions: async () => ({ running: current }),
    inspect: async () => ({ state: "idle", identity: current, controls: { "new-session": { attributes: { "data-testid": "旧入口" } } } }),
    probe: async () => ({ ok: true, reason: "通过", controls: {} }),
  });
  try {
    await service.captureLocal("doubao");
    const result = await binding.context.resolve(current);
    assert.equal(result.candidates[0].source, "local");
    assert.ok(result.candidates.slice(1).some(candidate => candidate.source === "builtin" && candidate.profile.controls["new-session"]?.ancestor?.attributes?.["data-testid"] === "create_conversation_button"));
  } finally { service.close(); await rm(root, { recursive: true, force: true }); }
});

test("排队的本机采集不能跨重载采集新绑定实例", async () => {
  const root = await mkdtemp(join(tempBase!, "desktop-local-queue-"));
  const service = new DesktopLayoutService({ stateDir: root });
  let entered!: () => void, release!: () => void, nextReads = 0;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const adapter = {
    operations: ["chat" as const], versions: async () => ({ running: identity }),
    inspect: async () => ({ state: "idle" as const, identity, controls: { input: { attributes: { role: "textbox" } } } }),
    probe: async () => ({ ok: true, reason: "通过", controls: {} }),
  };
  const old = service.bind("qwenwork", join(root, "old"), { ...adapter, inspect: async () => { entered(); await gate; return adapter.inspect(); } });
  try {
    const first = assert.rejects(service.captureLocal("qwenwork"), /失效|重新绑定/);
    await started;
    const queued = service.captureLocal("qwenwork");
    const rejected = assert.rejects(queued, /失效|重新绑定/);
    old.revoke();
    service.bind("qwenwork", join(root, "new"), { ...adapter, inspect: async () => { nextReads++; return adapter.inspect(); } });
    release(); await first; await rejected;
    assert.equal(nextReads, 0);
    await assert.rejects(readFile(join(root, "new", "desktop-layouts", "local.json")), { code: "ENOENT" });
  } finally { release(); service.close(); await rm(root, { recursive: true, force: true }); }
});
