import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { paths } from "../installer/node/common";

const load = () => require("../installer/node/desktop-process") as any;
async function fixture(work: (context: any, spec: any, commands: any[], dependencies: any) => Promise<void>) {
  const root = await mkdtemp(join(process.env.TMPDIR ?? "/tmp", "desktop-process-"));
  try {
    const context = { ...paths(join(root, "install"), { USERPROFILE: root, LOCALAPPDATA: join(root, "Local"), TMPDIR: root }), node: process.execPath };
    const spec = { id: randomUUID(), directory: join(root, "worker-data"), executable: process.execPath, args: ["-e", "setTimeout(()=>{console.error('工作进程诊断');console.log('不能写日志的配对正文');},40);"], cwd: root, env: { DESKTOP_PROCESS_TEST: "当前用户" }, logPath: join(root, "worker-stderr.log") };
    const commands: any[] = [];
    const dependencies = {
      platform: "win32", timeoutMs: 3000,
      changeTasks: async (args: string[][]) => { commands.push(...args); },
      execute: async (file: string, args: string[]) => {
        commands.push([file, ...args]);
        if (file === context.host) { assert.deepEqual(args, ["sid"]); return "S-1-5-21-1-2-3-1001"; }
        assert.equal(args[0], "/Run");
        const definition = commands.find(item => item[0] === "/Create"); assert.ok(definition);
        const xml = (await readFile(definition[definition.indexOf("/XML") + 1])).toString("utf16le");
        const argument = xml.match(/<Arguments>(.*?)<\/Arguments>/)![1].replace(/&quot;/g, '"').replace(/&amp;/g, "&");
        assert.ok(xml.includes('<Command>' + context.host.replace(/&/g, '&amp;') + '</Command>'), '计划任务必须使用 GUI 无窗口宿主');
        assert.ok(argument.startsWith('run-hidden "' + context.node + '" "'), 'Node 必须由宿主以无控制台方式启动');
        const runner = argument.slice(('run-hidden "' + context.node + '" "').length, -1);
        const child = spawn(process.execPath, [runner], { detached: true, stdio: "ignore" });
        await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); }); child.unref();
        return "";
      },
    };
    await work(context, spec, commands, dependencies);
  } finally { await rm(root, { recursive: true, force: true }); }
}
async function exit(file: string) {
  for (let index = 0; index < 100; index++) { try { return JSON.parse(await readFile(file, "utf8")); } catch { await delay(20); } }
  throw new Error("未保存工作进程退出诊断。");
}

test("Windows 持久进程通过当前用户计划任务启动，保存 PID 和退出诊断且不记录标准输出", async () => fixture(async (context, spec, commands, dependencies) => {
  const { launchDesktopProcess } = load();
  const result = await launchDesktopProcess(context, spec, dependencies);
  assert.ok(result.pid > 0); assert.equal(result.logPath, spec.logPath); assert.match(result.taskName, /^AgentBridge-Process-/);
  const created = commands.find(item => item[0] === "/Create"), xml = (await readFile(created[created.indexOf("/XML") + 1])).toString("utf16le");
  assert.match(xml, /<UserId>S-1-5-21-1-2-3-1001<\/UserId><LogonType>InteractiveToken<\/LogonType><RunLevel>LeastPrivilege/);
  assert.match(xml, /<ExecutionTimeLimit>PT0S/); assert.equal(commands.filter(item => item[1] === "/Run").length, 1);
  assert.equal((await exit(result.exitPath)).code, 0);
  const log = await readFile(result.logPath, "utf8"); assert.match(log, /工作进程诊断/); assert.doesNotMatch(log, /配对正文/);
}));

test("异常退出保留真实退出码、错误输出和启动凭证，启动编号不能复用", async () => fixture(async (context, spec, _commands, dependencies) => {
  const { launchDesktopProcess } = load();
  spec.args = ["-e", "setTimeout(()=>{console.error('真实故障');process.exit(23);},50);"];
  const result = await launchDesktopProcess(context, spec, dependencies), ended = await exit(result.exitPath);
  assert.equal(ended.pid, result.pid); assert.equal(ended.code, 23); assert.ok(ended.finishedAt);
  assert.match(await readFile(result.logPath, "utf8"), /真实故障/);
  assert.equal(JSON.parse(await readFile(result.receiptPath, "utf8")).pid, result.pid);
  await assert.rejects(launchDesktopProcess(context, spec, dependencies), /存在|复用|EEXIST/);
}));

test("非 Windows 启动同一诊断 runner，缺失程序的错误不会被忽略", async () => fixture(async (context, spec) => {
  const { launchDesktopProcess } = load();
  const result = await launchDesktopProcess(context, spec, { platform: "linux", timeoutMs: 3000 });
  assert.equal((await exit(result.exitPath)).code, 0);
  spec.id = randomUUID(); spec.executable = join(context.home, "不存在的程序");
  await assert.rejects(launchDesktopProcess(context, spec, { platform: "linux", timeoutMs: 3000 }), /启动|ENOENT/);
}));

test("交互启动显式移除 Electron 和旧隔离目录变量，保留官方 CDP 环境", async () => fixture(async (context, spec, _commands, dependencies) => {
  const previous = process.env.WORKBUDDY_USER_DATA_DIR;
  process.env.WORKBUDDY_USER_DATA_DIR = "旧的隔离目录";
  try {
    spec.unsetEnv = ["WORKBUDDY_USER_DATA_DIR", "ELECTRON_RUN_AS_NODE"];
    spec.env = { WORKBUDDY_REMOTE_DEBUGGING_PORT: "19329", ELECTRON_RUN_AS_NODE: "1" };
    spec.args = ["-e", "console.error(JSON.stringify({legacy:process.env.WORKBUDDY_USER_DATA_DIR,electron:process.env.ELECTRON_RUN_AS_NODE,port:process.env.WORKBUDDY_REMOTE_DEBUGGING_PORT}));"];
    const result = await load().launchDesktopProcess(context, spec, dependencies);
    assert.equal((await exit(result.exitPath)).code, 0);
    assert.deepEqual(JSON.parse((await readFile(result.logPath, "utf8")).trim()), { port: "19329" });
    assert.equal(process.env.WORKBUDDY_USER_DATA_DIR, "旧的隔离目录");
  } finally { if (previous === undefined) delete process.env.WORKBUDDY_USER_DATA_DIR; else process.env.WORKBUDDY_USER_DATA_DIR = previous; }
}));
