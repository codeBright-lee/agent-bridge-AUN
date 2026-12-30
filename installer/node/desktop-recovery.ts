import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { systemExe, type Paths } from "./common";

interface DesktopRecord { pid: number; started: string; session: number; executable: string; token: string; }

function scope(value: string): string {
  return createHash("sha256").update(value.toUpperCase()).digest("hex").slice(0, 24);
}

export function desktopRecoveryFile(installRoot: string, local: string, stateOverride: string): string {
  return join(local, "agent-bridge-aun", "desktop-update", scope(resolve(installRoot)),
    "recovery-" + scope(stateOverride ? resolve(stateOverride) : "") + ".json");
}

export async function recoverDesktop(installRoot: string, local: string, stateOverride: string,
  inspect: (pid: number) => Promise<{ session: number; started: string }>,
  launch: (executable: string, token?: string) => Promise<void>): Promise<void> {
  const file = desktopRecoveryFile(installRoot, local, stateOverride);
  const read = () => readFile(file, "utf8").catch(error => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  const data = await read();
  if (!data) {
    const executable = resolve(join(installRoot, "desktop", "agent-bridge-desktop.exe"));
    const actual = await realpath(executable).catch(error => { if (error.code !== "ENOENT") throw error; });
    if (actual && relative(actual, executable) === "" && (await stat(actual)).isFile()) await launch(executable);
    return;
  }
  let record: DesktopRecord;
  try { record = JSON.parse(data) as DesktopRecord; }
  catch { return; }
  if (!record || !Number.isSafeInteger(record.pid) || record.pid < 1 || !Number.isSafeInteger(record.session) || record.session < 1
    || typeof record.started !== "string" || !/^\d{17,18}$/.test(record.started) || typeof record.token !== "string" || !/^[a-f0-9]{32}$/.test(record.token)
    || typeof record.executable !== "string" || !isAbsolute(record.executable)
    || basename(record.executable).toLowerCase() !== "agent-bridge-desktop.exe") return;

  const executable = resolve(record.executable);
  if (relative(join(installRoot, "desktop"), dirname(executable)) !== ""
    && !/^\d+\.\d+\.\d+$/.test(relative(join(dirname(file), "versions"), dirname(executable)))) return;
  const { session, started } = await inspect(record.pid);
  if (session !== record.session || started === record.started) return;
  const actual = await realpath(executable).catch(error => { if (error.code !== "ENOENT") throw error; });
  if (actual && relative(actual, executable) === "" && (await stat(actual)).isFile() && await read() === data)
    await launch(executable, record.token);
}

export async function recoverDesktopInSession(context: Paths, report: (message: string) => void): Promise<void> {
  if (process.platform !== "win32") return;
  await recoverDesktop(context.install, context.local, process.env.AGENT_BRIDGE_STATE_DIR ?? "", async pid => {
    const script = "$ErrorActionPreference='Stop';"
      + "$session=(Get-Process -Id " + process.pid + ").SessionId;"
      + "$p=Get-Process -Id " + pid + " -ErrorAction SilentlyContinue;"
      + "if($p -and $p.SessionId -eq $session){ $started=$p.StartTime.ToUniversalTime().ToFileTimeUtc() };"
      + "[Console]::Write([string]$session+' '+[string]$started)";
    const { stdout } = await promisify(execFile)(systemExe("WindowsPowerShell\\v1.0\\powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      { windowsHide: true, timeout: 8_000, maxBuffer: 16_384 });
    const [session, started = ""] = stdout.trim().split(" ");
    return { session: Number(session), started };
  }, async (executable, token) => {
    const runtime = (await readFile(join(context.install, "dotnet-root.txt"), "utf8")
      .catch(error => { if (error.code !== "ENOENT") throw error; return ""; })).trim();
    const installRoot = context.install;
    const runtimeRoot = isAbsolute(runtime) ? runtime : join(installRoot, "dotnet-runtime");
    const env: NodeJS.ProcessEnv = { ...process.env, DOTNET_ROOT: runtimeRoot, DOTNET_ROOT_X64: runtimeRoot,
      NODE_PATH: [join(resolve(context.cli, "../../.."), "node_modules"), dirname(resolve(context.cli, "../../..")), process.env.NODE_PATH].filter(Boolean).join(delimiter) };
    delete env.AGENT_BRIDGE_TOKEN;
    const args = ["--install-root", installRoot, "--tray", ...(token ? ["--recover-desktop", token] : [])];
    const child = spawn(executable, args,
      { cwd: installRoot, env, detached: true, stdio: "ignore", windowsHide: true });
    child.unref();
    await new Promise<void>((ok, fail) => { child.once("spawn", ok); child.once("error", fail); });
    report("已请求启动 Agent Bridge 桌面托盘，PID=" + child.pid);
  });
}
