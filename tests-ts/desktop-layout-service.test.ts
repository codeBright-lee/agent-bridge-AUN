import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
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

test("本地自动布局默认开启，缺失、损坏、身份及同版本层次变化自动生成，未变不重写", async () => {
  const root = await mkdtemp(join(tempBase!, "desktop-layout-auto-"));
  const service = new DesktopLayoutService({ stateDir: root, pluginVersion: () => "1.0.0" });
  let current = { ...identity }, label = "旧入口", probes = 0;
  const binding = service.bind("qwenwork", root, {
    operations: ["chat"], versions: async () => ({}),
    inspect: async () => ({ state: "idle", identity: current, controls: { input: { attributes: { "aria-label": label } } } }),
    probe: async () => { probes++; return { ok: true, reason: "通过", controls: {} }; },
  });
  const prepare = () => (service as any).prepareLocal("qwenwork");
  const file = join(root, "desktop-layouts", "local.json");
  try {
    assert.equal(await binding.context.enabled?.(), true, "本地自动适配无需发布配置");
    assert.equal((await prepare()).status, "ready");
    const first = await readFile(file, "utf8"), metadata = await stat(file);
    await Promise.all([prepare(), prepare()]);
    assert.equal(await readFile(file, "utf8"), first);
    assert.equal((await stat(file)).mtimeMs, metadata.mtimeMs, "未变不得重写文件");
    assert.equal(probes, 1);
    label = "新入口";
    await prepare();
    assert.equal(JSON.parse(await readFile(file, "utf8")).revision, 2);
    assert.equal(await readFile(file + ".previous", "utf8"), first);
    for (const changes of [{ desktopVersion: "2.2.0" }, { channel: "beta" }, { language: "en-US" }, { platform: "darwin" as const }]) {
      current = { ...current, ...changes };
      await prepare();
      assert.deepEqual(JSON.parse(await readFile(file, "utf8")).identity, current);
    }
    await writeFile(file, "{损坏");
    await prepare();
    assert.equal(await readFile(file + ".previous", "utf8"), "{损坏");
    await rm(file);
    await prepare();
    assert.equal((await binding.context.resolve(current)).candidates[0].source, "local");
    assert.equal((await service.getConfig()).layoutPublisherAid, undefined);
  } finally { service.close(); await rm(root, { recursive: true, force: true }); }
});

test("自动采集遇忙、断连、登录错误或探测歧义保留旧文件，取消与重载不吞掉", async () => {
  const root = await mkdtemp(join(tempBase!, "desktop-layout-auto-defer-"));
  const service = new DesktopLayoutService({ stateDir: root });
  let state = "idle", probeOk = true, label = "原入口";
  const binding = service.bind("qwenwork", root, {
    operations: ["chat"], versions: async () => ({}),
    inspect: async () => {
      if (state === "error") throw new Error("请登录");
      if (state === "busy" || state === "disconnected") return { state };
      return { state: "idle", identity, controls: { input: { attributes: { "aria-label": label } } } };
    },
    probe: async () => ({ ok: probeOk, reason: "控件不唯一", controls: {} }),
  });
  const prepare = (signal?: AbortSignal) => (service as any).prepareLocal("qwenwork", signal);
  try {
    await prepare();
    const file = join(root, "desktop-layouts", "local.json"), original = await readFile(file, "utf8");
    for (state of ["busy", "disconnected", "error"]) assert.equal((await prepare()).status, "deferred");
    state = "idle"; probeOk = false; label = "另一个入口";
    assert.equal((await prepare()).status, "deferred");
    assert.equal(await readFile(file, "utf8"), original);
    const abort = new AbortController(); abort.abort();
    await assert.rejects(prepare(abort.signal), { name: "AbortError" });
    const pending = assert.rejects(prepare(), /失效|取消|aborted/);
    binding.revoke(); await pending;
    assert.equal((await (service as any).prepareLocal("ordinary")).status, "unsupported");
  } finally { service.close(); await rm(root, { recursive: true, force: true }); }
});

