import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { Journal, paths, saveJson } from "../installer/node/common";
import { WindowsBridge } from "../installer/node/windows";

const modulePath = "../installer/node/npm-install";
async function fixture() {
  assert.ok(process.env.TMPDIR);
  const root = await mkdtemp(join(process.env.TMPDIR, "npm-installer-"));
  const context = paths(join(root, "installed"), { USERPROFILE: root, LOCALAPPDATA: join(root, "Local"), APPDATA: join(root, "Roaming"), TMPDIR: root });
  const source = join(root, "skill", "scripts");
  await mkdir(source, { recursive: true });
  await writeFile(join(source, "windows-host.exe"), "系统辅助程序测试文件");
  await saveJson(join(source, "install-source.json"), { installerVersion: "1.0.112", sourceCommit: "a".repeat(40), nativeSha256: createHash("sha256").update("系统辅助程序测试文件").digest("hex") });
  await saveJson(join(context.install, "app", "package.json"), { preserved: true });
  return { root, context, source, close: () => rm(root, { recursive: true, force: true }) };
}

test("npm 安装支持自身 Owner 默认值及明确的管理员和桌面选择", () => {
  const { npmInstallOptions } = require(modulePath);
  assert.equal(npmInstallOptions(["--owner", "owner.agentid.cn"]).ownerAid, "owner.agentid.cn");
  assert.equal(npmInstallOptions(["--preview"]).preview, true);
  assert.equal(npmInstallOptions([]).ownerAid, undefined);
  assert.equal(npmInstallOptions([]).noDesktopRestart, false);
  assert.equal(npmInstallOptions(["--no-desktop-restart"]).noDesktopRestart, true);
  const chosen = npmInstallOptions(["--aid", "admin.agentid.cn", "--bind", "qwenwork=existing.agentid.cn", "--create", "workbuddy=new.agentid.cn", "--skip", "doubao"]);
  assert.equal(chosen.bridgeAid, "admin.agentid.cn");
  assert.deepEqual(chosen.agents, { qwenwork: { mode: "bind", aid: "existing.agentid.cn" }, workbuddy: { mode: "create", aid: "new.agentid.cn" }, doubao: { mode: "skip" } });
  assert.throws(() => npmInstallOptions(["--bind", "workbuddy=one.agentid.cn", "--skip", "workbuddy"]), /重复/);
  assert.throws(() => npmInstallOptions(["--owner", "--no-autostart"]), /Owner/);
  assert.throws(() => npmInstallOptions(["--owner", "owner.agentid.cn", "--unknown"]), /不支持/);
});

test("MSI 在线切换只替换后台与运行清单，运行时和工具保持原文件", async () => {
  const { switchNpmPayload } = require(modulePath);
  const f = await fixture();
  try {
    for (const name of ["runtime", "node"]) { await mkdir(join(f.context.install, name), { recursive: true }); await writeFile(join(f.context.install, name, "keep"), "MSI 文件"); }
    await writeFile(join(f.context.install, "windows-host.exe"), "MSI helper");
    await saveJson(join(f.context.install, "install-source.json"), { packaging: "msi-online" });
    const payload = join(f.root, "download");
    await saveJson(join(payload, "app", "package.json"), { downloaded: true });
    await saveJson(join(payload, "bundle.json"), { version: "1.0.108" });
    const api = { healthy: true };
    assert.equal(await switchNpmPayload(f.context, payload, { async stop() {}, async install() { return api; } }, false), api);
    assert.equal(await readFile(join(f.context.install, "runtime", "keep"), "utf8"), "MSI 文件");
    assert.equal(await readFile(join(f.context.install, "node", "keep"), "utf8"), "MSI 文件");
    assert.equal(await readFile(join(f.context.install, "windows-host.exe"), "utf8"), "MSI helper");
    assert.equal(JSON.parse(await readFile(join(f.context.install, "app", "package.json"), "utf8")).downloaded, true);
  } finally { await f.close(); }
});

test("备份旧载荷失败时恢复后台且不改原文件", async t => {
  const fs = require("node:fs/promises"), originalCp = fs.cp;
  const { switchNpmPayload } = require(modulePath), f = await fixture();
  try {
    await saveJson(join(f.context.install, "install-source.json"), { packaging: "msi-online" });
    const payload = join(f.root, "download");
    await saveJson(join(payload, "app", "package.json"), { downloaded: true });
    await saveJson(join(payload, "bundle.json"), { version: "1.0.108" });
    t.mock.method(fs, "cp", async (from: string, to: string, options: unknown) => {
      if (from === join(f.context.install, "app")) throw new Error("备份磁盘空间不足");
      return originalCp(from, to, options);
    });
    let restored = 0;
    const worker = { async stop() {}, async start() { restored++; return {}; }, async install() { assert.fail("备份失败不得启动新后台"); } };
    await assert.rejects(switchNpmPayload(f.context, payload, worker, false), /备份磁盘空间不足/);
    assert.equal(restored, 1);
    assert.deepEqual(JSON.parse(await readFile(join(f.context.install, "app", "package.json"), "utf8")), { preserved: true });
  } finally { t.mock.restoreAll(); await f.close(); }
});

