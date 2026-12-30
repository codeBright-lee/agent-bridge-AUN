import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as desktopLaunch from "../src-ts/plugins/desktop-launch";
import * as desktopRuntime from "../src-ts/plugins/desktop-runtime";
import * as workbuddyExecutable from "../src-ts/plugins/workbuddy/executable";
import { DshPlugin } from "../src-ts/plugins/dsh";
import { QwenworkPlugin } from "../src-ts/plugins/qwenwork";
import { DoubaoPlugin } from "../src-ts/plugins/doubao";
import { WorkbuddyPlugin } from "../src-ts/plugins/workbuddy";

test("桌面自动恢复区分端口超时与页面执行超时", () => {
  assert.equal(desktopRuntime.isDesktopCdpUnavailable(new Error("连接失败", { cause: new DOMException("请求超时", "TimeoutError") })), true);
  assert.equal(desktopRuntime.isDesktopCdpUnavailable(new Error("DSH CDP Runtime.evaluate 超时")), false);
});

test("桌面巡检连续标记探测失败，不执行进程恢复，并在探测成功后清除状态", async () => {
  let responsive = false, recoveries = 0, checks = 0;
  const observations: Array<[string, number]> = [];
  const watch = desktopRuntime.startDesktopRecoveryWatch({
    eligible: () => true,
    probe: async () => { checks++; if (!responsive) throw new Error("CDP 页面无响应"); },
    enqueue: (work: () => Promise<void>) => work(),
    onError: (error: unknown) => { throw error; },
    onCheck: health => { observations.push([health.status, health.consecutiveFailures]); },
  });
  try {
    await watch.check();
    await watch.check();
    assert.equal(checks, 2);
    assert.equal(recoveries, 0);
    assert.equal(watch.health.status, "degraded");
    assert.equal(watch.health.consecutiveFailures, 2);
    assert.equal(watch.health.lastError, "CDP 页面无响应");
    responsive = true;
    await watch.check();
    assert.equal(watch.health.status, "ready");
    assert.equal(watch.health.consecutiveFailures, 0);
    assert.equal(watch.health.lastError, undefined);
    assert.deepEqual(observations, [["degraded", 1], ["degraded", 2], ["ready", 0]]);
    assert.equal(recoveries, 0);
  } finally { await watch.stop(); }
});

test("探活汇总按北京时间统计两个日志文件中的探测次数和连续失败", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-cdp-health-"));
  const active = join(root, "mab.log"), archive = join(root, "mab.log.1");
  const before = Date.parse("2026-12-30T23:59:00+08:00"), after = before + 60_000;
  const line = (lastCheckedAt: number, status: string, consecutiveFailures: number) => JSON.stringify({
    message: "桌面 CDP 探活", source: "workbuddy", fields: { lastCheckedAt, status, consecutiveFailures },
  });
  try {
    await writeFile(archive, line(before, "degraded", 1) + "\n");
    const failure = line(after, "degraded", 2);
    await writeFile(active, [failure, failure.replace('"workbuddy"', '"aba"'), line(after + 60_000, "ready", 0), ""].join("\n"));
    const result = JSON.parse(execFileSync(process.execPath, ["scripts/desktop-cdp-health.mjs", active, archive], { encoding: "utf8" }));
    assert.deepEqual(result, [
      { date: "2026-12-30", pluginId: "workbuddy", checks: 1, failures: 1, maxConsecutiveFailures: 1, lastCheckedAt: before, lastStatus: "degraded" },
      { date: "2026-12-31", pluginId: "workbuddy", checks: 2, failures: 1, maxConsecutiveFailures: 2, lastCheckedAt: after + 60_000, lastStatus: "ready" },
    ]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

for (const id of ["dsh", "qwenwork", "doubao", "workbuddy"] as const) {
  test(`${id} 后台只标记 CDP 离线，下一次用户请求才按需恢复`, async t => {
    let connected = false, recoveries = 0, retains = 0, connectionError = "ECONNREFUSED";
    const client: any = {
      connect: async () => { if (!connected) throw Object.assign(new Error(connectionError), { code: connectionError }); },
      close: () => { connected = false; }, connected: () => connected,
      healthCheck: async () => { if (!connected) throw new Error("CDP 未连接"); },
      setPort() {}, activeSession: async () => "session",
    };
    t.mock.method(desktopLaunch, "findWindowsExecutable", async () => "desktop.exe");
    t.mock.method(desktopLaunch, "terminateWindowsDesktop", async () => []);
    t.mock.method(workbuddyExecutable, "findExecutable", () => "desktop.exe");
    const plugin: any = id === "dsh" ? new DshPlugin({ client }) : id === "qwenwork" ? new QwenworkPlugin({ client, httpPort: 0 }) : id === "doubao" ? new DoubaoPlugin(client) : new WorkbuddyPlugin({ client });
    const logger = { info() {}, warn() {}, error() {} };
    const config = { transport: "cdp", dailyPoints: false, autoStart: true };
    await plugin.activate({ config, logger, desktopStartup: "connect-only", desktop: {
      supportsAsyncLaunch: true,
      recover: async (request: any) => { recoveries++; await request.beforeLaunch?.(9226); connected = true; await request.connect(); },
      retain: async () => { retains++; },
    } });
    const originalPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    if (id === "dsh" || id === "workbuddy") plugin.options.client = undefined;
    else plugin.injectedClient = undefined;
    try {
      await plugin.recoveryWatch.check();
      assert.equal(recoveries, 0);
      assert.equal(plugin.recoveryWatch.health.status, "degraded");
      await plugin.recoveryWatch.check();
      assert.equal(recoveries, 0);
      assert.equal(plugin.recoveryWatch.health.consecutiveFailures, 2);
      assert.equal(plugin.recoveryWatch.health.status, "degraded");
      assert.equal(retains, 0);
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
      await plugin.deactivate("stop");
    }
  });
}

test("停用巡检会等待在途只读检测", async () => {
  let finishDetection!: (value: boolean) => void;
  let recoveries = 0;
  const watch = desktopRuntime.startDesktopRecoveryWatch({
    eligible: () => true,
    probe: () => new Promise<void>((resolve, reject) => { finishDetection = value => value ? resolve() : reject(new Error("检测失败")); }),
    enqueue: (work: () => Promise<void>) => work(),
    onError: () => undefined,
  });
  const checking = watch.check();
  while (!finishDetection) await new Promise<void>(resolve => setImmediate(resolve));
  const stopped = watch.stop();
  finishDetection(true);
  await Promise.all([checking, stopped]);
  assert.equal(recoveries, 0);
});
