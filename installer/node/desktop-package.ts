import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { pause, readJson, run, saveJson, type Paths, systemExe } from "./common";
import { desktopRecoveryFile } from "./desktop-recovery";
import { npmCli } from "./npm-install";

const packageName = "agent-bridge-desktop-win32-x64";
const exe = "agent-bridge-desktop.exe";
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const required = [exe, "agent-bridge-desktop.dll", "agent-bridge-desktop.deps.json", "agent-bridge-desktop.runtimeconfig.json", "Avalonia.Controls.dll", "Avalonia.Base.dll", "libSkiaSharp.dll"];

function compareVersions(a: string, b: string): number {
  const parts = b.split(".").map(Number);
  return a.split(".").map((part, index) => Number(part) - parts[index]).find(delta => delta !== 0) ?? 0;
}

export async function verifyDesktopPayload(directory: string, expectedVersion?: string): Promise<string> {
  const manifest = await readJson(join(directory, "desktop-build.json"));
  if (!versionPattern.test(manifest?.version ?? "") || expectedVersion !== undefined && manifest.version !== expectedVersion
    || manifest.protocolVersion !== 1 || manifest.rid !== "win-x64" || !/^[a-f0-9]{40}$/.test(manifest.sourceCommit ?? "")
    || manifest.runtime?.framework !== "Microsoft.NETCore.App" || manifest.runtime.minimumVersion !== "10.0.0"
    || !manifest.files || !required.every(name => Object.hasOwn(manifest.files, name)))
    throw new Error("桌面包版本、架构、运行时要求或清单无效。");
  const names = new Set<string>();
  const walk = async (path: string, prefix = "") => {
    if ((await lstat(path)).isSymbolicLink()) throw new Error("桌面包目录不能是链接。");
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (/[\\/:]/.test(entry.name) || /[. ]$/.test(entry.name)) throw new Error("桌面包文件名无效。");
      const name = prefix + entry.name, file = join(path, entry.name);
      if (entry.isDirectory()) await walk(file, name + "/");
      else {
        if (!entry.isFile()) throw new Error(`桌面包文件类型无效：${name}`);
        if (name === "desktop-build.json") continue;
        const expected = manifest.files[name];
        if (!Object.hasOwn(manifest.files, name) || !/^[a-f0-9]{64}$/.test(expected ?? "") || names.has(name.toLowerCase())
          || await digest(file, "sha256", "hex") !== expected) throw new Error(`桌面包文件与清单不符：${name}`);
        names.add(name.toLowerCase());
      }
    }
  };
  await walk(directory);
  if (names.size !== Object.keys(manifest.files).length) throw new Error("桌面包缺少清单中的文件。");
  const runtime = (await readJson(join(directory, "agent-bridge-desktop.runtimeconfig.json")))?.runtimeOptions;
  if (![runtime?.framework, ...(runtime?.frameworks ?? [])].some(item => item?.name === "Microsoft.NETCore.App" && item.version === "10.0.0"))
    throw new Error("桌面运行时配置与清单不符。");
  return manifest.version;
}

async function digest(file: string, algorithm: string, encoding: "hex" | "base64"): Promise<string> {
  const hash = createHash(algorithm);
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest(encoding);
}

async function downloadArchive(url: string | URL, file: string, signal: AbortSignal): Promise<void> {
  const response = await fetch(url, { signal, redirect: "error" });
  if (!response.ok || !response.body) throw new Error(`归档下载失败：HTTP ${response.status}`);
  await pipeline(response.body, async function* (source) {
    let total = 0;
    for await (const chunk of source) {
      total += chunk.byteLength;
      if (total > 256 * 1024 * 1024) throw new Error("归档超过 256 MiB。");
      yield chunk;
    }
  }, createWriteStream(file, { flags: "wx" }), { signal });
}

type Progress = { status(message: string): void; signal: AbortSignal };

async function compatibleDotnet(root: string): Promise<boolean> {
  if (!isAbsolute(root)) return false;
  const binary = join(root, "dotnet.exe");
  try {
    const bytes = await readFile(binary);
    if (bytes.length < 64 || bytes.readUInt16LE(0) !== 0x5a4d) return false;
    const offset = bytes.readUInt32LE(60);
    if (offset + 6 > bytes.length || bytes.readUInt32LE(offset) !== 0x4550 || bytes.readUInt16LE(offset + 4) !== 0x8664) return false;
    const output = await run(binary, ["--list-runtimes"], 10_000);
    for (const match of output.matchAll(/^Microsoft\.NETCore\.App (10\.\d+\.\d+) \[(.+)\]\r?$/gm)) {
      const framework = join(match[2], match[1]);
      if ((await lstat(join(framework, "coreclr.dll"))).isFile() && (await lstat(join(framework, "System.Private.CoreLib.dll"))).isFile()) return true;
    }
    return false;
  } catch { return false; }
}