test("宿主在进入插件任务锁前自动生成布局，聊天、新建和 Ability 共用，失败不重发", async () => {
  const root = await mkdtemp(join(tempBase!, "desktop-layout-auto-manager-"));
  const plugins = join(root, "plugins"), dir = join(plugins, "qwenwork");
  const manager = new PluginManager({ pluginsDir: plugins, stateDir: join(root, "state") });
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ id: "qwenwork", version: "1.0.0", entry: "index.js", apiVersion: "1", type: "agent", capabilities: ["chat", "desktop-layouts", "model-provider"] }));
    await writeFile(join(dir, "index.js"), `
      let context, inside = false, calls = 0;
      const identity = ${JSON.stringify(identity)};
      const work = async () => {
        inside = true;
        try {
          calls++;
          const resolved = await context.desktopLayouts.resolve(identity);
          if (resolved.candidates[0]?.source !== 'local') throw new Error('未自动生成');
          return {text:'本地布局',sessionId:'native-1'};
        } finally { inside = false; }
      };
      module.exports = {manifest:require('./plugin.json'), activate:async c=>{context=c},deactivate:async()=>{},health:async()=>({status:'ready'}),
        abilities: ['run','read'].map(action=>({definition:{path:'agent/task/'+action,name:'任务',summary:'布局接线验收',params_schema:{type:'object'},result_schema:{type:'object'},effects:action==='run'?['system.interact']:['state.read'],auth_required:true,require_confirm:true,idempotency:'keyed',allowed_modes:['explicit'],aggregation:'none',dedupe_retention_seconds:86400},handler:action==='run'?work:async()=>({text:'只读'})})),
        desktopLayoutAdapter:{operations:['chat'],versions:async()=>({}),inspect:async()=>{if(inside)throw new Error('重入任务锁');return {state:'idle',identity,controls:{input:{attributes:{role:'textbox'}}}}},probe:async()=>({ok:true,reason:'通过',controls:{}})},
        handle:async r=>{if(r.task==='失败'){await work();throw new Error('原生任务失败 '+calls)}return work()},sessionOperations:['new'],controlSession:work,modelProvider:{complete:work}};
    `);
    await manager.discover(); await manager.start("qwenwork");
    assert.equal((await manager.handle("qwenwork", { task: "首轮" })).text, "本地布局");
    const file = join(root, "state", "qwenwork", "desktop-layouts", "local.json");
    await rm(file);
    assert.equal((await manager.controlSession("qwenwork", { operation: "new", sessionId: "new-1" })).sessionId, "native-1");
    await assert.rejects(manager.handle("qwenwork", { task: "失败" }), /原生任务失败 3/);
    const aunDir = join(plugins, "aun"); await mkdir(aunDir);
    await writeFile(join(aunDir, "plugin.json"), JSON.stringify({ id: "aun", version: "1.0.0", entry: "index.js", apiVersion: "1", type: "channel", capabilities: [] }));
    await writeFile(join(aunDir, "index.js"), "module.exports={activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'})};");
    await manager.discover();
    await manager.saveConfig("aun", { bindings: { "owner.agentid.cn": "qwenwork" } });
    await manager.start("aun");
    await rm(file);
    const call = (action: string) => (manager as any).callPluginAbility("aun", "qwenwork", "agent/task/" + action, {}, "owner.agentid.cn", new AbortController().signal);
    assert.equal((await call("read")).text, "只读");
    await assert.rejects(readFile(file), { code: "ENOENT" });
    assert.equal((await call("run")).text, "本地布局");
    await rm(file);
    assert.equal((await manager.completeModelProvider("qwenwork", { prompt: "模型请求", sessionId: "model-1", timeoutMs: 1000, signal: new AbortController().signal })).text, "本地布局");
    await manager.stop("aun");
  } finally { await manager.stop("qwenwork"); manager.desktopLayouts.close(); await rm(root, { recursive: true, force: true }); }
});