test("新后台复制中途失败时清除部分文件并恢复完整旧载荷", async t => {
  const fs = require("node:fs/promises"), originalCp = fs.cp;
  const { switchNpmPayload } = require(modulePath), f = await fixture();
  try {
    await saveJson(join(f.context.install, "install-source.json"), { packaging: "msi-online" });
    const payload = join(f.root, "download");
    await saveJson(join(payload, "app", "package.json"), { downloaded: true });
    await saveJson(join(payload, "bundle.json"), { version: "1.0.108" });
    t.mock.method(fs, "cp", async (from: string, to: string, options: unknown) => {
      if (from === join(payload, "app")) {
        await saveJson(join(to, "partial.json"), { partial: true });
        throw new Error("复制中断");
      }
      return originalCp(from, to, options);
    });
    let recoveries = 0;
    const worker = { async stop() {}, async start() { recoveries++; return {}; }, async install() { assert.fail("不完整载荷不能启动"); } };
    await assert.rejects(switchNpmPayload(f.context, payload, worker, false), /已恢复原载荷/);
    assert.equal(recoveries, 1);
    assert.deepEqual(JSON.parse(await readFile(join(f.context.install, "app", "package.json"), "utf8")), { preserved: true });
    await assert.rejects(readFile(join(f.context.install, "app", "partial.json")), { code: "ENOENT" });
  } finally { t.mock.restoreAll(); await f.close(); }
});

for (const code of ["EBUSY", "EPERM"]) for (const healthy of [true, false]) {
  test(`在线安装发布目录持续占用（${code}）时仍可${healthy ? "升级" : "回滚"}`, async t => {
    const fs = require("node:fs/promises"), originalRm = fs.rm;
    const { switchNpmPayload } = require(modulePath), f = await fixture();
    const directory = join(f.context.install, "app", "dist", "src-ts");
    try {
      await saveJson(join(f.context.install, "install-source.json"), { packaging: "msi-online" });
      await mkdir(directory, { recursive: true }); await writeFile(join(directory, "obsolete.js"), "旧发布文件");
      const payload = join(f.root, "download");
      await saveJson(join(payload, "app", "package.json"), { downloaded: true });
      await saveJson(join(payload, "bundle.json"), { version: "1.0.108" });
      let locks = 0, recoveries = 0;
      t.mock.method(fs, "rm", async (target: string, options: unknown) => {
        if ([join(f.context.install, "app"), directory].includes(String(target))) {
          locks++; throw Object.assign(new Error("办公客户端持续持有工作目录"), { code });
        }
        return originalRm(target, options);
      });
      const api = { healthy: true };
      const worker = { async stop() {}, async start() { recoveries++; return api; }, async install() { return api; } };
      const update = switchNpmPayload(f.context, payload, worker, false, worker, async () => { if (!healthy) throw new Error("健康检查失败"); });
      if (healthy) assert.equal(await update, api);
      else await assert.rejects(update, /已恢复原载荷/);
      assert.ok(locks > 0, "必须走持续目录占用分支");
      assert.equal(recoveries, healthy ? 0 : 1);
      assert.deepEqual(JSON.parse(await readFile(join(f.context.install, "app", "package.json"), "utf8")), healthy ? { downloaded: true } : { preserved: true });
      if (healthy) await assert.rejects(readFile(join(directory, "obsolete.js")), { code: "ENOENT" });
      else assert.equal(await readFile(join(directory, "obsolete.js"), "utf8"), "旧发布文件");
    } finally { t.mock.restoreAll(); await f.close(); }
  });
}

