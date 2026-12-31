import assert from "node:assert/strict";
import test from "node:test";
import { DesktopProcessManager } from "../src-ts/desktop-process-manager";
import * as runtime from "../src-ts/plugins/desktop-runtime";
import * as desktop from "../src-ts/plugins/desktop-launch";
import type { DesktopRecoveryRequest } from "../src-ts/plugins/desktop-runtime";

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void; reject(error: unknown): void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function request(executable = "client.exe"): DesktopRecoveryRequest<string> {
  return { executable, preferredPort: 9226, args: port => [`--remote-debugging-port=${port}`], connect: async () => { throw new Error("CDP 未开放"); }, timeoutMs: 1000, onProcess() {} };
}

test("后台串行恢复同一桌面，排队消息复用已恢复连接", async t => {
  const manager = new DesktopProcessManager();
  const host = manager.forPlugin(new AbortController().signal, () => {});
  const entered = deferred<void>();
  const resume = deferred<void>();
  let ready = false, launches = 0;
  t.mock.method(runtime, "recoverDesktop", async () => { launches++; entered.resolve(undefined); await resume.promise; ready = true; return "连接已恢复"; });
  const options = { ...request(), connect: async () => { if (!ready) throw new Error("CDP 未开放"); return "复用连接"; } };
  const first = host.recover(options);
  await entered.promise;
  const second = host.recover(options);
  resume.resolve(undefined);
  assert.deepEqual(await Promise.all([first, second]), ["连接已恢复", "复用连接"]);
  assert.equal(launches, 1);
});

test("已连接桌面不重启，明确沙盒修复才强制重启", async t => {
  const host = new DesktopProcessManager().forPlugin(new AbortController().signal, () => {});
  const recover = t.mock.method(runtime, "recoverDesktop", async () => "新连接");
  const options = { ...request(), connect: async () => "旧连接" };
  assert.equal(await host.recover(options), "旧连接");
  assert.equal(await host.recover({ ...options, forceRestart: true, preserveOtherInstances: true }), "旧连接");
  assert.equal(await host.recover({ ...options, forceRestart: true }), "新连接");
  assert.equal(recover.mock.callCount(), 1);
});

test("不同安装路径可以独立恢复，同一路径清理也必须等待恢复结束", async t => {
  const host = new DesktopProcessManager().forPlugin(new AbortController().signal, () => {});
  const entered = deferred<void>();
  const resume = deferred<void>();
  const calls: string[] = [];
  t.mock.method(runtime, "recoverDesktop", async (options: DesktopRecoveryRequest<string>) => { if (options.executable === "a.exe") { entered.resolve(undefined); await resume.promise; } calls.push(options.executable); return "已恢复"; });
  t.mock.method(runtime, "retainDesktop", async () => { calls.push("保留连接"); });
  const first = host.recover(request("a.exe"));
  await entered.promise;
  const retain = host.retain("a.exe", 9226);
  await host.recover(request("b.exe"));
  assert.deepEqual(calls, ["b.exe"]);
  resume.resolve(undefined);
  await Promise.all([first, retain]);
  assert.deepEqual(calls, ["b.exe", "a.exe", "保留连接"]);
});

test("停止排队插件后不再清理或启动，前次失败不阻塞后续恢复", async t => {
  const manager = new DesktopProcessManager();
  const controller = new AbortController();
  const firstHost = manager.forPlugin(new AbortController().signal, () => {});
  const secondHost = manager.forPlugin(controller.signal, () => {});
  const entered = deferred<void>();
  const resume = deferred<void>();
  let count = 0;
  t.mock.method(runtime, "recoverDesktop", async () => { if (++count === 1) { entered.resolve(undefined); await resume.promise; throw new Error("首次恢复失败"); } return "已恢复"; });
  const first = firstHost.recover(request());
  const firstRejected = assert.rejects(first, /首次恢复失败/);
  await entered.promise;
  const second = secondHost.recover(request());
  const secondRejected = assert.rejects(second, /已停止/);
  controller.abort(new Error("已停止"));
  resume.resolve(undefined);
  await Promise.all([firstRejected, secondRejected]);
  assert.equal(count, 1);
  await firstHost.recover(request());
  assert.equal(count, 2);
});