async function desktopRuntime(context: Paths, payload: string, stage: string, progress: Progress): Promise<string> {
  const marker = join(context.install, "dotnet-root.txt");
  const registered = await readFile(marker, "utf8").catch(error => {
    if (error.code !== "ENOENT") throw error;
    return "";
  });
  const independent = join(context.install, "dotnet-runtime");
  const candidates = [registered.trim(), process.env.DOTNET_ROOT_X64, process.env.DOTNET_ROOT, independent,
    join(process.env.ProgramW6432 ?? process.env.ProgramFiles ?? "C:\\Program Files", "dotnet"),
    join(context.local, "Microsoft", "dotnet"), join(context.home, ".dotnet"), join(payload, "dotnet-runtime")];
  const signal = AbortSignal.any([progress.signal, AbortSignal.timeout(180_000)]);
  for (const candidate of new Set(candidates)) {
    signal.throwIfAborted();
    if (candidate && await compatibleDotnet(candidate)) { progress.status(`已找到兼容的 .NET 10 运行时：${candidate}`); return candidate; }
  }

  progress.status("未找到兼容的 .NET 10，正在下载 Microsoft 官方 Windows x64 运行时。");
  const metadata = await fetch("https://dotnetcli.blob.core.windows.net/dotnet/release-metadata/10.0/releases.json", { signal, redirect: "error" });
  if (!metadata.ok) throw new Error(`.NET 发布清单下载失败：HTTP ${metadata.status}`);
  const releases = (await metadata.json() as { releases: Array<{ runtime: { version: string; files: Array<{ name: string; rid: string; url: string; hash: string }> } }> }).releases;
  const runtime = releases.map(item => item.runtime).find(item => /^10\.\d+\.\d+$/.test(item?.version ?? "")
    && item.files.some(file => file.rid === "win-x64" && file.name === "dotnet-runtime-win-x64.zip"));
  if (!runtime) throw new Error(".NET 发布清单缺少正式 Windows x64 运行时。");
  const file = runtime.files.find(item => item.rid === "win-x64" && item.name === "dotnet-runtime-win-x64.zip")!;
  const download = new URL(file.url);
  if (download.protocol !== "https:" || !["builds.dotnet.microsoft.com", "dotnetcli.azureedge.net"].includes(download.hostname)
    || download.port || download.username || download.password || !/^[a-f0-9]{128}$/i.test(file.hash))
    throw new Error(".NET 官方运行时下载地址或摘要无效。");
  const archive = join(stage, "dotnet.zip");
  await downloadArchive(download, archive, signal);
  if (await digest(archive, "sha512", "hex") !== file.hash.toLowerCase()) throw new Error(".NET 归档完整性校验失败。");
  const extracted = join(stage, "dotnet");
  await mkdir(extracted);
  await run(systemExe("tar.exe"), ["-xf", archive, "-C", extracted]);
  if (!await compatibleDotnet(extracted)) throw new Error("下载的 .NET 10 未通过实际运行时检查。");
  const versioned = join(context.install, "dotnet-runtime-" + runtime.version);
  if (!await compatibleDotnet(versioned)) await rename(extracted, versioned);
  // 仅记录宿主可复用的独立运行时；更新与卸载保留系统级 .NET。
  const nextMarker = marker + "." + randomUUID();
  try { await writeFile(nextMarker, versioned); await rename(nextMarker, marker); }
  finally { await rm(nextMarker, { force: true }); }
  return versioned;
}

async function recordDesktopRuntime(context: Paths, runtime: string): Promise<void> {
  const marker = join(context.install, "dotnet-root.txt"), next = marker + "." + randomUUID();
  try { await writeFile(next, runtime, { flag: "wx" }); await rename(next, marker); }
  finally { await rm(next, { force: true }); }
}

