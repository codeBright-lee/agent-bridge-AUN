import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { paths, pause } from "../installer/node/common";
import { independentInstall } from "../installer/node/independent";

test("Windows 独立安装在调用方测试进程树退出后继续，并保存退出码和日志", { skip: process.platform !== "win32" }, async () => {
  assert.ok(process.env.TMPDIR);
  const directory = await mkdtemp(join(process.env.TMPDIR, "installer-independent-"));
  let caller: ReturnType<typeof spawn> | undefined;
  try {
    await cp(process.env.MAB_INSTALLER_NATIVE_HELPER ?? resolve("installer/native/windows-host.exe"), join(directory, "windows-host.exe"));
    // SSH 可能以提升权限启动测试；先进入与办公客户端相同的普通用户任务。
    if (await independentInstall(paths(directory), directory)) {
      assert.equal(process.exitCode ?? 0, 0, "普通用户任务中的 Windows 测试必须通过"); return;
    }
    const fixture = join(directory, "安装测试.cjs"), launcher = join(directory, "调用方.cjs");
    const helper = resolve("dist/installer/node/independent.js"), common = resolve("dist/installer/node/common.js");
    await writeFile(fixture, `
const { independentInstall } = require(${JSON.stringify(helper)});
const { paths } = require(${JSON.stringify(common)});
(async () => {
  if (await independentInstall(paths(${JSON.stringify(directory)}), ${JSON.stringify(directory)})) return;
  require('node:assert/strict').equal(process.env.AUN_HOME, ${JSON.stringify(join(directory, "AUN"))});
  require('node:assert/strict').equal(process.env.HERMES_HOME, ${JSON.stringify(join(directory, "Hermes"))});
  require('node:child_process').execFileSync(process.env.SystemRoot + '/System32/taskkill.exe', ['/PID', process.argv[2], '/T', '/F']);
  console.log('调用方退出后独立安装仍完成');
  process.exitCode = 2;
})().catch(error => { console.error(error); process.exitCode = 1; });
`);
    await writeFile(launcher, `require('node:child_process').spawn(process.execPath, [${JSON.stringify(fixture)}, String(process.pid)], { stdio: 'ignore' }); setInterval(() => {}, 1000);`);
    const local = join(directory, "Local"); await mkdir(local);
    const aunHome = join(directory, "AUN"), hermesHome = join(directory, "Hermes");
    caller = spawn(process.execPath, [launcher], { stdio: "ignore", env: { ...process.env, USERPROFILE: directory, LOCALAPPDATA: local, APPDATA: join(directory, "Roaming"), TMPDIR: directory, AUN_HOME: aunHome, HERMES_HOME: hermesHome, MAB_INSTALLER_TASK_WORKER: "" } });
    const runs = join(local, "agent-bridge-aun", "install-runs");
    let result: { code: number } | undefined, output = "";
    for (let i = 0; i < 120; i++) {
      const names = await readdir(runs).catch(() => []);
      if (names.length) {
        const root = join(runs, names[0]);
        result = await readFile(join(root, "result.json"), "utf8").then(text => JSON.parse(text)).catch(() => undefined);
        output = await readFile(join(root, "output.log"), "utf8").catch(() => "");
      }
      if (result) break;
      await pause(500);
    }
    assert.equal(result?.code, 2, output);
    assert.match(output, /调用方退出后独立安装仍完成/);
    for (let i = 0; caller.exitCode === null && i < 20; i++) await pause(100);
    assert.notEqual(caller.exitCode, null, "只结束本测试创建的调用方进程树");
  } finally {
    if (caller?.exitCode === null) caller.kill();
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
  }
});
