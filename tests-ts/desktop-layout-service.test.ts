import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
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
