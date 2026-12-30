import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Journal, Paths, pause, readJson, run } from "./common";
import { WindowsBridge } from "./windows";

const xml = (value: string) => value.replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[char]!);

// Windows 的 /T 会连调用方启动的安装器一起结束，实际工作须由任务计划程序独立启动。
export async function independentInstall(context: Paths, source: string, options: { operation?: string; json?: boolean } = {}): Promise<boolean> {
  if (process.platform !== "win32" || process.env.MAB_INSTALLER_TASK_WORKER === "1") return false;
  const name = `AgentBridge-Install-${randomUUID()}`;
  const directory = join(context.local, "agent-bridge-aun", "install-runs", name);
  const runner = join(directory, "worker.cjs"), output = join(directory, "output.log"), result = join(directory, "result.json");
  const diagnostics = options.json ? join(directory, "diagnostics.log") : output;
  const cancellation = join(directory, "cancel");
  await mkdir(directory, { recursive: true });
  const host = join(source, "windows-host.exe");
  const sid = (await run(host, ["sid"])).trim();
  if (!/^S-1-\d+(?:-\d+)+$/.test(sid)) throw new Error("无法确认安装用户，未启动独立安装任务。");
  const scheduler = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "schtasks.exe");
  const environment = Object.fromEntries(["USERPROFILE", "LOCALAPPDATA", "APPDATA", "TMPDIR", "AGENT_BRIDGE_STATE_DIR", "AUN_HOME", "HERMES_HOME"].filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
  await writeFile(runner, `const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const output = fs.openSync(${JSON.stringify(output)}, 'a');
const diagnostics = ${options.json ? `fs.openSync(${JSON.stringify(diagnostics)}, 'a')` : "output"};
fs.writeFileSync(${JSON.stringify(join(directory, "started"))}, String(process.pid));
let result;
try {
  const child = spawnSync(${JSON.stringify(process.execPath)}, ${JSON.stringify(process.argv.slice(1))}, { cwd: ${JSON.stringify(process.cwd())}, env: { ...process.env, ...${JSON.stringify(environment)}, MAB_INSTALLER_TASK_WORKER: '1', MAB_INSTALLER_CANCEL_FILE: ${JSON.stringify(cancellation)} }, windowsHide: true, stdio: ['ignore', output, diagnostics] });
  result = { code: child.status ?? 1, ...(child.error ? { error: String(child.error) } : {}) };
} catch (error) { result = { code: 1, error: String(error) }; }
fs.closeSync(output);
if (diagnostics !== output) fs.closeSync(diagnostics);
fs.writeFileSync(${JSON.stringify(result + ".tmp")}, JSON.stringify(result));
fs.renameSync(${JSON.stringify(result + ".tmp")}, ${JSON.stringify(result)});
spawnSync(${JSON.stringify(scheduler)}, ['/Delete', '/TN', ${JSON.stringify(name)}, '/F'], { windowsHide: true, stdio: 'ignore' });
`, "utf8");
  const definition = join(directory, "task.xml");
  await writeFile(definition, "\uFEFF" + `<?xml version="1.0" encoding="UTF-16"?><Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><Principals><Principal id="Author"><UserId>${sid}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals><Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT0S</ExecutionTimeLimit></Settings><Actions Context="Author"><Exec><Command>${xml(host)}</Command><Arguments>${xml(`run-hidden "${process.execPath}" "${runner}"`)}</Arguments><WorkingDirectory>${xml(directory)}</WorkingDirectory></Exec></Actions></Task>`, "utf16le");
  const worker = new WindowsBridge({ ...context, host }, new Journal(context));
  await worker.changeTasks([["/Create", "/TN", name, "/XML", definition]]);
  try { await run(scheduler, ["/Run", "/TN", name]); }
  catch (error) {
    await run(scheduler, ["/Delete", "/TN", name, "/F"]).catch(() => undefined);
    throw error;
  }
  const report = options.json ? console.error : console.log;
  report(`${options.operation ?? "安装"}已交给独立 Windows 交互任务。进度日志：${diagnostics}。结果：${result}`);
  const deadline = Date.now() + 30_000;
  let offset = 0;
  const cancel = () => { writeFileSync(cancellation, "取消"); report("已请求取消，等待保存进度。"); };
  process.on("SIGINT", cancel);
  try {
  for (;;) {
    const text = await readFile(output, "utf8").catch(() => "");
    if (text.length > offset) { process.stdout.write(text.slice(offset)); offset = text.length; }
    const completed = await readJson<{ code: number; error?: string } | undefined>(result, undefined);
    if (completed) {
      if (completed.error) throw new Error(`独立安装失败：${completed.error}；日志：${output}`);
      process.exitCode = completed.code; return true;
    }
    if (Date.now() > deadline && !await readFile(join(directory, "started"), "utf8").catch(() => "")) throw new Error(`独立安装任务未能启动；请查看任务 ${name}；尚未执行安装。`);
    await pause(500);
  }
  } finally { process.off("SIGINT", cancel); }
}