async function startTray(context: Paths, directory: string, runtime: string, cache: string, signal: AbortSignal): Promise<void> {
  const token = randomUUID().replace(/-/g, ""), receipt = join(cache, "ready-" + token);
  const env = { ...process.env, DOTNET_ROOT: runtime, DOTNET_ROOT_X64: runtime, NODE_PATH: [join(resolve(context.cli, "../../.."), "node_modules"), dirname(resolve(context.cli, "../../..")), process.env.NODE_PATH].filter(Boolean).join(delimiter) };
  delete (env as NodeJS.ProcessEnv).AGENT_BRIDGE_TOKEN;
  const child = spawn(join(directory, exe), ["--install-root", context.install, "--tray", "--desktop-update-ready", token],
    { cwd: context.install, env, windowsHide: true, detached: true, stdio: "ignore" });
  const exited = new Promise<never>((_, reject) => {
    child.once("error", reject);
    child.once("exit", code => reject(new Error(`桌面托盘未确认就绪，退出码 ${code}。`)));
  });
  // 处理确认与退出同时发生的情况，同时保证后台进程退出后可继续保活。
  const ready = async () => {
    for (let i = 0; i < 120; i++) {
      signal.throwIfAborted();
      const pid = await readFile(receipt, "utf8").catch(error => { if (error.code !== "ENOENT") throw error; return ""; });
      if (pid === String(child.pid) && child.exitCode === null) return;
      if (child.exitCode !== null || child.signalCode) throw new Error("桌面托盘进程已退出。");
      await pause(250);
    }
    throw new Error("桌面托盘启动确认超时。");
  };
  try { await Promise.race([ready(), exited]); }
  catch (error) { if (child.exitCode === null && child.pid) child.kill(); throw error; }
  finally { child.unref(); await rm(receipt, { force: true }); }
}

