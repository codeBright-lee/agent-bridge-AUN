import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { isDaemonCommand } from "../src-ts/daemon-process";

const cli = "C:\\Users\\molian\\AppData\\Roaming\\npm\\node_modules\\mu-agent-bridge\\dist\\src-ts\\cli.js";

test("识别同一安装的全部旧 daemon，兼容 Windows 路径与引号", () => {
  assert.equal(isDaemonCommand(`"C:\\Program Files\\nodejs\\node.exe" ${cli.replaceAll("\\", "/")} start`, cli), true);
  assert.equal(isDaemonCommand(`node.exe "${cli}" --serve`, cli), true);
  assert.equal(isDaemonCommand(`node.exe "${cli.replaceAll("\\", "\\\\")}" start`, cli), true);
  const spacedCli = cli.replace("molian", "测试 目录");
  assert.equal(isDaemonCommand(["node", spacedCli, "start"], spacedCli), true);
});

test("清理进程时保留 CLI 操作、其他安装及普通 Node 程序", () => {
  for (const args of ["restart", "stop", "update", "status"]) assert.equal(isDaemonCommand(`node.exe "${cli}" ${args}`, cli), false);
  assert.equal(isDaemonCommand('node.exe C:\\other\\cli.js start', cli), false);
  assert.equal(isDaemonCommand(`node.exe -e "${cli} start"`, cli), false);
  assert.equal(isDaemonCommand(`node.exe "${cli}.backup" start`, cli), false);
});

