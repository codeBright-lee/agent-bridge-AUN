#!/usr/bin/env node
import { resolve } from "node:path";
import { request as httpRequest } from "node:http";
import { closeSync, existsSync, mkdirSync, openSync, statSync, writeFileSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { execFile, spawn } from "node:child_process";
import { format, promisify } from "node:util";
import { ControlServer } from "./control-server";
import { DshAgent } from "./dsh-agent";
import { AgentRegistry } from "./registry";
import { BridgeRouter } from "./bridge";
import { PluginManager } from "./plugin-manager";
import type { PluginLogger } from "./plugin";
import { isDaemonCommand } from "./daemon-process";
import { controlUrl, CORE_HELP, resolveLocalControlHost, runAunDirectoryCommand, runAunFsCommand, runCoreHelp, runPluginCommand } from "./cli-commands";
import { acquireCoreUpdateLock, CoreUpdateBusyError, updateCoreAtStartup } from "./core-updater";
import { LogStore } from "./log-store";
import { acquireDaemonLock } from "./daemon-lock";
import { runAbilityCommand } from "./ability-command";
import { migrateLegacyStateDirectory, migrateLegacyUserConfig, resolveStateDirectory } from "./default-data-paths";
import { cleanupLegacyDesktopData } from "./legacy-desktop-data";
import { appendBoundedOutput } from "./bounded-output";
import { DATA_MIGRATION_RETRY_MS, startDataMigrationRetry } from "./data-migration-retry";
import { migrateAunHome } from "./plugins/aun/identity-paths";
import { trackDaemonLifecycle } from "./daemon-lifecycle";
const execFileAsync = promisify(execFile);

let activeManager: PluginManager | undefined;
let pendingDataMigration = false;
let migrationCoreUpdateLockRelease: (() => Promise<void>) | undefined;
let noteDaemonShutdown = (_reason: string) => {};
const logger: PluginLogger = {
  info(message, fields) { console.log(`[agent-bridge] ${message}`, fields ?? ""); activeManager?.log("info", message, fields, "aba"); },
  warn(message, fields) { console.warn(`[agent-bridge] ${message}`, fields ?? ""); activeManager?.log("warn", message, fields, "aba"); },
  error(message, fields) { console.error(`[agent-bridge] ${message}`, fields ?? ""); activeManager?.log("error", message, fields, "aba"); },
};

function stateDirectory(): string {
  return resolveStateDirectory();
}

function coreUpdateLockPath(): string { return resolve(homedir(), ".agent-bridge", "core-update.lock"); }

async function migrateDefaultDirectories(coreUpdateLockHeld = false): Promise<{ deferred: string[] }> {
  await migrateLegacyUserConfig();
  const cleanup = await cleanupLegacyDesktopData(stateDirectory());
  for (const path of cleanup.removed) console.log(`已清理停用的桌面副本：${path}`);
  for (const path of cleanup.deferred) console.warn(`旧桌面目录清理暂缓，后台运行时每五分钟重查，未运行时下次启动重试：${path}`);
  if (!cleanup.deferred.length && !process.env.AGENT_BRIDGE_STATE_DIR) {
    let release: (() => Promise<void>) | undefined;
    try {
      if (resolve(stateDirectory()) !== resolve(homedir(), ".agent-bridge", "state")) {
        if (!coreUpdateLockHeld) release = await acquireCoreUpdateLock(coreUpdateLockPath());
        await migrateLegacyStateDirectory();
      } else await migrateLegacyStateDirectory();
    } catch (error) {
      if (!(error instanceof CoreUpdateBusyError)) throw error;
      cleanup.deferred.push("后台升级检查正在运行，状态目录迁移暂缓");
      console.warn("后台核心升级正在进行，状态目录迁移暂缓；后台和插件更新继续按原策略运行。");
    } finally { await release?.(); }
  }
  const configPath = resolve(stateDirectory(), "aun", "config.json");
  let config: Record<string, unknown> = {}, hasConfig = false;
  try { config = JSON.parse(await readFile(configPath, "utf8")); hasConfig = true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("AUN 配置必须是对象，未迁移身份");
  let legacy: unknown = [];
  try { legacy = JSON.parse(await readFile(resolve(stateDirectory(), "created-aids.json"), "utf8")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const created = [...(Array.isArray(config.created_aids) ? config.created_aids : []), ...(Array.isArray(legacy) ? legacy : [])];
  const migration = await migrateAunHome(config, created);
  if (hasConfig && migration.changed) {
    const temporary = `${configPath}.${process.pid}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(config, null, 2), { mode: 0o600 });
      await rename(temporary, configPath);
    } finally { await rm(temporary, { force: true }); }
  }
  return cleanup;
}

async function migrate(): Promise<number> {
  const address = await daemonAddress();
  if (address.pid && await isDaemonPid(address.pid)) {
    const response = await fetch(`${controlUrl(resolveLocalControlHost(address.host), address.port)}/api/migrate`, { method: "POST", signal: AbortSignal.timeout(3000) });
    if (response.status !== 202) throw new Error("运行中的后台不支持自动目录迁移，请先升级后台；未停止后台");
    console.warn("目录迁移已交给后台，迁移尚未完成；后台每五分钟检查，任务空闲且目录释放后自动迁移。暂缓不影响后台和插件继续按原策略下载、更新。");
    return 2;
  }
  const cleanup = await migrateDefaultDirectories();
  if (cleanup.deferred.length) {
    console.warn("目录迁移尚未完成：旧桌面副本清理暂缓，下次启动继续重试；后续后台和插件下载、更新可以继续。");
    return 2;
  }
  if (!process.env.AGENT_BRIDGE_STATE_DIR && stateDirectory() !== resolve(homedir(), ".agent-bridge", "state")) {
    console.warn("旧后台状态目录迁移暂缓，数据仍在旧目录；下次启动自动重试。");
    return 2;
  }
  console.log("旧目录迁移完成：后台状态和安装配置已统一到 ~/.agent-bridge；AUN 身份按原配置迁移，外部库仅移走本工程创建账本中的身份。");
  return 0;
}

async function selfTest(task: string): Promise<number> {
  const registry = new AgentRegistry();
  const compiledPatch = resolve(__dirname, "headless-account.patch.yml");
  const sourcePatch = resolve(process.cwd(), "src-ts", "headless-account.patch.yml");
  const patchPath = existsSync(compiledPatch) ? compiledPatch : sourcePatch;
  registry.register("dsh", () => new DshAgent({ patchPath }));
  const response = await new BridgeRouter(registry, "dsh").handle("self-test", task);
  console.log(response.text);
  if (response.sessionId) console.error(`session=${response.sessionId}`);
  return 0;
}

async function daemonAddress(): Promise<{ host: string; port: number; pid?: number }> {
  try {
    const address = JSON.parse(await readFile(resolve(stateDirectory(), "daemon-address.json"), "utf8")) as { host?: string; port?: number; pid?: number };
    if (Number.isInteger(address.port) && address.port! > 0) return { host: typeof address.host === "string" ? address.host : "127.0.0.1", port: address.port!, pid: address.pid };
  } catch { /* 后台未写入地址时使用配置端口 */ }
  return { host: process.env.AGENT_BRIDGE_HOST ?? "127.0.0.1", port: Number(process.env.AGENT_BRIDGE_PORT ?? "26107") };
}

async function pair(): Promise<number> {
  const { host, port } = await daemonAddress();
  const result = await new Promise<{ code?: string; expiresAt?: number }>((resolve, reject) => {
    const req = httpRequest({ host: resolveLocalControlHost(host), port, path: "/api/pair-code", method: "GET" }, (res) => {
      let body = ""; res.setEncoding("utf8"); res.on("data", (chunk) => body += chunk); res.on("end", () => {
        let value: { code?: string; expiresAt?: number; error?: string };
        try { value = JSON.parse(body); } catch { reject(new Error("配对码响应格式错误")); return; }
        if (res.statusCode === 200) resolve(value); else reject(new Error(value.error ?? `HTTP ${res.statusCode}`));
      });
    });
    req.on("error", reject); req.end();
  });
  const minutes = Math.max(0, Math.round(((result.expiresAt ?? Date.now()) - Date.now()) / 60000));
  console.log(`配对码: ${result.code}（约 ${minutes} 分钟内有效，仅可使用一次）`);
  return 0;
}

async function update(argv: string[]): Promise<number> {
  if (argv.length === 1 && argv[0] === "--core-only") {
    const updated = await checkCoreUpdate();
    console.log(updated ? "后台已升级，健康检查通过。" : "后台未替换，版本检查结果见后台日志。");
    return 0;
  }
  const { abaUpdateMain } = await import("../installer/node/update");
  return abaUpdateMain(resolve(__dirname, "../installer"), argv, checkCoreUpdate, updateCoreAtStartup);
}

async function checkCoreUpdate(): Promise<boolean> {
  const logs = new LogStore(resolve(stateDirectory(), "logs"));
  let launched: Awaited<ReturnType<typeof startUpdatedDaemon>> | undefined;
  try {
    return await updateCoreAtStartup({
      packageRoot: resolve(__dirname, "..", ".."),
      stateDir: stateDirectory(),
      lockPath: coreUpdateLockPath(),
      stopDaemon: (additionalPid) => stopDaemon(false, additionalPid),
      startDaemon: async () => { launched = await startUpdatedDaemon(); return launched; },
      waitForHealth: async () => launched?.healthy() ?? false,
      log: (level, message, fields) => logs.append({ time: new Date().toISOString(), level, source: "核心升级", message, fields }),
    });
  } finally { await logs.flush(); }
}

async function isDaemonPid(pid: number): Promise<boolean> {
  if (pid === process.pid) return false;
  try {
    const command = process.platform === "linux"
      ? (await readFile(`/proc/${pid}/cmdline`, "utf8")).split("\0").filter(Boolean)
      : process.platform === "win32"
        ? (await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}').CommandLine`], { timeout: 5000, windowsHide: true })).stdout
        : (await execFileAsync("ps", ["-ww", "-p", String(pid), "-o", "command="], { timeout: 5000 })).stdout;
    return isDaemonCommand(command, resolve(__dirname, "cli.js"));
  } catch (error) {
    if (["ENOENT", "ESRCH", 1].includes((error as NodeJS.ErrnoException).code as string | number)) return false;
    throw error;
  }
}

async function stopDaemon(stopTask = true, additionalPid?: number): Promise<void> {
  let pid: number | undefined;
  let port: number | undefined;
  try {
    const address = JSON.parse(await readFile(resolve(stateDirectory(), "daemon-address.json"), "utf8")) as { pid?: number; port?: number };
    if (Number.isInteger(address.pid) && address.pid! > 0) pid = address.pid;
    if (Number.isInteger(address.port) && address.port! > 0) port = address.port;
  } catch { /* 地址文件不存在时继续尝试计划任务 */ }
  // 旧地址可能指向其他进程；发送 HTTP 关闭请求之前也必须校验归属。
  if (port && pid && await isDaemonPid(pid)) {
    try {
      const base = `http://127.0.0.1:${port}`;
      const response = await fetch(`${base}/api/shutdown`, { method: "POST", signal: AbortSignal.timeout(2000) });
      if (response.status === 202) {
        const deadline = Date.now() + 30_000;
        while (Date.now() < deadline) {
          try { await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) }); }
          catch { break; }
          await new Promise(done => setTimeout(done, 250));
        }
      }
    } catch { /* 正常关闭不可用时继续使用进程级回收。 */ }
  }
  if (process.platform === "win32") {
    const script = "Get-CimInstance Win32_Process -Filter \"name = 'node.exe'\" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress";
    const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { timeout: 15_000, windowsHide: true });
    const value = stdout.trim() ? JSON.parse(stdout) : [];
    const processes: Array<{ ProcessId: number; CommandLine?: string }> = Array.isArray(value) ? value : [value];
    for (const old of processes) {
      if (old.ProcessId === process.pid || !isDaemonCommand(old.CommandLine ?? "", resolve(__dirname, "cli.js"))) continue;
      await execFileAsync("taskkill.exe", ["/PID", String(old.ProcessId), "/F"], { timeout: 15_000, windowsHide: true });
      console.log(`已结束旧 daemon：${old.ProcessId}`);
    }
  } else {
    for (const targetPid of new Set([pid, additionalPid].filter((value): value is number => Boolean(value && value !== process.pid)))) {
      if (!await isDaemonPid(targetPid)) continue;
      try { process.kill(targetPid); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
      for (let attempt = 0; ; attempt++) {
        try { process.kill(targetPid, 0); } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") break;
          throw error;
        }
        if (attempt >= 150) throw new Error(`等待旧 daemon 退出超时：${targetPid}`);
        await new Promise(done => setTimeout(done, 100));
      }
    }
  }
  if (stopTask && process.platform === "win32") {
    for (const name of ["aba", "mab"]) try { await execFileAsync("schtasks.exe", ["/End", "/TN", name], { timeout: 15_000, windowsHide: true }); } catch { /* 任务不存在或已停止 */ }
  }
  try { await rm(resolve(stateDirectory(), "daemon-address.json"), { force: true }); } catch { /* 忽略清理失败 */ }
}

