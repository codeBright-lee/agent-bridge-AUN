import { createHash, randomUUID } from "node:crypto";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { mkdir, open, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SetupStep, Wizard } from "./automatic";
import { Journal, Paths, readJson, run, saveJson, systemExe } from "./common";
import { WindowsBridge } from "./windows";

export interface Task { id: string; status: "running" | "completed" | "failed" | "cancelled"; message: string; steps: SetupStep[]; error?: string; }
interface RecordFile { task: Task; operation: "setup" | "onboard"; pid?: number; createdAt: number; processCreated?: string; processCommand?: string; }
interface Lock { taskId: string; pid: number; createdAt: number; processCreated?: string; processCommand?: string; }
const xml = (value: string) => value.replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[char]!);
const alive = (pid: number) => { if (!Number.isSafeInteger(pid) || pid < 1) return false; try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; } };

export class DesktopTasks {
  readonly root: string;
  readonly lockFile: string;
  constructor(readonly context: Paths, readonly log: Journal, readonly launch?: (id: string) => Promise<void>) {
    const scope = createHash("sha256").update(context.install + "\0" + context.state).digest("hex").slice(0, 24);
    this.root = join(context.local, "mu-agent-bridge", "desktop-runs", scope); this.lockFile = join(this.root, "active.lock");
  }
  static assertId(id: unknown): asserts id is string {
    if (typeof id !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)) throw new Error("任务编号无效。");
  }
  directory(id: string): string { DesktopTasks.assertId(id); return join(this.root, id); }
  private async record(id: string): Promise<RecordFile> {
    const value = await readJson<RecordFile>(join(this.directory(id), "status.json"));
    if (value?.task?.id !== id || !["running", "completed", "failed", "cancelled"].includes(value.task.status) || !Array.isArray(value.task.steps) || !Number.isFinite(value.createdAt)) throw new Error("桌面任务记录无效。");
    return value;
  }
  private async release(id: string): Promise<void> {
    const lock = await readJson<Lock | undefined>(this.lockFile, undefined);
    if (lock?.taskId === id) await rm(this.lockFile, { force: true });
  }
  private async processIdentity(pid: number): Promise<{ created?: string; command?: string; alive: boolean }> {
    if (!alive(pid)) return { alive: false };
    if (process.platform !== "win32") return { alive: true };
    try {
      const processes = JSON.parse(await run(this.context.host, ["processes"])) as Array<{ pid: number; created: string; command: string }>;
      const process = processes.find(item => item.pid === pid);
      return process ? { alive: true, created: process.created, command: process.command } : { alive: false };
    } catch (error) { throw new Error("无法核对维护进程创建身份，已保留任务锁。", { cause: error }); }
  }
  private async ownerAlive(lock: Lock): Promise<boolean> {
    const identity = await this.processIdentity(lock.pid);
    if (!identity.alive) return false;
    if (process.platform !== "win32") return true;
    return !!identity.created && identity.created === lock.processCreated && !!identity.command && identity.command === lock.processCommand;
  }
  private async currentIdentity() {
    const identity = await this.processIdentity(process.pid);
    return { ...(identity.created ? { processCreated: identity.created } : {}), ...(identity.command ? { processCommand: identity.command } : {}) };
  }
  private async lock(id: string): Promise<void> {
    await mkdir(this.root, { recursive: true });
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const handle = await open(this.lockFile, "wx");
        try { await handle.writeFile(JSON.stringify({ taskId: id, pid: process.pid, createdAt: Date.now(), ...await this.currentIdentity() })); } finally { await handle.close(); }
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const previous = await readJson<Lock>(this.lockFile);
        DesktopTasks.assertId(previous.taskId);
        if (await this.ownerAlive(previous) || Date.now() - previous.createdAt < 60_000) throw new Error("另一个桌面维护任务正在运行，请等待完成或取消。");
        if (existsSync(join(this.directory(previous.taskId), "status.json"))) await this.get(previous.taskId);
        await this.release(previous.taskId);
      }
    }
    throw new Error("无法取得桌面维护锁。");
  }
  async exclusive<T>(work: () => Promise<T>): Promise<T> {
    const id = randomUUID(); await this.lock(id);
    try { return await work(); } finally { await this.release(id); }
  }
  async get(id: string): Promise<Task> {
    const record = await this.record(id);
    if (record.task.status === "running" && (record.pid !== undefined ? !await this.ownerAlive({ taskId: id, ...record, pid: record.pid }) : Date.now() - record.createdAt > 60_000)) {
      record.task.status = "failed"; record.task.error = "任务进程已退出，已有后台与身份进度保留，可重新执行。"; record.task.message = record.task.error;
      await saveJson(join(this.directory(id), "status.json"), record); await this.release(id);
    }
    return record.task;
  }
  async latest(): Promise<Task | undefined> {
    const latest = await readJson<{ taskId: string } | undefined>(join(this.root, "latest.json"), undefined);
    return latest ? this.get(latest.taskId) : undefined;
  }
  async cancel(id: string): Promise<Task> {
    const task = await this.get(id);
    if (task.status !== "running") return task;
    await writeFile(join(this.directory(id), "cancel"), "取消", "utf8");
    return { ...task, message: "已请求取消，等待当前步骤到达安全边界；原后台与身份进度保留。" };
  }
  async start(operation: "setup" | "onboard", input: unknown): Promise<Task> {
    const id = randomUUID(); await this.lock(id);
    const directory = this.directory(id), task: Task = { id, status: "running", message: "等待独立 Windows 任务开始。", steps: [] };
    try {
      await mkdir(directory, { recursive: true });
      await saveJson(join(directory, "input.json"), { operation, input });
      await saveJson(join(directory, "status.json"), { task, operation, createdAt: Date.now() });
      await saveJson(join(this.root, "latest.json"), { taskId: id });
      if (this.launch) await this.launch(id); else await this.schedule(id);
      return task;
    } catch (error) {
      task.status = "failed"; task.error = String(error); task.message = "独立任务启动失败。";
      await saveJson(join(directory, "status.json"), { task, operation, createdAt: Date.now() }); await this.release(id); throw error;
    }
  }
  private async schedule(id: string): Promise<void> {
    const directory = this.directory(id), name = "AgentBridge-Desktop-" + id;
    const sid = (await run(this.context.host, ["sid"])).trim();
    if (!/^S-1-\d+(?:-\d+)+$/.test(sid)) throw new Error("无法确认 Windows 用户 SID，未启动任务。");
    const environment = Object.fromEntries(["USERPROFILE", "LOCALAPPDATA", "APPDATA", "TMPDIR", "AGENT_BRIDGE_STATE_DIR", "AUN_HOME", "HERMES_HOME"].filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
    const runner = join(directory, "worker.cjs"), output = join(directory, "output.log");
    const modulePath = join(this.context.install, "node", "desktop-tasks.js");
    const script = [
      "const fs = require('node:fs');",
      "Object.assign(process.env, " + JSON.stringify(environment) + ");",
      "const output = fs.openSync(" + JSON.stringify(output) + ", 'a');",
      "process.stdout.write = process.stderr.write = chunk => { fs.writeSync(output, chunk); return true; };",
      "require(" + JSON.stringify(modulePath) + ").desktopWorker(" + JSON.stringify(this.context) + ", " + JSON.stringify(id) + ").catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {",
      "require('node:child_process').spawnSync(" + JSON.stringify(systemExe("schtasks.exe")) + ", ['/Delete', '/TN', " + JSON.stringify(name) + ", '/F'], { windowsHide: true, stdio: 'ignore' }); fs.closeSync(output); });",
    ].join("\n");
    await writeFile(runner, script, "utf8");
    const definition = join(directory, "task.xml");
    await writeFile(definition, "\uFEFF" + '<?xml version="1.0" encoding="UTF-16"?><Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><Principals><Principal id="Author"><UserId>' + sid + '</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals><Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT0S</ExecutionTimeLimit></Settings><Actions Context="Author"><Exec><Command>' + xml(this.context.node) + '</Command><Arguments>' + xml('"' + runner + '"') + '</Arguments><WorkingDirectory>' + xml(directory) + '</WorkingDirectory></Exec></Actions></Task>', "utf16le");
    const bridge = new WindowsBridge(this.context, this.log);
    await bridge.changeTasks([["/Create", "/TN", name, "/XML", definition]]);
    try { await run(systemExe("schtasks.exe"), ["/Run", "/TN", name]); }
    catch (error) { await bridge.changeTasks([["/Delete", "/TN", name, "/F"]]).catch(failure => this.log.error(failure)); throw error; }
  }
  async work(id: string, operation: (operation: "setup" | "onboard", input: any, wizard: Wizard) => Promise<unknown>): Promise<void> {
    const directory = this.directory(id), record = await this.record(id), request = await readJson<any>(join(directory, "input.json"));
    if (record.task.status !== "running" || !["setup", "onboard"].includes(request.operation) || request.operation !== record.operation) throw new Error("桌面任务状态与输入不一致，未执行。");
    const lock = await readJson<Lock>(this.lockFile);
    if (lock.taskId !== id) throw new Error("桌面任务不持有维护锁，未执行。");
    if (record.pid !== undefined && await this.ownerAlive({ taskId: id, ...record, pid: record.pid })) throw new Error("桌面任务已有工作进程，未重复执行。");
    const claim = join(directory, "worker.claim");
    try {
      const handle = await open(claim, "wx");
      try { await handle.writeFile(JSON.stringify({ taskId: id, pid: process.pid, createdAt: Date.now(), ...await this.currentIdentity() })); } finally { await handle.close(); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      throw new Error("桌面任务已被工作进程领取，未重复执行。");
    }
    record.pid = process.pid;
    Object.assign(record, await this.currentIdentity());
    await saveJson(this.lockFile, { taskId: id, pid: process.pid, createdAt: record.createdAt, ...await this.currentIdentity() });
    const controller = new AbortController(), cancellation = join(directory, "cancel");
    const persist = () => {
      const file = join(directory, "status.json"), temporary = file + "." + process.pid + ".new";
      writeFileSync(temporary, JSON.stringify(record)); renameSync(temporary, file);
    };
    const checkCancel = () => {
      // 后台切换和回滚必须完整执行，setup 在整段安装结束后接受取消。
      if (existsSync(cancellation) && record.operation !== "setup") controller.abort(new Error("用户取消任务，已有身份与进度保留。"));
    };
    const wizard: Wizard = {
      signal: controller.signal,
      status: message => { record.task.message = message; persist(); },
      progress: step => { const index = record.task.steps.findIndex(item => item.id === step.id); if (index < 0) record.task.steps.push(step); else record.task.steps[index] = step; record.task.message = step.detail; persist(); },
      async ask(_message, initial) { return initial ?? ""; },
      async identity(initial) { return { bridgeAid: initial.bridgeAid, ownerAid: initial.ownerAid }; },
    };
    persist();
    const timer = setInterval(checkCancel, 200);
    try {
      if (existsSync(cancellation)) throw new Error("任务已取消。");
      checkCancel();
      const result = await operation(request.operation, request.input, wizard);
      await saveJson(join(directory, "result.json"), result);
      record.task.status = existsSync(cancellation) ? "cancelled" : "completed";
      record.task.message = record.task.status === "completed" ? "任务完成。" : "已在安全边界取消，后台和身份进度保留。";
    } catch (error) {
      record.task.status = existsSync(cancellation) || controller.signal.aborted ? "cancelled" : "failed";
      record.task.error = error instanceof Error ? error.message : String(error); record.task.message = record.task.error;
      this.log.error(error);
    } finally { clearInterval(timer); persist(); await rm(claim, { force: true }); await this.release(id); }
  }
}
export async function desktopWorker(context: Paths, id: string): Promise<void> {
  const log = new Journal(context), tasks = new DesktopTasks(context, log);
  const { DesktopMaintenance } = await import("./desktop");
  await tasks.work(id, (operation, input, wizard) => new DesktopMaintenance(context, log).work(operation, input, wizard));
}