test("恢复回调不重入插件锁，原任务失败后由后台生成新布局且不重发", async () => {
  const root = await mkdtemp(join(tempBase!, "desktop-layout-recovered-"));
  const dir = join(root, "plugins", "qwenwork");
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ id: "qwenwork", version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities: ["chat"] }));
    await writeFile(join(dir, "index.js"), `let c, inside=false,label='恢复前',calls=0;const identity=${JSON.stringify(identity)};module.exports={activate:async x=>{c=x},deactivate:async()=>{},health:async()=>({status:'ready'}),desktopLayoutAdapter:{operations:['chat'],versions:async()=>({}),inspect:async()=>{if(inside)throw new Error('重入任务锁');return {state:'idle',identity,controls:{input:{attributes:{'aria-label':label}}}}},probe:async()=>({ok:true,reason:'通过',controls:{}})},handle:async()=>{inside=true;try{calls++;await c.desktop.recover({executable:'test.exe',preferredPort:9228,args:()=>[],connect:async()=>{label='恢复后'},timeoutMs:1000,onProcess(){}});throw new Error('原生失败 '+calls)}finally{inside=false}}};`);
    await manager.discover(); await manager.start("qwenwork");
    await assert.rejects(manager.handle("qwenwork", { task: "恢复测试" }), /原生失败 1/);
    const local = JSON.parse(await readFile(join(root, "state", "qwenwork", "desktop-layouts/local.json"), "utf8"));
    assert.equal(local.controls.input.attributes["aria-label"], "恢复后");
    assert.equal(local.revision, 2);
  } finally { await manager.stop("qwenwork"); manager.desktopLayouts.close(); await rm(root, { recursive: true, force: true }); }
});

test("后台统一在桌面启动后生成，无需插件开关且排除 CLI 和 TUI", async () => {
  const root = await mkdtemp(join(tempBase!, "desktop-layout-policy-"));
  const plugins = join(root, "plugins"), state = join(root, "state");
  const manager = new PluginManager({ pluginsDir: plugins, stateDir: state });
  try {
    for (const [id, executionMode] of [["qwenwork", undefined], ["doubao", undefined], ["chatgpt", undefined], ["dsh", undefined], ["workbuddy", undefined], ["zcode", undefined], ["dsh-chrome", undefined], ["feishu-desktop", undefined], ["codex-cli", "cli"], ["claude-cli", "cli"], ["cc-tunnel", undefined], ["codex-tunnel", undefined]] as const) {
      const dir = join(plugins, id); await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, version: "1.0.0", entry: "index.js", apiVersion: "1", type: "agent", executionMode, capabilities: ["chat"] }));
      await writeFile(join(dir, "index.js"), `let c;const identity=${JSON.stringify({ ...identity, pluginId: id })};module.exports={activate:async context=>{c=context},deactivate:async()=>{},health:async()=>({status:'ready'}),desktopLayoutAdapter:{operations:['chat'],versions:async()=>({}),inspect:async()=>{if(!c)throw new Error('激活前采集');return {state:'idle',identity,controls:${JSON.stringify(id === "feishu-desktop" ? { input: { attributes: { "uia-control-type": "Edit" } } } : { input: { attributes: { role: "textbox" } } })}}},probe:async()=>({ok:true,reason:'通过',controls:{}})},handle:async()=>({text:String(Boolean(c.desktopLayouts))})};`);
    }
    await manager.discover();
    for (const id of ["qwenwork", "doubao", "chatgpt", "dsh", "workbuddy", "zcode", "dsh-chrome", "feishu-desktop"]) {
      await manager.start(id);
      assert.equal(JSON.parse(await readFile(join(state, id, "desktop-layouts/local.json"), "utf8")).identity.pluginId, id);
      assert.equal((await manager.handle(id, { task: "使用本地布局" })).text, "true");
    }
    for (const id of ["codex-cli", "claude-cli", "cc-tunnel", "codex-tunnel"]) {
      await manager.start(id);
      assert.equal((await manager.handle(id, { task: "命令行任务" })).text, "false");
      await assert.rejects(readFile(join(state, id, "desktop-layouts/local.json")), { code: "ENOENT" });
    }
  } finally { for (const record of manager.list()) await manager.stop(record.id); manager.desktopLayouts.close(); await rm(root, { recursive: true, force: true }); }
});

