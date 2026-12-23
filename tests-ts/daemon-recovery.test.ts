import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BridgeApi, daemonEnvironment, Journal, paths, systemExe } from "../installer/node/common";
import { WindowsBridge } from "../installer/node/windows";
import { DesktopMaintenance, validateDesktopInput } from "../installer/node/desktop";

test("后台保活只恢复缺失进程，手动停止后保持暂停", async t => {
  const root = await mkdtemp(join(tmpdir(), "ab-daemon-recovery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = paths(root, { USERPROFILE: root, LOCALAPPDATA: root });
  let launches = 0, running = false, starting = false;
  class Bridge extends WindowsBridge {
    async address() { return running ? { pid: 123, port: 26107 } : undefined; }
    async start() { launches++; running = true; return new BridgeApi(26107); }
    async taskXml() { return undefined; }
    async processes() { return starting ? [{ pid: 123, cli: context.cli, command: "", exe: context.node, created: "1" }] : []; }
  }
  const log = new Journal(context), bridge = new Bridge(context, log);
  const recover = () => (bridge as any).ensureRunning() as Promise<BridgeApi | undefined>;
  await recover(); await recover();
  assert.equal(launches, 1, "存活进程不能被重复启动或停止");
  running = false;
  starting = true;
  await recover();
  assert.equal(launches, 1, "地址尚未写入的启动中进程不能被替换");
  starting = false;
  await bridge.stop(false, false);
  await recover();
  assert.equal(launches, 1, "用户停止必须暂停定时恢复");
  assert.equal(JSON.parse(await readFile(join(context.state, "daemon-control.json"), "utf8")).stopped, true);
});

test("桌面更新校验维护模块后替换原入口，保留旧任务与卸载协议", async t => {
  const root = await mkdtemp(join(tmpdir(), "ab-task-entry-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = paths(root, { USERPROFILE: root, LOCALAPPDATA: root });
  const scope = createHash("sha256").update(context.install.toUpperCase()).digest("hex").slice(0, 24);
  const version = join(context.local, "agent-bridge-aun", "desktop-update", scope, "versions", "1.0.162");
  const entry = join(version, "maintenance", "entry.js");
  await mkdir(join(version, "maintenance"), { recursive: true });
  await writeFile(entry, "// 测试入口\n");
  await writeFile(join(version, "desktop-build.json"), JSON.stringify({ version: "1.0.162", files: { "maintenance/entry.js": createHash("sha256").update(await readFile(entry)).digest("hex") } }));
  const xml = `<Task><Exec><Command>${context.host}</Command><Arguments>run-hidden "${context.node}" "${entry}" daemon "${context.install}"</Arguments></Exec></Task>`;
  const bridge = new WindowsBridge(context, new Journal(context));
  assert.throws(() => bridge.assertTask(xml), /未修改或删除/);
  const wrapped = `$ErrorActionPreference="Stop";$env:AGENT_BRIDGE_HOST="0.0.0.0";$env:AGENT_BRIDGE_PORT="26107";$env:AGENT_BRIDGE_CORE_UPDATE_CHILD="1";$env:AGENT_BRIDGE_TOKEN=([IO.File]::ReadAllText((Join-Path $env:USERPROFILE ".agent-bridge\\token.txt"))).Trim(); & "${context.node}" "${join(context.install, "node", "entry.js")}" daemon;exit $LASTEXITCODE`;
  const encoded = Buffer.from(wrapped, "utf16le").toString("base64");
  const powershell = systemExe("WindowsPowerShell\\v1.0\\powershell.exe");
  assert.doesNotThrow(() => bridge.assertTask(`<Task><Exec><Command>${context.host}</Command><Arguments>run-hidden "${powershell}" -NoProfile -NonInteractive -EncodedCommand ${encoded}</Arguments></Exec></Task>`));
  assert.throws(() => bridge.assertTask(`<Task><Exec><Command>${context.host}</Command><Arguments>run-hidden "${powershell}" -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(wrapped + ";evil", "utf16le").toString("base64")}</Arguments></Exec></Task>`), /未修改或删除/);
  await mkdir(join(context.install, "node"), { recursive: true });
  await writeFile(join(context.install, "node", "entry.js"), "// 旧入口\n");
  const files = Object.fromEntries(await Promise.all(["entry", "windows", "common", "desktop-tasks"].map(async name => {
    const file = join(version, "maintenance", name + ".js");
    await writeFile(file, "// 新维护模块\n");
    return ["maintenance/" + name + ".js", createHash("sha256").update(await readFile(file)).digest("hex")];
  })));
  const marker = { version: "1.0.162", sourceCommit: "a".repeat(40), files };
  await writeFile(join(version, "desktop-build.json"), JSON.stringify(marker));
  await bridge.syncMaintenance(join(version, "maintenance"));
  assert.equal(await readFile(join(context.install, "node", "entry.js"), "utf8"), "// 新维护模块\n");
  await writeFile(entry, "// 被修改的维护模块\n");
  await writeFile(join(version, "desktop-build.json"), JSON.stringify({ ...marker, version: "1.0.163" }));
  await assert.rejects(bridge.syncMaintenance(join(version, "maintenance")), /摘要不一致/);
  assert.equal(await readFile(join(context.install, "node", "entry.js"), "utf8"), "// 新维护模块\n", "校验失败不得破坏原入口");
});

test("桌面更新将旧登录任务迁移到周期恢复，保留用户启动设置", async t => {
  const root = await mkdtemp(join(tmpdir(), "ab-task-recovery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = paths(root, { USERPROFILE: root, LOCALAPPDATA: root });
  let registrations = 0;
  class Bridge extends WindowsBridge {
    async taskXml() { return `<Task><Exec><Command>${context.node}</Command><Arguments>"${join(context.install, "node", "entry.js")}" daemon</Arguments></Exec></Task>`; }
    async registerTask() { registrations++; }
    async address() { return { pid: 123, port: 26107 }; }
  }
  const bridge = new Bridge(context, new Journal(context));
  await bridge.ensureRunning();
  assert.equal(registrations, 1, "已有后台仍应升级登录任务");
  await mkdir(context.user, { recursive: true });
  await writeFile(join(context.user, "paths.json"), JSON.stringify({ autostart: false }));
  await bridge.ensureRunning();
  assert.equal(registrations, 1, "关闭登录启动后不得擅自重新登记");
  await writeFile(join(context.user, "token.txt"), "test-local-token");
  const env = daemonEnvironment(context);
  assert.equal(env.AGENT_BRIDGE_TOKEN, process.env.AGENT_BRIDGE_TOKEN || "test-local-token");
  assert.equal(env.AGENT_BRIDGE_CORE_UPDATE_CHILD, "1");
});

test("桌面自动恢复命令复用维护锁并保持状态查询只读", async t => {
  assert.deepEqual(validateDesktopInput("ensure-running", {}), {});
  assert.throws(() => validateDesktopInput("ensure-running", { force: true }), /不支持/);
  const root = await mkdtemp(join(tmpdir(), "ab-desktop-recovery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = paths(root, { USERPROFILE: root, LOCALAPPDATA: root });
  let recovered = 0, locked = false;
  const log = new Journal(context);
  class Bridge extends WindowsBridge {
    async address() { return undefined; }
    async taskXml() { return undefined; }
    async ensureRunning() { assert.equal(locked, true); recovered++; return undefined; }
  }
  const service = new DesktopMaintenance(context, log, new Bridge(context, log), "win32");
  t.mock.method(service.tasks, "exclusive", async (work: () => Promise<unknown>) => { locked = true; try { return await work(); } finally { locked = false; } });
  await mkdir(context.state, { recursive: true });
  await writeFile(join(context.state, "daemon-control.json"), JSON.stringify({ stopped: true }));
  assert.equal((await service.status() as any).backendStopped, true);
  assert.equal(recovered, 0);
  await service.run("ensure-running", {});
  assert.equal(recovered, 1);
});
