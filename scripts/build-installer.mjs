// Windows 构建机准备官方运行时和在线安装工具，再使用 WiX 生成标准 MSI。
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, lstat, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { verifyDesktopPayload } from "./build-desktop.mjs";
import { verifyDesktopPortable, verifyNodeModules } from "./build-desktop-portable.mjs";
import { verifyDesktopMobile } from "./build-desktop-mobile.mjs";

const run = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const nodeVersion = "22.16.0";
const nodeSha256 = "21c2d9735c80b8f86dab19305aa6a9f6f59bbc808f68de3eef09d5832e3bfbbd";
const digest = data => createHash("sha256").update(data).digest("hex");
const escape = value => value.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]);
const id = (prefix, name) => prefix + createHash("sha256").update(name.replace(/\\/g, "/").toLowerCase()).digest("hex").slice(0, 28);
const guid = name => { const h = createHash("md5").update("agent-bridge-aun-msi-node:" + name.replace(/\\/g, "/").toLowerCase()).digest("hex"); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`; };

export function validateInstallerOptions(options) {
  if (!/^[a-f0-9]{40}$/.test(options["source-commit"] ?? "") || !/^\d+\.\d+\.\d+$/.test(options["installer-version"] ?? "") || !options["native-helper"]) throw new Error("请提供 --source-commit、--installer-version 和 --native-helper。");
  if (options.desktop) throw new Error("裸 --desktop 缺少维护依赖与共享服务端，请改用 --desktop-portable 指定完整便携包。");
}

export async function prepareOnlinePayload(projectRoot, runtimeDirectory, staging, options) {
  validateInstallerOptions(options);
  const helperSource = digest(await readFile(join(projectRoot, "installer", "WindowsHost.cpp")));
  const sourceMarker = JSON.parse(await readFile(resolve(options["native-helper"]) + ".json", "utf8"));
  if (sourceMarker.sourceSha256 !== helperSource) throw new Error("Windows 系统辅助程序与本次源码不一致，停止打包。");
  const portable = options["desktop-portable"] ? resolve(options["desktop-portable"]) : undefined;
  const portableManifest = portable ? await verifyDesktopPortable(projectRoot, portable, options["source-commit"]) : undefined;
  if (portable && !portableManifest.mobile) throw new Error("桌面 MSI 的完整便携包必须包含已核验的手机共享服务端。");
  await mkdir(staging, { recursive: true });
  await cp(runtimeDirectory, join(staging, "runtime"), { recursive: true });
  await cp(portable ? join(portable, "node") : join(projectRoot, "dist", "installer", "node"), join(staging, "node"), { recursive: true, filter: async source => source.endsWith(".js") || (await lstat(source)).isDirectory() });
  await cp(resolve(options["native-helper"]), join(staging, "windows-host.exe"));
  const nativeSha256 = digest(await readFile(join(staging, "windows-host.exe")));
  if (sourceMarker.binarySha256 !== nativeSha256) throw new Error("Windows 系统辅助程序的文件校验失败，停止打包。");
  await cp(join(projectRoot, "installer", "uninstall.ps1"), join(staging, "uninstall.ps1"));
  const metadata = { packaging: "msi-online", installerVersion: options["installer-version"], sourceCommit: options["source-commit"], nodeVersion, nodeArchiveSha256: nodeSha256, nativeSourceSha256: helperSource, nativeSha256 };
  if (portable) {
    if (portableManifest.files["windows-host.exe"] !== nativeSha256 || digest(await readFile(join(portable, "windows-host.exe.json"))) !== digest(await readFile(resolve(options["native-helper"]) + ".json"))) throw new Error("便携包与 MSI 指定的系统辅助程序不一致。");
    for (const name of ["desktop", "node_modules", "mobile", "windows-host.exe.json"]) await cp(join(portable, name), join(staging, name), { recursive: true });
    const desktop = await verifyDesktopPayload(projectRoot, join(staging, "desktop"), options["source-commit"]);
    if (desktop.version !== options["installer-version"]) throw new Error("MSI 版本必须与桌面版本一致。");
    await verifyDesktopMobile(join(staging, "mobile"));
    for (const [name, expected] of Object.entries(portableManifest.files)) {
      if (["desktop/", "node/", "node_modules/", "mobile/"].some(prefix => name.startsWith(prefix)) || name === "windows-host.exe.json") {
        if (digest(await readFile(join(staging, name))) !== expected) throw new Error("MSI 便携配套复制校验失败：" + name);
      }
    }
    await verifyNodeModules(staging, Object.keys(portableManifest.files).filter(name => name.startsWith("node/") && name.endsWith(".js")));
    metadata.desktop = { rid: portableManifest.rid, sourceCommit: portableManifest.sourceCommit, manifestSha256: digest(await readFile(join(staging, "desktop", "desktop-build.json"))), portableManifestSha256: digest(await readFile(join(portable, "portable-build.json"))), mobile: portableManifest.mobile };
  }
  await writeFile(join(staging, "install-source.json"), JSON.stringify(metadata, null, 2));
  return metadata;
}

export async function payloadFragment(staging) {
  const components = [];
  async function directory(path, relative = "") {
    let text = "";
    for (const entry of (await readdir(path, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const name = relative ? relative + "/" + entry.name : entry.name;
      if (entry.isSymbolicLink()) throw new Error(`安装器不接受目录链接：${name}`);
      if (entry.isDirectory()) text += `<Directory Id="${id("D_", name)}" Name="${escape(entry.name)}">${await directory(join(path, entry.name), name)}</Directory>`;
      else {
        const component = id("C_", name); components.push(component);
        text += `<Component Id="${component}" Guid="${guid(name)}"><File Id="${id("F_", name)}" Source="${escape(join(path, entry.name))}"/><RegistryValue Root="HKCU" Key="Software\\agent-bridge-aun\\Payload" Name="${id("P_", name)}" Type="integer" Value="1" KeyPath="yes"/></Component>`;
      }
    }
    return text;
  }
  const fragment = `<Wix xmlns="http://wixtoolset.org/schemas/v4/wxs"><Fragment><DirectoryRef Id="INSTALLFOLDER">${await directory(staging)}</DirectoryRef><ComponentGroup Id="NodePayload">${components.map(component => `<ComponentRef Id="${component}"/>`).join("")}</ComponentGroup></Fragment></Wix>`;
  return { fragment, files: components.length };
}

async function main() {
  const options = Object.fromEntries(process.argv.slice(2).map((arg, index, args) => arg.startsWith("--") ? [arg.slice(2), args[index + 1]] : []).filter(pair => pair.length));
  if (process.platform !== "win32") throw new Error("MSI 必须在 Windows 构建机生成。");
  if (!process.env.TMPDIR) throw new Error("请设置本次构建的 TMPDIR。");
  validateInstallerOptions(options);
  const version = options["installer-version"];
  const destination = resolve(options.output ?? join(root, "dist", "installer", `${version}-Bridge安装维护.msi`));
  if (existsSync(destination)) throw new Error(`目标文件已存在，不覆盖同一版本安装包：${destination}`);
  const work = join(process.env.TMPDIR, "node-msi-" + randomUUID());
  await mkdir(work, { recursive: true });
  const system = name => join(process.env.SystemRoot ?? "C:\\Windows", "System32", name);
  const execute = async (file, args, env = process.env) => {
    try { const result = await run(file, args, { env, windowsHide: true, timeout: 15 * 60_000, maxBuffer: 20 * 1024 * 1024 }); if (result.stdout.trim()) console.log(result.stdout.trim()); return result.stdout; }
    catch (error) { throw new Error(`构建步骤失败：${file}\n${JSON.stringify(args)}\n${error.stdout ?? ""}\n${error.stderr ?? ""}`, { cause: error }); }
  };
  try {
    console.log("编译 TypeScript 安装脚本。");
    await execute(process.execPath, [join(root, "node_modules", "typescript", "bin", "tsc"), "-p", join(root, "tsconfig.installer.json")]);
    let archive = options["node-archive"];
    if (!archive) {
      archive = join(process.env.TMPDIR, `node-v${nodeVersion}-win-x64.zip`);
      if (!existsSync(archive)) {
        const response = await fetch(`https://nodejs.org/download/release/v${nodeVersion}/node-v${nodeVersion}-win-x64.zip`, { signal: AbortSignal.timeout(300_000) });
        if (!response.ok) throw new Error(`Node.js 下载失败：HTTP ${response.status}`);
        await writeFile(archive, Buffer.from(await response.arrayBuffer()));
      }
    }
    if (digest(await readFile(archive)) !== nodeSha256) throw new Error("Node.js 官方归档 SHA-256 不一致，停止打包。");
    await execute(system("tar.exe"), ["-xf", resolve(archive), "-C", work]);
    const staging = join(work, "payload");
    const metadata = await prepareOnlinePayload(root, join(work, `node-v${nodeVersion}-win-x64`), staging, options);
    await execute(join(staging, "windows-host.exe"), ["sid"]);
    const { fragment, files } = await payloadFragment(staging);
    const fragmentPath = join(work, "NodePayload.wxs"); await writeFile(fragmentPath, fragment);
    await mkdir(dirname(destination), { recursive: true });
    await execute(options.wix ?? "wix.exe", ["build", join(root, "installer", "Product.wxs"), fragmentPath, "-arch", "x64", "-d", `ProductVersion=${version}`, "-d", `NativeHelperPath=${join(staging, "windows-host.exe")}`, ...(options["desktop-portable"] ? ["-d", "DesktopEnabled=1"] : []), "-o", destination], { ...process.env, DOTNET_ROLL_FORWARD: "Major" });
    console.log(JSON.stringify({ file: destination, msiSha256: digest(await readFile(destination)), files, ...metadata }, null, 2));
  } finally { await rm(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 }); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