test("桌面 HTTP 对话由后台在执行前采集，恢复后释放锁再检查且不重发", async () => {
  const root = await mkdtemp(join(tempBase!, "desktop-layout-http-"));
  const dir = join(root, "plugins", "qwenwork"), state = join(root, "state");
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: state });
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ id: "qwenwork", version: "1.0.0", entry: "index.js", apiVersion: "1", type: "agent", capabilities: ["chat"] }));
    await writeFile(join(dir, "index.js"), `let inside=false,label='恢复前',calls=0;const identity=${JSON.stringify(identity)};module.exports={activate:async c=>{
      c.http.register('GET','/v1/models',(_q,r)=>r.end('只读'));
      c.http.register('POST','/v1/chat/completions',async()=>{if((await c.desktopLayouts.resolve(identity)).candidates[0]?.source!=='local')throw Error('未采集');inside=true;try{calls++;await c.desktop.recover({executable:'http-test.exe',preferredPort:9228,args:()=>[],connect:async()=>{label='恢复后'},timeoutMs:1000,onProcess(){}});throw Error('原任务失败 '+calls)}finally{inside=false}})
    },deactivate:async()=>{},health:async()=>({status:'ready'}),desktopLayoutAdapter:{operations:['chat'],versions:async()=>({}),inspect:async()=>{if(inside)throw Error('重入任务锁');return {state:'idle',identity,controls:{input:{attributes:{'aria-label':label}}}}},probe:async()=>({ok:true,reason:'通过',controls:{}})}};`);
    await manager.discover(); await manager.start("qwenwork");
    const file = join(state, "qwenwork", "desktop-layouts/local.json");
    await rm(file);
    assert.equal(await manager.dispatchHttp({ method: "GET", url: "/v1/models" } as any, { end() {} } as any), true);
    await assert.rejects(readFile(file), { code: "ENOENT" });
    await assert.rejects(manager.dispatchHttp({ method: "POST", url: "/v1/chat/completions" } as any, {} as any), /原任务失败 1/);
    const local = JSON.parse(await readFile(file, "utf8"));
    assert.equal(local.controls.input.attributes["aria-label"], "恢复后");
    assert.equal(local.revision, 2);
  } finally { await manager.stop("qwenwork"); manager.desktopLayouts.close(); await rm(root, { recursive: true, force: true }); }
});

test("后台空闲恢复不依赖后续业务请求触发布局检查", async () => {
  const root = await mkdtemp(join(tempBase!, "desktop-layout-idle-repair-"));
  const dir = join(root, "plugins", "qwenwork"), state = join(root, "state");
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: state });
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ id: "qwenwork", version: "1.0.0", entry: "index.js", apiVersion: "1", type: "agent", capabilities: ["chat"] }));
    await writeFile(join(dir, "index.js"), `let c,label='恢复前',busy=false;const identity=${JSON.stringify(identity)};module.exports={activate:async context=>{c=context},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async()=>{busy=true;await c.desktop.recover({executable:'idle-test.exe',preferredPort:9228,args:()=>[],connect:async()=>{label='请求恢复后'},timeoutMs:1000,onProcess(){}});return {text:'完成'}},release:()=>{busy=false},recover:async()=>{busy=true;try{await (async()=>{await c.desktop.recover({executable:'idle-test.exe',preferredPort:9228,args:()=>[],connect:async()=>{label='恢复后'},timeoutMs:1000,onProcess(){}})})();await new Promise(resolve=>setTimeout(resolve,50))}finally{busy=false}},desktopLayoutAdapter:{operations:['chat'],versions:async()=>({}),inspect:async()=>busy?{state:'busy'}:{state:'idle',identity,controls:{input:{attributes:{'aria-label':label}}}},probe:async()=>({ok:true,reason:'通过',controls:{}})}};`);
    await manager.discover(); await manager.start("qwenwork");
    await (manager as any).plugins.get("qwenwork").instance.recover();
    const file = join(state, "qwenwork", "desktop-layouts/local.json");
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 1000;
      const check = async () => {
        try {
          const local = JSON.parse(await readFile(file, "utf8"));
          if (local.controls.input.attributes["aria-label"] === "恢复后") return resolve();
          if (Date.now() >= deadline) return reject(new Error("空闲恢复后未自动检查布局"));
          setTimeout(check, 10);
        } catch (error) { reject(error); }
      };
      void check();
    });
    const request = new AbortController();
    await manager.handle("qwenwork", { task: "请求恢复", signal: request.signal });
    request.abort();
    (manager as any).plugins.get("qwenwork").instance.release();
    await new Promise(resolve => setTimeout(resolve, 650));
    assert.equal(JSON.parse(await readFile(file, "utf8")).controls.input.attributes["aria-label"], "请求恢复后", "原请求结束后取消不应取消后台修复");
    await manager.handle("qwenwork", { task: "重载前恢复" });
    const loaded = (manager as any).plugins.get("qwenwork"), retry = loaded.layoutRepairRetry;
    assert.ok(retry);
    await manager.stop("qwenwork", "reload");
    assert.equal(loaded.layoutRepairSignal.aborted, true, "重载必须取消旧实例的后台布局修复");
    await retry;
  } finally { await manager.stop("qwenwork"); manager.desktopLayouts.close(); await rm(root, { recursive: true, force: true }); }
});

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

