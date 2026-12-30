import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { cp, lstat, mkdir, open, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, parse, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { aidPattern, BridgeApi, cleanupRetiredNpmPayloads, daemonEnvironment, Journal, migrateLegacyStateDirectory, officeIds, Paths, pause, readJson, restoreMsiUpgrade, run, saveJson, systemExe, verifyPayload } from "./common";

export interface WindowsProcess { pid: number; created: string; exe: string; command: string; }
const packageNames = ["mu-agent-bridge", "mu-agent-daemon", "agent-bridge-auncore", ...["aun", "abweb", "workbuddy", "qwenwork", "doubao", "dsh", "dsh-chrome", "chatgpt", "zcode", "hermes", "manager", "personal-assistant", "feishu", "codex-cli", "claude-cli"].map(id => `agent-bridge-${id}`)];
const normalize = (file: string) => resolve(file).toLowerCase();
export const tokens = (command: string) => [...command.matchAll(/"([^"]*)"|(\S+)/g)].map(match => match[1] ?? match[2]);
export function bridgeCli(command: string): string | undefined {
  const args = tokens(command);
  if (args.length < 3 || !/^node\.exe$/i.test(basename(args[0])) || !["start", "--serve"].includes(args[2]) || !/[\\/]dist[\\/]src-ts[\\/]cli\.js$/i.test(args[1])) return undefined;
  return resolve(args[1]);
}
const xml = (value: string) => value.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]!);
const unxml = (value: string) => value.replace(/&(lt|gt|quot|apos|amp);/g, (_m, key: string) => ({ lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" })[key]!);
export function decodeTaskXml(encoded: string): string {
  const value = encoded.trim();
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) throw new Error("Windows 登录任务返回了无效的 Unicode XML 编码。");
  const content = Buffer.from(value, "base64").toString("utf8");
  if (!/<Task(?:\s|>)/.test(content) || !/<\/Task>/.test(content)) throw new Error("无法读取 Windows 登录任务的 Unicode XML。");
  return content;
}

export class WindowsBridge {
  constructor(readonly context: Paths, readonly log: Journal, readonly signal?: AbortSignal, readonly nativeHost = context.host) {}
  async syncMaintenance(source = __dirname): Promise<void> {
    const target = join(this.context.install, "node");
    if (normalize(source) === normalize(target)) return;
    const manifest = await readJson<any>(join(source, "..", "desktop-build.json"), undefined);
    if (!manifest) return;
    if (!/^\d+\.\d+\.\d+$/.test(manifest.version ?? "") || !/^[a-f0-9]{40}$/.test(manifest.sourceCommit ?? "")) throw new Error("桌面维护清单无效，未更新原安装入口。");
    const previous = await readJson<any>(join(target, "recovery-build.json"), undefined);
    if (previous && previous.version.localeCompare(manifest.version, "en", { numeric: true }) >= 0) return;
    const files = Object.keys(manifest.files ?? {}).filter(name => /^maintenance\/[^/]+\.js$/.test(name));
    if (!["entry", "windows", "common", "desktop-tasks"].every(name => files.includes(`maintenance/${name}.js`))) throw new Error("桌面维护载荷缺少保活模块，未更新原安装入口。");
    for (const name of files) if (createHash("sha256").update(await readFile(join(source, "..", name))).digest("hex") !== manifest.files[name]) throw new Error("桌面维护载荷摘要不一致，未更新原安装入口。");
    const staging = join(this.context.install, `.recovery-${randomUUID()}`), backup = staging + ".old";
    let moved = false, installed = false;
    try {
      await cp(target, staging, { recursive: true });
      for (const name of files) await cp(join(source, "..", name), join(staging, basename(name)));
      await saveJson(join(staging, "recovery-build.json"), { version: manifest.version, sourceCommit: manifest.sourceCommit });
      await rename(target, backup); moved = true;
      await rename(staging, target); installed = true;
    } finally {
      if (moved && !installed) await rename(backup, target);
      await rm(staging, { recursive: true, force: true });
      if (installed) await rm(backup, { recursive: true, force: true });
    }
  }
  private controlFile(): string {
    const legacy = process.env.APPDATA ? join(process.env.APPDATA, "agent-bridge", "state") : join(this.context.home, ".agent-bridge", "agent-bridge", "state");
    return join(!process.env.AGENT_BRIDGE_STATE_DIR && !existsSync(this.context.state) && existsSync(legacy) ? legacy : this.context.state, "daemon-control.json");
  }
  async backendStopped(): Promise<boolean> { return (await readJson<any>(this.controlFile(), undefined))?.stopped === true; }
  async processes(): Promise<Array<WindowsProcess & { cli: string }>> {
    const result: Array<WindowsProcess & { cli: string }> = [];
    for (const process of JSON.parse(await run(this.nativeHost, ["processes"])) as WindowsProcess[]) {
      const cli = bridgeCli(process.command);
      if (!cli) continue;
      const metadata = await readJson<any>(resolve(cli, "..", "..", "..", "package.json"), {});
      if (["agent-bridge-aun", "mu-agent-daemon", "mu-agent-bridge"].includes(metadata.name)) result.push({ ...process, cli });
    }
    return result;
  }
  async address(): Promise<{ pid: number; port: number } | undefined> {
    const legacyState = process.env.APPDATA ? join(process.env.APPDATA, "agent-bridge", "state") : join(this.context.home, ".agent-bridge", "agent-bridge", "state");
    const current = await readJson<any>(join(this.context.state, "daemon-address.json"), undefined);
    const address = current ?? (process.env.AGENT_BRIDGE_STATE_DIR ? undefined : await readJson<any>(join(legacyState, "daemon-address.json"), undefined));
    if (!address || !Number.isInteger(address.pid) || address.pid < 1 || !Number.isInteger(address.port) || address.port < 1 || address.port > 65535) return undefined;
    return (await this.processes()).some(p => p.pid === address.pid) ? address : undefined;
  }
  async taskXml(name = "aba"): Promise<string | undefined> {
    // 无任务时只会有其他本工程进程或旧安装路径；查询错误作为诊断保存。
    if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error("登录任务名称无效，未查询或修改任务。");
    try {
      // schtasks 的 XML 管道输出使用系统代码页，直接读取任务服务的 Unicode XML 以保留自选目录。
      const script = `$ErrorActionPreference = 'Stop'; $service = New-Object -ComObject Schedule.Service; $service.Connect(); $task = $service.GetFolder('\\').GetTask('${name}'); [Console]::Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($task.Xml)))`;
      const encoded = await run(systemExe("WindowsPowerShell\\v1.0\\powershell.exe"), ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")]);
      return decodeTaskXml(encoded);
    }
    catch (error) {
      const csv = await run(systemExe("schtasks.exe"), ["/Query", "/FO", "CSV", "/NH"]);
      if (new RegExp(`"\\\\${name}"`, "i").test(csv)) throw error;
      return undefined;
    }
  }
  assertTask(content: string, name = "aba"): void | { node: string; cli: string } {
    const command = unxml(content.match(/<Command>([\s\S]*?)<\/Command>/)?.[1] ?? "");
    const args = unxml(content.match(/<Arguments>([\s\S]*?)<\/Arguments>/)?.[1] ?? "");
    const entry = `"${join(this.context.install, "node", "entry.js")}" daemon`;
    const values = tokens(args);
    let wrappedRecovery = false;
    if (normalize(command) === normalize(this.context.host) && values.length === 6 && values[0] === "run-hidden" && normalize(values[1]) === normalize(systemExe("WindowsPowerShell\\v1.0\\powershell.exe"))
      && values[2] === "-NoProfile" && values[3] === "-NonInteractive" && values[4] === "-EncodedCommand" && /^[A-Za-z0-9+/]+={0,2}$/.test(values[5])) {
      const script = Buffer.from(values[5], "base64").toString("utf16le");
      const expected = `$ErrorActionPreference="Stop";$env:AGENT_BRIDGE_HOST="0.0.0.0";$env:AGENT_BRIDGE_PORT="26107";$env:AGENT_BRIDGE_CORE_UPDATE_CHILD="1";$env:AGENT_BRIDGE_TOKEN=([IO.File]::ReadAllText((Join-Path $env:USERPROFILE ".agent-bridge\\token.txt"))).Trim(); & "${this.context.node}" "${join(this.context.install, "node", "entry.js")}" daemon;exit $LASTEXITCODE`;
      wrappedRecovery = script === expected;
    }
    let legacyPowerShell: { node: string; cli: string } | undefined;
    if ((command.toLowerCase() === "powershell.exe" || normalize(command) === normalize(systemExe("WindowsPowerShell\\v1.0\\powershell.exe")))
      && values.length === 6 && values[0].toLowerCase() === "-noprofile" && values[1].toLowerCase() === "-executionpolicy" && values[2].toLowerCase() === "bypass" && values[3].toLowerCase() === "-file" && values[5].toLowerCase() === "-run"
      && ["start-aba.ps1", "start-mab.ps1"].some(file => normalize(values[4]) === normalize(join(this.context.home, file)))) {
      try {
        // 旧任务只按固定入口和实际后台归属迁移，不读取或执行 PowerShell 脚本。
        const savedRoot = [this.context.user, join(this.context.home, ".mab")].find(root => existsSync(join(root, "paths.json")));
        if (savedRoot) {
          const saved = JSON.parse(readFileSync(join(savedRoot, "paths.json"), "utf8").replace(/^\uFEFF/, ""));
          if (typeof saved.node === "string" && typeof saved.cli === "string" && bridgeCli(`"${saved.node}" "${saved.cli}" start`) && statSync(saved.node).isFile() && statSync(saved.cli).isFile()) {
            const metadata = JSON.parse(readFileSync(resolve(saved.cli, "..", "..", "..", "package.json"), "utf8").replace(/^\uFEFF/, ""));
            if (["agent-bridge-aun", "mu-agent-daemon", "mu-agent-bridge"].includes(metadata.name)) legacyPowerShell = { node: saved.node, cli: saved.cli };
          }
        }
      } catch { /* 旧入口归属无法确认时保留任务，等待用户检查。 */ }
    }
    if ((content.match(/<Exec>/g) ?? []).length !== 1 || !(wrappedRecovery || legacyPowerShell || bridgeCli(`"${command}" ${args}`) || normalize(command) === normalize(this.context.node) && args === entry || normalize(command) === normalize(this.context.host) && args === `run-hidden "${this.context.node}" ${entry}`)) throw new Error(`${name} 任务不属于已核验的 Bridge 启动入口，未修改或删除。`);
    return legacyPowerShell;
  }
  async prepareMsiUpgrade(): Promise<void> {
    const pending: Array<{ name: string; content: string; node: string; cli: string }> = [];
    for (const name of ["aba", "mab"]) {
      const content = await this.taskXml(name);
      if (content) { const legacy = this.assertTask(content, name); if (legacy) pending.push({ name, content, ...legacy }); }
    }
    if (!pending.length) return;
    const node = this.context.node, cli = join(this.context.install, "node", "entry.js");
    if (!statSync(node).isFile() || !statSync(cli).isFile()) throw new Error("原安装的 MSI 维护入口不完整，未修改启动任务。");
    await this.stop(false, true, true);
    await mkdir(this.context.temp, { recursive: true });
    for (const task of pending) {
      if (await this.taskXml(task.name) !== task.content) throw new Error(`${task.name} 任务已变化，未覆盖新的启动入口。`);
      // 原 CLI 入口兼容旧卸载器，安装失败后仍能启动原后台。
      const content = task.content.replace(/<Command>[\s\S]*?<\/Command>/, () => `<Command>${xml(node)}</Command>`)
        .replace(/<Arguments>[\s\S]*?<\/Arguments>/, () => `<Arguments>${xml(`"${cli}" daemon`)}</Arguments>`);
      const file = join(this.context.temp, `msi-startup-${randomUUID()}.xml`);
      try {
        await writeFile(file, "\uFEFF" + content, "utf16le");
        await this.changeTasks([["/Create", "/TN", task.name, "/XML", file, "/F"]]);
        const actual = await this.taskXml(task.name);
        if (!actual) throw new Error(`${task.name} 任务迁移后无法回读。`);
        this.assertTask(actual, task.name);
        this.log.write(`${task.name} 旧脚本任务已迁移为原 Node.js 后台入口，继续 MSI 升级。`);
      } finally { await rm(file, { force: true }); }
    }
  }
  async changeTask(argv: string[]): Promise<void> {
    await this.changeTasks([argv]);
  }
  async changeTasks(commands: string[][]): Promise<void> {
    for (let index = 0; index < commands.length; index++) {
      try { await run(systemExe("schtasks.exe"), commands[index]); }
      catch (error) {
        this.log.error(error); this.log.write("批量修改登录启动任务需要 Windows 管理员授权，等待一次 UAC 确认。");
        await run(this.nativeHost, ["task-admin-batch", ...commands.slice(index).flatMap((args, offset) => offset ? ["--next", ...args] : args)], 15 * 60_000);
        return;
      }
    }
  }
  async registerTask(): Promise<void> {
    await this.syncMaintenance();
    const current = await this.taskXml(); if (current) this.assertTask(current);
    const previous = await this.taskXml("mab");
    if (previous) this.assertTask(previous, "mab");
    const sid = (await run(this.nativeHost, ["sid"])).trim();
    if (!/^S-1-\d+(?:-\d+)+$/.test(sid)) throw new Error("无法确认 Windows 用户 SID，未登记启动任务。");
    await mkdir(this.context.temp, { recursive: true });
    const file = join(this.context.temp, `aba-task-${randomUUID()}.xml`);
    const entryForTask = `"${join(this.context.install, "node", "entry.js")}" daemon`;
    const value = (content: string, tag: string) => unxml(content.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`))?.[1]?.trim() ?? "");
    const principal = value(current ?? "", "Principal"), settings = value(current ?? "", "Settings"), login = value(current ?? "", "LogonTrigger"), timer = value(current ?? "", "TimeTrigger");
    const loginUser = value(login, "UserId").toLowerCase();
    const sameTask = !!current && normalize(value(current, "Command")) === normalize(this.context.host)
      && value(current, "Arguments") === `run-hidden "${this.context.node}" ${entryForTask}`
      && normalize(value(current, "WorkingDirectory")) === normalize(this.context.install)
      && value(principal, "UserId") === sid && value(principal, "LogonType") === "InteractiveToken"
      && ["", "LeastPrivilege"].includes(value(principal, "RunLevel")) && !!login && !!timer
      && (loginUser === sid.toLowerCase() || !!process.env.USERNAME && [process.env.USERDOMAIN, process.env.COMPUTERNAME].some(domain => !!domain && loginUser === `${domain}\\${process.env.USERNAME}`.toLowerCase()))
      && !/<Enabled>\s*false\s*<\/Enabled>/.test(current) && !/<(?:EndBoundary|Duration)>/.test(timer)
      && Number.isFinite(Date.parse(value(timer, "StartBoundary"))) && value(value(timer, "Repetition"), "Interval") === "PT1M"
      && value(settings, "MultipleInstancesPolicy") === "IgnoreNew" && value(settings, "ExecutionTimeLimit") === "PT0S"
      && value(settings, "DisallowStartIfOnBatteries") === "false" && value(settings, "StopIfGoingOnBatteries") === "false"
      && value(value(settings, "RestartOnFailure"), "Interval") === "PT1M" && value(value(settings, "RestartOnFailure"), "Count") === "999";
    const retryAt = new Date(Date.now() + 60_000).toISOString();
    const content = `<?xml version="1.0" encoding="UTF-16"?><Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><Triggers><LogonTrigger><Enabled>true</Enabled><UserId>${sid}</UserId></LogonTrigger><TimeTrigger><Repetition><Interval>PT1M</Interval><StopAtDurationEnd>false</StopAtDurationEnd></Repetition><StartBoundary>${retryAt}</StartBoundary><Enabled>true</Enabled></TimeTrigger></Triggers><Principals><Principal id="Author"><UserId>${sid}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals><Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT0S</ExecutionTimeLimit><RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure></Settings><Actions Context="Author"><Exec><Command>${xml(this.context.host)}</Command><Arguments>${xml(`run-hidden "${this.context.node}" ${entryForTask}`)}</Arguments><WorkingDirectory>${xml(this.context.install)}</WorkingDirectory></Exec></Actions></Task>`;
    try {
      const commands: string[][] = [];
      if (!sameTask) { await writeFile(file, "\uFEFF" + content, "utf16le"); commands.push(["/Create", "/TN", "aba", "/XML", file, "/F"]); }
      if (previous) commands.push(["/Delete", "/TN", "mab", "/F"]);
      if (commands.length) await this.changeTasks(commands);
      else this.log.write("aba 登录启动任务已匹配，保留原任务，不重复请求管理员授权。");
      const actual = await this.taskXml(); if (!actual) throw new Error("启动任务登记后无法回读。"); this.assertTask(actual);
    } finally { await rm(file, { force: true }); }
    const pathsFile = join(this.context.user, "paths.json");
    await saveJson(pathsFile, { ...await readJson<any>(pathsFile, {}), node: this.context.node, cli: this.context.cli });
    this.log.write("aba 启动任务已指向包内 Node.js 与后台，用户登录后自动启动。");
  }
  async stop(removeTask = false, inspectTask?: boolean, preserveDesktop: boolean | "upgrade" = false): Promise<void> {
    this.log.step = "停止旧后台";
    const inspect = inspectTask ?? (await readJson<any>(join(this.context.user, "paths.json"), {})).autostart !== false;
    const currentTask = inspect ? await this.taskXml() : undefined;
    const legacyTask = inspect ? await this.taskXml("mab") : undefined;
    if (currentTask) this.assertTask(currentTask); if (legacyTask) this.assertTask(legacyTask, "mab");
    const processes = await this.processes();
    // 卸载时只结束已核验的后台进程；正常关闭接口会让自有桌面 Agent 一并退出。
    const address = preserveDesktop === true ? undefined : await this.address();
    let handoff = false;
    if (address && preserveDesktop === "upgrade") {
      const response = await fetch(`http://127.0.0.1:${address.port}/api/shutdown-for-update`, {
        method: "POST", signal: AbortSignal.timeout(5000),
      });
      await response.body?.cancel();
      handoff = response.status === 202;
      if (!handoff && response.status !== 404) throw new Error(`后台拒绝升级交接（HTTP ${response.status}），请待当前任务结束后重试。`);
    }
    await saveJson(this.controlFile(), { stopped: true, updatedAt: new Date().toISOString() });
    if (address && !preserveDesktop) {
      try { await new BridgeApi(address.port).request("/api/shutdown", "POST", undefined, 5000); }
      catch (error) { this.log.error(error); }
    }
    for (const old of processes) {
      const gracefulWait = handoff ? 125_000 : preserveDesktop ? 0 : 30_000;
      const deadline = Date.now() + (old.pid === address?.pid ? gracefulWait : 0);
      while (Date.now() < deadline && (await this.processes()).some(p => p.pid === old.pid && p.created === old.created)) await pause(300);
      if ((await this.processes()).some(p => p.pid === old.pid && p.created === old.created)) {
        if (handoff && old.pid === address?.pid) {
          await rm(this.controlFile(), { force: true });
          throw new Error("等待后台完成升级交接超时，已保留原后台与桌面会话。");
        }
        await run(this.nativeHost, ["stop", String(old.pid), old.created, old.exe, old.command]);
      }
      this.log.write(`后台已停止：PID=${old.pid}；${old.cli}`);
    }
    if (removeTask) await this.changeTasks([
      ...(currentTask ? [["/Delete", "/TN", "aba", "/F"]] : []),
      ...(legacyTask ? [["/Delete", "/TN", "mab", "/F"]] : []),
    ]);
  }
  async start(): Promise<BridgeApi> {
    this.signal?.throwIfAborted(); this.log.step = "启动包内后台";
    await cleanupRetiredNpmPayloads(this.context);
    await this.syncMaintenance();
    const legacyState = process.env.APPDATA ? join(process.env.APPDATA, "agent-bridge", "state") : join(this.context.home, ".agent-bridge", "agent-bridge", "state");
    if (!process.env.AGENT_BRIDGE_STATE_DIR) {
      if (!existsSync(this.context.state) && existsSync(legacyState) && (await this.processes()).length) throw new Error(`旧后台仍在运行，未迁移其状态目录；请先停止后台后重试：${legacyState}`);
      // 让新后台先清理桌面旧副本，再移动状态目录；占用时沿用旧目录。
    }
    const bundle = await verifyPayload(this.context);
    await rm(this.controlFile(), { force: true });
    await mkdir(this.context.temp, { recursive: true });
    const output = join(this.context.state, "logs", "daemon-output.log");
    await mkdir(this.context.user, { recursive: true });
    const nativeOutput = join(this.context.user, "daemon-native.log");
    if (existsSync(nativeOutput) && statSync(nativeOutput).size > 1024 * 1024) writeFileSync(nativeOutput, "");
    const descriptor = openSync(nativeOutput, "a", 0o600);
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(this.context.node, [this.context.cli, "start"], { env: daemonEnvironment(this.context), cwd: this.context.install, detached: true, windowsHide: true, stdio: ["ignore", descriptor, descriptor] });
    } finally { closeSync(descriptor); }
    let failure: unknown; child.once("error", error => { failure = error; }); child.unref();
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline) {
      this.signal?.throwIfAborted();
      if (failure || child.exitCode !== null) throw new Error(`后台启动失败，退出码=${child.exitCode}；日志：${output}`, { cause: failure });
      const address = await readJson<any>(join(this.context.state, "daemon-address.json"), undefined)
        ?? (process.env.AGENT_BRIDGE_STATE_DIR ? undefined : await readJson<any>(join(legacyState, "daemon-address.json"), undefined));
      if (address?.pid === child.pid) {
        try {
          const api = new BridgeApi(address.port, this.signal);
          const health = await api.request<any>("/api/health", "GET", undefined, 2000);
          if (health.status === "ok") { this.log.write(`后台 ${bundle.version} 已就绪；PID=${child.pid}；端口=${address.port}`); return api; }
        } catch { /* 控制服务尚未响应，继续等待本次进程就绪。 */ }
      }
      await pause(500);
    }
    throw new Error(`后台在 180 秒内未就绪，具体插件异常见：${output}`);
  }
  async ensureRunning(): Promise<BridgeApi | undefined> {
    await cleanupRetiredNpmPayloads(this.context);
    await this.syncMaintenance();
    const task = await this.taskXml();
    if (task && (await readJson<any>(join(this.context.user, "paths.json"), {})).autostart !== false) {
      this.assertTask(task);
      if (!task.includes("<Interval>PT1M</Interval>")) await this.registerTask();
    }
    if (await this.backendStopped()) return undefined;
    const address = await this.address();
    if (address) return new BridgeApi(address.port, this.signal);
    if ((await this.processes()).length) return undefined;
    return this.start();
  }
  async install(registerAutostart = true): Promise<BridgeApi> {
    await verifyPayload(this.context);
    const currentTask = await this.taskXml();
    const legacyTask = await this.taskXml("mab");
    if (currentTask) this.assertTask(currentTask); if (legacyTask) this.assertTask(legacyTask, "mab");
    const pathsFile = join(this.context.user, "paths.json");
    const previousPaths = existsSync(pathsFile) ? await readFile(pathsFile) : undefined;
    const prefix = join(process.env.APPDATA ?? join(this.context.home, "AppData", "Roaming"), "npm");
    const shims = new Map<string, string | undefined>();
    for (const name of ["aba.cmd", "agent-bridge.cmd", "mab", "mab.cmd", "mab.ps1"]) {
      const file = join(prefix, name), content = existsSync(file) ? await readFile(file, "utf8") : undefined;
      if (content && !/(?:mu-agent-(?:bridge|daemon)|agent-bridge-aun)[\\/]dist[\\/]src-ts[\\/]cli\.js|(?:mu-agent-bridge|agent-bridge-aun)-msi/.test(content)) {
        if (name.startsWith("mab")) continue;
        throw new Error(`命令入口不属于本工程，未覆盖：${file}`);
      }
      shims.set(file, content);
    }
    try {
      await this.stop(!registerAutostart, true);
      const api = await this.start();
      if (registerAutostart) await this.registerTask();
      else this.log.write("已按 --no-autostart 跳过登录启动任务；后台仅在本次运行期间启动。");
      await mkdir(prefix, { recursive: true });
      for (const name of ["aba.cmd", "agent-bridge.cmd"]) {
        const file = join(prefix, name);
        if (existsSync(file) && !/(?:mu-agent-(?:bridge|daemon)|agent-bridge-aun)[\\/]dist[\\/]src-ts[\\/]cli\.js|(?:mu-agent-bridge|agent-bridge-aun)-msi/.test(await readFile(file, "utf8"))) throw new Error(`命令入口不属于本工程，未覆盖：${file}`);
        await writeFile(file, `@echo off\r\n:: agent-bridge-aun-msi\r\n"${this.context.node}" "${join(this.context.install, "node", "entry.js")}" cli %*\r\n`, "utf8");
      }
      await this.addPath(prefix);
      await saveJson(pathsFile, { node: this.context.node, cli: this.context.cli, autostart: registerAutostart });
      for (const name of ["mab", "mab.cmd", "mab.ps1"]) if (shims.has(join(prefix, name))) await rm(join(prefix, name), { force: true });
      return api;
    } catch (error) {
      await this.stop(false, registerAutostart).catch(failure => this.log.error(failure));
      for (const [file, content] of shims) { if (content !== undefined) await writeFile(file, content); else await rm(file, { force: true }); }
      if (previousPaths) await writeFile(pathsFile, previousPaths); else await rm(pathsFile, { force: true });
      {
        const backups: string[] = [], commands: string[][] = [];
        try {
          for (const [name, content] of [["aba", currentTask], ["mab", legacyTask]]) {
            if (!content && !registerAutostart) continue;
            const actual = await this.taskXml(name);
            if (actual === content) continue;
            if (content) {
              const backup = join(this.context.temp, `${name}-restore-${randomUUID()}.xml`); backups.push(backup);
              await writeFile(backup, "\uFEFF" + content.replace(/^\uFEFF/, ""), "utf16le");
              commands.push(["/Create", "/TN", name!, "/XML", backup, "/F"]);
            } else if (registerAutostart && actual) commands.push(["/Delete", "/TN", name!, "/F"]);
          }
          if (commands.length) await this.changeTasks(commands);
          this.log.write("已恢复原登录启动任务和路径配置。");
        } finally { for (const backup of backups) await rm(backup, { force: true }); }
      }
      throw error;
    }
  }
  async addPath(prefix: string): Promise<void> { await run(this.nativeHost, ["path-add", prefix]); }
  private async packages(): Promise<string[]> {
    const roots = new Set([join(process.env.APPDATA ?? "", "npm", "node_modules")]);
    const known = await readJson<any>(join(this.context.user, "paths.json"), {});
    const candidates = [known.cli, ...(await this.processes()).map(p => p.cli)].filter((p): p is string => typeof p === "string");
    for (const cli of candidates) if (/[\\/]node_modules[\\/](?:mu-agent-(?:bridge|daemon)|agent-bridge-aun)[\\/]dist[\\/]src-ts[\\/]cli\.js$/i.test(cli)) roots.add(resolve(cli, "..", "..", "..", ".."));
    for (const part of (process.env.PATH ?? "").split(";")) if (part) roots.add(join(part, "node_modules"));
    const result: string[] = [];
    for (const root of roots) for (const name of packageNames) {
      const file = join(root, name);
      if (normalize(file).startsWith(normalize(this.context.install) + "\\")) continue;
      if (!existsSync(join(file, "package.json"))) continue;
      const metadata = await readJson<any>(join(file, "package.json"));
      const renamedCore = ["mu-agent-bridge", "mu-agent-daemon"].includes(name) && metadata.name === "agent-bridge-aun" && existsSync(join(file, "dist", "src-ts", "cli.js"));
      if (metadata.name !== name && !renamedCore) throw new Error(`包名与安装目录不一致，未删除：${file}`);
      result.push(file);
    }
    return result;
  }
  async uninstall(removeData: boolean, removeBindings: boolean): Promise<void> {
    this.log.step = "准备卸载";
    const root = resolve(this.context.state), protectedRoots = [this.context.home, this.context.local, process.env.APPDATA, process.env.SystemRoot, parse(root).root].filter((p): p is string => !!p);
    if (protectedRoots.some(p => normalize(p) === normalize(root))) throw new Error("Bridge 状态目录指向系统或用户根目录，已停止卸载。");
    const source = await readJson<any>(join(this.context.install, "install-source.json"), {});
    if (source.packaging === "msi-online") await restoreMsiUpgrade(this.context);
    const onlineApp = source.packaging === "msi-online" && existsSync(join(this.context.install, "app"));
    if (onlineApp) {
      const app = join(this.context.install, "app"), metadata = await readJson<any>(resolve(this.context.cli, "..", "..", "..", "package.json"));
      const bundle = await readJson<any>(join(this.context.install, "bundle.json"));
      if ((await lstat(app)).isSymbolicLink() || metadata.name !== "agent-bridge-aun" || metadata.version !== bundle.version) throw new Error("在线后台与安装清单不一致，未删除程序文件。");
    }
    const packages = await this.packages();
    const configPath = join(this.context.state, "aun", "config.json");
    let config = await readJson<any>(configPath, {});
    const bindings = Object.entries(config.bindings ?? {}).filter(([, id]) => officeIds.includes(String(id)));
    const address = await this.address();
    if ((removeData || removeBindings) && address) for (const [aid] of bindings) {
      const result = await new BridgeApi(address.port).request<any>("/api/plugins/aun/unbind", "POST", { aid });
      if (!result.ok) throw new Error(`解除关联失败：${aid}；${JSON.stringify(result)}`);
    }
    await this.stop(true, undefined, true);
    await migrateLegacyStateDirectory(this.context.home);
    this.log.step = "清理项目文件";
    config = await readJson<any>(configPath, {});
    if (removeBindings || removeData) {
      for (const [aid, id] of Object.entries(config.bindings ?? {})) if (officeIds.includes(String(id))) { delete config.bindings[aid]; if (config.binding_times) delete config.binding_times[aid]; this.log.write(`已清除关联：${aid} -> ${id}`); }
      if (existsSync(configPath)) await saveJson(configPath, config);
    }
    for (const file of packages) {
      await rm(file, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
      const prefix = resolve(file, "..", "..");
      for (const name of ["aba", "aba.cmd", "aba.ps1", "mab", "mab.cmd", "mab.ps1", "agent-bridge", "agent-bridge.cmd", "agent-bridge.ps1"]) {
        const shim = join(prefix, name);
        if (existsSync(shim) && /(?:mu-agent-(?:bridge|daemon)|agent-bridge-aun)[\\/]dist[\\/]src-ts[\\/]cli\.js|(?:mu-agent-bridge|agent-bridge-aun)-msi/.test(await readFile(shim, "utf8"))) await rm(shim, { force: true });
      }
      this.log.write(`已移除本工程包：${file}`);
    }
    const commands = join(process.env.APPDATA ?? join(this.context.home, "AppData", "Roaming"), "npm");
    for (const name of ["aba.cmd", "mab.cmd", "agent-bridge.cmd"]) {
      const file = join(commands, name);
      if (existsSync(file) && /(?:mu-agent-bridge|agent-bridge-aun)-msi/.test(await readFile(file, "utf8"))) await rm(file, { force: true });
    }
    for (const name of ["npm", "downloads", "daemon-address.json", "daemon.lock"]) await rm(join(this.context.state, name), { recursive: true, force: true, maxRetries: 3 });
    if (removeData) {
      const legacy = await readJson<unknown>(join(this.context.state, "created-aids.json"), []);
      if (!Array.isArray(legacy)) throw new Error("旧 AID 创建清单格式无效，未清理身份密钥。");
      const aids = [...new Set([...(Array.isArray(config.created_aids) ? config.created_aids : []), ...legacy])].filter((aid): aid is string => typeof aid === "string" && aidPattern.test(aid));
      const fallback = join(this.context.home, ".agent-bridge", "aun");
      const independent = (value: string): boolean => {
        if (value.split(/[\\/]+/).some(part => part.toLowerCase() === ".evolcore")) return false;
        let path = resolve(value);
        while (!existsSync(path) && dirname(path) !== path) path = dirname(path);
        return !realpathSync(path).split(/[\\/]+/).some(part => part.toLowerCase() === ".evolcore");
      };
      const candidate = config.aun_path?.trim() || process.env.AUN_HOME?.trim() || fallback;
      const aunHome = independent(candidate) ? candidate : fallback;
      if (!independent(aunHome) || !independent(join(aunHome, "AIDs"))) throw new Error("AUN 数据目录必须与 .evolcore 完全分开，未清理身份。");
      const aidsRoot = resolve(aunHome, "AIDs");
      for (const aid of aids) { if (!independent(join(aidsRoot, aid))) throw new Error("AID 目录指向外部身份，未清理身份。"); await rm(join(aidsRoot, aid), { recursive: true, force: true, maxRetries: 3 }); this.log.write(`已清除本工程记录创建的 AID 本地密钥：${aid}`); }
      const sharing = join(this.context.user, "mobile-environment", createHash("sha256").update(resolve(this.context.state)).digest("hex").slice(0, 20));
      await rm(sharing, { recursive: true, force: true, maxRetries: 3 });
      this.log.write(`已清除本工程对应的手机共享数据：${sharing}`);
      await rm(this.context.state, { recursive: true, force: true, maxRetries: 3 });
      for (const name of ["paths.json", "token.txt", "daemon.log", "daemon-error.log", "startup-error.log"]) await rm(join(this.context.user, name), { force: true, maxRetries: 3 });
      try { await rm(this.context.user, { recursive: false, force: true }); } catch { /* AUN 身份和后台状态仍位于统一根目录，保留非空根目录。 */ }
      for (const name of ["setup.log", "maintenance-error.log", "daemon-startup.log"]) await rm(join(this.context.local, "agent-bridge-aun", name), { force: true });
      await writeFile(this.log.file, "", "utf8");
      this.log.write("已清除 Bridge 个人数据；只保留本次卸载结果，不包含原数据。");
    } else this.log.write("用户配置、会话、AID 私钥已保留。");
    for (const name of ["nodejs"]) await rm(join(this.context.local, "agent-bridge-aun", name), { recursive: true, force: true, maxRetries: 3 });
    if (onlineApp) await rm(join(this.context.install, "app"), { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
    if (source.packaging === "msi-online") await rm(join(this.context.install, "bundle.json"), { force: true });
    this.log.write("后台、项目插件和启动入口清理已完成；MSI 将移除包内运行环境。");
  }
  async retireLegacy(): Promise<void> {
    // MSI 自己维护标准卸载项；只移除旧 EXE 所登记的本工程入口。
    const key = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\mu-agent-daemon";
    const expected = join(this.context.local, "Programs", "mu-agent-daemon", "Maintenance.exe");
    let registered: string;
    try { registered = await run(systemExe("reg.exe"), ["query", key, "/v", "UninstallString"]); }
    catch { return; }
    if (!registered.toLowerCase().includes(expected.toLowerCase())) return;
    await run(systemExe("reg.exe"), ["delete", key, "/f"]);
    this.log.write("已移除旧 EXE 卸载入口。");
  }
  async findExecutable(id: string, configured?: string): Promise<string | undefined> {
    const products: Record<string, { names: string[]; pattern: RegExp }> = {
      workbuddy: { names: ["WorkBuddy.exe", "WorkBuddyAI.exe"], pattern: /workbuddy/i }, qwenwork: { names: ["QwenWorkCN.exe"], pattern: /qwen|qwwork|千问/i },
      doubao: { names: ["Doubao.exe"], pattern: /doubao|豆包/i }, dsh: { names: ["DSH NEXT.exe", "DeepSeek Harness.exe"], pattern: /deepseek|harness|dsh/i },
      chatgpt: { names: ["ChatGPT.exe", "Codex.exe"], pattern: /chatgpt|codex|openai/i }, zcode: { names: ["ZCode.exe"], pattern: /zcode/i },
    };
    const product = products[id]; if (!product) return undefined;
    const isDesktopExecutable = async (file: string): Promise<boolean> => {
      if (id !== "chatgpt") return true;
      const handle = await open(file, "r").catch(() => undefined);
      if (!handle) return false;
      try {
        // Codex 的安装目录包含同名 CLI，只有 PE 图形子系统程序才是桌面入口。
        const header = Buffer.alloc(64), pe = Buffer.alloc(94);
        if ((await handle.read(header, 0, header.length, 0)).bytesRead !== header.length || header.readUInt16LE(0) !== 0x5a4d) return false;
        if ((await handle.read(pe, 0, pe.length, header.readUInt32LE(60))).bytesRead !== pe.length) return false;
        return pe.readUInt32LE(0) === 0x4550 && [0x10b, 0x20b].includes(pe.readUInt16LE(24)) && pe.readUInt16LE(92) === 2;
      } catch { return false; }
      finally { await handle.close(); }
    };
    const roots: string[] = [];
    if (configured && existsSync(configured) && !/(?:^|[\\/])(?:User Data|update_data|launcher)(?:[\\/]|$)/i.test(configured) && product.names.some(name => basename(configured).toLowerCase() === name.toLowerCase()) && await isDesktopExecutable(configured)) return resolve(configured);
    if (configured) {
      let directory = dirname(resolve(configured));
      while (directory !== dirname(directory)) { if (product.pattern.test(basename(directory))) { roots.push(directory); break; } directory = dirname(directory); }
      roots.push(dirname(resolve(configured)));
    }
    if (id === "chatgpt" && process.platform === "win32") {
      // Store 应用不一定登记卸载项；只检查当前用户注册的桌面包，避开内部 CLI。
      const script = "$ErrorActionPreference='Stop'; $paths=@(foreach ($package in (Get-AppxPackage -Name 'OpenAI.Codex' | Sort-Object { [version]$_.Version } -Descending)) { foreach ($name in @('ChatGPT.exe','Codex.exe')) { $path=Join-Path $package.InstallLocation ('app\\'+$name); if (Test-Path -LiteralPath $path -PathType Leaf) { $path } } }); ConvertTo-Json -Compress -InputObject $paths";
      try {
        const candidates: unknown = JSON.parse(await run(systemExe("WindowsPowerShell\\v1.0\\powershell.exe"), ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")]));
        if (!Array.isArray(candidates) || candidates.some(file => typeof file !== "string")) throw new Error("Codex Store 安装路径格式无效。");
        for (const file of candidates) if (await isDesktopExecutable(file)) return file;
      } catch (error) { this.log.write(`Codex Store 安装信息读取失败，继续检查其它安装位置：${String(error)}`); }
    }
    const apps = JSON.parse(await run(this.nativeHost, ["applications"])) as Array<{ DisplayName?: string; InstallLocation?: string; DisplayIcon?: string }>;
    for (const app of apps) if (product.pattern.test(app.DisplayName ?? "")) {
      if (app.InstallLocation) roots.push(app.InstallLocation.replace(/^"|"$/g, ""));
      if (app.DisplayIcon) roots.push(dirname(app.DisplayIcon.replace(/,\s*-?\d+$/, "").replace(/^"|"$/g, "")));
    }
    roots.push(join(this.context.local, "Programs"), this.context.local, ...[process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter((p): p is string => !!p), "D:\\Programs", "D:\\DSH");
    const search = async (directory: string, depth: number, inside: boolean): Promise<string | undefined> => {
      const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
      entries.sort((a, b) => b.name.localeCompare(a.name, "en", { numeric: true }));
      // 版本目录先于根目录，避免返回更新器或旧版启动器。
      if (depth > 0) for (const entry of entries) if (entry.isDirectory() && !entry.name.startsWith(".") && !/^(?:User Data|update_data|launcher|Cache|Temp)$/i.test(entry.name) && (inside || product.pattern.test(entry.name) || /^(?:Programs|Program Files(?: \(x86\))?)$/i.test(entry.name))) {
        const found = await search(join(directory, entry.name), depth - 1, inside || product.pattern.test(entry.name)); if (found) return found;
      }
      if (inside) for (const entry of entries) if (entry.isFile() && product.names.some(name => name.toLowerCase() === entry.name.toLowerCase())) {
        const file = join(directory, entry.name); if (await isDesktopExecutable(file)) return file;
      }
      return undefined;
    };
    for (const root of [...new Set(roots)]) {
      if (/(?:^|[\\/])(?:User Data|update_data|launcher)(?:[\\/]|$)/i.test(root)) continue;
      const found = await search(root, 6, product.pattern.test(root) || !!configured && normalize(root) === normalize(dirname(configured))); if (found) return found;
    }
    return undefined;
  }
}
