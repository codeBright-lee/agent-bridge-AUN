import { createHash, randomUUID } from "node:crypto";
import { existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, open, readdir, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SetupStep, Wizard } from "./automatic";
import { Journal, Paths, readJson, run, saveJson, systemExe } from "./common";
import { WindowsBridge } from "./windows";

interface TaskEvent { at: number; state: "waiting" | "success" | "error" | "info"; message: string; }
export interface Task { id: string; operation?: DesktopOperation; status: "running" | "completed" | "failed" | "cancelled"; message: string; steps: SetupStep[]; error?: string; events?: TaskEvent[]; }
function appendEvent(task: Task, state: TaskEvent["state"], message: string): void {
  const text = message.trim();
  if (!text) return;
  const events = task.events ??= [];
  const entry = text.length > 1500 ? text.slice(0, 1500) + "…" : text;
  if (events.at(-1)?.state === state && events.at(-1)?.message === entry) return;
  events.push({ at: Date.now(), state, message: entry });
  if (events.length > 100) events.shift();
}
const operations = ["setup", "setup-agent", "plugin-update", "onboard", "owner-repair", "agent-connect", "agent-test"] as const;
export type DesktopOperation = typeof operations[number];
interface RecordFile { task: Task; operation: DesktopOperation; pid?: number; createdAt: number; processCreated?: string; processCommand?: string; }
interface Lock { taskId: string; ownerId: string; pid: number; createdAt: number; processCreated?: string; processCommand?: string; }
const xml = (value: string) => value.replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[char]!);
const alive = (pid: number) => { if (!Number.isSafeInteger(pid) || pid < 1) return false; try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; } };

