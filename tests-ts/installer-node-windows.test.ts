import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { Journal, migrateLegacyStateDirectory, migrateLegacyUserConfig, paths, pause, readJson, run, saveJson } from "../installer/node/common";
import { WindowsBridge, WindowsProcess } from "../installer/node/windows";

const available = process.platform === "win32" && !!process.env.MAB_INSTALLER_NATIVE_HELPER;
test("升级交接忙时保留原后台，接受后等待它正常退出", async t => {
  const home = await mkdtemp(join(tmpdir(), "node-update-handoff-"));
  const context = paths(join(home, "install"), { USERPROFILE: home, LOCALAPPDATA: home });
  const backend = { pid: 123, port: 0, cli: context.cli, created: "1", exe: context.node, command: "" };
  let running = true, accepted = false;
  const server = createServer((req, res) => {
    assert.equal(req.url, "/api/shutdown-for-update");
    assert.equal(req.method, "POST");
    res.writeHead(accepted ? 202 : 409).end();
    if (accepted) running = false;
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  backend.port = (server.address() as { port: number }).port;
  t.after(async () => {
    await new Promise<void>(done => server.close(() => done()));
    await rm(home, { recursive: true, force: true });
  });
  class FixtureBridge extends WindowsBridge {
    async address() { return backend; }
    async processes() { return running ? [backend] : []; }
  }
  const bridge = new FixtureBridge(context, new Journal(context));
  await assert.rejects(bridge.stop(false, false, "upgrade"), /HTTP 409/);
  assert.equal(running, true);
  assert.equal(await bridge.backendStopped(), false);
  accepted = true;
  await bridge.stop(false, false, "upgrade");
  assert.equal(running, false);
  assert.equal(await bridge.backendStopped(), true);
});

test("安装器默认配置与后台状态都位于 .agent-bridge", async () => {
  const home = await mkdtemp(join(tmpdir(), "node-path-defaults-"));
  try {
    const context = paths(join(home, "install"), { USERPROFILE: home, APPDATA: join(home, "Roaming") });
    assert.equal(context.user, join(home, ".agent-bridge"));
    assert.equal(context.state, join(home, ".agent-bridge", "state"));
    await mkdir(join(home, ".mab"), { recursive: true });
    await writeFile(join(home, ".mab", "token.txt"), "令牌");
    await migrateLegacyUserConfig(home);
    assert.equal(await readFile(join(context.user, "token.txt"), "utf8"), "令牌");
    assert.equal(existsSync(join(home, ".mab")), false);
    await mkdir(join(home, ".agent-bridge", "agent-bridge", "state"), { recursive: true });
    await writeFile(join(home, ".agent-bridge", "agent-bridge", "state", "keep.txt"), "状态");
    await migrateLegacyStateDirectory(home, {});
    assert.equal(await readFile(join(context.state, "keep.txt"), "utf8"), "状态");
    assert.equal(existsSync(join(home, ".agent-bridge", "agent-bridge")), false);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("后台控制 API 健康后即可返回安装器，不等待 AUN 插件", async () => {
  const root = await mkdtemp(join(tmpdir(), "node-backend-health-"));
  const install = join(root, "install"), cli = join(install, "app", "node_modules", "agent-bridge-aun", "dist", "src-ts", "cli.js");
  const state = join(root, "state"), host = join(root, "windows-host.exe");
  const context = paths(install, { USERPROFILE: root, LOCALAPPDATA: join(root, "Local"), TMPDIR: root, AGENT_BRIDGE_STATE_DIR: state });
  context.node = process.execPath; context.cli = cli; context.host = host;
  const previous = process.env.AGENT_BRIDGE_STATE_DIR;
  process.env.AGENT_BRIDGE_STATE_DIR = state;
  await mkdir(join(cli, ".."), { recursive: true });
  await saveJson(join(install, "app", "node_modules", "agent-bridge-aun", "package.json"), { name: "agent-bridge-aun", version: "1.0.0" });
  await saveJson(join(install, "bundle.json"), { version: "1.0.0" });
  await writeFile(host, "fixture");
  await writeFile(cli, `const http=require('node:http');const fs=require('node:fs');const path=require('node:path');const server=http.createServer((req,res)=>{if(req.url==='/api/health'){res.setHeader('content-type','application/json');res.end(JSON.stringify({status:'ok',plugins:0,cwd:process.cwd()}));}else{res.statusCode=404;res.end('{}');}});server.listen(0,'127.0.0.1',()=>{fs.mkdirSync(process.env.AGENT_BRIDGE_STATE_DIR,{recursive:true});fs.writeFileSync(path.join(process.env.AGENT_BRIDGE_STATE_DIR,'daemon-address.json'),JSON.stringify({pid:process.pid,port:server.address().port}));});setInterval(()=>{},1000);`);
  let pid: number | undefined;
  try {
    const bridge = new WindowsBridge(context, new Journal(context), AbortSignal.timeout(5000));
    const api = await bridge.start();
    pid = (await readJson<any>(join(state, "daemon-address.json"))).pid;
    const health = await api.request<any>("/api/health");
    assert.equal(health.plugins, 0);
    assert.equal(health.cwd, install);
  } finally {
    if (pid) {
      process.kill(pid);
      for (let i = 0; i < 50; i++) {
        try { process.kill(pid, 0); } catch { break; }
        await pause(100);
      }
    }
    if (previous === undefined) delete process.env.AGENT_BRIDGE_STATE_DIR; else process.env.AGENT_BRIDGE_STATE_DIR = previous;
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
  }
});

test("Windows 安装器识别 Codex 版本目录中的桌面程序", { skip: !available }, async () => {
  assert.ok(process.env.TMPDIR);
  const root = await mkdtemp(join(process.env.TMPDIR, "node-codex-"));
  try {
    const executable = join(root, "OpenAI Codex", "app-2.0.0", "Codex.exe");
    const bytes = Buffer.alloc(256);
    bytes.write("MZ"); bytes.writeUInt32LE(64, 60); bytes.write("PE\0\0", 64);
    bytes.writeUInt16LE(0x20b, 88); bytes.writeUInt16LE(2, 156);
    await mkdir(join(executable, ".."), { recursive: true }); await writeFile(executable, bytes);
    const context = paths(join(root, "install"), { USERPROFILE: root, LOCALAPPDATA: join(root, "Local"), APPDATA: join(root, "Roaming"), TMPDIR: root });
    context.host = process.env.MAB_INSTALLER_NATIVE_HELPER!;
    assert.equal(await new WindowsBridge(context, new Journal(context)).findExecutable("chatgpt", executable), executable);
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 3 }); }
});

test("Windows 包内 Node 在空 PATH 中枚举并核验真实无业务进程，等待其退出", { skip: !available }, async () => {
  assert.ok(process.env.TMPDIR);
  const root = await mkdtemp(join(process.env.TMPDIR, "node-process-"));
  const cli = join(root, "中文 目录", "node_modules", "agent-bridge-aun", "dist", "src-ts", "cli.js");
  await mkdir(join(cli, ".."), { recursive: true });
  await writeFile(cli, "setInterval(()=>{},1000);", "utf8");
  await saveJson(join(cli, "..", "..", "..", "package.json"), { name: "agent-bridge-aun", version: "1.0.100" });
  const child = spawn(process.execPath, [cli, "start"], { windowsHide: true, env: { ...process.env, PATH: "" }, stdio: "ignore" });
  try {
    await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
    let actual: WindowsProcess | undefined;
    for (let i = 0; i < 20; i++) { actual = (JSON.parse(await run(process.env.MAB_INSTALLER_NATIVE_HELPER!, ["processes"])) as WindowsProcess[]).find(p => p.pid === child.pid); if (actual) break; await pause(100); }
    assert.ok(actual); assert.ok(actual.command.includes("中文 目录"));
    const exited = new Promise<void>(done => child.once("exit", () => done()));
    await run(process.env.MAB_INSTALLER_NATIVE_HELPER!, ["stop", String(actual.pid), actual.created, actual.exe, actual.command]);
    await exited;
    assert.equal((JSON.parse(await run(process.env.MAB_INSTALLER_NATIVE_HELPER!, ["processes"])) as WindowsProcess[]).some(p => p.pid === actual!.pid && p.created === actual!.created), false);
  } finally { child.kill(); await rm(root, { recursive: true, force: true, maxRetries: 3 }); }
});

test("Windows Node 卸载保留数据、仅解除关联及清除个人数据三种选择", { skip: !available }, async () => {
  assert.ok(process.env.TMPDIR);
  const previous = { APPDATA: process.env.APPDATA, PATH: process.env.PATH };
  const root = await mkdtemp(join(process.env.TMPDIR, "node-uninstall-"));
  try {
    for (const [data, bindings] of [[false, false], [false, true], [true, false], [true, true]]) {
      const fixture = join(root, `${data}-${bindings}`);
      const context = paths(join(fixture, "install"), { USERPROFILE: fixture, LOCALAPPDATA: join(fixture, "Local"), APPDATA: join(fixture, "Roaming"), TMPDIR: fixture });
      process.env.APPDATA = join(fixture, "Roaming"); process.env.PATH = "";
      const log = new Journal(context);
      const config = join(context.state, "aun", "config.json");
      const aids = join(fixture, "shared-aids");
      await saveJson(config, { aun_path: aids, created_aids: ["created.agentid.cn"], bindings: { "wb12345.agentid.cn": "workbuddy", "bridge.agentid.cn": "manager" }, binding_times: { "wb12345.agentid.cn": 123 } });
      await mkdir(context.user, { recursive: true }); await writeFile(join(context.user, "user-data.txt"), "保留其它 AUN 数据");
      await mkdir(join(aids, "AIDs", "created.agentid.cn"), { recursive: true }); await mkdir(join(aids, "AIDs", "other.agentid.cn"));
      const packageRoot = join(process.env.APPDATA!, "npm", "node_modules", "agent-bridge-aun");
      await saveJson(join(packageRoot, "package.json"), { name: "agent-bridge-aun" });
      for (const name of ["mu-agent-daemon", "mu-agent-bridge"]) {
        const migrated = join(process.env.APPDATA!, "npm", "node_modules", name);
        await saveJson(join(migrated, "package.json"), { name: "agent-bridge-aun" });
        await mkdir(join(migrated, "dist", "src-ts"), { recursive: true });
        await writeFile(join(migrated, "dist", "src-ts", "cli.js"), "");
      }
      await writeFile(join(process.env.APPDATA!, "npm", "mab.cmd"), ":: mu-agent-bridge-msi");
      await saveJson(join(context.state, "workbuddy", "session.json"), { value: "保留的会话" });
      class FixtureBridge extends WindowsBridge { async stop() {} async processes() { return []; } async address() { return undefined; } }
      await new FixtureBridge(context, log).uninstall(data, bindings);
      for (const name of ["mu-agent-daemon", "mu-agent-bridge", "agent-bridge-aun"]) assert.equal(existsSync(join(process.env.APPDATA!, "npm", "node_modules", name)), false); assert.equal(existsSync(join(process.env.APPDATA!, "npm", "mab.cmd")), false);
      assert.equal(existsSync(join(aids, "AIDs", "other.agentid.cn")), true);
      assert.equal(existsSync(join(aids, "AIDs", "created.agentid.cn")), !data);
      assert.equal(existsSync(join(context.state, "workbuddy", "session.json")), !data);
      assert.equal(existsSync(join(context.user, "user-data.txt")), true);
      if (!data) { const actual = await readJson<any>(config); assert.equal(actual.bindings["bridge.agentid.cn"], "manager"); assert.equal(actual.bindings["wb12345.agentid.cn"], bindings ? undefined : "workbuddy"); }
    }
  } finally {
    for (const [name, value] of Object.entries(previous)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("卸载不再按旧配置或环境变量清理 .evolcore 身份", async () => {
  const previous = Object.fromEntries(["APPDATA", "PATH", "AUN_HOME", "EVOLCORE_HOME"].map(key => [key, process.env[key]]));
  const root = await mkdtemp(join(process.env.TMPDIR ?? "/tmp", "uninstall-aun-home-"));
  try {
    for (const source of ["default", "config", "environment"]) {
      const fixture = join(root, source), external = join(fixture, ".evolcore"), independent = join(fixture, ".agent-bridge", "aun");
      const context = paths(join(fixture, "install"), { USERPROFILE: fixture, LOCALAPPDATA: join(fixture, "Local"), APPDATA: join(fixture, "Roaming"), TMPDIR: fixture });
      process.env.APPDATA = join(fixture, "Roaming"); process.env.PATH = ""; process.env.EVOLCORE_HOME = external;
      if (source === "environment") process.env.AUN_HOME = external; else delete process.env.AUN_HOME;
      await saveJson(join(context.state, "aun", "config.json"), { ...(source === "config" ? { aun_path: external } : {}), created_aids: ["created.agentid.cn"] });
      for (const home of [external, independent]) { await mkdir(join(home, "AIDs", "created.agentid.cn"), { recursive: true }); await writeFile(join(home, "AIDs", "created.agentid.cn", "sentinel"), "保留外部身份"); }
      class FixtureBridge extends WindowsBridge { async stop() {} async processes() { return []; } async address() { return undefined; } }
      await new FixtureBridge(context, new Journal(context)).uninstall(true, false);
      assert.equal(await readFile(join(external, "AIDs", "created.agentid.cn", "sentinel"), "utf8"), "保留外部身份");
      assert.equal(existsSync(join(independent, "AIDs", "created.agentid.cn")), false);
    }
  } finally {
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(root, { recursive: true, force: true });
  }
});