async function startDaemon(): Promise<void> {
  await rm(resolve(stateDirectory(), "daemon-control.json"), { force: true });
  if (process.platform === "win32") {
    for (const name of ["aba", "mab"]) try { await execFileAsync("schtasks.exe", ["/Run", "/TN", name], { timeout: 15_000, windowsHide: true }); return; } catch { /* 计划任务不存在时继续兼容旧名称 */ }
  }
  const child = spawn(process.execPath, [resolve(__dirname, "cli.js"), "start"], { detached: true, stdio: "ignore", windowsHide: true });
  child.unref();
}

async function startUpdatedDaemon(): Promise<{ pid?: number; healthy: () => Promise<boolean> }> {
  let child: ReturnType<typeof spawn> | undefined;
  const env: NodeJS.ProcessEnv = { ...process.env, AGENT_BRIDGE_CORE_UPDATE_CHILD: "1" };
  delete env.AGENT_BRIDGE_CORE_UPDATE_ONLY;
  if (process.platform === "win32" && !env.AGENT_BRIDGE_TOKEN) {
    try {
      env.AGENT_BRIDGE_TOKEN = (await readFile(resolve(process.env.USERPROFILE ?? homedir(), ".agent-bridge", "token.txt"), "utf8")).trim();
      env.AGENT_BRIDGE_HOST ??= "0.0.0.0";
      env.AGENT_BRIDGE_PORT ??= "26107";
    } catch { /* 当前 Windows 安装未使用 ABA 启动器 */ }
  }
  let descriptor: number | undefined;
  if (process.platform === "win32") {
    const directory = resolve(homedir(), ".agent-bridge"), file = resolve(directory, "daemon-native.log");
    mkdirSync(directory, { recursive: true });
    if (existsSync(file) && statSync(file).size > 1024 * 1024) writeFileSync(file, "");
    descriptor = openSync(file, "a", 0o600);
  }
  try { child = spawn(process.execPath, [resolve(__dirname, "cli.js"), "start"], { detached: true, stdio: descriptor === undefined ? "ignore" : ["ignore", descriptor, descriptor], windowsHide: true, env }); }
  finally { if (descriptor !== undefined) closeSync(descriptor); }
  let launchFailed = false;
  child?.once("error", () => { launchFailed = true; });
  child?.unref();
  const healthy = async () => {
    for (let attempt = 0; attempt < 30; attempt++) {
      if (launchFailed || child && (child.exitCode !== null || child.signalCode !== null)) return false;
      const address = await daemonAddress();
      try {
        if (address.pid === child?.pid) {
          const response = await fetch(`http://127.0.0.1:${address.port}/api/health`, {
            headers: env.AGENT_BRIDGE_TOKEN ? { authorization: `Bearer ${env.AGENT_BRIDGE_TOKEN}` } : undefined,
            signal: AbortSignal.timeout(1000),
          });
          if (response.ok && (await response.json() as { status?: string }).status === "ok") return true;
        }
      } catch { /* daemon 尚未就绪 */ }
      await new Promise((done) => setTimeout(done, 1000));
    }
    return false;
  };
  return { pid: child.pid, healthy };
}

