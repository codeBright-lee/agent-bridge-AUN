import assert from "node:assert/strict";
import test from "node:test";
import { QwenworkPlugin } from "../src-ts/plugins/qwenwork";
import { WorkbuddyPlugin } from "../src-ts/plugins/workbuddy";
import { DoubaoPlugin } from "../src-ts/plugins/doubao";
import { DshPlugin } from "../src-ts/plugins/dsh";
import { ChatgptPlugin } from "../src-ts/plugins/chatgpt";
import { ZcodePlugin } from "../src-ts/plugins/zcode";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginManager } from "../src-ts/plugin-manager";

const logger = { info() {}, warn() {}, error() {} };

test("千问后台激活和离线轮询不启动桌面，新消息只启动一次", async () => {
  let connected = false, launches = 0;
  const plugin = new QwenworkPlugin({ httpPort: 0, healthIntervalMs: 60_000,
    client: {
      connect: async () => { if (!connected) throw new Error("CDP ECONNREFUSED"); },
      close() { connected = false; }, connected: () => connected,
      send: async () => undefined, direct: async () => "完成",
    }, restartDesktop: async () => { launches++; connected = true; },
  });
  await plugin.activate({ config: {}, dataDir: "", logger, desktopStartup: "connect-only" } as any);
  try {
    for (let n = 0; n < 3; n++) await (plugin as any).checkHealth();
    assert.equal(launches, 0);
    assert.equal((await plugin.health()).status, "degraded");
    assert.deepEqual(await plugin.handle({ task: "执行" }), { text: "完成" });
    assert.equal(launches, 1);
    connected = false;
    for (let n = 0; n < 3; n++) await (plugin as any).checkHealth();
    assert.equal(launches, 1);
  } finally { await plugin.deactivate("stop"); }
});

for (const id of ["workbuddy", "doubao", "dsh", "chatgpt", "zcode"] as const) {
  test(`${id} 后台只连接时保留离线实例，健康读取不反复连接`, async () => {
    const root = await mkdtemp(join(tmpdir(), "desktop-connect-only-"));
    let connects = 0, connected = false, allowConnect = false, sends = 0;
    const client: any = {
      connect: async () => { connects++; if (!allowConnect) throw new Error("CDP ECONNREFUSED"); connected = true; },
      close() { connected = false; }, connected: () => connected,
      direct: async () => { sends++; return "完成"; }, send: async () => undefined, activeSession: async () => undefined,
      ...(id === "dsh" ? { createSession: async () => "desktop-task", complete: async () => { sends++; return { text: "完成" }; } } : {}),
    };
    const plugin = id === "workbuddy" ? new WorkbuddyPlugin({ client }) : id === "doubao" ? new DoubaoPlugin(client) : id === "dsh" ? new DshPlugin({ client }) : id === "chatgpt" ? new ChatgptPlugin({ client }) : new ZcodePlugin({ client });
    try {
      await plugin.activate({ config: { transport: "cdp", dailyPoints: false }, dataDir: root, logger, desktopStartup: "connect-only" } as any);
      const initial = connects;
      for (let n = 0; n < 3; n++) assert.notEqual((await plugin.health()).status, "ready");
      assert.equal(connects, initial);
      assert.equal(initial, 1);
      allowConnect = true;
      assert.equal((await plugin.handle({ task: "执行" })).text, "完成");
      assert.equal(connects, initial + 1);
      assert.equal(sends, 1);
      connected = false;
      for (let n = 0; n < 3; n++) await plugin.health();
      assert.equal(connects, initial + 1);
    } finally { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); }
  });
}

test("宿主自动激活桌面只连接，显式启动保留启动权限", async () => {
  const root = await mkdtemp(join(tmpdir(), "desktop-startup-host-"));
  const directory = join(root, "plugins", "workbuddy");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "plugin.json"), JSON.stringify({ id: "workbuddy", type: "agent", version: "1.0.0", apiVersion: "1", entry: "index.js", capabilities: ["chat"] }));
  await writeFile(join(directory, "index.js"), `module.exports={manifest:require('./plugin.json'),activate:async c=>{globalThis.__desktopStartupMode=c.desktopStartup},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async()=>({text:'完成'})}`);
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
  try {
    await manager.discover(); await manager.start("workbuddy", { automatic: true });
    assert.equal((globalThis as any).__desktopStartupMode, "connect-only");
    await manager.stop("workbuddy"); await manager.start("workbuddy");
    assert.equal((globalThis as any).__desktopStartupMode, undefined);
  } finally { await manager.stop("workbuddy"); await manager.logs.flush(); delete (globalThis as any).__desktopStartupMode; await rm(root, { recursive: true, force: true }); }
});

for (const id of ["workbuddy", "chatgpt"] as const) {
  test(`${id} 离线 Ability 新任务只连接一次，只读任务不唤醒`, async () => {
    let connects = 0, connected = false, allowConnect = false, creates = 0;
    let active: any;
    const client: any = {
      connect: async () => { connects++; if (!allowConnect) throw new Error("CDP ECONNREFUSED"); connected = true; },
      close() { connected = false; }, connected: () => connected,
      conversationId: async () => undefined, listConversations: async () => [],
      historyAvailability: async () => ({ waiting: false, draft: false }),
      readHistorySnapshot: async () => ({ messages: [], missingReasons: [] }), activateConversation: async () => undefined,
      createTask: async () => { creates++; }, blankTaskToken: async () => creates ? "blank-one" : undefined,
      complete: async () => ({ text: "完成" }), direct: async () => "完成",
      activeSession: async () => active, listSessions: async () => active ? [active] : [],
      createSession: async () => { creates++; return active = { host: "h", id: "new-task", title: "新任务" }; },
      readSessionHistory: async () => ({ supported: true, turns: [], complete: true, missingReasons: [] }),
      historyBusy: async () => false, switchSession: async () => undefined,
    };
    const plugin = id === "workbuddy" ? new WorkbuddyPlugin({ client }) : new ChatgptPlugin({ client });
    await plugin.activate({ config: { transport: "cdp", dailyPoints: false }, logger, desktopStartup: "connect-only" } as any);
    const call = async (action: string) => {
      const ability = plugin.abilities.find(item => item.definition.path === `agent/task/${action}`)!;
      return ability.handler({}, { providerAid: "desktop.agentid.cn", callerAid: "caller.agentid.cn", signal: new AbortController().signal, path: ability.definition.path });
    };
    try {
      await assert.rejects(call("recent"), /未连接/);
      assert.equal(connects, 1);
      allowConnect = true;
      await call("new");
      assert.equal(connects, 2);
      assert.equal(creates, 1);
    } finally { await plugin.deactivate("stop"); }
  });
}
