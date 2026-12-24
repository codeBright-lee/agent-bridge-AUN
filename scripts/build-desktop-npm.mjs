// 将同一源码提交构建的完整 Windows 桌面目录封装为独立 npm 发布包。
import { cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { resolve, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyDesktopPayload } from "./build-desktop.mjs";
import { verifyDesktopPortable } from "./build-desktop-portable.mjs";

export async function writeDesktopSetup(project, portable, output, portableManifest, version) {
  const files = {};
  for (const [name, digest] of Object.entries(portableManifest.files)) {
    if (name.startsWith("desktop/") || name.startsWith("runtime/")) continue;
    const data = await readFile(join(portable, name));
    if (createHash("sha256").update(data).digest("hex") !== digest) throw new Error("首次安装配套复制前校验失败：" + name);
    const target = join(output, "setup", name);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, data);
    files[name] = digest;
  }
  await cp(join(project, "installer", "uninstall.ps1"), join(output, "setup", "uninstall.ps1"));
  files["uninstall.ps1"] = createHash("sha256").update(await readFile(join(output, "setup", "uninstall.ps1"))).digest("hex");
  await writeFile(join(output, "setup", "setup-build.json"), JSON.stringify({ protocolVersion: 1, version, rid: portableManifest.rid, sourceCommit: portableManifest.sourceCommit, files }, null, 2));
}

export async function archiveDesktopSetup(output) {
  const setup = join(output, "setup"), archive = join(output, "setup.zip");
  if (process.platform === "win32") {
    const code = "Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::CreateFromDirectory($env:BRIDGE_SETUP_SOURCE, $env:BRIDGE_SETUP_ARCHIVE)";
    await promisify(execFile)(join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"), ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(code, "utf16le").toString("base64")], { windowsHide: true, timeout: 300_000, env: { ...process.env, BRIDGE_SETUP_SOURCE: setup, BRIDGE_SETUP_ARCHIVE: archive } });
  } else await promisify(execFile)("7z", ["a", "-tzip", "-mx=5", archive, "."], { cwd: setup, timeout: 300_000 });
  await rm(setup, { recursive: true });
}

export async function buildDesktopNpm(project, desktop, output, sourceCommit, portable) {
  const manifest = await verifyDesktopPayload(project, desktop, sourceCommit);
  const portableManifest = portable ? await verifyDesktopPortable(project, portable, sourceCommit) : undefined;
  if (portableManifest && !portableManifest.mobile) throw new Error("首次在线安装必须提供完整手机共享配套。");
  await mkdir(output, { recursive: true });
  if ((await readdir(output)).length) throw new Error("桌面 npm 输出必须是空目录。");
  await cp(desktop, join(output, "payload"), { recursive: true });
  await verifyDesktopPayload(project, join(output, "payload"), sourceCommit);
  if (portableManifest) {
    await writeDesktopSetup(project, portable, output, portableManifest, manifest.version);
    // npm 会过滤依赖的点文件，归档保留配套清单中的全部文件。
    await archiveDesktopSetup(output);
  }
  const metadata = {
    name: "agent-bridge-desktop-win32-x64", version: manifest.version,
    description: "Agent Bridge Windows x64 桌面程序及配套维护命令；兼容旧版自动更新并包含 .NET 10。",
    os: ["win32"], cpu: ["x64"], license: "ISC", files: ["payload/", ...(portableManifest ? ["setup.zip"] : []), "README.md"],
    publishConfig: { access: "public", registry: "https://registry.npmjs.org" },
    repository: { type: "git", url: "https://codeup.aliyun.com/6808da56fb3da14b899afd54/agent_bridge.git" },
    gitHead: sourceCommit,
    agentBridge: { type: "desktop", rid: "win-x64", executable: "payload/agent-bridge-desktop.exe", runtime: manifest.runtime, sourceCommit, ...(portableManifest ? { onlineSetup: "setup.zip" } : {}) }
  };
  await writeFile(join(output, "package.json"), JSON.stringify(metadata, null, 2) + "\n");
  await writeFile(join(output, "README.md"), `# Agent Bridge Windows 桌面\n\n版本：${manifest.version}。源码提交：${sourceCommit}。\n\n此包的 payload/ 包含桌面 EXE、应用 DLL、Avalonia 和同版本维护命令；包含经过微软官方 SHA-512 校验的私有 .NET 10 Runtime，以及旧更新器所需的兼容文件；未安装系统 .NET 的旧用户也可直接更新。setup.zip 提供在线首次安装所需的维护模块、手机共享、生产依赖和辅助程序。由在线 MSI 或桌面更新器下载、校验，不包含 MSI、后台或 Agent 插件，不运行 npm 安装脚本。Node.js 由在线安装器复用 22.16.0 及以上版本，缺少时才从官方网站下载。\n\n日常桌面更新仍只切换 payload/，沿用首次安装的 Node、共享配套、身份与后台目录，本过渡版在启动下一版本前，将已有运行时保留到独立目录；后续通过 stable 入口更新精简桌面，latest 保留给旧更新器。首次安装请使用本工程在线 Windows 安装包，安装时下载最新桌面后继续原安装向导；已安装用户在桌面“关于”中检查更新，托盘运行时自动更新。独立运行请传入 --install-root 指定既有维护目录。\n`);
  return metadata;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [desktop, output, portable] = process.argv.slice(2);
  if (!desktop || !output || !portable) throw new Error("用法：node scripts/build-desktop-npm.mjs <完整桌面目录> <空输出目录> <完整便携配套目录>");
  const manifest = JSON.parse(await readFile(join(desktop, "desktop-build.json"), "utf8"));
  console.log(JSON.stringify(await buildDesktopNpm(process.cwd(), resolve(desktop), resolve(output), manifest.sourceCommit, resolve(portable))));
}