let coreUpdateCheckRunning: Promise<void> | undefined;

function scheduleCoreUpdateCheck(): void {
  if (coreUpdateCheckRunning) return;
  const env: NodeJS.ProcessEnv = { ...process.env, AGENT_BRIDGE_CORE_UPDATE_ONLY: "1" };
  const child = spawn(process.execPath, [resolve(__dirname, "cli.js"), "start"], { detached: true, stdio: "ignore", windowsHide: true, env });
  coreUpdateCheckRunning = new Promise(done => {
    child.once("error", () => undefined);
    child.once("close", () => { coreUpdateCheckRunning = undefined; done(); });
  });
  child.unref();
}

async function stop(): Promise<number> {
  await mkdir(stateDirectory(), { recursive: true });
  await writeFile(resolve(stateDirectory(), "daemon-control.json"), JSON.stringify({ stopped: true, updatedAt: new Date().toISOString() }));
  await stopDaemon();
  await migrateDefaultDirectories();
  console.log("旧 daemon 已停止");
  return 0;
}

async function restart(): Promise<number> {
  await stopDaemon();
  await migrateDefaultDirectories();
  await startDaemon();
  console.log("旧 daemon 已结束，已启动新 daemon");
  return 0;
}

async function status(): Promise<number> {
  const { host, port } = await daemonAddress();
  const get = (path: string) => new Promise<any>((resolve, reject) => {
    const req = httpRequest({ host: resolveLocalControlHost(host), port, path, method: "GET" }, (res) => {
      let body = ""; res.setEncoding("utf8"); res.on("data", (chunk) => body += chunk); res.on("end", () => {
        try { const value = JSON.parse(body); if ((res.statusCode ?? 500) >= 400) reject(new Error(value.error ?? `HTTP ${res.statusCode}`)); else resolve(value); }
        catch { reject(new Error("后台响应格式错误")); }
      });
    });
    req.setTimeout(5000, () => req.destroy(new Error("连接后台超时"))); req.on("error", reject); req.end();
  });
  try {
    const [plugins, health, aids] = await Promise.all([get("/api/plugins"), get("/api/health"), get("/api/plugins/aun/identities")]);
    console.log(`后台：运行中（端口 ${port}）`);
    console.log(`插件：${health.plugins ?? plugins.plugins?.length ?? 0} 个`);
    for (const plugin of plugins.plugins ?? []) console.log(`  ${plugin.id} ${plugin.version}：${plugin.status}`);
    const groups = aids.groups ?? { muAgentBridge: [], evolcore: [] };
    const all = aids.aids ?? [...(groups.muAgentBridge ?? []), ...(groups.localMuAgentBridge ?? [])];
    console.log(`AUN 已连接 AID：${all.length} 个`);
    for (const aid of groups.muAgentBridge ?? []) console.log(`  ${aid}：本工程${aids.bindings?.[aid] ? ` → ${aids.bindings[aid]}` : ""}`);
    for (const aid of groups.localMuAgentBridge ?? []) console.log(`  ${aid}：本地独立身份`);
    return 0;
  } catch (error) { console.error(`后台未运行或无法访问：${error instanceof Error ? error.message : String(error)}`); return 1; }
}

