// 独立发布 Avalonia 桌面程序，并为 MSI 保存可核对的源码及文件清单。
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const hash = data => createHash("sha256").update(data).digest("hex");
const required = ["agent-bridge-desktop.exe", "agent-bridge-desktop.dll", "agent-bridge-desktop.deps.json", "agent-bridge-desktop.runtimeconfig.json", "Avalonia.Controls.dll", "Avalonia.Base.dll", "libSkiaSharp.dll"];
const runtimeVersion = "10.0.16";
const legacyRuntimeFiles = ["hostfxr.dll", "hostpolicy.dll", "coreclr.dll", "System.Private.CoreLib.dll"];
const runtimeRequired = ["dotnet-runtime/dotnet.exe", `dotnet-runtime/host/fxr/${runtimeVersion}/hostfxr.dll`, ...["Microsoft.NETCore.App.runtimeconfig.json", "coreclr.dll", "System.Private.CoreLib.dll"].map(name => `dotnet-runtime/shared/Microsoft.NETCore.App/${runtimeVersion}/${name}`)];
export async function bundleRuntime(destination) {
  const temporary = await mkdtemp(join(tmpdir(), "bridge-desktop-dotnet-"));
  try {
    const response = await fetch(`https://builds.dotnet.microsoft.com/dotnet/Runtime/${runtimeVersion}/dotnet-runtime-${runtimeVersion}-win-x64.zip`, { signal: AbortSignal.timeout(180_000) });
    if (!response.ok) throw new Error("下载桌面运行时失败：" + response.status);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (createHash("sha512").update(bytes).digest("hex") !== "49d59abed15d08c1369a9b8b4441dc472ef95a915d38c0c1090d0b2d6b5fa9e430cf4e6a410629afeab54dac4b3b0d102ebcdc07ae3930f5954dcf8fe0c30858") throw new Error("桌面运行时官方归档校验失败。");
    const archive = join(temporary, "runtime.zip"), runtime = join(destination, "dotnet-runtime");
    await writeFile(archive, bytes);
    await mkdir(runtime, { recursive: true });
    if (process.platform === "win32") await run("tar.exe", ["-xf", archive, "-C", runtime], { timeout: 120_000 });
    else await run("7z", ["x", "-y", "-o" + runtime, archive], { timeout: 120_000 });
    for (const name of legacyRuntimeFiles) await cp(name === "hostfxr.dll" ? join(runtime, "host/fxr", runtimeVersion, name) : join(runtime, "shared/Microsoft.NETCore.App", runtimeVersion, name), join(destination, name));
    for (const name of runtimeRequired) if (!(await stat(join(destination, name))).isFile()) throw new Error("桌面独立运行时文件缺失：" + name);
  } finally { await rm(temporary, { recursive: true, force: true }); }
}
function safePath(base, name) {
  if (typeof name !== "string" || !name || name.includes("\\") || isAbsolute(name) || name.split("/").some(part => !part || part === "." || part === "..")) throw new Error("桌面清单存在无效路径。");
  return join(base, name);
}
async function filesAt(directory, filter = () => true, prefix = "", ignoreBuild = false) {
  const result = {};
  for (const item of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    if (item.isSymbolicLink()) throw new Error("桌面载荷不接受目录链接。");
    const name = prefix + item.name;
    if (item.isDirectory()) {
      if (!ignoreBuild || !["bin", "obj"].includes(item.name)) Object.assign(result, await filesAt(join(directory, item.name), filter, name + "/", ignoreBuild));
    } else if (filter(name)) result[name] = hash(await readFile(join(directory, item.name)));
  }
  return result;
}
export async function sourceSnapshot(project, includeMaintenance = true) {
  const folder = "desktop/AgentBridge.Desktop/";
  const entries = await filesAt(join(project, folder), () => true, "", true);
  const source = Object.fromEntries(Object.entries(entries).map(([name, digest]) => [folder + name, digest]));
  if (includeMaintenance && existsSync(join(project, "installer/node"))) {
    for (const [name, digest] of Object.entries(await filesAt(join(project, "installer/node"), name => name.endsWith(".ts")))) source["installer/node/" + name] = digest;
  }
  return source;
}
export async function desktopVersion(project) {
  const source = await readFile(join(project, "desktop/AgentBridge.Desktop/AgentBridge.Desktop.csproj"), "utf8");
  const version = source.match(/<Version>(\d+\.\d+\.\d+)<\/Version>/)?.[1];
  if (!version) throw new Error("桌面项目未指定有效版本。");
  return version;
}
export async function verifyDesktopPayload(project, directory, sourceCommit) {
  const manifest = JSON.parse(await readFile(join(directory, "desktop-build.json"), "utf8"));
  if (manifest.protocolVersion !== 1 || manifest.rid !== "win-x64") throw new Error("桌面载荷版本或平台不支持。");
  if (manifest.version !== await desktopVersion(project)) throw new Error("桌面载荷版本与源码不一致。");
  if (manifest.sourceCommit !== sourceCommit) throw new Error("桌面载荷与本次源码提交不一致。");
  if (manifest.runtime?.framework !== "Microsoft.NETCore.App" || manifest.runtime?.minimumVersion !== "10.0.0") throw new Error("桌面运行时要求清单无效。");
  if (!manifest.files || !manifest.sourceFiles) throw new Error("桌面构建清单缺失。");
  const projectText = await readFile(join(project, "desktop/AgentBridge.Desktop/AgentBridge.Desktop.csproj"), "utf8");
  if (/<BundleCompatibilityRuntime>true<\/BundleCompatibilityRuntime>/.test(projectText) && !manifest.runtimeBundled) throw new Error("过渡版清单未声明兼容运行时。");
  if (manifest.runtimeBundled && [...legacyRuntimeFiles, ...runtimeRequired].some(name => !manifest.files[name])) throw new Error("桌面载荷缺少完整兼容运行时。");
  for (const name of Object.keys(manifest.files)) safePath(directory, name);
  for (const name of Object.keys(manifest.sourceFiles)) safePath(project, name);
  if (required.some(name => !manifest.files[name])) throw new Error("桌面载荷缺少桌面程序文件。");
  const runtimeConfig = JSON.parse(await readFile(join(directory, "agent-bridge-desktop.runtimeconfig.json"), "utf8"));
  const frameworks = [runtimeConfig.runtimeOptions?.framework, ...(runtimeConfig.runtimeOptions?.frameworks ?? [])].filter(Boolean);
  if (!frameworks.some(item => item.name === manifest.runtime.framework && item.version === manifest.runtime.minimumVersion)) throw new Error("桌面 .NET 运行时配置与清单不一致。");
  if (manifest.sourceFiles["installer/node/entry.ts"] && ["entry.js", "desktop.js", "desktop-friends.js", "common.js"].some(name => !manifest.files["maintenance/" + name])) throw new Error("桌面载荷缺少配套维护命令。");
  const source = await sourceSnapshot(project, Object.keys(manifest.sourceFiles).some(name => name.startsWith("installer/node/")));
  if (JSON.stringify(source) !== JSON.stringify(manifest.sourceFiles)) throw new Error("桌面源码已改变，请重新发布桌面程序。");
  const actual = await filesAt(directory, name => name !== "desktop-build.json");
  if (Object.keys(actual).sort().join("\n") !== Object.keys(manifest.files).sort().join("\n")) throw new Error("桌面文件与构建清单不一致。");
  for (const [name, digest] of Object.entries(actual)) if (manifest.files[name] !== digest) throw new Error(`桌面文件校验失败：${name}`);
  return manifest;
}
async function main() {
  const options = Object.fromEntries(process.argv.slice(2).flatMap((arg, i, args) => arg.startsWith("--") ? [[arg.slice(2), args[i + 1]]] : []));
  const rid = options.rid ?? "win-x64";
  if (rid !== "win-x64") throw new Error("首版仅交付 win-x64；Mac 发布需完成平台适配及真机验收。");
  const commit = (await run("git", ["rev-parse", "HEAD"], { cwd: root })).stdout.trim();
  const dirty = (await run("git", ["status", "--porcelain", "--", "desktop/AgentBridge.Desktop", "installer/node", "scripts/build-desktop.mjs", "tsconfig.json", "tsconfig.installer.json"], { cwd: root })).stdout.trim();
  if (dirty) throw new Error("请先提交桌面源码，再发布可追溯的桌面程序。");
  const destination = resolve(options.output ?? join(root, "desktop", "artifacts", rid));
  await mkdir(destination, { recursive: true });
  if ((await readdir(destination)).length) throw new Error("桌面发布目录必须为空，避免混入旧运行文件。");
  const dotnet = options.dotnet ?? "dotnet";
  const result = await run(dotnet, ["publish", join(root, "desktop", "AgentBridge.Desktop", "AgentBridge.Desktop.csproj"), "-c", "Release", "-r", rid, "--self-contained", "false", "-p:PublishSingleFile=false", "-p:PublishTrimmed=false", "-p:DebugType=None", `-p:SourceRevisionId=${commit}`, "-o", destination], { cwd: root, timeout: 15 * 60_000, maxBuffer: 8 * 1024 * 1024 });
  if (result.stdout) process.stdout.write(result.stdout);
  const runtimeBundled = /<BundleCompatibilityRuntime>true<\/BundleCompatibilityRuntime>/.test(await readFile(join(root, "desktop/AgentBridge.Desktop/AgentBridge.Desktop.csproj"), "utf8"));
  if (runtimeBundled) await bundleRuntime(destination);
  const maintenance = await mkdtemp(join(tmpdir(), "bridge-desktop-maintenance-"));
  try {
    await run(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "--project", join(root, "tsconfig.installer.json"), "--outDir", maintenance], { cwd: root, timeout: 120_000 });
    await cp(join(maintenance, "installer/node"), join(destination, "maintenance"), { recursive: true });
  } finally { await rm(maintenance, { recursive: true, force: true }); }
  const files = await filesAt(destination);
  const sizes = await Promise.all(Object.keys(files).map(async name => (await lstat(join(destination, name))).size));
  const manifest = { protocolVersion: 1, rid, version: await desktopVersion(root), sourceCommit: commit, runtimeBundled, runtime: { framework: "Microsoft.NETCore.App", minimumVersion: "10.0.0" }, sourceFiles: await sourceSnapshot(root), files, bytes: sizes.reduce((a, b) => a + b, 0) };
  await writeFile(join(destination, "desktop-build.json"), JSON.stringify(manifest, null, 2));
  await verifyDesktopPayload(root, destination, commit);
  console.log(JSON.stringify({ directory: destination, files: Object.keys(files).length, bytes: manifest.bytes, sourceCommit: commit }));
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
