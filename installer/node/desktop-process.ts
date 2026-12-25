import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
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
  signal?: AbortSignal;
}
const xml = (value: string) => value.replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[char]!);
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const taskMissing = (error: unknown) => /(?:specified task name .* does not exist|task .* (?:does not exist|was not found|not found)|the system cannot find the file specified|指定的任务.*不存在|任务.*不存在|系统找不到指定的文件|0x80070002)/i.test(errorText(error));

/** Windows 计划任务隔离 SSH/UI 的作业对象；detached 本身不能保证跨会话存活。 */
export async function launchDesktopProcess(context: Paths, spec: DesktopProcessSpec, io: ProcessIO = {}): Promise<DesktopProcessLaunch> {
  io.signal?.throwIfAborted();
  DesktopTasks.assertId(spec.id);
  if ([spec.directory, spec.executable, spec.cwd, spec.logPath].some(path => typeof path !== "string" || !isAbsolute(path) || path.includes("\0"))
    || !Array.isArray(spec.args) || spec.args.some(argument => typeof argument !== "string" || argument.includes("\0"))
    || (spec.unsetEnv !== undefined && (!Array.isArray(spec.unsetEnv) || spec.unsetEnv.some(name => typeof name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))))) throw new Error("独立进程路径或参数无效。");
  const execute = io.execute ?? run, platform = io.platform ?? process.platform, timeoutMs = io.timeoutMs ?? 30_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) throw new Error("独立进程启动期限无效。");
  const directory = join(spec.directory, "desktop-process-" + spec.id);
  await mkdir(spec.directory, { recursive: true }); await mkdir(directory, { mode: 0o700 });
  const receiptPath = join(directory, "started.json"), exitPath = join(directory, "exit.json"), cancelledPath = join(directory, "cancelled"), cleanupErrorPath = join(directory, "cleanup-error"), runner = join(directory, "runner.cjs");
  const taskName = platform === "win32" ? "AgentBridge-Process-" + spec.id : undefined;
  let cleanupTask: () => Promise<void> = async () => {};
  const script = [
    "const fs = require('node:fs'), path = require('node:path'), cp = require('node:child_process');",
    "const spec = " + JSON.stringify(spec) + ";",
    "const receipt = " + JSON.stringify(receiptPath) + ", result = " + JSON.stringify(exitPath) + ", cancelled = " + JSON.stringify(cancelledPath) + ", cleanupError = " + JSON.stringify(cleanupErrorPath) + ";",
    "fs.mkdirSync(path.dirname(spec.logPath), { recursive: true }); fs.closeSync(fs.openSync(spec.logPath, 'a', 0o600));",
    "const save = (file, value) => { fs.writeFileSync(file + '.new', JSON.stringify(value), {mode:0o600}); fs.renameSync(file + '.new', file); };",
    "const log = chunk => { const bytes = Buffer.from(chunk), limit = 2 * 1024 * 1024; if(fs.statSync(spec.logPath).size + bytes.length > limit) fs.writeFileSync(spec.logPath, ''); fs.appendFileSync(spec.logPath, bytes.subarray(Math.max(0, bytes.length-limit))); };",
    "let child, ended = false, cancellationError, cancellationTried = false;",
    "const isCancelled = () => fs.existsSync(cancelled);",
    "let cancellationTimer;",
    "const finish = (code, signal, error) => { if(ended)return; ended=true; if(cancellationTimer) clearInterval(cancellationTimer); let detail = error;",
    ...(taskName ? ["if(process.platform === 'win32' && !isCancelled()){const removed=cp.spawnSync(" + JSON.stringify(systemExe("schtasks.exe")) + ", ['/Delete','/TN'," + JSON.stringify(taskName) + ",'/F'], {windowsHide:true,encoding:'utf8'}); if(removed.error || removed.status !== 0) detail=[detail,'清理临时计划任务失败：'+(removed.error || removed.stderr || removed.status)].filter(Boolean).join('；');}"] : []),
    "if(isCancelled()) detail=[detail,cancellationError,'桌面启动已取消'].filter(Boolean).join('；'); save(result, {id:spec.id,pid:child?.pid,code,signal,error:detail,finishedAt:Date.now()}); };",
    "const childEnv = {...process.env,...spec.env}; for (const name of (spec.unsetEnv || [])) delete childEnv[name];",
    "if(isCancelled()){ finish(null,null,'桌面启动已取消'); return; }",
    "try { child = cp.spawn(spec.executable, spec.args, {cwd:spec.cwd,env:childEnv,windowsHide:true,shell:false,stdio:['ignore','ignore','pipe']});",
    "child.stderr.on('data', log); child.once('spawn', () => save(receipt, {id:spec.id,pid:child.pid,startedAt:Date.now()}));",
    "child.once('error', error => {log(String(error));finish(null,null,String(error));}); child.once('close', (code,signal) => finish(code,signal));",
    "cancellationTimer = setInterval(() => { if(!isCancelled() || !child?.pid || cancellationTried || child.exitCode !== null || child.signalCode !== null) return; cancellationTried=true; try { if(process.platform === 'win32'){const killed=cp.spawnSync(" + JSON.stringify(systemExe("taskkill.exe")) + ", ['/PID',String(child.pid),'/T','/F'], {windowsHide:true,encoding:'utf8'}); if(killed.error || killed.status !== 0) cancellationError='终止子进程失败：'+(killed.error || killed.stderr || killed.status); } else process.kill(child.pid,'SIGKILL'); } catch(error) { cancellationError='终止子进程失败：'+String(error); } if(cancellationError) fs.writeFileSync(cleanupError,cancellationError); },50); cancellationTimer.unref?.();",
    "} catch(error) { log(String(error)); finish(null,null,String(error)); }",
  ].join("\n");
  await writeFile(runner, script, { encoding: "utf8", mode: 0o600 });
  cleanupTask = async () => {
    await writeFile(cancelledPath, "取消\n", { mode: 0o600 });
    const failures: unknown[] = [];
    if (taskName) {
      const schtasks = systemExe("schtasks.exe");
      let absent = false;
      try { await execute(schtasks, ["/Query", "/TN", taskName]); }
      catch (error) { if (taskMissing(error)) absent = true; }
      if (!absent) try { await execute(schtasks, ["/Delete", "/TN", taskName, "/F"]); }
      catch (deleteError) {
        try { await execute(schtasks, ["/Query", "/TN", taskName]); failures.push(deleteError); }
        catch (queryError) { if (!taskMissing(queryError)) failures.push(deleteError, queryError); }
      }
    }
    let receipt: any, ended: any;
    for (let attempt = 0; attempt < 50; attempt++) {
      receipt = await readJson<any>(receiptPath, undefined); ended = await readJson<any>(exitPath, undefined);
      if (ended) break;
      await delay(20);
    }
    if (!ended && Number.isSafeInteger(receipt?.pid) && receipt.pid > 0) {
      try {
        if (taskName) await execute(systemExe("taskkill.exe"), ["/PID", String(receipt.pid), "/T", "/F"]);
        else process.kill(receipt.pid, "SIGKILL");
      } catch (error) { failures.push(error); }
      if (!failures.length) {
        for (let attempt = 0; attempt < 50; attempt++) {
          ended = await readJson<any>(exitPath, undefined);
          if (ended) break;
          await delay(20);
        }
        if (!ended) failures.push(new Error("未确认独立进程已退出，诊断：" + exitPath));
      }
    }
    try { const runnerFailure = await readFile(cleanupErrorPath, "utf8"); if (runnerFailure) failures.push(new Error(runnerFailure)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") failures.push(error); }
    if (failures.length) throw new Error("清理失败：" + failures.map(errorText).join("；"));
  };
  if (taskName) {
    const sid = (await execute(context.host, ["sid"])).trim();
    if (!/^S-1-\d+(?:-\d+)+$/.test(sid)) throw new Error("无法确认独立进程的 Windows 用户 SID。");
    const definition = join(directory, "task.xml");
    await writeFile(definition, "\uFEFF" + '<?xml version="1.0" encoding="UTF-16"?><Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><Principals><Principal id="Author"><UserId>' + sid + '</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals><Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT0S</ExecutionTimeLimit></Settings><Actions Context="Author"><Exec><Command>' + xml(context.host) + '</Command><Arguments>' + xml('run-hidden "' + context.node + '" "' + runner + '"') + '</Arguments><WorkingDirectory>' + xml(directory) + '</WorkingDirectory></Exec></Actions></Task>', "utf16le");
    const changeTasks = io.changeTasks ?? ((commands: string[][]) => new WindowsBridge(context, new Journal(context)).changeTasks(commands));
    try {
      io.signal?.throwIfAborted();
      await changeTasks([["/Create", "/TN", taskName, "/XML", definition]]);
      io.signal?.throwIfAborted();
      await execute(systemExe("schtasks.exe"), ["/Run", "/TN", taskName]);
    }
    catch (error) {
      try { await cleanupTask(); }
      catch (cleanupError) { throw new Error(`${error instanceof Error ? error.message : String(error)}；清理失败：${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`, { cause: cleanupError }); }
      throw error;
    }
  } else {
    const child = spawn(context.node, [runner], { detached: true, windowsHide: true, stdio: "ignore", cwd: directory });
    await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); }); child.unref();
  }
  const deadline = Date.now() + timeoutMs;
  try {
    do {
      io.signal?.throwIfAborted();
      const receipt = await readJson<any>(receiptPath, undefined), ended = await readJson<any>(exitPath, undefined);
      if (ended?.error || ended && ended.code !== 0) throw new Error("独立进程启动失败：" + (ended.error ?? "退出码 " + ended.code) + "；诊断：" + spec.logPath);
      if (receipt?.id === spec.id && Number.isSafeInteger(receipt.pid) && receipt.pid > 0) return { pid: receipt.pid, logPath: spec.logPath, receiptPath, exitPath, ...(taskName ? { taskName } : {}) };
      if (Date.now() < deadline) await delay(20);
    } while (Date.now() < deadline);
    throw new Error("独立进程启动结果未知，未自动重试；请核对回执：" + receiptPath + "；诊断：" + spec.logPath);
  } catch (error) {
    try { await cleanupTask(); }
    catch (cleanupError) { throw new Error(`${error instanceof Error ? error.message : String(error)}；清理失败：${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`, { cause: cleanupError }); }
    throw error;
  }
}
