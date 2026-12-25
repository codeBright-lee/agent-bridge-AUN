import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
        if (args[0] === "/Delete") return "";
        if (args[0] === "/Query") throw new Error("The specified task name does not exist in the system.");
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

test("Windows 启动回执超时先持久取消并以普通权限删除临时计划任务", async () => fixture(async (context, spec, commands, dependencies) => {
  const { launchDesktopProcess } = load();
  const timeoutDependencies = {
    ...dependencies,
    timeoutMs: 1,
    execute: async (file: string, args: string[]) => {
      commands.push([file, ...args]);
      if (file === context.host) return "S-1-5-21-1-2-3-1001";
      return "";
    },
  };
  await assert.rejects(launchDesktopProcess(context, spec, timeoutDependencies), /结果未知/);
  assert.ok(!commands.some(item => item[0] === "/End" || item[1] === "/End"));
  assert.ok(commands.some(item => item[1] === "/Delete" && item[3] === `AgentBridge-Process-${spec.id}`));
  await readFile(join(spec.directory, "desktop-process-" + spec.id, "cancelled"));
}));

test("结束任务失败后迟到 750ms 的 runner 不得再启动子进程", async () => fixture(async (context, spec, commands, dependencies) => {
  let lateRunner: Promise<string> | undefined;
  const execute = async (file: string, args: string[]) => {
    if (file === context.host) return dependencies.execute(file, args);
    if (args[0] === "/Run") { lateRunner = delay(750).then(() => dependencies.execute(file, args)); return ""; }
    commands.push([file, ...args]);
    return "";
  };
  await assert.rejects(load().launchDesktopProcess(context, spec, { ...dependencies, timeoutMs: 1, execute,
  }), /结果未知/);
  await lateRunner;
  const directory = join(spec.directory, "desktop-process-" + spec.id);
  const ended = await exit(join(directory, "exit.json"));
  assert.match(ended.error ?? "", /取消/);
  await assert.rejects(readFile(join(directory, "started.json")), { code: "ENOENT" });
}));

test("持久取消标志会终止已经启动的子进程", async () => fixture(async (context, spec, _commands, dependencies) => {
  spec.args = ["-e", "setTimeout(()=>{},5000)"];
  const result = await load().launchDesktopProcess(context, spec, dependencies);
  try {
    await writeFile(join(spec.directory, "desktop-process-" + spec.id, "cancelled"), "");
    const ended = await exit(result.exitPath);
    assert.match(ended.error ?? "", /取消/);
    assert.match(await readFile(join(spec.directory, "desktop-process-" + spec.id, "runner.cjs"), "utf8"), /writeFileSync\(cleanupError,cancellationError\)/);
    assert.throws(() => process.kill(result.pid, 0), { code: "ESRCH" });
  } finally {
    try { process.kill(result.pid, "SIGKILL"); } catch {}
    await exit(result.exitPath);
  }
}));

test("临时任务清理不使用提权路径，真实失败保留原始错误和清理诊断", async () => fixture(async (context, spec, commands, dependencies) => {
  await assert.rejects(load().launchDesktopProcess(context, spec, { ...dependencies,
    execute: async (file: string, args: string[]) => {
      commands.push([file, ...args]);
      if (file === context.host) return "S-1-5-21-1-2-3-1001";
      if (args[0] === "/Run") throw new Error("原始启动失败");
      if (args[0] === "/Query") return '"\\AgentBridge-Process-' + spec.id + '"';
      throw new Error("清理拒绝访问");
    },
  }), /原始启动失败[\s\S]*清理失败[\s\S]*拒绝访问/);
  assert.ok(commands.some(item => item[1] === "/Delete"));
}));

test("已不存在的临时任务凭查询证据清理，不请求 UAC", async () => fixture(async (context, spec, commands, dependencies) => {
  await assert.rejects(load().launchDesktopProcess(context, spec, { ...dependencies,
    execute: async (file: string, args: string[]) => {
      commands.push([file, ...args]);
      if (file === context.host) return "S-1-5-21-1-2-3-1001";
      if (args[0] === "/Run") throw new Error("原始启动失败");
      if (args[0] === "/Query") throw new Error("The specified task name does not exist in the system.");
      throw new Error("不应尝试删除不存在的任务");
    },
  }), /原始启动失败/);
  assert.ok(!commands.some(item => item[1] === "/Delete" || item[1] === "/End"));
  assert.equal(commands.filter(item => item[0] === "/Create").length, 1);
}));

