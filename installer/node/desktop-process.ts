import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Journal, Paths, readJson, run, systemExe } from "./common";
import { DesktopTasks } from "./desktop-tasks";
import { WindowsBridge } from "./windows";

export interface DesktopProcessSpec {
  id: string; directory: string; executable: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; logPath: string; unsetEnv?: string[];
}
export interface DesktopProcessLaunch { pid: number; logPath: string; taskName?: string; receiptPath: string; exitPath: string; }
interface ProcessIO {
  platform?: NodeJS.Platform; timeoutMs?: number;
  execute?: (file: string, args: string[]) => Promise<string>;
  changeTasks?: (commands: string[][]) => Promise<void>;
}
const xml = (value: string) => value.replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[char]!);

/** Windows 计划任务隔离 SSH/UI 的作业对象；detached 本身不能保证跨会话存活。 */
export async function launchDesktopProcess(context: Paths, spec: DesktopProcessSpec, io: ProcessIO = {}): Promise<DesktopProcessLaunch> {
  DesktopTasks.assertId(spec.id);
  if ([spec.directory, spec.executable, spec.cwd, spec.logPath].some(path => typeof path !== "string" || !isAbsolute(path) || path.includes("\0"))
    || !Array.isArray(spec.args) || spec.args.some(argument => typeof argument !== "string" || argument.includes("\0"))
    || (spec.unsetEnv !== undefined && (!Array.isArray(spec.unsetEnv) || spec.unsetEnv.some(name => typeof name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))))) throw new Error("独立进程路径或参数无效。");
  const execute = io.execute ?? run, platform = io.platform ?? process.platform, timeoutMs = io.timeoutMs ?? 30_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) throw new Error("独立进程启动期限无效。");
  const directory = join(spec.directory, "desktop-process-" + spec.id);
  await mkdir(spec.directory, { recursive: true }); await mkdir(directory, { mode: 0o700 });
  const receiptPath = join(directory, "started.json"), exitPath = join(directory, "exit.json"), runner = join(directory, "runner.cjs");
  const taskName = platform === "win32" ? "AgentBridge-Process-" + spec.id : undefined;
  const script = [
    "const fs = require('node:fs'), path = require('node:path'), cp = require('node:child_process');",
    "const spec = " + JSON.stringify(spec) + ";",
    "const receipt = " + JSON.stringify(receiptPath) + ", result = " + JSON.stringify(exitPath) + ";",
    "fs.mkdirSync(path.dirname(spec.logPath), { recursive: true }); fs.closeSync(fs.openSync(spec.logPath, 'a', 0o600));",
    "const save = (file, value) => { fs.writeFileSync(file + '.new', JSON.stringify(value), {mode:0o600}); fs.renameSync(file + '.new', file); };",
    "const log = chunk => { const bytes = Buffer.from(chunk), limit = 2 * 1024 * 1024; if(fs.statSync(spec.logPath).size + bytes.length > limit) fs.writeFileSync(spec.logPath, ''); fs.appendFileSync(spec.logPath, bytes.subarray(Math.max(0, bytes.length-limit))); };",
    "let child, ended = false;",
    "const finish = (code, signal, error) => { if(ended)return; ended=true; save(result, {id:spec.id,pid:child?.pid,code,signal,error,finishedAt:Date.now()});",
    ...(taskName ? ["cp.spawnSync(" + JSON.stringify(systemExe("schtasks.exe")) + ", ['/Delete','/TN'," + JSON.stringify(taskName) + ",'/F'], {windowsHide:true,stdio:'ignore'});"] : []),
    "};",
    "const childEnv = {...process.env,...spec.env}; for (const name of (spec.unsetEnv || [])) delete childEnv[name];",
    "try { child = cp.spawn(spec.executable, spec.args, {cwd:spec.cwd,env:childEnv,windowsHide:true,shell:false,stdio:['ignore','ignore','pipe']});",
    "child.stderr.on('data', log); child.once('spawn', () => save(receipt, {id:spec.id,pid:child.pid,startedAt:Date.now()}));",
    "child.once('error', error => {log(String(error));finish(null,null,String(error));}); child.once('close', (code,signal) => finish(code,signal));",
    "} catch(error) { log(String(error)); finish(null,null,String(error)); }",
  ].join("\n");
  await writeFile(runner, script, { encoding: "utf8", mode: 0o600 });
  if (taskName) {
    const sid = (await execute(context.host, ["sid"])).trim();
    if (!/^S-1-\d+(?:-\d+)+$/.test(sid)) throw new Error("无法确认独立进程的 Windows 用户 SID。");
    const definition = join(directory, "task.xml");
    await writeFile(definition, "\uFEFF" + '<?xml version="1.0" encoding="UTF-16"?><Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><Principals><Principal id="Author"><UserId>' + sid + '</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals><Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT0S</ExecutionTimeLimit></Settings><Actions Context="Author"><Exec><Command>' + xml(context.host) + '</Command><Arguments>' + xml('run-hidden "' + context.node + '" "' + runner + '"') + '</Arguments><WorkingDirectory>' + xml(directory) + '</WorkingDirectory></Exec></Actions></Task>', "utf16le");
    const changeTasks = io.changeTasks ?? ((commands: string[][]) => new WindowsBridge(context, new Journal(context)).changeTasks(commands));
    await changeTasks([["/Create", "/TN", taskName, "/XML", definition]]);
    try { await execute(systemExe("schtasks.exe"), ["/Run", "/TN", taskName]); }
    catch (error) { await changeTasks([["/Delete", "/TN", taskName, "/F"]]).catch(() => {}); throw error; }
  } else {
    const child = spawn(context.node, [runner], { detached: true, windowsHide: true, stdio: "ignore", cwd: directory });
    await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); }); child.unref();
  }
  const deadline = Date.now() + timeoutMs;
  do {
    const receipt = await readJson<any>(receiptPath, undefined), ended = await readJson<any>(exitPath, undefined);
    if (ended?.error || ended && ended.code !== 0) throw new Error("独立进程启动失败：" + (ended.error ?? "退出码 " + ended.code) + "；诊断：" + spec.logPath);
    if (receipt?.id === spec.id && Number.isSafeInteger(receipt.pid) && receipt.pid > 0) return { pid: receipt.pid, logPath: spec.logPath, receiptPath, exitPath, ...(taskName ? { taskName } : {}) };
    if (Date.now() < deadline) await delay(20);
  } while (Date.now() < deadline);
  throw new Error("独立进程启动结果未知，未自动重试；请核对回执：" + receiptPath + "；诊断：" + spec.logPath);
}
