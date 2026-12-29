import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { Journal, paths, run, saveJson, systemExe } from "../installer/node/common";
import { WindowsBridge } from "../installer/node/windows";

test("Windows 重装复用真实登录任务，不再写任务或重复授权", { skip: process.platform !== "win32", timeout: 120_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "bridge-reuse-startup-")), prefix = "abreuse_" + randomUUID().replaceAll("-", "");
  const context = paths(join(root, "隔离安装"), { USERPROFILE: join(root, "用户"), LOCALAPPDATA: join(root, "Local"), TMPDIR: root });
  context.node = process.execPath;
  context.host = resolve(process.env.MAB_INSTALLER_NATIVE_HELPER ?? "installer/native/windows-host.exe");
  const changes: string[][] = [];
  class TaskBridge extends WindowsBridge {
    async syncMaintenance() {}
    async taskXml(name = "aba") { return super.taskXml(prefix + "_" + name); }
    async changeTasks(commands: string[][]) {
      changes.push(...commands);
      return super.changeTasks(commands.map(args => args.map((value, index) => index === args.indexOf("/TN") + 1 ? prefix + "_" + value : value)));
    }
  }
  const bridge = new TaskBridge(context, new Journal(context));
  try {
    await mkdir(join(context.install, "node"), { recursive: true });
    await writeFile(join(context.install, "node", "entry.js"), "process.exit(0);\n");
    await bridge.registerTask();
    const original = await bridge.taskXml();
    assert.ok(original);
    assert.equal(changes.length, 1);
    await bridge.registerTask();
    assert.equal(changes.length, 1, "Task Scheduler 归一化后的 XML 仍应被识别为原任务");
    assert.equal(await bridge.taskXml(), original);
    assert.equal(JSON.parse(await readFile(join(context.user, "paths.json"), "utf8")).cli, context.cli);
  } finally {
    if (await bridge.taskXml()) await run(systemExe("schtasks.exe"), ["/Delete", "/TN", prefix + "_aba", "/F"]);
    await rm(root, { recursive: true, force: true });
  }
});

test("Windows MSI 迁移真实计划任务，保留触发配置且不操作正在运行的后台", { skip: process.platform !== "win32", timeout: 120_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "bridge-msi-startup-")), prefix = "abmsi_" + randomUUID().replaceAll("-", "");
  const home = join(root, "用户 目录"), install = join(root, "原安装"), packageRoot = join(root, "node_modules", "agent-bridge-aun");
  const context = paths(install, { USERPROFILE: home, LOCALAPPDATA: join(root, "Local"), TMPDIR: root });
  context.node = process.execPath; context.host = resolve("installer/native/windows-host.exe");
  const cli = join(packageRoot, "dist", "src-ts", "cli.js"), entry = join(install, "node", "entry.js");
  const encode = (value: string) => value.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]!);
  const changes: string[][] = [];
  class ScheduledBridge extends WindowsBridge {
    async taskXml(name = "aba") { return super.taskXml(prefix + "_" + name); }
    async processes() { return []; }
    async changeTasks(commands: string[][]) {
      changes.push(...commands);
      return super.changeTasks(commands.map(args => args.map((arg, index) => index === args.indexOf("/TN") + 1 ? prefix + "_" + arg : arg)));
    }
  }
  const bridge = new ScheduledBridge(context, new Journal(context));
  try {
    for (const file of [cli, entry]) { await mkdir(dirname(file), { recursive: true }); await writeFile(file, "// 只核验路径，不执行。\n"); }
    await saveJson(join(packageRoot, "package.json"), { name: "agent-bridge-aun", version: "1.0.123" });
    await saveJson(join(context.user, "paths.json"), { node: process.execPath, cli });
    const sid = (await run(context.host, ["sid"])).trim();
    assert.match(sid, /^S-1-\d+(?:-\d+)+$/);
    const legacy = `<?xml version="1.0" encoding="UTF-16"?><Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><Triggers><LogonTrigger><Enabled>false</Enabled><UserId>${sid}</UserId></LogonTrigger></Triggers><Principals><Principal id="Author"><UserId>${sid}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals><Settings><Enabled>false</Enabled><ExecutionTimeLimit>PT0S</ExecutionTimeLimit></Settings><Actions Context="Author"><Exec><Command>powershell.exe</Command><Arguments>-NoProfile -ExecutionPolicy Bypass -File &quot;${encode(join(home, "start-aba.ps1"))}&quot; -Run</Arguments></Exec></Actions></Task>`;
    const file = join(root, "legacy.xml"); await writeFile(file, "\uFEFF" + legacy, "utf16le");
    for (const name of ["aba", "mab"]) await run(systemExe("schtasks.exe"), ["/Create", "/TN", prefix + "_" + name, "/XML", file, "/F"]);
    await bridge.prepareMsiUpgrade();
    for (const name of ["aba", "mab"]) {
      const actual = await bridge.taskXml(name);
      assert.ok(actual);
      assert.ok(actual.includes(`<Command>${encode(context.node)}</Command>`));
      assert.ok(actual.includes(encode(entry)), "仍指向原安装维护入口");
      assert.match(actual, /daemon<\/Arguments>/);
      assert.doesNotMatch(actual, /powershell\.exe|start-aba\.ps1/);
      assert.match(actual, /<Enabled>false<\/Enabled>/, "原任务启用状态不能被改变");
      bridge.assertTask(actual, name);
    }
    assert.equal(changes.length, 2);
    await bridge.prepareMsiUpgrade(); assert.equal(changes.length, 2);
    assert.deepEqual(JSON.parse(await readFile(join(context.user, "paths.json"), "utf8")), { node: process.execPath, cli });
  } finally {
    for (const name of ["aba", "mab"]) if (await bridge.taskXml(name)) await run(systemExe("schtasks.exe"), ["/Delete", "/TN", prefix + "_" + name, "/F"]);
    await rm(root, { recursive: true, force: true });
  }
});
