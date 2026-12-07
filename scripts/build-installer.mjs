// Windows 构建机编译 TypeScript、准备离线依赖，再使用 WiX 生成标准 MSI。
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const options = Object.fromEntries(process.argv.slice(2).map((arg, index, args) => arg.startsWith("--") ? [arg.slice(2), args[index + 1]] : []).filter(pair => pair.length));
if (process.platform !== "win32") throw new Error("MSI 必须在 Windows 构建机生成。");
if (!process.env.TMPDIR) throw new Error("请设置本次构建的 TMPDIR。");
if (!options.package || !/^[a-f0-9]{40}$/.test(options["source-commit"] ?? "") || !/^\d+\.\d+\.\d+$/.test(options["installer-version"] ?? "") || !options["native-helper"]) throw new Error("请提供 --package、--source-commit、--installer-version 和 --native-helper。");
const version = options["installer-version"];
const destination = resolve(options.output ?? join(root, "dist", "installer", `${version}-Bridge安装维护.msi`));
if (existsSync(destination)) throw new Error(`目标文件已存在，不覆盖同一版本安装包：${destination}`);
const nodeVersion = "22.16.0";
const nodeSha256 = "21c2d9735c80b8f86dab19305aa6a9f6f59bbc808f68de3eef09d5832e3bfbbd";
const digest = data => createHash("sha256").update(data).digest("hex");
const escape = value => value.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]);
const id = (prefix, name) => prefix + createHash("sha256").update(name.replace(/\\/g, "/").toLowerCase()).digest("hex").slice(0, 28);
const guid = name => { const h = createHash("md5").update("mu-agent-bridge-msi-node:" + name.replace(/\\/g, "/").toLowerCase()).digest("hex"); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`; };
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
  const staging = join(work, "payload"); await mkdir(staging);
  await cp(join(work, `node-v${nodeVersion}-win-x64`), join(staging, "runtime"), { recursive: true });
  await cp(join(root, "dist", "installer", "node"), join(staging, "node"), { recursive: true });
  await cp(resolve(options["native-helper"]), join(staging, "windows-host.exe"));
  const helperSource = digest(await readFile(join(root, "installer", "WindowsHost.cpp")));
  const sourceMarker = JSON.parse(await readFile(resolve(options["native-helper"]) + ".json", "utf8"));
  if (sourceMarker.sourceSha256 !== helperSource) throw new Error("Windows 系统辅助程序与本次源码不一致，停止打包。");
  if (sourceMarker.binarySha256 !== digest(await readFile(join(staging, "windows-host.exe")))) throw new Error("Windows 系统辅助程序的文件校验失败，停止打包。");
  await execute(join(staging, "windows-host.exe"), ["sid"]);
  const app = join(staging, "app"); await mkdir(app);
  // 依赖在构建机安装，客户机不执行 npm install，也不依赖 npm registry 可用。
  await writeFile(join(app, "package.json"), JSON.stringify({ name: "bridge-msi-payload", version: "1.0.0", private: true }));
  const node = join(staging, "runtime", "node.exe");
  const buildEnv = { ...process.env, PATH: [dirname(node), join(process.env.SystemRoot ?? "C:\\Windows", "System32"), process.env.PATH ?? ""].join(";") };
  await execute(node, [join(staging, "runtime", "node_modules", "npm", "bin", "npm-cli.js"), "install", "--prefix", app, "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--engine-strict", resolve(options.package)], buildEnv);
  const metadata = JSON.parse(await readFile(join(app, "node_modules", "agent-bridge-aun", "package.json"), "utf8"));
  const expected = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  if (metadata.name !== expected.name || metadata.version !== expected.version) throw new Error("内嵌后台包名称或版本不匹配。");
  const bundle = { version: metadata.version, installerVersion: version, sourceCommit: options["source-commit"], sha256: digest(await readFile(options.package)), nodeVersion, nodeArchiveSha256: nodeSha256, nativeSourceSha256: helperSource, nativeSha256: digest(await readFile(join(staging, "windows-host.exe"))) };
  await writeFile(join(staging, "bundle.json"), JSON.stringify(bundle, null, 2));
  const components = [];
  async function directory(path, relative = "") {
    let text = "";
    for (const entry of (await readdir(path, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const name = relative ? relative + "/" + entry.name : entry.name;
      if (entry.isSymbolicLink()) throw new Error(`安装器不接受目录链接：${name}`);
      if (entry.isDirectory()) text += `<Directory Id="${id("D_", name)}" Name="${escape(entry.name)}">${await directory(join(path, entry.name), name)}</Directory>`;
      else {
        const component = id("C_", name); components.push(component);
        text += `<Component Id="${component}" Guid="${guid(name)}"><File Id="${id("F_", name)}" Source="${escape(join(path, entry.name))}"/><RegistryValue Root="HKCU" Key="Software\\mu-agent-bridge\\Payload" Name="${id("P_", name)}" Type="integer" Value="1" KeyPath="yes"/></Component>`;
      }
    }
    return text;
  }
  const fragment = `<Wix xmlns="http://wixtoolset.org/schemas/v4/wxs"><Fragment><DirectoryRef Id="INSTALLFOLDER">${await directory(staging)}</DirectoryRef><ComponentGroup Id="NodePayload">${components.map(component => `<ComponentRef Id="${component}"/>`).join("")}</ComponentGroup></Fragment></Wix>`;
  const fragmentPath = join(work, "NodePayload.wxs"); await writeFile(fragmentPath, fragment);
  await mkdir(dirname(destination), { recursive: true });
  await execute(options.wix ?? "wix.exe", ["build", join(root, "installer", "Product.wxs"), fragmentPath, "-arch", "x64", "-d", `ProductVersion=${version}`, "-o", destination], { ...process.env, DOTNET_ROLL_FORWARD: "Major" });
  console.log(JSON.stringify({ file: destination, msiSha256: digest(await readFile(destination)), files: components.length, ...bundle }, null, 2));
} finally { await rm(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 }); }