async function serve(daemonLock: () => Promise<void>): Promise<number> {
  let finishMigration!: () => void;
  const migrationReady = new Promise<void>(done => { finishMigration = done; });
  const manager = new PluginManager({
    pluginsDir: resolve(process.env.AGENT_BRIDGE_PLUGINS_DIR ?? resolve(__dirname, "..", "..", "plugins")),
    stateDir: stateDirectory(),
    logger,
  });
  activeManager = manager;
  await manager.discover();
  await manager.versions.load();
  const coreVersion = await import("node:fs/promises").then(({ readFile }) => readFile(resolve(__dirname, "../../package.json"), "utf8").then((value) => JSON.parse(value).version as string).catch(() => "0.0.0"));
  const port = Number(process.env.AGENT_BRIDGE_PORT ?? "26107");
  const host = process.env.AGENT_BRIDGE_HOST ?? "127.0.0.1";
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && !process.env.AGENT_BRIDGE_TOKEN) {
    throw new Error("局域网监听必须设置 AGENT_BRIDGE_TOKEN");
  }
  const fallbackPorts = (process.env.AGENT_BRIDGE_FALLBACK_PORTS ?? "").split(",").map((value) => Number(value.trim())).filter((value) => Number.isInteger(value) && value >= 0);
  let shutdownRequested = false;
  let requestShutdown = (preserveDesktop = false): boolean | void => {
    if (preserveDesktop) return false;
    shutdownRequested = true;
  };
  let requestMigration = () => { pendingDataMigration = true; };
  const server = new ControlServer({ manager, host, port, fallbackPorts, token: process.env.AGENT_BRIDGE_TOKEN, sessionFile: resolve(stateDirectory(), "paired-sessions.json"), shutdown: preserveDesktop => requestShutdown(preserveDesktop), migrate: () => requestMigration() });
  const address = await server.start();
  try { manager.setControlUrl(controlUrl(address.host, address.port)); }
  catch { logger.warn("当前监听地址仅提供网络 API，插件动态 CLI 需要本机 loopback 或通配监听地址"); }
  const addressFile = resolve(stateDirectory(), "daemon-address.json");
  await mkdir(stateDirectory(), { recursive: true });
  await writeFile(addressFile, JSON.stringify({ host: address.host, port: address.port, pid: process.pid }));
  logger.info(`daemon listening on http://${address.host}:${address.port}`);
  if (!process.env.AGENT_BRIDGE_PLUGINS_DIR && !existsSync(resolve(__dirname, "../../src-ts"))) await manager.migrateBundledPlugins();

  const order = ["abweb", ...manager.list().map((plugin) => plugin.id).filter((id) => id !== "abweb")];
  manager.beginInitialStartup();
  try {
    for (const id of order) {
      try { await manager.start(id, { automatic: true }); if (manager.get(id)?.record.status === "ready") logger.info(`plugin ready: ${id}`); }
      catch (error) {
        if (manager.get(id)?.record.status === "disabled") logger.info(`插件启动已取消：${id}`);
        else logger.error(`plugin failed: ${id}`, { error: error instanceof Error ? error.message : String(error) });
      }
    }
  } finally { manager.endInitialStartup(); }
  const intervalMs = Math.max(60_000, Number(process.env.AGENT_BRIDGE_PLUGIN_UPDATE_INTERVAL_MS ?? 300_000) || 300_000);
  let updateTimer: ReturnType<typeof setInterval> | undefined;
  let coreUpdateTimer: ReturnType<typeof setInterval> | undefined;
  let layoutTimer: ReturnType<typeof setInterval> | undefined;
  let migrationChecking = false;

  let stopping = false;
  let managementShutdownPending = false;
  let stopMigrationRetry = () => undefined as void;
  const shutdown = async (preserveDesktop = false) => {
    if (stopping) return;
    stopping = true;
    const ready = manager.list().filter(plugin => plugin.status === "ready").map(plugin => plugin.id);
    try {
      for (const plugin of manager.list().reverse()) {
        try { await manager.stop(plugin.id, preserveDesktop ? "reload" : "stop", preserveDesktop ? AbortSignal.timeout(120_000) : undefined); }
        catch (error) { logger.warn(`plugin stop failed: ${plugin.id}`, { error: String(error) }); if (preserveDesktop) throw error; }
      }
    } catch (error) {
      await manager.resumeAfterDataMigration(ready);
      server.resume();
      stopping = false;
      throw error;
    }
    stopMigrationRetry();
    clearInterval(updateTimer);
    clearInterval(coreUpdateTimer);
    clearInterval(layoutTimer);
    manager.desktopLayouts.close();
    await server.stop();
    try {
      const address = JSON.parse(await readFile(addressFile, "utf8")) as { pid?: number };
      if (address.pid === process.pid) await rm(addressFile, { force: true });
    } catch { /* 地址文件可能已被清理 */ }
    await daemonLock();
  };
  const onInterrupt = () => { noteDaemonShutdown("收到 SIGINT 停止信号"); void shutdown().finally(() => process.exit(0)); };
  const onTerminate = () => { noteDaemonShutdown("收到 SIGTERM 停止信号"); void shutdown().finally(() => process.exit(0)); };
  process.once("SIGINT", onInterrupt);
  process.once("SIGTERM", onTerminate);
  requestShutdown = (preserveDesktop = false) => {
    if (stopping || managementShutdownPending || (preserveDesktop && !manager.beginDataMigration())) return false;
    managementShutdownPending = true;
    noteDaemonShutdown(preserveDesktop ? "收到后台升级交接请求" : "收到管理接口停止请求");
    void writeFile(resolve(stateDirectory(), "daemon-control.json"), JSON.stringify({ stopped: true, updatedAt: new Date().toISOString() }))
      .catch(error => logger.error("保存停止状态失败", { error: String(error) }))
      .then(() => shutdown(preserveDesktop)).then(() => process.exit(0), error => {
        logger.error("停止后台失败", { error: String(error) });
        managementShutdownPending = false;
        if (!preserveDesktop) process.exit(1);
      });
  };
  const scheduleMigration = () => {
    stopMigrationRetry();
    pendingDataMigration = true;
    logger.info("目录迁移暂缓，后台每五分钟检查一次；任务结束且旧目录停用后自动继续");
    stopMigrationRetry = startDataMigrationRetry({
      isIdle: () => !stopping && manager.isIdleForDataMigration(),
      cleanup: () => cleanupLegacyDesktopData(stateDirectory(), { dryRun: true }),
      report: (error, deferred) => logger.warn(error ? "目录迁移检查失败，五分钟后重试" : "旧目录仍在使用，五分钟后重试", { ...(error ? { error: String(error) } : { deferred }) }),
      restart: async () => {
        let releaseLock: (() => Promise<void>) | undefined;
        migrationChecking = true;
        try {
          try { releaseLock = await acquireCoreUpdateLock(coreUpdateLockPath()); }
          catch (error) { if (error instanceof CoreUpdateBusyError) return false; throw error; }
          await coreUpdateCheckRunning;
          await server.pauseAndDrain();
          if (!manager.beginDataMigration()) { server.resume(); return false; }
          logger.info("旧目录已停用，保留桌面窗口并交接后台以完成迁移");
          await shutdown(true);
          migrationCoreUpdateLockRelease = releaseLock; releaseLock = undefined;
          finishMigration();
          return true;
        } finally { await releaseLock?.(); migrationChecking = false; }
      },
    });
  };
  requestMigration = scheduleMigration;
  if (pendingDataMigration) scheduleMigration();
  updateTimer = setInterval(() => { if (!stopping) void checkAndUpgradePlugins(manager); }, intervalMs);
  updateTimer.unref?.();
  coreUpdateTimer = setInterval(() => { if (!stopping && !migrationChecking) scheduleCoreUpdateCheck(); }, intervalMs);
  coreUpdateTimer.unref?.();
  layoutTimer = setInterval(() => {
    if (stopping || migrationChecking || !manager.beginMaintenance()) return;
    void manager.desktopLayouts.tick().catch(error => logger.warn("桌面布局扫描失败", { error: error instanceof Error ? error.message : String(error) })).finally(() => manager.endMaintenance());
  }, 300_000);
  layoutTimer.unref?.();
  if (shutdownRequested) requestShutdown();
  if (!stopping) void checkAndUpgradePlugins(manager);
  await migrationReady;
  process.removeListener("SIGINT", onInterrupt);
  process.removeListener("SIGTERM", onTerminate);
  return 75;
}

