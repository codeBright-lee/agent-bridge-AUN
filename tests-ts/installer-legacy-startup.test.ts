import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { Journal, paths, saveJson } from "../installer/node/common";
import * as common from "../installer/node/common";
import { WindowsBridge } from "../installer/node/windows";

test("历史 PowerShell 任务按后台归属迁移，不依赖或执行旧脚本", async () => {
  const root = await mkdtemp(join(tmpdir(), "bridge-legacy-startup-"));
  const context = paths(join(root, "Local", "agent-bridge-aun"), { USERPROFILE: root, LOCALAPPDATA: join(root, "Local") });
  const bridge = new WindowsBridge(context, new Journal(context));
  const script = join(root, "start-aba.ps1"), node = join(root, "runtime", "node.exe");
  const packageRoot = join(root, "旧安装", "node_modules", "agent-bridge-aun");
  const cli = join(packageRoot, "dist", "src-ts", "cli.js");
  const xml = (args = `-NoProfile -ExecutionPolicy Bypass -File &quot;${script}&quot; -Run`) => `<Task><Exec><Command>powershell.exe</Command><Arguments>${args}</Arguments></Exec></Task>`;
  try {
    await mkdir(dirname(cli), { recursive: true });
    await mkdir(dirname(node), { recursive: true });
    await writeFile(node, "仅用于路径核验，不执行");
    await writeFile(cli, "仅用于路径核验，不执行");
    await saveJson(join(packageRoot, "package.json"), { name: "agent-bridge-aun", version: "1.0.123" });
    await saveJson(join(context.user, "paths.json"), { node, cli });
    assert.doesNotThrow(() => bridge.assertTask(xml()), "旧脚本已经删除时仍可迁移已核验的遗留任务");
    await writeFile(script, "仅验证任务引用，不执行或解析此文件");
    assert.doesNotThrow(() => bridge.assertTask(xml()), "不依赖旧脚本的内容或 PowerShell 版本");
    assert.throws(() => bridge.assertTask(xml().replace("start-aba.ps1", "其它程序.ps1")), /未修改或删除/);
    assert.throws(() => bridge.assertTask(xml(`-NoProfile -File &quot;${script}&quot;`)), /未修改或删除/);
    assert.throws(() => bridge.assertTask(xml().replace("</Task>", "<Exec><Command>other.exe</Command></Exec></Task>")), /未修改或删除/);
    await saveJson(join(packageRoot, "package.json"), { name: "其它程序", version: "1.0.123" });
    assert.throws(() => bridge.assertTask(xml()), /未修改或删除/, "路径清单不能指向其它包");
    await saveJson(join(packageRoot, "package.json"), { name: "agent-bridge-aun", version: "1.0.123" });
    await rm(node);
    await mkdir(node);
    assert.throws(() => bridge.assertTask(xml()), /未修改或删除/, "同名目录不能代替 Node 程序");
    await rm(node, { recursive: true });
    await writeFile(node, "仅用于路径核验，不执行");
    await rm(cli);
    assert.throws(() => bridge.assertTask(xml()), /未修改或删除/, "缺失实际后台入口时保留任务");
    await mkdir(cli);
    assert.throws(() => bridge.assertTask(xml()), /未修改或删除/, "同名目录不能代替后台入口");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("升级时使用临时宿主仍认可安装目录中的 Bridge 启动任务", async t => {
  const root = await mkdtemp(join(tmpdir(), "bridge-host-path-"));
  try {
    const context = paths(join(root, "Local", "agent-bridge-aun"), { USERPROFILE: root, LOCALAPPDATA: join(root, "Local") });
    const temporaryHost = join(root, "npm-cache", "windows-host.exe");
    const entry = `"${context.node}" "${join(context.install, "node", "entry.js")}" daemon`;
    const content = `<Task><Actions><Exec><Command>${context.host}</Command><Arguments>run-hidden ${entry}</Arguments></Exec></Actions></Task>`;
    const bridge = new WindowsBridge(context, new Journal(context), undefined, temporaryHost);
    assert.doesNotThrow(() => bridge.assertTask(content));
    const calls: string[] = [];
    t.mock.method(common, "run", async (file: string) => { calls.push(file); return "[]"; });
    assert.deepEqual(await bridge.processes(), []);
    assert.deepEqual(calls, [temporaryHost], "本次操作使用临时工具，不改变持久启动入口");
    assert.throws(() => bridge.assertTask(content.replace(context.host, temporaryHost)), /未修改或删除/, "临时工具不能被登记为长期启动任务");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("旧 PowerShell 任务迁移后只用原生宿主和 Node 启动维护入口", async t => {
  const root = await mkdtemp(join(tmpdir(), "bridge-startup-migration-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = paths(join(root, "中文 安装目录"), { USERPROFILE: root, LOCALAPPDATA: join(root, "Local"), TMPDIR: root });
  const node = join(root, "旧运行时", "node.exe"), packageRoot = join(root, "node_modules", "agent-bridge-aun");
  const cli = join(packageRoot, "dist", "src-ts", "cli.js");
  for (const file of [node, cli]) { await mkdir(dirname(file), { recursive: true }); await writeFile(file, "仅用于路径核验，不执行"); }
  await saveJson(join(packageRoot, "package.json"), { name: "agent-bridge-aun", version: "1.0.123" });
  await saveJson(join(context.user, "paths.json"), { node, cli });
  const legacy = `<Task><Exec><Command>powershell.exe</Command><Arguments>-NoProfile -ExecutionPolicy Bypass -File &quot;${join(root, "start-aba.ps1")}&quot; -Run</Arguments></Exec></Task>`;
  const tasks = new Map([["aba", legacy], ["mab", legacy]]), commands: string[][] = [];
  class TaskBridge extends WindowsBridge {
    async syncMaintenance() {}
    async taskXml(name = "aba") { return tasks.get(name); }
    async changeTasks(values: string[][]) {
      for (const value of values) {
        commands.push(value);
        if (value[0] === "/Create") tasks.set(value[2], (await readFile(value[value.indexOf("/XML") + 1], "utf16le")).replace(/^\uFEFF/, ""));
        else if (value[0] === "/Delete") tasks.delete(value[2]);
        else assert.fail("不得执行其它任务操作");
      }
    }
  }
  t.mock.method(common, "run", async (file: string, args: string[]) => {
    assert.equal(file, context.host); assert.deepEqual(args, ["sid"]);
    return "S-1-5-21-1001";
  });
  await new TaskBridge(context, new Journal(context)).registerTask();
  const actual = tasks.get("aba")!;
  assert.ok(actual.includes(`<Command>${context.host}</Command>`));
  assert.ok(actual.includes(`<Arguments>run-hidden &quot;${context.node}&quot; &quot;${join(context.install, "node", "entry.js")}&quot; daemon</Arguments>`));
  assert.doesNotMatch(actual, /powershell|\.ps1|EncodedCommand/i);
  assert.deepEqual(commands.map(value => [value[0], value[2]]), [["/Create", "aba"], ["/Delete", "mab"]]);
  assert.equal(tasks.has("mab"), false);
  assert.deepEqual(JSON.parse(await readFile(join(context.user, "paths.json"), "utf8")), { node: context.node, cli: context.cli });
});

for (const foreign of [false, true]) test(`MSI 升级前${foreign ? "保留非本工程任务并中止" : "将旧脚本任务迁为旧卸载器可识别的 Node 入口"}`, async t => {
  const root = await mkdtemp(join(tmpdir(), "bridge-msi-startup-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = paths(join(root, "原安装"), { USERPROFILE: root, LOCALAPPDATA: join(root, "Local"), TMPDIR: root });
  const node = join(root, "原 Node", "node.exe"), packageRoot = join(root, "node_modules", "agent-bridge-aun"), cli = join(packageRoot, "dist", "src-ts", "cli.js");
  for (const file of [node, cli, context.node, join(context.install, "node", "entry.js")]) { await mkdir(dirname(file), { recursive: true }); await writeFile(file, "路径核验，不执行"); }
  await saveJson(join(packageRoot, "package.json"), { name: "agent-bridge-aun", version: "1.0.123" });
  await saveJson(join(context.user, "paths.json"), { node, cli });
  const legacy = `<Task><Triggers><LogonTrigger/></Triggers><Actions><Exec><Command>powershell.exe</Command><Arguments>-NoProfile -ExecutionPolicy Bypass -File &quot;${join(root, "start-aba.ps1")}&quot; -Run</Arguments></Exec></Actions></Task>`;
  const tasks = new Map([["aba", legacy], ["mab", foreign ? legacy.replace("start-aba.ps1", "其它程序.ps1") : legacy]]);
  const commands: string[][] = [];
  let stopped = false;
  class UpgradeBridge extends WindowsBridge {
    async taskXml(name = "aba") { return tasks.get(name); }
    async stop() { stopped = true; }
    async changeTasks(values: string[][]) {
      assert.equal(stopped, true, "迁移前先停止已核验的原后台");
      for (const value of values) {
        commands.push(value);
        assert.equal(value[0], "/Create");
        tasks.set(value[2], (await readFile(value[value.indexOf("/XML") + 1], "utf16le")).replace(/^\uFEFF/, ""));
      }
    }
  }
  const worker = new UpgradeBridge(context, new Journal(context));
  if (foreign) {
    await assert.rejects((worker as any).prepareMsiUpgrade(), /未修改或删除/);
    assert.deepEqual(commands, []); assert.equal(stopped, false); assert.equal(tasks.get("aba"), legacy);
  } else {
    await (worker as any).prepareMsiUpgrade();
    assert.deepEqual(commands.map(value => value[2]), ["aba", "mab"]);
    for (const value of tasks.values()) {
      assert.match(value, /<Triggers><LogonTrigger\/><\/Triggers>/);
      assert.ok(value.includes(`<Command>${context.node}</Command>`));
      assert.ok(value.includes(`<Arguments>&quot;${join(context.install, "node", "entry.js")}&quot; daemon</Arguments>`));
      assert.doesNotMatch(value, /powershell|\.ps1/i);
      worker.assertTask(value);
    }
    await (worker as any).prepareMsiUpgrade();
    assert.equal(commands.length, 2, "重试不重复迁移已兼容的任务");
    assert.deepEqual(JSON.parse(await readFile(join(context.user, "paths.json"), "utf8")), { node, cli }, "安装失败时仍保留原后台路径");
  }
});