async function trayProcess(context: Paths, record: string) {
  const seat = await readJson<{ pid: number; started: string; executable: string } | undefined>(record, undefined);
  if (!seat || !Number.isSafeInteger(seat.pid) || seat.pid < 1 || !/^\d{17,18}$/.test(seat.started)
    || typeof seat.executable !== "string" || !isAbsolute(seat.executable)) return undefined;
  const script = `$ErrorActionPreference='Stop';$p=Get-Process -Id ${seat.pid} -ErrorAction SilentlyContinue;`
    + `if($p -and $p.SessionId -eq (Get-Process -Id ${process.pid}).SessionId -and $p.Path){`
    + `[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);[Console]::Write([string]$p.StartTime.ToUniversalTime().ToFileTimeUtc()+"\n"+$p.Path)}`;
  const result = await run(systemExe("WindowsPowerShell\\v1.0\\powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], 10_000);
  const [created, executable] = result.trim().split(/\r?\n/);
  return executable && created === seat.started && resolve(executable).toLowerCase() === resolve(seat.executable).toLowerCase() ? seat : undefined;
}

export async function maintainDesktop(context: Paths, progress: Progress): Promise<string> {
  const base = join(context.install, "desktop");
  const record = desktopRecoveryFile(context.install, context.local, process.env.AGENT_BRIDGE_STATE_DIR ?? "");
  const cache = dirname(record), pointer = join(cache, "current.json");
  const installed = await lstat(base).then(() => verifyDesktopPayload(base), error => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  const saved = await readJson<{ version: string } | undefined>(pointer, undefined);
  let active = installed;
  let activeDirectory = base;
  if (saved && versionPattern.test(saved.version) && (!active || compareVersions(saved.version, active) > 0)) {
    activeDirectory = join(cache, "versions", saved.version);
    active = await verifyDesktopPayload(activeDirectory, saved.version);
  }
  const signal = AbortSignal.any([progress.signal, AbortSignal.timeout(300_000)]);
  const response = await fetch(`https://registry.npmjs.org/${packageName}/latest`, { signal, redirect: "error" });
  if (!response.ok) throw new Error(`桌面 npm latest 查询失败：HTTP ${response.status}`);
  const latest = await response.json() as { name: string; version: string; dist?: { tarball: string; integrity: string } };
  if (latest.name !== packageName || !versionPattern.test(latest.version) || !latest.dist
    || latest.dist.tarball !== `https://registry.npmjs.org/${packageName}/-/${packageName}-${latest.version}.tgz`
    || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(latest.dist.integrity)) throw new Error("桌面 npm 版本或归档来源无效。");
  if (active && compareVersions(latest.version, active) <= 0) {
    const seat = await trayProcess(context, record);
    if (seat && resolve(seat.executable).toLowerCase() === join(activeDirectory, exe).toLowerCase())
      return `桌面 ${active} 托盘运行中，npm latest 为 ${latest.version}。`;
    if (seat) throw new Error(`运行中的桌面不属于当前版本目录：${seat.executable}`);
    const recovery = await mkdtemp(join(context.install, ".desktop-runtime-"));
    try {
      const runtime = await desktopRuntime(context, activeDirectory, recovery, progress);
      await mkdir(cache, { recursive: true });
      await startTray(context, activeDirectory, runtime, cache, signal);
      if (!installed || activeDirectory === base) await recordDesktopRuntime(context, runtime);
    }
    finally { await rm(recovery, { recursive: true, force: true, maxRetries: 3 }); }
    return `已确认桌面 ${active} 托盘启动，npm latest 为 ${latest.version}。`;
  }

  const stage = await mkdtemp(join(context.install, ".desktop-download-"));
  try {
    const npm = await npmCli();
    const common = ["--registry=https://registry.npmjs.org", "--ignore-scripts", "--no-audit", "--no-fund"];
    const archive = join(stage, `${packageName}-${latest.version}.tgz`);
    progress.status(`下载桌面归档 ${latest.dist.tarball}`);
    await downloadArchive(latest.dist.tarball, archive, signal);
    if ("sha512-" + await digest(archive, "sha512", "base64") !== latest.dist.integrity) throw new Error("桌面 npm 归档完整性校验失败。");
    await run(process.execPath, [npm, "install", "--prefix", stage, archive, "--offline", "--omit=dev", "--engine-strict", ...common], 120_000);
    const pkg = join(stage, "node_modules", packageName);
    const meta = await readJson(join(pkg, "package.json"));
    if (meta.name !== packageName || meta.version !== latest.version) throw new Error("桌面 npm 包与请求版本不符。");
    const payload = join(pkg, "payload");
    await verifyDesktopPayload(payload, latest.version);
    const runtime = await desktopRuntime(context, payload, stage, progress);
    const runtimeFor = (directory: string) => runtime === join(payload, "dotnet-runtime") ? join(directory, "dotnet-runtime") : runtime;
    await mkdir(cache, { recursive: true });
    if (!installed && !active) {
      const source = await readJson<{ packaging?: string }>(join(context.install, "install-source.json"), {});
      if (source.packaging === "msi-online") throw new Error("MSI 安装的桌面基准文件缺失，请从 MSI 修复。");
      signal.throwIfAborted();
      await rename(payload, base);
      await saveJson(join(context.install, "desktop-install.json"), { version: latest.version, packageName });
      try {
        await recordDesktopRuntime(context, runtimeFor(base));
        await startTray(context, base, runtimeFor(base), cache, signal);
      }
      catch (error) { throw new Error("桌面已经安装，托盘启动未确认，可登录 Windows 后重试更新。", { cause: error }); }
      return `桌面 ${latest.version} 已通过完整性检查并启动托盘。`;
    }
    // 版本目录只新增。桌面自己的更新助手负责单实例交接、启动回执和指针提交。
    const versions = join(cache, "versions"), candidate = join(versions, latest.version);
    await mkdir(versions, { recursive: true });
    try { await rename(payload, candidate); }
    catch (error) { if (!["EEXIST", "ENOTEMPTY", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error; }
    await verifyDesktopPayload(candidate, latest.version);
    const current = await readJson<{ version: string } | undefined>(pointer, undefined);
    if (current && versionPattern.test(current.version) && compareVersions(current.version, latest.version) >= 0) {
      await verifyDesktopPayload(join(versions, current.version), current.version);
      return `桌面更新器已启用 ${current.version}。`;
    }
    const seat = await trayProcess(context, record);
    const pid = seat?.pid ?? 0;
    const ticks = seat ? (BigInt(seat.started) + 504911232000000000n).toString() : "0";
    const env: NodeJS.ProcessEnv = { ...process.env, DOTNET_ROOT: runtimeFor(candidate), DOTNET_ROOT_X64: runtimeFor(candidate), NODE_PATH: [join(resolve(context.cli, "../../.."), "node_modules"), dirname(resolve(context.cli, "../../..")), process.env.NODE_PATH].filter(Boolean).join(delimiter) };
    delete env.AGENT_BRIDGE_TOKEN;
    const child = spawn(join(candidate, exe), ["--install-root", context.install, "--apply-desktop-update", latest.version,
      "--update-parent", String(pid), "--update-parent-start", ticks], { cwd: context.install, env, stdio: "ignore", windowsHide: true });
    await new Promise<void>((done, fail) => {
      child.once("error", fail);
      child.once("exit", code => code === 0 ? done() : fail(new Error(`桌面更新助手退出码 ${code}，请查看 ${join(cache, "update.log")}。`)));
    });
    const committed = await readJson<{ version: string }>(pointer);
    if (committed.version !== latest.version) throw new Error("桌面未确认新版本生效。");
    return `桌面 ${latest.version} 已通过启动确认。`;
  } finally { await rm(stage, { recursive: true, force: true, maxRetries: 3 }); }
}