test("taskkill 失败与原始启动失败一起报告", async () => fixture(async (context, spec, commands, dependencies) => {
  await assert.rejects(load().launchDesktopProcess(context, spec, { ...dependencies,
    execute: async (file: string, args: string[]) => {
      commands.push([file, ...args]);
      if (file === context.host) return "S-1-5-21-1-2-3-1001";
      if (args[0] === "/Run") {
        const directory = join(spec.directory, "desktop-process-" + spec.id);
        await writeFile(join(directory, "started.json"), JSON.stringify({ id: spec.id, pid: 54321 }));
        throw new Error("原始启动失败");
      }
      if (args[0] === "/Delete") return "";
      if (args[0] === "/Query") throw new Error("任务不存在");
      if (file.endsWith("taskkill.exe")) throw new Error("taskkill 拒绝访问");
      return "";
    },
  }), /原始启动失败[\s\S]*taskkill 拒绝访问/);
  assert.ok(commands.some(item => item[0].endsWith("taskkill.exe")));
}));

test("计划任务创建实际成功但返回异常时仍持久取消并删除任务", async () => fixture(async (context, spec, commands, dependencies) => {
  await assert.rejects(load().launchDesktopProcess(context, spec, { ...dependencies,
    changeTasks: async (args: string[][]) => { commands.push(...args); throw new Error("Create 返回异常"); },
    execute: async (file: string, args: string[]) => {
      commands.push([file, ...args]);
      if (file === context.host) return "S-1-5-21-1-2-3-1001";
      if (args[0] === "/Query") return '"\\AgentBridge-Process-' + spec.id + '"';
      if (args[0] === "/Delete") return "";
      throw new Error("不应启动 runner");
    },
  }), /Create 返回异常/);
  const directory = join(spec.directory, "desktop-process-" + spec.id);
  await readFile(join(directory, "cancelled"));
  assert.ok(commands.some(item => item[1] === "/Delete"));
  assert.ok(!commands.some(item => item[1] === "/Run" || item[1] === "/End"));
}));

test("预先取消不会注册任务或启动 runner", async () => fixture(async (context, spec, commands, dependencies) => {
  const controller = new AbortController(); controller.abort();
  await assert.rejects(load().launchDesktopProcess(context, spec, { ...dependencies, signal: controller.signal }), /取消|aborted/i);
  assert.deepEqual(commands, []);
  await assert.rejects(readFile(join(spec.directory, "desktop-process-" + spec.id, "runner.cjs")), { code: "ENOENT" });
}));

test("等待回执时取消会持久化取消标志并阻止迟到 runner", async () => fixture(async (context, spec, commands, dependencies) => {
  const controller = new AbortController();
  let lateRunner: Promise<string> | undefined;
  let failure: unknown;
  try {
    await load().launchDesktopProcess(context, spec, { ...dependencies, signal: controller.signal,
      execute: async (file: string, args: string[]) => {
        if (file === context.host) return dependencies.execute(file, args);
        commands.push([file, ...args]);
        if (args[0] === "/Run") {
          lateRunner = delay(750).then(() => dependencies.execute(file, args));
          setTimeout(() => controller.abort(), 40);
        }
        return "";
      },
    });
  } catch (error) { failure = error; }
  await lateRunner;
  const directory = join(spec.directory, "desktop-process-" + spec.id);
  await exit(join(directory, "exit.json"));
  assert.match(String(failure), /取消|aborted/i);
  await readFile(join(directory, "cancelled"));
  await assert.rejects(readFile(join(directory, "started.json")), { code: "ENOENT" });
}));

test("runner 已进入启动但尚无子进程回执时清理不能先结束监督进程", async () => fixture(async (context, spec, commands, dependencies) => {
  const directory = join(spec.directory, "desktop-process-" + spec.id);
  await assert.rejects(load().launchDesktopProcess(context, spec, { ...dependencies, timeoutMs: 1,
    execute: async (file: string, args: string[]) => {
      commands.push([file, ...args]);
      if (file === context.host) return "S-1-5-21-1-2-3-1001";
      if (args[0] === "/Run") await writeFile(join(directory, "running"), "true");
      return "";
    },
  }), /结果未知/);
  assert.ok(!commands.some(item => item[0] === "/End" || item[1] === "/End"));
  assert.ok(commands.some(item => item[1] === "/Delete"));
  await readFile(join(directory, "cancelled"));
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