test("手动重启持有路径锁时可重入共享恢复流程", async t => {
  const manager = new DesktopProcessManager();
  const host = manager.forPlugin(new AbortController().signal, () => {});
  const recovered = t.mock.method(runtime, "recoverDesktop", async () => "启动后已连接");
  const result = await manager.restart("client.exe", new AbortController().signal, () => host.recover(request()));
  assert.equal(result, "启动后已连接");
  assert.equal(recovered.mock.callCount(), 1);
});

test("后台停止时取消连接探测，不继续进入清理和启动", async t => {
  const controller = new AbortController();
  const host = new DesktopProcessManager().forPlugin(controller.signal, () => {});
  const entered = deferred<void>();
  const recover = t.mock.method(runtime, "recoverDesktop", async () => "不应启动");
  const pending = host.recover({ ...request(), connect: () => { entered.resolve(undefined); return new Promise<string>(() => {}); } });
  const rejected = assert.rejects(pending, /已停止/);
  await entered.promise;
  controller.abort(new Error("已停止"));
  await rejected;
  assert.equal(recover.mock.callCount(), 0);
});

test("共享恢复失败或取消时不启动新进程，成功时登记后台归属并保留用户目录", async t => {
  const calls: string[] = [];
  const child = { pid: 12345, exitCode: null, signalCode: null, unref() {} };
  t.mock.method(desktop, "prepareDesktopPort", async () => { calls.push("清理旧实例"); return 19399; });
  t.mock.method(desktop, "launchManagedAndWait", async (file: string, args: string[], connect: () => Promise<string>, _timeout: number, onProcess: (value: typeof child) => void) => {
    calls.push("启动"); assert.equal(file, "client.exe"); assert.deepEqual(args, ["--remote-debugging-port=19399"]); onProcess(child); return connect();
  });
  const tracked: unknown[] = [];
  const host = new DesktopProcessManager().forPlugin(new AbortController().signal, value => tracked.push(value));
  let ready = false;
  const options = { ...request(), beforeLaunch: (port: number) => { assert.equal(port, 19399); calls.push("配置端口"); ready = true; }, connect: async () => { if (!ready) throw new Error("CDP 未开放"); return "已连接"; } };
  assert.equal(await host.recover(options), "已连接");
  assert.deepEqual(calls, ["清理旧实例", "配置端口", "启动"]);
  assert.deepEqual(tracked, [child]);
  t.mock.method(desktop, "prepareDesktopPort", async () => { throw new Error("旧进程拒绝退出"); });
  await assert.rejects(host.recover({ ...options, forceRestart: true }), /旧进程拒绝退出/);
  assert.deepEqual(calls, ["清理旧实例", "配置端口", "启动"]);
  const signal = AbortSignal.abort(new Error("已取消"));
  await assert.rejects(host.recover({ ...options, signal }), /已取消/);
});


test("后台桌面恢复成功后通知公共布局策略，失败或取消不通知", async t => {
  let notifications = 0;
  const controller = new AbortController();
  const host = (new DesktopProcessManager().forPlugin as any)(controller.signal, () => {}, () => { notifications++; });
  t.mock.method(runtime, "recoverDesktop", async () => { throw new Error("恢复失败"); });
  assert.equal(await host.recover({ ...request(), connect: async () => "复用连接" }), "复用连接");
  assert.equal(notifications, 1);
  await assert.rejects(host.recover(request()), /恢复失败/);
  assert.equal(notifications, 1);
  controller.abort();
  await assert.rejects(host.recover(request()));
  assert.equal(notifications, 1);
});

test("保留实例的恢复在已运行或进程归属无法确认时不终止、不启动", async t => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  let running = true;
  const host = new DesktopProcessManager().forPlugin(new AbortController().signal, () => {});
  const terminateOwned = t.mock.method(desktop, "terminateOwnedProcess", async () => {});
  const legacyCleanup = t.mock.method(desktop, "prepareDesktopPort", async () => 19399);
  const launch = t.mock.method(desktop, "launchManagedAndWait", async () => "不应启动");
  t.mock.method(desktop, "assertWindowsDesktopInteractiveAvailable", () => {});
  t.mock.method(desktop, "isWindowsExecutableRunning", async () => {
    if (!running) throw new Error("无法确认进程归属");
    return true;
  });
  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    const options = { ...request(), preserveOtherInstances: true as const, forceRestart: true };
    await assert.rejects(host.recover({ ...options, ownedProcess: { pid: 456, exitCode: null, signalCode: null, unref() {} } }), /保留已运行的桌面实例/);
    await assert.rejects(host.recover(options), /保留已运行的桌面实例/);
    running = false;
    await assert.rejects(host.recover(options), /无法确认进程归属/);
    assert.equal(terminateOwned.mock.callCount(), 0);
    assert.equal(legacyCleanup.mock.callCount(), 0);
    assert.equal(launch.mock.callCount(), 0);
  } finally { Object.defineProperty(process, "platform", platform); }
});