test("插件自动发现一直等待时，本地 API 和 AUN 仍已就绪", { skip: process.platform === "win32", timeout: 15_000 }, async () => {
  // Windows 的真实进程清理另行验证，避免测试误结束同路径下的用户后台。
  const root = await mkdtemp(join(tmpdir(), "mab-startup-"));
  const plugin = join(root, "plugins", "aun");
  const state = join(root, "state");
  const preload = join(root, "hold-updates.cjs");
  let child: ReturnType<typeof spawn> | undefined;
  try {
    await mkdir(plugin, { recursive: true });
    await writeFile(join(plugin, "plugin.json"), JSON.stringify({ id: "aun", version: "1.0.0", type: "channel", entry: "index.cjs", apiVersion: "1", capabilities: [] }));
    await writeFile(join(plugin, "index.cjs"), "module.exports={activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'})};");
    await writeFile(preload, `require(${JSON.stringify(resolve(__dirname, "../src-ts/core-updater.js"))}).updateCoreAtStartup=async()=>false;require(${JSON.stringify(resolve(__dirname, "../src-ts/plugin-manager.js"))}).PluginManager.prototype.discoverTrustedPackages=async()=>{console.log('DISCOVERY_BLOCKED');return new Promise(()=>{});};`);
    child = spawn(process.execPath, ["--require", preload, resolve(__dirname, "../src-ts/cli.js"), "start"], {
      env: { ...process.env, AGENT_BRIDGE_STATE_DIR: state, AGENT_BRIDGE_PLUGINS_DIR: join(root, "plugins"), AGENT_BRIDGE_HOST: "127.0.0.1", AGENT_BRIDGE_PORT: "0", AGENT_BRIDGE_TOKEN: "" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stderr!.on("data", chunk => { output += chunk; });
    await new Promise<void>((done, reject) => {
      const timer = setTimeout(() => reject(new Error(`未进入更新检查：${output}`)), 5000);
      child!.stdout!.on("data", chunk => {
        output += chunk;
        if (output.includes("DISCOVERY_BLOCKED")) { clearTimeout(timer); done(); }
      });
      child!.once("error", error => { clearTimeout(timer); reject(error); });
      child!.once("exit", code => { clearTimeout(timer); reject(new Error(`后台提前退出：${code}，${output}`)); });
    });
    const address = JSON.parse(await readFile(join(state, "daemon-address.json"), "utf8"));
    assert.equal(address.pid, child.pid);
    const response = await fetch(`http://127.0.0.1:${address.port}/api/plugins`, { signal: AbortSignal.timeout(2000) });
    assert.equal(response.status, 200);
    const plugins = (await response.json()).plugins;
    assert.equal(plugins.find((entry: { id: string }) => entry.id === "aun")?.status, "ready");
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("同一安装的符号链接路径也能识别，避免自动更新留下重复 daemon", { skip: process.platform === "win32" }, async () => {
  const { symlink } = await import("node:fs/promises");
  const root = await mkdtemp(join(tmpdir(), "mab-alias-"));
  try {
    const actual = join(root, "actual");
    const alias = join(root, "alias");
    await mkdir(actual);
    await writeFile(join(actual, "cli.js"), "");
    await symlink(actual, alias, "dir");
    assert.equal(isDaemonCommand(`node "${join(alias, "cli.js")}" start`, join(actual, "cli.js")), true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("核心升级等待旧后台慢停，且只认可新进程的健康状态", { skip: process.platform === "win32", timeout: 15_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-update-restart-"));
  const state = join(root, "state");
  const addressFile = join(state, "daemon-address.json");
  const stoppedFile = join(root, "old-stopped");
  const preload = join(root, "update.cjs");
  let old: ReturnType<typeof spawn> | undefined;
  let newPid: number | undefined;
  try {
    await mkdir(state);
    const plugin = join(root, "slow-plugins", "aun");
    await mkdir(plugin, { recursive: true });
    await writeFile(join(plugin, "plugin.json"), JSON.stringify({ id: "aun", version: "1.0.0", type: "channel", entry: "index.cjs", apiVersion: "1", capabilities: [] }));
    await writeFile(join(plugin, "index.cjs"), `module.exports={activate:async()=>{},deactivate:async()=>{await new Promise(done=>setTimeout(done,1200));require('node:fs').writeFileSync(${JSON.stringify(stoppedFile)},'stopped');},health:async()=>({status:'ready'})};`);
    const oldPreload = join(root, "old.cjs");
    await writeFile(oldPreload, `require(${JSON.stringify(resolve(__dirname, "../src-ts/plugin-manager.js"))}).PluginManager.prototype.discoverTrustedPackages=async()=>{};require(${JSON.stringify(resolve(__dirname, "../src-ts/plugin-manager.js"))}).PluginManager.prototype.checkPackageUpdates=async()=>{console.log('READY');return [];};`);
    old = spawn(process.execPath, [resolve(__dirname, "../src-ts/cli.js"), "start"], {
      env: { ...process.env, NODE_OPTIONS: `--require=${oldPreload}`, AGENT_BRIDGE_CORE_UPDATE_CHILD: "1", AGENT_BRIDGE_STATE_DIR: state, AGENT_BRIDGE_PLUGINS_DIR: join(root, "slow-plugins"), AGENT_BRIDGE_HOST: "127.0.0.1", AGENT_BRIDGE_PORT: "0", AGENT_BRIDGE_TOKEN: "" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    await new Promise<void>(done => old!.stdout!.on("data", chunk => { output += chunk; if (output.includes("READY")) done(); }));
    const previous = JSON.parse(await readFile(addressFile, "utf8"));
    await writeFile(preload, `
      const assert=require('node:assert/strict');
      const fs=require('node:fs/promises');
      const readFile=fs.readFile;
      let maskPid=false;
      fs.readFile=async function(path,...args){
        const data=await readFile(path,...args);
        return maskPid && String(path)===${JSON.stringify(addressFile)} ? JSON.stringify({...JSON.parse(data),pid:process.pid}) : data;
      };
      require(${JSON.stringify(resolve(__dirname, "../src-ts/plugin-manager.js"))}).PluginManager.prototype.discoverTrustedPackages=async()=>{};require(${JSON.stringify(resolve(__dirname, "../src-ts/plugin-manager.js"))}).PluginManager.prototype.checkPackageUpdates=async()=>[];
      if(process.env.MAB_TEST_HOLD_DISCOVERY==='1'){
        require(${JSON.stringify(resolve(__dirname, "../src-ts/plugin-manager.js"))}).PluginManager.prototype.discover=async()=>{
          await fs.writeFile(${JSON.stringify(join(root, "hanging-pid"))},String(process.pid));
          setInterval(()=>{},1000);return new Promise(()=>{});
        };
      }
      require(${JSON.stringify(resolve(__dirname, "../src-ts/core-updater.js"))}).updateCoreAtStartup=async options=>{
        await options.stopDaemon();
        assert.equal(await readFile(${JSON.stringify(stoppedFile)},'utf8'),'stopped','停止操作必须等旧后台释放端口');
        await options.startDaemon();
        for(let attempt=0;attempt<100;attempt++){
          try { await readFile(${JSON.stringify(addressFile)},'utf8');break; } catch { await new Promise(done=>setTimeout(done,20)); }
        }
        maskPid=true;
        let settled=false;
        const health=options.waitForHealth().then(value=>{settled=true;return value;});
        await new Promise(done=>setTimeout(done,200));
        try { assert.equal(settled,false,'其他进程的健康响应不能判定升级成功'); }
        finally { maskPid=false; }
        assert.equal(await health,true);
        await options.stopDaemon();
        process.env.MAB_TEST_HOLD_DISCOVERY='1';
        const hanging=await options.startDaemon();
        for(let attempt=0;attempt<100;attempt++){
          try { await readFile(${JSON.stringify(join(root, "hanging-pid"))},'utf8');break; } catch { await new Promise(done=>setTimeout(done,20)); }
        }
        await assert.rejects(readFile(${JSON.stringify(addressFile)},'utf8'),{code:'ENOENT'});
        await options.stopDaemon(hanging.pid);
        assert.throws(()=>process.kill(hanging.pid,0),{code:'ESRCH'},'未登记的新进程也必须在回滚前停止');
        delete process.env.MAB_TEST_HOLD_DISCOVERY;
        await options.startDaemon();
        assert.equal(await options.waitForHealth(),true);
        console.log('UPDATER_HEALTH=true');
        return true;
      };
    `);
    const { stdout } = await promisify(execFile)(process.execPath, [resolve(__dirname, "../src-ts/cli.js"), "update"], {
      env: { ...process.env, NODE_OPTIONS: `--require=${preload}`, AGENT_BRIDGE_STATE_DIR: state, AGENT_BRIDGE_PLUGINS_DIR: join(root, "plugins"), AGENT_BRIDGE_HOST: "127.0.0.1", AGENT_BRIDGE_PORT: String(previous.port), AGENT_BRIDGE_TOKEN: "" },
      timeout: 10_000,
    });
    assert.match(stdout, /UPDATER_HEALTH=true/);
    const address = JSON.parse(await readFile(addressFile, "utf8"));
    newPid = address.pid;
    assert.notEqual(newPid, old.pid);
    assert.equal(address.port, previous.port);
    assert.equal((await fetch(`http://127.0.0.1:${address.port}/api/health`, { signal: AbortSignal.timeout(2000) })).status, 200);
  } finally {
    try { newPid ??= JSON.parse(await readFile(addressFile, "utf8")).pid; } catch { /* 新后台可能未启动 */ }
    if (newPid && newPid !== old?.pid) { try { process.kill(newPid, "SIGKILL"); } catch { /* 已退出 */ } }
    if (old?.pid && old.exitCode === null && old.signalCode === null) {
      const exited = once(old, "exit");
      old.kill("SIGKILL");
      await exited;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("旧地址文件的 PID 指向无关进程时只清理地址，不停止该进程", { skip: process.platform === "win32", timeout: 10_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-stale-pid-"));
  const requests: string[] = [];
  const http = createServer((req, res) => { requests.push(req.url ?? ""); res.writeHead(503); res.end(); });
  await new Promise<void>(done => http.listen(0, "127.0.0.1", done));
  const port = (http.address() as import("node:net").AddressInfo).port;
  const unrelated = spawn(process.execPath, ["-e", "setInterval(()=>{},1000);console.log('READY');"], { stdio: ["ignore", "pipe", "pipe"] });
  try {
    await once(unrelated.stdout!, "data");
    const addressFile = join(root, "daemon-address.json");
    await writeFile(addressFile, JSON.stringify({ pid: unrelated.pid, port }));
    await promisify(execFile)(process.execPath, [resolve(__dirname, "../src-ts/cli.js"), "stop"], {
      env: { ...process.env, AGENT_BRIDGE_STATE_DIR: root }, timeout: 5000,
    });
    assert.doesNotThrow(() => process.kill(unrelated.pid!, 0), "无关进程应继续运行");
    assert.deepEqual(requests, [], "进程归属不符时不得向端口发送关闭请求");
    await assert.rejects(readFile(addressFile), { code: "ENOENT" });
  } finally {
    await new Promise<void>(done => http.close(() => done()));
    if (unrelated.exitCode === null && unrelated.signalCode === null) {
      const exited = once(unrelated, "exit");
      unrelated.kill("SIGKILL");await exited;
    }
    await rm(root, { recursive: true, force: true });
  }
});