for (const healthy of [true, false]) {
  test(`Windows 在线安装在子进程持续持有工作目录时${healthy ? "升级" : "回滚"}`, { skip: process.platform !== "win32" }, async t => {
    const { switchNpmPayload } = require(modulePath), f = await fixture();
    const directory = join(f.context.install, "app", "dist", "src-ts");
    await mkdir(directory, { recursive: true }); await writeFile(join(directory, "obsolete.js"), "旧发布文件");
    const child = spawn(process.execPath, ["-e", "process.stdout.write('ready');setInterval(()=>{},1000)"], { cwd: directory, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    t.after(async () => { const exited = new Promise<void>(done => child.once("exit", () => done())); child.kill(); await exited; await f.close(); });
    await new Promise<void>((done, fail) => { child.stdout!.once("data", () => done()); child.once("error", fail); });
    await saveJson(join(f.context.install, "install-source.json"), { packaging: "msi-online" });
    const payload = join(f.root, "download");
    await saveJson(join(payload, "app", "package.json"), { downloaded: true });
    await saveJson(join(payload, "bundle.json"), { version: "1.0.108" });
    const worker = { async stop() {}, async start() { return {}; }, async install() { return {}; } };
    const update = switchNpmPayload(f.context, payload, worker, false, worker, async () => { if (!healthy) throw new Error("健康检查失败"); });
    if (healthy) await update; else await assert.rejects(update, /已恢复原载荷/);
    assert.equal(child.exitCode, null, "不能结束持有工作目录的客户端");
    assert.deepEqual(JSON.parse(await readFile(join(f.context.install, "app", "package.json"), "utf8")), healthy ? { downloaded: true } : { preserved: true });
    if (healthy) await assert.rejects(readFile(join(directory, "obsolete.js")), { code: "ENOENT" });
    else assert.equal(await readFile(join(directory, "obsolete.js"), "utf8"), "旧发布文件");
  });
}

test("旧宿主仍被安装任务使用时升级成功，后续保活只清理已完成备份", async t => {
  const fs = require("node:fs/promises"), originalRm = fs.rm;
  const { switchNpmPayload } = require(modulePath), f = await fixture();
  try {
    await writeFile(join(f.context.install, "windows-host.exe"), "旧宿主");
    const payload = join(f.root, "download");
    for (const name of ["app", "runtime", "node"]) await mkdir(join(payload, name), { recursive: true });
    for (const name of ["windows-host.exe", "bundle.json"]) await writeFile(join(payload, name), "新版");
    t.mock.method(fs, "rm", async (target: string, options: unknown) => {
      if (/\.npm-(?:rollback|cleanup)-[^\\/]+$/.test(String(target))) throw Object.assign(new Error("旧宿主正在等待安装任务退出"), { code: "EPERM" });
      return originalRm(target, options);
    });
    const api = { healthy: true }, worker = { async stop() {}, async start() { return api; }, async install() { return api; } };
    assert.equal(await switchNpmPayload(f.context, payload, worker, false), api);
    const pending = (await readdir(f.context.install)).find(name => name.startsWith(".npm-cleanup-"));
    assert.ok(pending);
    assert.equal(await readFile(join(f.context.install, pending, "windows-host.exe"), "utf8"), "旧宿主");
    t.mock.restoreAll();
    const recovery = join(f.context.install, ".npm-rollback-ABC123");
    await saveJson(join(recovery, "keep.json"), { neededForRecovery: true });
    class HealthyBridge extends WindowsBridge {
      async taskXml() { return undefined; }
      async backendStopped() { return false; }
      async address() { return { pid: 1, port: 1234 }; }
    }
    assert.ok(await new HealthyBridge(f.context, new Journal(f.context)).ensureRunning());
    assert.ok(!(await readdir(f.context.install)).includes(pending));
    assert.equal(await readFile(join(f.context.install, "windows-host.exe"), "utf8"), "新版");
    assert.deepEqual(JSON.parse(await readFile(join(recovery, "keep.json"), "utf8")), { neededForRecovery: true });
  } finally { t.mock.restoreAll(); await f.close(); }
});

test("Windows 安装宿主仍在运行时完成升级，退出后清除旧宿主", { skip: process.platform !== "win32" }, async t => {
  const { switchNpmPayload } = require(modulePath), { cleanupRetiredNpmPayloads } = require("../installer/node/common"), f = await fixture();
  const host = join(f.context.install, "windows-host.exe");
  await cp(process.execPath, host);
  const child = spawn(host, ["-e", "process.stdout.write('ready');setInterval(()=>{},1000)"], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  const exited = new Promise<void>(done => child.once("exit", () => done()));
  t.after(async () => { if (child.exitCode === null) child.kill(); await exited; await f.close(); });
  await new Promise<void>((done, fail) => { child.stdout!.once("data", () => done()); child.once("error", fail); });
  const payload = join(f.root, "download");
  for (const name of ["app", "runtime", "node"]) await mkdir(join(payload, name), { recursive: true });
  for (const name of ["windows-host.exe", "bundle.json"]) await writeFile(join(payload, name), "新版");
  const api = {}, worker = { async stop() {}, async start() { return api; }, async install() { return api; } };
  assert.equal(await switchNpmPayload(f.context, payload, worker, false), api);
  assert.equal(child.exitCode, null);
  const pending = (await readdir(f.context.install)).filter(name => name.startsWith(".npm-cleanup-"));
  assert.equal(pending.length, 1);
  child.kill(); await exited;
  assert.deepEqual(await cleanupRetiredNpmPayloads(f.context), []);
  assert.ok(!(await readdir(f.context.install)).some(name => name.startsWith(".npm-cleanup-")));
  assert.equal(await readFile(host, "utf8"), "新版");
});

test("预检在停止后台前拒绝改变原管理员 AID", async () => {
  const { checkNpmInstall } = require(modulePath);
  const f = await fixture();
  try {
    await saveJson(join(f.context.state, "installer-onboarding.json"), { schemaVersion: 1, ownerAid: "owner.agentid.cn", bridgeAid: "bridge.agentid.cn", agents: {} });
    await assert.rejects(checkNpmInstall(f.context, f.source, undefined, "other.agentid.cn"), /管理员/);
  } finally { await f.close(); }
});

test("旧安装进度省略 mode 时仍按新建解释，预检拒绝改成绑定", async () => {
  const { checkSetupProgress } = require(modulePath), f = await fixture();
  try {
    await saveJson(join(f.context.state, "installer-onboarding.json"), { schemaVersion: 1, ownerAid: "owner.agentid.cn", bridgeAid: "bridge.agentid.cn", agents: { workbuddy: { aid: "wb.agentid.cn", status: "created" } } });
    await assert.rejects(checkSetupProgress(f.context, { agents: { workbuddy: { mode: "bind", aid: "wb.agentid.cn" } } }), /原进度/);
    await checkSetupProgress(f.context, { agents: { workbuddy: { mode: "create", aid: "wb.agentid.cn" } } });
  } finally { await f.close(); }
});

test("Skill 预检拒绝覆盖旧离线 MSI 管理的运行时", async () => {
  const { checkNpmInstall } = require(modulePath), f = await fixture();
  try {
    await saveJson(join(f.context.install, "bundle.json"), { version: "1.0.107", installerVersion: "1.0.112", sourceCommit: "a".repeat(40) });
    await assert.rejects(checkNpmInstall(f.context, f.source), /旧版 MSI/);
    await saveJson(join(f.context.install, "install-source.json"), { packaging: "msi-online" });
    await checkNpmInstall(f.context, f.source);
  } finally { await f.close(); }
});

test("旧 MSI 移除后台后从升级备份恢复，不触碰新 MSI 的工具", async () => {
  const { restoreMsiUpgrade } = require("../installer/node/common"), f = await fixture();
  try {
    const backup = join(f.context.install, ".msi-upgrade");
    await saveJson(join(backup, "bundle.json"), { version: "1.0.107", installerVersion: "1.0.112", sourceCommit: "a".repeat(40) });
    await saveJson(join(backup, "app", "node_modules", "agent-bridge-aun", "package.json"), { name: "agent-bridge-aun", version: "1.0.107" });
    await mkdir(join(backup, "app", "node_modules", "agent-bridge-aun", "dist", "src-ts"), { recursive: true });
    await writeFile(join(backup, "app", "node_modules", "agent-bridge-aun", "dist", "src-ts", "cli.js"), "原后台");
    await writeFile(join(f.context.install, "windows-host.exe"), "新 MSI 工具");
    assert.equal(await restoreMsiUpgrade(f.context), true);
    assert.equal(await readFile(f.context.cli, "utf8"), "原后台");
    assert.equal(await readFile(join(f.context.install, "windows-host.exe"), "utf8"), "新 MSI 工具");
    assert.equal(await restoreMsiUpgrade(f.context), false);
  } finally { await f.close(); }
});

test("在线下载失败恢复已被 MSI 停止的原后台，已运行时不重启", async () => {
  const { resumeNpmBackend } = require(modulePath), f = await fixture();
  try {
    await mkdir(join(f.context.cli, ".."), { recursive: true });
    await writeFile(f.context.cli, "原后台");
    await saveJson(join(f.context.install, "bundle.json"), { version: "1.0.107" });
    let running = false, starts = 0;
    const worker = { async address() { return running ? { pid: 1, port: 1234 } : undefined; }, async install() { starts++; running = true; } };
    await resumeNpmBackend(f.context, worker, false);
    await resumeNpmBackend(f.context, worker, false);
    assert.equal(starts, 1);
  } finally { await f.close(); }
});

test("取消新版本启动后，回滚使用不受取消信号影响的恢复入口", async () => {
  const { switchNpmPayload } = require(modulePath), f = await fixture();
  try {
    await saveJson(join(f.context.install, "install-source.json"), { packaging: "msi-online" });
    const payload = join(f.root, "download");
    await saveJson(join(payload, "app", "package.json"), { downloaded: true });
    await saveJson(join(payload, "bundle.json"), { version: "1.0.108" });
    let resumed = 0;
    const worker = { async stop() {}, async start() { assert.fail("新后台启动失败时不能启动原后台入口"); }, async install() { throw new Error("用户取消启动"); } };
    const recovery = { async stop() {}, async start() { resumed++; return {}; }, async install() { assert.fail("回滚不能重新登记全局命令"); } };
    await assert.rejects(switchNpmPayload(f.context, payload, worker, false, recovery), /已恢复/);
    assert.equal(resumed, 1);
    assert.equal(JSON.parse(await readFile(join(f.context.install, "app", "package.json"), "utf8")).preserved, true);
  } finally { await f.close(); }
});

test("MSI 卸载清除在线后台文件，保留由 MSI 管理的运行时和工具", async () => {
  const f = await fixture(), previous = process.env.APPDATA;
  process.env.APPDATA = join(f.root, "Roaming");
  const stopCalls: unknown[][] = [];
  try {
    await saveJson(join(f.context.install, "install-source.json"), { packaging: "msi-online" });
    await saveJson(join(f.context.install, "bundle.json"), { version: "1.0.108" });
    await saveJson(join(f.context.install, "app", "node_modules", "agent-bridge-aun", "package.json"), { name: "agent-bridge-aun", version: "1.0.108" });
    await writeFile(join(f.context.install, "windows-host.exe"), "MSI helper");
    const { Journal } = require("../installer/node/common");
    class FixtureBridge extends WindowsBridge { async stop(...args: unknown[]) { stopCalls.push(args); } async processes() { return []; } async address() { return undefined; } }
    await new FixtureBridge(f.context, new Journal(f.context)).uninstall(false, false);
    assert.deepEqual(stopCalls, [[true, undefined, true]], "卸载应结束后台，但跳过会退出桌面 Agent 的正常关闭接口");
    await assert.rejects(readFile(join(f.context.install, "app", "package.json")), { code: "ENOENT" });
    await assert.rejects(readFile(join(f.context.install, "bundle.json")), { code: "ENOENT" });
    assert.equal(await readFile(join(f.context.install, "windows-host.exe"), "utf8"), "MSI helper");
  } finally { if (previous === undefined) delete process.env.APPDATA; else process.env.APPDATA = previous; await f.close(); }
});

test("旧 MSI 升级后尚未进入在线向导也可卸载并清理已核验备份", async () => {
  const f = await fixture(), previous = process.env.APPDATA;
  process.env.APPDATA = join(f.root, "Roaming");
  try {
    await saveJson(join(f.context.install, "install-source.json"), { packaging: "msi-online" });
    const backup = join(f.context.install, ".msi-upgrade"), pkg = join(backup, "app", "node_modules", "agent-bridge-aun");
    await saveJson(join(backup, "bundle.json"), { version: "1.0.107", sourceCommit: "a".repeat(40) });
    await saveJson(join(pkg, "package.json"), { name: "agent-bridge-aun", version: "1.0.107" });
    await mkdir(join(pkg, "dist", "src-ts"), { recursive: true });
    await writeFile(join(pkg, "dist", "src-ts", "cli.js"), "原后台");
    const { Journal } = require("../installer/node/common");
    class FixtureBridge extends WindowsBridge { async stop() {} async processes() { return []; } async address() { return undefined; } }
    await new FixtureBridge(f.context, new Journal(f.context)).uninstall(false, false);
    assert.ok(!(await readdir(f.context.install)).includes(".msi-upgrade"));
    assert.ok(!(await readdir(f.context.install)).includes("app"));
  } finally { if (previous === undefined) delete process.env.APPDATA; else process.env.APPDATA = previous; await f.close(); }
});

test("npm 安装跳过原本失败的桌面插件，继续其它更新且不触发停止或重启", async () => {
  const { updatePlugins } = require(modulePath);
  const calls: string[] = [];
  const api = { async request(path: string) {
    calls.push(path);
    if (path === "/api/versions/check") return { versions: [{ packageName: "agent-bridge-zcode", state: "update-available", latestVersion: "1.0.23" }, { packageName: "agent-bridge-chatgpt", state: "update-available", latestVersion: "1.0.20" }, { packageName: "agent-bridge-workbuddy", state: "update-available", latestVersion: "1.1.50" }] };
    if (path === "/api/plugins") return { plugins: [{ id: "zcode", packageName: "agent-bridge-zcode", status: "failed" }, { id: "chatgpt", packageName: "agent-bridge-chatgpt", status: "starting" }, { id: "workbuddy", packageName: "agent-bridge-workbuddy", status: "ready" }] };
    if (path.startsWith("/api/plugins/zcode/")) throw new Error("本轮不应操作失败的 ZCode");
    return { ok: true };
  } };
  await updatePlugins(api, { status() {} });
  assert.ok(!calls.some(path => path.startsWith("/api/plugins/zcode/")));
  assert.ok(!calls.some(path => path.startsWith("/api/plugins/chatgpt/")));
  assert.ok(calls.includes("/api/plugins/workbuddy/update"));
  assert.ok(!calls.includes("/api/plugins/workbuddy/stop"), "正常 WorkBuddy 保持原热更新流程");
});

test("npm 下载失败不停止旧后台、不覆盖安装文件，并清除暂存目录", async () => {
  const { prepareNpmPackage } = require(modulePath);
  const f = await fixture();
  const calls: string[][] = [];
  try {
    await assert.rejects(prepareNpmPackage(f.context, async (argv: string[]) => { calls.push(argv); throw new Error("npm 网络不可用"); }), /npm 网络不可用/);
    assert.deepEqual(JSON.parse(await readFile(join(f.context.install, "app", "package.json"), "utf8")), { preserved: true });
    assert.ok(calls[0].includes("agent-bridge-aun@latest"));
    assert.ok(calls[0].includes("--registry=https://registry.npmjs.org"));
    const target = calls[0][calls[0].indexOf("--prefix") + 1];
    assert.ok(target.startsWith(f.context.install), "暂存必须位于安装目录同卷，避免切换时跨卷移动失败");
    await assert.rejects(readFile(join(target, "package.json")), { code: "ENOENT" });
  } finally { await f.close(); }
});

test("后台下载前显示实际 npm 参数，包含暂存目录和 latest", async () => {
  const { prepareNpmPackage } = require(modulePath), f = await fixture();
  const messages: string[] = [];
  try {
    await assert.rejects(prepareNpmPackage(f.context, async (argv: string[]) => {
      assert.equal(messages.length, 1, "启动下载前应显示命令");
      assert.ok(messages[0].startsWith("执行下载命令：npm install --prefix "));
      assert.ok(messages[0].includes(argv[argv.indexOf("--prefix") + 1]));
      for (const arg of argv.filter(value => value.startsWith("--") || value.includes("@"))) assert.ok(messages[0].includes(arg), arg);
      assert.doesNotMatch(messages[0], / install -g /);
      throw new Error("模拟下载失败");
    }, { status: (message: string) => messages.push(message) }), /模拟下载失败/);
  } finally { await f.close(); }
});

test("插件下载安装在等待期间显示后台实际命令，失败时显示 npm 原因", async () => {
  const { requestPluginPackage } = require("../installer/node/common");
  const messages: string[] = [];
  const command = 'npm install --prefix "C:\\用户目录\\下载目录" --no-save --ignore-scripts --registry=https://registry.npmjs.org agent-bridge-doubao@1.0.71';
  let downloaded = false;
  const api = { async request(path: string, method?: string, _body?: unknown, timeout?: number) {
    if (path.startsWith("/api/logs?")) return { logs: [{ level: "info", fields: { command } }] };
    downloaded = true;
    assert.equal(method, "POST");
    assert.equal(timeout, 600_000);
    throw new Error("npm error 404 Not Found");
  } };
  await assert.rejects(requestPluginPackage(api, { status: (message: string) => messages.push(message) }, "/api/plugins/doubao/update", { packageName: "agent-bridge-doubao", version: "1.0.71" }), /404/);
  assert.equal(downloaded, true);
  assert.ok(messages.includes(`执行下载命令：${command}`));
  assert.ok(messages.some(message => message.includes("404 Not Found")));
});

test("后台日志接口不可用时不阻断插件下载安装", async () => {
  const { requestPluginPackage } = require("../installer/node/common");
  const api = { async request(path: string) {
    if (path.startsWith("/api/logs?")) throw new Error("旧后台日志接口不可用");
    return { ok: true };
  } };
  assert.deepEqual(await requestPluginPackage(api, { status() {} }, "/api/plugins/install", { packageName: "agent-bridge-doubao" }), { ok: true });
});

test("插件下载未结束时持续展示命令，结束后停止轮询且不重复输出", async () => {
  const { requestPluginPackage } = require("../installer/node/common");
  const messages: string[] = [];
  let finish!: (value: unknown) => void, observed!: () => void, reads = 0;
  const pending = new Promise(resolve => { finish = resolve; });
  const displayed = new Promise<void>(resolve => { observed = resolve; });
  const command = "npm install --prefix C:\\download agent-bridge-doubao@1.0.71";
  const api = { async request(path: string) {
    if (!path.startsWith("/api/logs?")) return pending;
    reads++;
    return { logs: [{ fields: { command } }] };
  } };
  const task = requestPluginPackage(api, { status(message: string) { messages.push(message); observed(); } }, "/api/plugins/doubao/update", { packageName: "agent-bridge-doubao", version: "1.0.71" });
  try {
    await Promise.race([displayed, new Promise((_resolve, reject) => { const timer = setTimeout(() => reject(new Error("下载未完成时没有展示命令")), 3000); timer.unref(); })]);
    assert.equal(reads, 1);
    assert.deepEqual(messages, [`执行下载命令：${command}`]);
  } finally { finish({ ok: true }); await task; }
  assert.equal(reads, 2);
  assert.equal(messages.length, 1);
});

test("已有插件查询或升级失败仍继续其它更新，并返回失败清单", async () => {
  const { updatePlugins } = require(modulePath);
  const updated: string[] = [];
  const updateRequests: Array<{ path: string; body: any }> = [];
  const api = { async request(path: string, _method?: string, body?: any) {
    if (path.startsWith("/api/logs?")) return { logs: [] };
    if (path === "/api/versions/check") return { versions: [
      { packageName: "agent-bridge-zcode", state: "error", error: "版本查询失败" },
      ...["qwenwork", "workbuddy"].map(id => ({ packageName: "agent-bridge-" + id, state: "update-available", latestVersion: "1.0.2" })),
    ] };
    if (path === "/api/plugins") return { plugins: ["zcode", "qwenwork", "workbuddy"].map(id => ({ id, packageName: "agent-bridge-" + id, status: "ready" })) };
    if (path === "/api/plugins/qwenwork/update") throw new Error("下载失败");
    updateRequests.push({ path, body });
    updated.push(path); return {};
  } };
  const failures = await updatePlugins(api, { status() {} });
  assert.deepEqual(updated, ["/api/plugins/workbuddy/update"]);
  assert.equal(failures.length, 2);
  assert.match(failures.join("\n"), /zcode.*版本查询失败/);
  assert.match(failures.join("\n"), /qwenwork.*下载失败/);
  assert.deepEqual(updateRequests, [{ path: "/api/plugins/workbuddy/update", body: { packageName: "agent-bridge-workbuddy", version: "1.0.2" } }], "安装后按后台查询到的 registry 最新版本更新插件");
});

test("插件单项重试重新查询最新版本，只更新选中失败插件", async () => {
  const { updatePlugins } = require(modulePath), updates: any[] = [], steps: any[] = [];
  const api = { async request(path: string, _method?: string, body?: any) {
    if (path === "/api/versions/check") return { versions: ["doubao", "workbuddy"].map(id => ({ packageName: `agent-bridge-${id}`, state: "update-available", latestVersion: "1.0.99" })) };
    if (path === "/api/plugins") return { plugins: ["doubao", "workbuddy"].map(id => ({ id, packageName: `agent-bridge-${id}`, status: id === "doubao" ? "failed" : "ready" })) };
    if (path.endsWith("/update")) updates.push({ path, body });
    return {};
  } };
  const failures = await updatePlugins(api, { status() {}, progress(step: any) { steps.push(step); } }, "doubao");
  assert.deepEqual(failures, []);
  assert.deepEqual(updates, [{ path: "/api/plugins/doubao/update", body: { packageName: "agent-bridge-doubao", version: "1.0.99" } }]);
  assert.equal(steps.at(-1).id, "plugin-update:doubao"); assert.equal(steps.at(-1).status, "done");
});

test("插件单项重试的版本缺失不能误报成功", async () => {
  const { updatePlugins } = require(modulePath), steps: any[] = [];
  const api = { async request(path: string) { return path === "/api/versions/check" ? { versions: [] } : { plugins: [{ id: "doubao", packageName: "agent-bridge-doubao", status: "ready" }] }; } };
  const failures = await updatePlugins(api, { status() {}, progress(step: any) { steps.push(step); } }, "doubao");
  assert.equal(failures.length, 1); assert.equal(steps.at(-1).status, "failed");
});

test("插件未发布不能被单项重试或批量更新误报为 latest", async () => {
  const { updatePlugins } = require(modulePath);
  for (const onlyId of [undefined, "aun"]) {
    const steps: any[] = [];
    const api = { async request(path: string) {
      return path === "/api/versions/check" ? { versions: [{ packageName: "agent-bridge-auncore", state: "unpublished" }] }
        : { plugins: [{ id: "aun", packageName: "agent-bridge-auncore", status: "ready" }] };
    } };
    const failures = await updatePlugins(api, { status() {}, progress(step: any) { steps.push(step); } }, onlyId);
    assert.equal(failures.length, 1); assert.equal(steps.at(-1).status, "failed");
    assert.match(steps.at(-1).error, /未发布|无法访问/);
  }
});


test("安装进度或 Agent 清单异常时预检拒绝且不改写原进度", async () => {
  const { checkNpmInstall } = require(modulePath);
  const f = await fixture();
  try {
    const file = join(f.context.state, "installer-onboarding.json");
    const valid = { schemaVersion: 1, ownerAid: "owner.agentid.cn", bridgeAid: "bridge.agentid.cn", agents: {} };
    const invalid = [null, false, 0, "", ...["invalid", 1, true, [], null].map(agents => ({ ...valid, agents })),
      { ...valid, agents: { workbuddy: { aid: "wb.agentid.cn" } } }, { ...valid, ownerAid: ["owner.agentid.cn"] }];
    for (const previous of invalid) {
      await saveJson(file, previous);
      await assert.rejects(checkNpmInstall(f.context, f.source, "owner.agentid.cn"), /进度文件无效/);
      assert.deepEqual(JSON.parse(await readFile(file, "utf8")), previous);
    }
  } finally { await f.close(); }
});

test("npm 下载产物必须匹配后台名称、入口和内置清单", async () => {
  const { prepareNpmPackage } = require(modulePath);
  const f = await fixture();
  try {
    const download = async (argv: string[]) => {
      const root = join(argv[argv.indexOf("--prefix") + 1], "node_modules", "agent-bridge-aun");
      await saveJson(join(root, "package.json"), { name: "other-package", version: "1.0.101" });
      return "";
    };
    await assert.rejects(prepareNpmPackage(f.context, download), /后台包/);
  } finally { await f.close(); }
});

test("Skill 仅接受不含插件副本的后台包，不依赖历史版本号", async () => {
  const { prepareNpmPackage } = require(modulePath), f = await fixture();
  let pluginIds: string[] = [], version = "1.0.109";
  try {
    const download = async (argv: string[]) => {
      const root = join(argv[argv.indexOf("--prefix") + 1], "node_modules", "agent-bridge-aun");
      await saveJson(join(root, "package.json"), { name: "agent-bridge-aun", version });
      await mkdir(join(root, "dist", "src-ts"), { recursive: true });
      await writeFile(join(root, "dist", "src-ts", "cli.js"), "");
      for (const id of pluginIds) await mkdir(join(root, "plugins", id), { recursive: true });
      return "";
    };
    const result = await prepareNpmPackage(f.context, download);
    assert.equal(result.version, "1.0.109");
    await rm(result.directory, { recursive: true, force: true });
    pluginIds = ["aun", "abweb", "manager"];
    for (version of ["1.0.108", "1.0.109"]) await assert.rejects(prepareNpmPackage(f.context, download), /插件副本/);
    pluginIds = [];
    version = "1.0.108";
    const backend = await prepareNpmPackage(f.context, download);
    assert.equal(backend.version, "1.0.108");
    await rm(backend.directory, { recursive: true, force: true });
  } finally { await f.close(); }
});

test("默认插件验证失败时后台切换恢复原载荷", async () => {
  const { switchNpmPayload } = require(modulePath), f = await fixture();
  try {
    await saveJson(join(f.context.install, "install-source.json"), { packaging: "msi-online" });
    await saveJson(join(f.context.install, "bundle.json"), { version: "1.0.100" });
    const payload = join(f.root, "download");
    await saveJson(join(payload, "app", "package.json"), { downloaded: true });
    await saveJson(join(payload, "bundle.json"), { version: "1.0.101" });
    let installs = 0, recoveries = 0;
    const worker = { async stop() {}, async start() { recoveries++; return {}; }, async install() { installs++; return {}; } };
    await assert.rejects(switchNpmPayload(f.context, payload, worker, false, worker, async () => { throw new Error("AUN 下载失败"); }), /已恢复原载荷/);
    assert.equal(installs, 1);
    assert.equal(recoveries, 1);
    assert.deepEqual(JSON.parse(await readFile(join(f.context.install, "app", "package.json"), "utf8")), { preserved: true });
  } finally { await f.close(); }
});

test("npm 安装预检拒绝 Owner 改变与工具篡改，不触发下载", async () => {
  const { checkNpmInstall } = require(modulePath);
  const f = await fixture();
  try {
    await saveJson(join(f.context.state, "installer-onboarding.json"), { schemaVersion: 1, ownerAid: "original.agentid.cn", bridgeAid: "bridge.agentid.cn", agents: {} });
    await assert.rejects(checkNpmInstall(f.context, f.source, "other.agentid.cn"), /Owner/);
    await writeFile(join(f.source, "windows-host.exe"), "内容已改变");
    await assert.rejects(checkNpmInstall(f.context, f.source, "original.agentid.cn"), /完整性/);
  } finally { await f.close(); }
});

test("npm 切换健康失败恢复旧载荷并尝试重启原后台", async () => {
  const { switchNpmPayload } = require(modulePath);
  const f = await fixture();
  try {
    const payload = join(f.root, "payload");
    for (const name of ["app", "runtime", "node"]) await mkdir(join(payload, name), { recursive: true });
    for (const name of ["windows-host.exe", "bundle.json"]) await writeFile(join(payload, name), "新版");
    let installs = 0, recoveries = 0;
    const worker = { async stop() {}, async start() { recoveries++; throw new Error("恢复启动失败"); }, async install() { installs++; throw new Error("新版本健康失败"); } };
    await assert.rejects(switchNpmPayload(f.context, payload, worker, false), /恢复启动失败/);
    assert.equal(JSON.parse(await readFile(join(f.context.install, "app", "package.json"), "utf8")).preserved, true);
    assert.equal(installs, 1);
    assert.equal(recoveries, 1);
  } finally { await f.close(); }
});

test("回滚前无法停止失败后台时保留旧载荷备份", async () => {
  const { switchNpmPayload } = require(modulePath);
  const f = await fixture();
  try {
    const payload = join(f.root, "payload");
    for (const name of ["app", "runtime", "node"]) await mkdir(join(payload, name), { recursive: true });
    for (const name of ["windows-host.exe", "bundle.json"]) await writeFile(join(payload, name), "新版");
    let stops = 0;
    const worker = { async stop() { if (++stops > 1) throw new Error("后台未退出"); }, async start() { assert.fail("回滚未能停止新后台时不得恢复启动"); }, async install() { throw new Error("健康失败"); } };
    await assert.rejects(switchNpmPayload(f.context, payload, worker, false), /回滚未完成/);
    const backup = (await readdir(f.context.install)).find(name => name.startsWith(".npm-rollback-"));
    assert.ok(backup);
    assert.equal(JSON.parse(await readFile(join(f.context.install, backup, "app", "package.json"), "utf8")).preserved, true);
  } finally { await f.close(); }
});

test("标准 Skill ZIP 仅包含技能和执行工具，不包含后台插件或 Node 运行时", async () => {
  const f = await fixture();
  try {
    const execute = promisify(execFile);
    const helper = join(f.source, "windows-host.exe");
    await saveJson(helper + ".json", { sourceSha256: createHash("sha256").update(await readFile("installer/WindowsHost.cpp")).digest("hex"), binarySha256: createHash("sha256").update(await readFile(helper)).digest("hex") });
    const output = join(f.root, "delivery");
    await execute(process.execPath, ["scripts/build-workbuddy-install-skill.mjs", helper, output, "a".repeat(40)]);
    const { stdout } = await execute("7z", ["l", "-ba", join(output, "agent-bridge-install.zip")]);
    assert.match(stdout, /agent-bridge-install\/SKILL.md/);
    assert.match(stdout, /scripts\/install.cjs/);
    assert.match(stdout, /scripts\/uninstall\.ps1/);
    const { stdout: uninstall } = await execute("7z", ["x", "-so", join(output, "agent-bridge-install.zip"), "agent-bridge-install/scripts/uninstall.ps1"]);
    assert.equal(uninstall, await readFile("installer/uninstall.ps1", "utf8"));
    assert.match(stdout, /scripts\/node\/npm-install.js/);
    assert.match(stdout, /scripts\/node\/entry\.js/);
    assert.match(stdout, /scripts\/node\/ui\.js/);
    assert.doesNotMatch(stdout, /node_modules|app\/|runtime\/|plugins\//);
    const { stdout: help } = await execute(process.execPath, [join(output, "agent-bridge-install", "scripts", "install.cjs"), "--help"]);
    assert.match(help, /Owner-AID/);
    const installed = join(output, "agent-bridge-install", "scripts");
    await mkdir(join(installed, "runtime"), { recursive: true });
    await writeFile(join(installed, "runtime", "node.exe"), "测试运行时");
    await saveJson(join(installed, "app", "node_modules", "agent-bridge-aun", "package.json"), { name: "agent-bridge-aun", version: "1.0.107" });
    await saveJson(join(installed, "bundle.json"), { version: "1.0.107", installerVersion: "1.0.112", sourceCommit: "a".repeat(40) });
    await execute(process.execPath, [join(installed, "node", "entry.js"), "self-test"], { env: { ...process.env, USERPROFILE: f.root, LOCALAPPDATA: join(f.root, "Local"), APPDATA: join(f.root, "Roaming"), TMPDIR: f.root } });
  } finally { await f.close(); }
});