test("豆包自维护候选通过本机布局服务校验并持久化，不依赖发布源", async () => {
  const root = await mkdtemp(join(tempBase!, "desktop-layout-self-maintained-"));
  const localIdentity: LayoutIdentity = { ...identity, pluginId: "doubao", desktopVersion: "2.40.20" };
  const service = new DesktopLayoutService({ stateDir: root, pluginVersion: () => "1.0.62-test.20261222.1" });
  const dataDir = join(root, "plugin-data");
  const binding = service.bind("doubao", dataDir);
  const profile: LayoutProfile = { schema: "agent-bridge.desktop-layout.v1", publisher_aid: "local.agentid.cn", identity: localIdentity, revision: 98,
    min_plugin_version: "0.0.0", controls: { input: { attributes: { "data-testid": "chat_input_input" } }, "new-session": { attributes: { "data-testid": "create_conversation_button" } } } };
  try {
    const saveLocal = (binding.context as any).saveLocal;
    assert.equal(typeof saveLocal, "function", "缺少受限的本机候选保存入口");
    const saved = await saveLocal(profile);
    assert.equal(saved.profile.revision, 1, "本机 revision 由服务端管理");
    assert.equal(saved.profile.min_plugin_version, "1.0.62-test.20261222.1");
    assert.match(saved.sha256, /^[a-f0-9]{64}$/);
    const resolved = await binding.context.resolve(localIdentity);
    assert.equal(resolved.candidates[0].source, "local");
    assert.deepEqual(resolved.candidates[0].profile.controls, profile.controls);
    await assert.rejects(saveLocal({ ...profile, identity: { ...localIdentity, pluginId: "workbuddy" } }), /自身 plugin ID/);
    await assert.rejects(saveLocal({ ...profile, controls: { input: { attributes: { onclick: "不允许的属性" } } } }), /布局/);
    const cancelled = new AbortController(); cancelled.abort(new Error("测试保存取消"));
    await assert.rejects(saveLocal(profile, cancelled.signal), /测试保存取消/);
    assert.equal((await binding.context.resolve(localIdentity)).candidates[0].sha256, saved.sha256, "拒绝非法或取消的保存后仍保留旧候选");
    service.close();
    const restarted = new DesktopLayoutService({ stateDir: root, pluginVersion: () => "1.0.62-test.20261222.1" });
    try {
      const next = restarted.bind("doubao", dataDir);
      assert.equal((await next.context.resolve(localIdentity)).candidates[0].sha256, saved.sha256);
    } finally { restarted.close(); }
  } finally { service.close(); await rm(root, { recursive: true, force: true }); }
});