test("保留实例的恢复等待期间再次核验进程，并在取消后停止启动", async t => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const controller = new AbortController();
  const host = new DesktopProcessManager().forPlugin(new AbortController().signal, () => {});
  let running = false;
  let probes = 0;
  const selectPort = t.mock.method(desktop, "selectDesktopPort", async () => 19399);
  const launch = t.mock.method(desktop, "launchManagedAndWait", async (_file: string, args: string[]) => {
    assert.deepEqual(args, ["--remote-debugging-port=19399"]);
    return "已启动";
  });
  t.mock.method(desktop, "assertWindowsDesktopInteractiveAvailable", () => {});
  t.mock.method(desktop, "isWindowsExecutableRunning", async () => { probes++; return running; });
  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    const options = { ...request(), preserveOtherInstances: true as const };
    assert.equal(await host.recover(options), "已启动");
    assert.equal(probes, 2);
    await assert.rejects(host.recover({ ...options, beforeLaunch: () => { running = true; } }), /保留已运行的桌面实例/);
    running = false;
    await assert.rejects(host.recover({ ...options, signal: controller.signal, beforeLaunch: () => controller.abort(new Error("已取消恢复")) }), /已取消恢复/);
    assert.equal(selectPort.mock.callCount(), 3);
    assert.equal(launch.mock.callCount(), 1);
  } finally { Object.defineProperty(process, "platform", platform); }
});

test("后台端点恢复按地址串行启动，同一服务只执行一次启动命令", async t => {
  const host = new DesktopProcessManager().forPlugin(new AbortController().signal, () => {});
  const entered = deferred<void>(), resume = deferred<void>();
  let ready = false, starts = 0;
  t.mock.method(desktop, "runDesktopCommand", async () => { starts++; entered.resolve(); await resume.promise; ready = true; });
  const options = { endpoint: "/codex/app-server-control.sock", executable: process.execPath, args: ["daemon-start.js"], env: {}, timeoutMs: 1000,
    retryable: (error: any) => error.code === "ECONNREFUSED", connect: async () => { if (!ready) throw Object.assign(new Error("拒绝连接"), { code: "ECONNREFUSED" }); return "原生连接"; } };
  const first = host.ensureEndpoint!(options);
  await entered.promise;
  const second = host.ensureEndpoint!(options);
  resume.resolve();
  assert.deepEqual(await Promise.all([first, second]), ["原生连接", "原生连接"]);
  assert.equal(starts, 1);
});

test("端点身份错误和停止信号不能触发进程启动", async t => {
  const controller = new AbortController();
  const host = new DesktopProcessManager().forPlugin(controller.signal, () => {});
  const start = t.mock.method(desktop, "runDesktopCommand", async () => { throw new Error("不应启动"); });
  const options = { endpoint: "/codex/control.sock", executable: process.execPath, args: [], env: {}, timeoutMs: 100,
    retryable: () => false, connect: async () => { throw new Error("对端身份不符"); } };
  await assert.rejects(host.ensureEndpoint!(options), /身份不符/);
  controller.abort(new Error("后台已停止"));
  await assert.rejects(host.ensureEndpoint!(options), /后台已停止/);
  assert.equal(start.mock.callCount(), 0);
});

for (const exitCode of [null, 23]) test(`原生启动回执以端点就绪为准，失败退出立即中止：${exitCode}`, async t => {
  const host = new DesktopProcessManager().forPlugin(new AbortController().signal, () => {});
  let started = false;
  t.mock.method(desktop, "runDesktopCommand", async () => { started = true; return { pid: 1, exitCode, signalCode: null, unref() {} }; });
  const operation = host.ensureEndpoint!({ endpoint: "/codex/start.sock", executable: process.execPath, args: [], env: {}, timeoutMs: 100,
    retryable: () => true, connect: async () => { if (started && exitCode === null) return "已连接"; throw new Error("服务尚未就绪"); } });
  if (exitCode === null) assert.equal(await operation, "已连接");
  else await assert.rejects(operation, /启动命令失败（23）/);
});