export class DesktopTasks {
  readonly root: string;
  readonly lockDirectory: string;
  constructor(readonly context: Paths, readonly log: Journal, readonly launch?: (id: string) => Promise<void>) {
    const scope = createHash("sha256").update(context.install + "\0" + context.state).digest("hex").slice(0, 24);
    this.root = join(context.local, "agent-bridge-aun", "desktop-runs", scope); this.lockDirectory = join(this.root, "active.lock");
  }
  static assertId(id: unknown): asserts id is string {
    if (typeof id !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)) throw new Error("任务编号无效。");
  }
  directory(id: string): string { DesktopTasks.assertId(id); return join(this.root, id); }
  private async record(id: string): Promise<RecordFile> {
    const value = await readJson<RecordFile>(join(this.directory(id), "status.json"));
    if (value?.task?.id !== id || !["running", "completed", "failed", "cancelled"].includes(value.task.status) || !Array.isArray(value.task.steps) || !operations.includes(value.operation) || !Number.isFinite(value.createdAt)) throw new Error("桌面任务记录无效。");
    if (value.task.operation !== undefined && value.task.operation !== value.operation) throw new Error("桌面任务操作记录不一致。");
    if (!Array.isArray(value.task.events)) delete value.task.events;
    value.task.operation = value.operation;
    return value;
  }
  private async readLock(): Promise<Lock | undefined> {
    let entries: string[];
    try { entries = await readdir(this.lockDirectory); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
    if (!entries.length) return undefined;
    if (entries.length !== 1 || !/^[a-f0-9-]{36}\.json$/.test(entries[0])) throw new Error("维护锁所有者记录无效，已保留原目录。");
    const lock = await readJson<Lock | undefined>(join(this.lockDirectory, entries[0]), undefined);
    if (!lock) return undefined;
    DesktopTasks.assertId(lock.ownerId); DesktopTasks.assertId(lock.taskId);
    if (entries[0] !== lock.ownerId + ".json" || !Number.isSafeInteger(lock.pid) || lock.pid < 1 || !Number.isFinite(lock.createdAt)) throw new Error("维护锁内容无效，已保留原目录。");
    return lock;
  }
  private async releaseOwner(lock: Lock): Promise<void> {
    await rm(join(this.lockDirectory, lock.ownerId + ".json"), { force: true });
    // 旧查询只能删除旧所有者文件；新锁仍非空时，操作系统会拒绝删除目录。
    try { await rmdir(this.lockDirectory); }
    catch (error) { if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error; }
  }
  private async release(id: string): Promise<void> {
    const lock = await this.readLock();
    if (lock?.taskId === id) await this.releaseOwner(lock);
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
  private async ownerAlive(lock: { pid?: number; processCreated?: string; processCommand?: string }): Promise<boolean> {
    if (!Number.isSafeInteger(lock.pid) || lock.pid! < 1) return false;
    const identity = await this.processIdentity(lock.pid!);
    if (!identity.alive) return false;
    if (process.platform !== "win32") return true;
    return !!identity.created && identity.created === lock.processCreated && !!identity.command && identity.command === lock.processCommand;
  }
  private async currentIdentity() {
    const identity = await this.processIdentity(process.pid);
    if (!identity.alive || process.platform === "win32" && (!identity.created || !identity.command)) throw new Error("无法确认当前维护进程身份，未发布任务锁。");
    return { ...(identity.created ? { processCreated: identity.created } : {}), ...(identity.command ? { processCommand: identity.command } : {}) };
  }
  private async lockAlive(lock: Lock): Promise<boolean> {
    if (existsSync(join(this.directory(lock.taskId), "status.json"))) {
      const record = await this.record(lock.taskId);
      if (record.task.status !== "running") return false;
      if (record.pid !== undefined) return this.ownerAlive(record);
    }
    return await this.ownerAlive(lock) || Date.now() - lock.createdAt < 60_000;
  }
  private async lock(id: string): Promise<void> {
    const identity = await this.currentIdentity(), ownerId = randomUUID();
    await mkdir(this.root, { recursive: true });
    const prepared = await mkdtemp(join(this.root, ".lock-"));
    let published = false;
    try {
      await writeFile(join(prepared, ownerId + ".json"), JSON.stringify({ taskId: id, ownerId, pid: process.pid, createdAt: Date.now(), ...identity }), "utf8");
      for (let attempt = 0; attempt < 3; attempt++) {
        try { await rename(prepared, this.lockDirectory); published = true; return; }
        catch (error) { if (!["EEXIST", "ENOTEMPTY", "EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error; }
        const previous = await this.readLock();
        if (!previous) {
          try { await rmdir(this.lockDirectory); }
          catch (error) { if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error; }
          continue;
        }
        if (await this.lockAlive(previous)) throw new Error("另一个桌面维护任务正在运行，请等待完成或取消。");
        if (existsSync(join(this.directory(previous.taskId), "status.json"))) await this.get(previous.taskId);
        await this.releaseOwner(previous);
      }
      throw new Error("无法取得桌面维护锁。");
    } finally {
      if (!published) await rm(prepared, { recursive: true, force: true });
    }
  }
  async exclusive<T>(work: () => Promise<T>): Promise<T> {
    const id = randomUUID(); await this.lock(id);
    try { return await work(); } finally { await this.release(id); }
  }
  async get(id: string): Promise<Task> {
    const record = await this.record(id);
    if (record.task.status === "running" && (record.pid !== undefined ? !await this.ownerAlive(record) : Date.now() - record.createdAt > 60_000)) {
      record.task.status = "failed"; record.task.error = "任务进程已退出，已有后台与身份进度保留，可重新执行。"; record.task.message = record.task.error;
      if (record.task.events) appendEvent(record.task, "error", record.task.error);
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
  async start(operation: DesktopOperation, input: unknown): Promise<Task> {
    if (!operations.includes(operation)) throw new Error("不支持的桌面任务操作。");
    const id = randomUUID(); await this.lock(id);
    const directory = this.directory(id), task: Task = { id, operation, status: "running", message: "等待独立 Windows 任务开始。", steps: [] };
    const createdAt = Date.now();
    appendEvent(task, "waiting", task.message);
    try {
      await mkdir(directory, { recursive: true });
      await saveJson(join(directory, "input.json"), { operation, input });
      await saveJson(join(directory, "status.json"), { task, operation, createdAt });
      await saveJson(join(this.root, "latest.json"), { taskId: id });
      if (this.launch) await this.launch(id); else await this.schedule(id);
      return task;
    } catch (error) {
      task.status = "failed"; task.error = String(error); task.message = "独立任务启动失败。";
      appendEvent(task, "error", `${task.message} ${task.error}`);
      await saveJson(join(directory, "status.json"), { task, operation, createdAt }); await this.release(id); throw error;
    }
  }
  private async schedule(id: string): Promise<void> {
    const directory = this.directory(id), name = "AgentBridge-Desktop-" + id;
    const sid = (await run(this.context.host, ["sid"])).trim();
    if (!/^S-1-\d+(?:-\d+)+$/.test(sid)) throw new Error("无法确认 Windows 用户 SID，未启动任务。");
    const environment = Object.fromEntries(["USERPROFILE", "LOCALAPPDATA", "APPDATA", "TMPDIR", "AGENT_BRIDGE_STATE_DIR", "AGENT_BRIDGE_INSTALL_ROOT", "NODE_PATH", "AUN_HOME", "HERMES_HOME"].filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
    const runner = join(directory, "worker.cjs"), output = join(directory, "output.log");
    const modulePath = __filename;
    const script = [
      "const fs = require('node:fs');",
      "Object.assign(process.env, " + JSON.stringify(environment) + ");",
      // 计划任务启动时未继承 NODE_PATH，恢复环境后还须刷新 Node 的依赖搜索路径。
      "require('node:module').Module._initPaths();",
      "const output = fs.openSync(" + JSON.stringify(output) + ", 'a');",
      "process.stdout.write = process.stderr.write = chunk => { fs.writeSync(output, chunk); return true; };",
      "require(" + JSON.stringify(modulePath) + ").desktopWorker(" + JSON.stringify(this.context) + ", " + JSON.stringify(id) + ").catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {",
      "require('node:child_process').spawnSync(" + JSON.stringify(systemExe("schtasks.exe")) + ", ['/Delete', '/TN', " + JSON.stringify(name) + ", '/F'], { windowsHide: true, stdio: 'ignore' }); fs.closeSync(output); });",
    ].join("\n");
    await writeFile(runner, script, "utf8");
    const definition = join(directory, "task.xml");
    await writeFile(definition, "\uFEFF" + '<?xml version="1.0" encoding="UTF-16"?><Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><Principals><Principal id="Author"><UserId>' + sid + '</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals><Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT0S</ExecutionTimeLimit></Settings><Actions Context="Author"><Exec><Command>' + xml(this.context.host) + '</Command><Arguments>' + xml('run-hidden "' + this.context.node + '" "' + runner + '"') + '</Arguments><WorkingDirectory>' + xml(directory) + '</WorkingDirectory></Exec></Actions></Task>', "utf16le");
    const bridge = new WindowsBridge(this.context, this.log);
    await bridge.changeTasks([["/Create", "/TN", name, "/XML", definition]]);
    try { await run(systemExe("schtasks.exe"), ["/Run", "/TN", name]); }
    catch (error) { await bridge.changeTasks([["/Delete", "/TN", name, "/F"]]).catch(failure => this.log.error(failure)); throw error; }
  }
  async work(id: string, operation: (operation: DesktopOperation, input: any, wizard: Wizard) => Promise<unknown>): Promise<void> {
    const directory = this.directory(id), record = await this.record(id), request = await readJson<any>(join(directory, "input.json"));
    if (record.task.status !== "running" || !operations.includes(request.operation) || request.operation !== record.operation) throw new Error("桌面任务状态与输入不一致，未执行。");
    const lock = await this.readLock();
    if (lock?.taskId !== id) throw new Error("桌面任务不持有维护锁，未执行。");
    if (record.pid !== undefined && await this.ownerAlive(record)) throw new Error("桌面任务已有工作进程，未重复执行。");
    const identity = await this.currentIdentity();
    const claim = join(directory, "worker.claim");
    try {
      const handle = await open(claim, "wx");
      try { await handle.writeFile(JSON.stringify({ taskId: id, pid: process.pid, createdAt: Date.now(), ...identity })); }
      catch (error) { await handle.close(); await rm(claim, { force: true }); throw error; }
      await handle.close();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      throw new Error("桌面任务已被工作进程领取，未重复执行。");
    }
    record.pid = process.pid;
    Object.assign(record, identity);
    const controller = new AbortController(), cancellation = join(directory, "cancel");
    const persist = () => {
      const file = join(directory, "status.json"), temporary = file + "." + process.pid + ".new";
      try {
        writeFileSync(temporary, JSON.stringify(record));
        // Windows 轮询或安全扫描可能短暂占用状态文件，只重试替换，不重做业务。
        for (let attempt = 0; ; attempt++) {
          try { renameSync(temporary, file); break; }
          catch (error) {
            if (attempt >= 5 || !["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * 2 ** attempt);
          }
        }
      } finally { rmSync(temporary, { force: true }); }
    };
    const checkCancel = () => {
      // 后台切换和回滚必须完整执行，setup 在整段安装结束后接受取消。
      if (existsSync(cancellation) && record.operation !== "setup") controller.abort(new Error("用户取消任务，已有身份与进度保留。"));
    };
    const wizard: Wizard = {
      signal: controller.signal,
      status: message => {
        if (record.task.message === message) return;
        record.task.message = message; appendEvent(record.task, "waiting", message); persist();
      },
      progress: step => {
        const index = record.task.steps.findIndex(item => item.id === step.id);
        if (index < 0) record.task.steps.push(step); else record.task.steps[index] = step;
        record.task.message = step.detail;
        const state = step.status === "failed" ? "error" : step.status === "done" ? "success" : step.status === "pending" || step.status === "running" ? "waiting" : "info";
        appendEvent(record.task, state, step.error && step.error !== step.detail ? `${step.detail}；${step.error}` : step.detail);
        persist();
      },
      async ask(_message, initial) { return initial ?? ""; },
      async identity(initial) { return { bridgeAid: initial.bridgeAid, ownerAid: initial.ownerAid }; },
    };
    const timer = setInterval(checkCancel, 200);
    try {
      persist();
      if (existsSync(cancellation)) throw new Error("任务已取消。");
      checkCancel();
      const result = await operation(request.operation, request.input, wizard);
      await saveJson(join(directory, "result.json"), result);
      record.task.status = existsSync(cancellation) ? "cancelled" : "completed";
      const resultMessage = result && typeof result === "object" && "message" in result && typeof result.message === "string" ? result.message.trim().slice(0, 2000) : "";
      record.task.message = record.task.status === "completed" ? resultMessage || "任务完成。" : "已在安全边界取消，后台和身份进度保留。";
      appendEvent(record.task, record.task.status === "completed" ? "success" : "info", record.task.message);
    } catch (error) {
      record.task.status = existsSync(cancellation) || controller.signal.aborted ? "cancelled" : "failed";
      record.task.error = error instanceof Error ? error.message : String(error); record.task.message = record.task.error;
      appendEvent(record.task, record.task.status === "failed" ? "error" : "info", record.task.message);
      this.log.error(error);
    } finally {
      clearInterval(timer);
      try { persist(); }
      finally { try { await rm(claim, { force: true }); } finally { await this.release(id); } }
    }
  }
}
export async function desktopWorker(context: Paths, id: string): Promise<void> {
  const log = new Journal(context), tasks = new DesktopTasks(context, log);
  const { DesktopMaintenance } = await import("./desktop");
  await tasks.work(id, (operation, input, wizard) => new DesktopMaintenance(context, log).work(operation, input, wizard));
}
