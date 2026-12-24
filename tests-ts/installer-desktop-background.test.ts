import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import * as common from "../installer/node/common";
import { DesktopTasks } from "../installer/node/desktop-tasks";
import { WindowsBridge } from "../installer/node/windows";

// 只替代计划任务系统调用，核验真实生成的 XML 和路径转义。
test("桌面维护计划任务通过无窗口宿主启动，保留工作目录及日志", async t => {
  const root = await mkdtemp(join(process.env.TMPDIR ?? "/tmp", "desktop-hidden-"));
  try {
    const context = common.paths(join(root, "中文 & 安装目录"), { USERPROFILE: root, LOCALAPPDATA: join(root, "Local"), TMPDIR: root });
    const tasks = new DesktopTasks(context, new common.Journal(context)), id = randomUUID();
    await mkdir(tasks.directory(id), { recursive: true });
    const calls: string[][] = [];
    t.mock.method(common, "run", async (file: string, args: string[]) => {
      calls.push([file, ...args]);
      if (file === context.host) { assert.deepEqual(args, ["sid"]); return "S-1-5-21-1-2-3-1001"; }
      assert.deepEqual(args, ["/Run", "/TN", "AgentBridge-Desktop-" + id]); return "";
    });
    t.mock.method(WindowsBridge.prototype, "changeTasks", async (commands: string[][]) => { calls.push(...commands); });
    await (tasks as any).schedule(id);
    const definition = await readFile(join(tasks.directory(id), "task.xml"), "utf16le");
    const escape = (value: string) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
    assert.ok(definition.includes("<Command>" + escape(context.host) + "</Command>"), "维护任务必须使用 GUI 无窗口宿主");
    assert.ok(definition.includes("<Arguments>" + escape('run-hidden "' + context.node + '" "' + join(tasks.directory(id), "worker.cjs") + '"') + "</Arguments>"));
    assert.ok(definition.includes("<WorkingDirectory>" + escape(tasks.directory(id)) + "</WorkingDirectory>"));
    assert.equal(calls.filter(item => item[0] === "/Create").length, 1);
    const runner = await readFile(join(tasks.directory(id), "worker.cjs"), "utf8");
    assert.match(runner, /output\.log/); assert.match(runner, /windowsHide: true/);
    assert.ok(runner.includes(JSON.stringify(require.resolve("../installer/node/desktop-tasks"))), "独立任务继续加载发起它的桌面版本模块");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("桌面独立任务恢复 NODE_PATH 后能加载原安装依赖", async t => {
  const root = await mkdtemp(join(process.env.TMPDIR ?? "/tmp", "desktop-worker-dependencies-"));
  const previous = process.env.NODE_PATH;
  try {
    const context = common.paths(join(root, "原安装"), { USERPROFILE: root, LOCALAPPDATA: join(root, "Local"), TMPDIR: root });
    const dependencies = join(context.install, "node_modules"), name = "agent-bridge-worker-dependency";
    await mkdir(join(dependencies, name), { recursive: true });
    await writeFile(join(dependencies, name, "index.js"), "module.exports = '已加载原安装依赖';");
    process.env.NODE_PATH = dependencies;
    const tasks = new DesktopTasks(context, new common.Journal(context)), id = randomUUID();
    await mkdir(tasks.directory(id), { recursive: true });
    t.mock.method(common, "run", async (file: string) => file === context.host ? "S-1-5-21-1-2-3-1001" : "");
    t.mock.method(WindowsBridge.prototype, "changeTasks", async () => {});
    await (tasks as any).schedule(id);
    const maintenance = join(root, "独立桌面版本", "maintenance"), module = join(maintenance, "desktop-tasks.js");
    const receipt = join(root, "loaded.txt");
    await mkdir(maintenance, { recursive: true });
    await writeFile(module, `exports.desktopWorker = async () => require('node:fs').writeFileSync(${JSON.stringify(receipt)}, require(${JSON.stringify(name)}));`);
    const runner = join(tasks.directory(id), "worker.cjs");
    await writeFile(runner, (await readFile(runner, "utf8")).replace(JSON.stringify(require.resolve("../installer/node/desktop-tasks")), JSON.stringify(module)));
    const env = { ...process.env }; delete env.NODE_PATH;
    const result = await promisify(execFile)(process.execPath, [runner], { env, cwd: tasks.directory(id), timeout: 10_000 }).catch(async error => {
      throw new Error(await readFile(join(tasks.directory(id), "output.log"), "utf8"), { cause: error });
    });
    assert.equal(result.stderr, "");
    assert.equal(await readFile(receipt, "utf8"), "已加载原安装依赖");
  } finally {
    if (previous === undefined) delete process.env.NODE_PATH; else process.env.NODE_PATH = previous;
    await rm(root, { recursive: true, force: true });
  }
});