test("并发保存豆包自维护布局时 revision 串行递增", async () => {
  const root = await mkdtemp(join(tempBase!, "desktop-layout-local-concurrent-save-"));
  const localIdentity: LayoutIdentity = { ...identity, pluginId: "doubao", desktopVersion: "2.40.20" };
  const service = new DesktopLayoutService({ stateDir: root, pluginVersion: () => "1.0.62-test.20261222.1" });
  const binding = service.bind("doubao", join(root, "plugin-data"));
  const profile: LayoutProfile = { schema: "agent-bridge.desktop-layout.v1", publisher_aid: "local.agentid.cn", identity: localIdentity, revision: 1,
    min_plugin_version: "0.0.0", controls: { input: { attributes: { "data-testid": "chat_input_input" } }, "new-session": { attributes: { "data-testid": "create_conversation_button" } } } };
  let enterFirstSave!: () => void, releaseFirstSave!: () => void, secondRead!: () => void;
  const firstSaveEntered = new Promise<void>(resolve => { enterFirstSave = resolve; });
  const firstSaveGate = new Promise<void>(resolve => { releaseFirstSave = resolve; });
  const secondReadComplete = new Promise<void>(resolve => { secondRead = resolve; });
  const local = (service as any).bindings.get("doubao").local;
  const originalRead = local.read.bind(local), originalSave = local.save.bind(local);
  let readCount = 0, saveCount = 0;
  local.read = async (...args: any[]) => {
    const index = ++readCount;
    const result = await originalRead(...args);
    if (index === 2) secondRead();
    return result;
  };
  local.save = async (...args: any[]) => {
    if (++saveCount === 1) { enterFirstSave(); await firstSaveGate; }
    return originalSave(...args);
  };
  try {
    const saveLocal = binding.context.saveLocal!;
    const first = saveLocal(profile);
    await firstSaveEntered;
    const second = saveLocal(profile);
    if (readCount === 2) await secondReadComplete;
    releaseFirstSave();
    const saved = await Promise.all([first, second]);
    assert.deepEqual(saved.map(item => item.profile.revision), [1, 2]);
    assert.equal((await binding.context.resolve(localIdentity)).candidates[0].profile.revision, 2);
  } finally { service.close(); await rm(root, { recursive: true, force: true }); }
});

test("本机采集等待桌面任务时，自维护保存不会反向等待采集队列", async () => {
  const root = await mkdtemp(join(tempBase!, "desktop-layout-local-save-lock-"));
  const service = new DesktopLayoutService({ stateDir: root, pluginVersion: () => "1.0.62-test.20261222.1" });
  const localIdentity: LayoutIdentity = { ...identity, pluginId: "doubao", desktopVersion: "2.40.20" };
  const profile: LayoutProfile = { schema: "agent-bridge.desktop-layout.v1", publisher_aid: "local.agentid.cn", identity: localIdentity, revision: 1,
    min_plugin_version: "0.0.0", controls: { input: { attributes: { role: "textbox" } } } };
  let entered!: () => void, release!: () => void;
  const inspecting = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const binding = service.bind("doubao", join(root, "plugin-data"), {
    operations: ["chat"], versions: async () => ({ running: localIdentity }),
    inspect: async () => { entered(); await gate; return { state: "idle", identity: localIdentity, controls: profile.controls }; },
    probe: async () => ({ ok: true, reason: "通过", controls: {} }),
  });
  const capture = service.captureLocal("doubao");
  let saving: ReturnType<NonNullable<typeof binding.context.saveLocal>> | undefined;
  try {
    await inspecting;
    const captureQueue = (service as any).localCaptureQueue;
    saving = binding.context.saveLocal!(profile);
    assert.equal((service as any).localCaptureQueue, captureQueue, "采集等待桌面队列时，文件保存必须独立串行");
    const saved = await saving;
    assert.equal(saved.profile.revision, 1);
    release();
    assert.equal((await capture).profile.revision, 2);
  } finally { release(); await capture.catch(() => {}); await saving?.catch(() => {}); service.close(); await rm(root, { recursive: true, force: true }); }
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