async function serveWithMigration(): Promise<number> {
  for (;;) {
    const daemonLock = await acquireDaemonLock(stateDirectory());
    try {
      const code = await serve(daemonLock);
      if (code !== 75) return code;
    } catch (error) { await daemonLock(); throw error; }
    activeManager = undefined;
    try {
      const migration = await migrateDefaultDirectories(Boolean(migrationCoreUpdateLockRelease));
      pendingDataMigration = Boolean(migration.deferred.length) || !process.env.AGENT_BRIDGE_STATE_DIR && stateDirectory() !== resolve(homedir(), ".agent-bridge", "state");
    } catch (error) {
      pendingDataMigration = true;
      logger.warn("目录迁移未完成，恢复后台并在五分钟后重试", { error: String(error) });
    } finally {
      await migrationCoreUpdateLockRelease?.();
      migrationCoreUpdateLockRelease = undefined;
    }
  }
}

async function checkAndUpgradePlugins(manager: PluginManager): Promise<void> {
  if (!manager.beginMaintenance()) return;
  let release: (() => Promise<void>) | undefined;
  try {
    release = await acquireCoreUpdateLock(coreUpdateLockPath());
    const policy = await manager.updatePolicy();
    await manager.discoverTrustedPackages();
    const statuses = await manager.checkPackageUpdates();
    for (const status of statuses.slice(1)) {
      if (status.state !== "update-available") continue;
      const plugin = manager.list().find((record) => record.packageName === status.packageName);
      if (!plugin) continue;
      if (policy.mode === "manual" || (!plugin.autoUpdate && policy.mode === "auto-install")) {
        manager.log("info", `第三方插件有可用更新：${plugin.id}`, { packageName: status.packageName, version: status.latestVersion }, "升级检查");
        continue;
      }
      try {
        if (policy.mode === "download-only") { await manager.downloadPackage(status.packageName, status.latestVersion); continue; }
        if (!plugin.autoUpdate) { manager.log("info", `第三方插件有可用更新：${plugin.id}`, { packageName: status.packageName, version: status.latestVersion }, "升级检查"); continue; }
        await manager.upgradePackage(plugin.id, status.packageName, status.latestVersion);
        logger.info(`插件已升级：${plugin.id}`, { version: status.latestVersion });
      } catch (error) {
        logger.error(`插件升级失败，保留旧版本：${plugin.id}`, { error: error instanceof Error ? error.message : String(error) });
      }
    }
  } catch (error) {
    if (!(error instanceof CoreUpdateBusyError)) logger.warn("插件更新检查失败", { error: error instanceof Error ? error.message : String(error) });
  } finally {
    try { await release?.(); } finally { manager.endMaintenance(); }
  }
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args[0] === "install" || args[0] === "uninstall") {
    const { npmInstallMain, npmUninstallMain } = await import("../installer/node/npm-install");
    const source = resolve(__dirname, "../installer");
    if (args[0] === "install") await npmInstallMain(source, args.slice(1));
    else await npmUninstallMain(source, args.slice(1));
    return Number(process.exitCode ?? 0);
  }
  if (args[0] === "migrate" && args[1] === "--check") {
    const cleanup = await cleanupLegacyDesktopData(stateDirectory(), { dryRun: true });
    console.log(JSON.stringify({ supported: true, retryIntervalMs: DATA_MIGRATION_RETRY_MS, stateDirectory: stateDirectory(), targetStateDirectory: resolve(homedir(), ".agent-bridge", "state"), cleanup }, null, 2));
    return 0;
  }
  if ((args[0] === "start" || args[0] === "--serve") && !process.stdout.isTTY && process.env.AGENT_BRIDGE_CORE_UPDATE_ONLY !== "1") {
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      console[method] = (...values: unknown[]) => {
        try {
          const directory = resolve(stateDirectory(), "logs");
          mkdirSync(directory, { recursive: true });
          appendBoundedOutput(resolve(directory, "daemon-output.log"), Buffer.from(`${new Date().toISOString()} [${method}] ${format(...values)}\n`));
        }
        catch { /* 结构化日志独立记录；输出失败不能递归写入或阻断后台。 */ }
      };
    }
  }
  if ((args[0] === "start" || args[0] === "--serve") && process.env.AGENT_BRIDGE_CORE_UPDATE_ONLY !== "1") {
    await stopDaemon(false);
    await rm(resolve(stateDirectory(), "daemon-control.json"), { force: true });
    const migration = await migrateDefaultDirectories();
    pendingDataMigration = Boolean(migration.deferred.length) || !process.env.AGENT_BRIDGE_STATE_DIR && stateDirectory() !== resolve(homedir(), ".agent-bridge", "state");
  }
  if (args[0] === "pair") return pair();
  if (args[0] === "address") {
    if (args.length > 2 || args.length === 2 && args[1] !== "--json") throw new Error("用法：aba address [--json]");
    const address = await daemonAddress();
    const url = controlUrl(address.host, address.port);
    const response = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1000) });
    if (!response.ok || (await response.json() as { status?: string }).status !== "ok") throw new Error("后台健康检查未通过，地址不可用");
    if (args[1] === "--json") console.log(JSON.stringify({ host: resolveLocalControlHost(address.host), port: address.port, pid: address.pid ?? null, url }));
    else console.log(url);
    return 0;
  }
  if (args[0] === "status") return status();
  if (args[0] === "stop") return stop();
  if (args[0] === "restart") return restart();
  if (args[0] === "update") return update(args.slice(1));
  if (args[0] === "migrate") return migrate();
  if (args[0] === "--self-test") return selfTest(args[1] ?? "hi");
  if (args[0] === "--serve" || args[0] === "start") {
    if (process.env.AGENT_BRIDGE_CORE_UPDATE_CHILD === "1") {
      delete process.env.AGENT_BRIDGE_CORE_UPDATE_CHILD;
      noteDaemonShutdown = trackDaemonLifecycle(stateDirectory());
      return serveWithMigration();
    }
    if (await checkCoreUpdate()) return 0;
    if (process.env.AGENT_BRIDGE_CORE_UPDATE_ONLY === "1") return 0;
    noteDaemonShutdown = trackDaemonLifecycle(stateDirectory());
    return serveWithMigration();
  }
  if (args[0] === "ability") {
    const result = await runAbilityCommand(args.slice(1));
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    return result.exitCode;
  }
  if (!args[0]) { process.stderr.write(CORE_HELP); return 2; }
  const address = await daemonAddress();
  const result = args[0] === "--help" || args[0] === "help"
    ? await runCoreHelp(address.port, { host: address.host, timeoutMs: 1000 })
    : args[0] === "fs" ? await runAunFsCommand(args.slice(1), address.port, { host: address.host })
    : args[0] === "directory" ? await runAunDirectoryCommand(args.slice(1), address.port, { host: address.host })
    : await runPluginCommand(args[0], args.slice(1), address.port, { host: address.host });
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  return result.exitCode;
}

main().then((code) => { process.exitCode = code; }).catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exitCode = 1;
});
