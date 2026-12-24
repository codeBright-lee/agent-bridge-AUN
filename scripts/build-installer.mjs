// MSI 只携带下载引导；桌面、运行时、后台和插件在安装时联网获取。
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import ts from "typescript";

const run = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const digest = data => createHash("sha256").update(data).digest("hex");
const escape = value => value.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]);
const id = (prefix, name) => prefix + createHash("sha256").update(name.replace(/\\/g, "/").toLowerCase()).digest("hex").slice(0, 28);
const guid = name => { const h = createHash("md5").update("agent-bridge-aun-msi-node:" + name.replace(/\\/g, "/").toLowerCase()).digest("hex"); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`; };

export async function buildUpgradeTaskScript(projectRoot) {
  const sources = {};
  for (const name of ["common", "windows"]) sources["./" + name] = ts.transpileModule(await readFile(join(projectRoot, "installer/node", name + ".ts"), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText;
  const payload = gzipSync(JSON.stringify(sources)).toString("base64");
  // 压缩内嵌本次源码，避免在旧 MSI 卸载前调用尚未更新的已安装 JS。
  const script = `const s=new Map(Object.entries(JSON.parse(require('node:zlib').gunzipSync(Buffer.from('${payload}','base64'))))),m=new Map;function load(n){if(!s.has(n))return require(n);if(m.has(n))return m.get(n).exports;const v={exports:{}};m.set(n,v);new Function('require','exports','module','__dirname',s.get(n))(load,v.exports,v,require('node:path').join(process.argv.at(1),'node'));return v.exports;}const c=load('./common'),w=load('./windows'),p=c.paths(process.argv.at(1)),log=new c.Journal(p);new w.WindowsBridge(p,log).prepareMsiUpgrade().catch(e=>{log.error(e);process.exitCode=1;});`;
  if (script.length >= 28_000 || /[\[\]"]/.test(script)) throw new Error("MSI 升级兼容入口超出命令行限制或含格式化保留字符。");
  return script;
}

export function validateInstallerOptions(options) {
  if (!/^[a-f0-9]{40}$/.test(options["source-commit"] ?? "") || !/^\d+\.\d+\.\d+$/.test(options["installer-version"] ?? "") || !options["native-helper"]) throw new Error("请提供 --source-commit、--installer-version 和 --native-helper。");
  if (options.desktop || options["desktop-portable"] || options["node-archive"]) throw new Error("在线 MSI 不接受内嵌桌面或运行时，请先将完整桌面配套发布至 npm。");
}

export async function prepareBootstrapPayload(projectRoot, staging) {
  await mkdir(staging, { recursive: true });
  await cp(join(projectRoot, "installer", "online-bootstrap.ps1"), join(staging, "online-bootstrap.ps1"));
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
  const execute = async (file, args, env = process.env) => {
    try { const result = await run(file, args, { env, windowsHide: true, timeout: 15 * 60_000, maxBuffer: 20 * 1024 * 1024 }); if (result.stdout.trim()) console.log(result.stdout.trim()); return result.stdout; }
    catch (error) { throw new Error(`构建步骤失败：${file}\n${JSON.stringify(args)}\n${error.stdout ?? ""}\n${error.stderr ?? ""}`, { cause: error }); }
  };
  try {
    const marker = JSON.parse(await readFile(resolve(options["native-helper"]) + ".json", "utf8"));
    if (marker.sourceSha256 !== digest(await readFile(join(root, "installer", "WindowsHost.cpp")))
      || marker.binarySha256 !== digest(await readFile(resolve(options["native-helper"])))) throw new Error("下载引导宿主的源码或文件校验失败。");
    const staging = join(work, "payload");
    const msiProgress = join(dirname(resolve(options["native-helper"])), "msi-progress.dll");
    const progressMarker = JSON.parse(await readFile(msiProgress + ".json", "utf8"));
    if (progressMarker.sourceSha256 !== digest(await readFile(join(root, "installer", "MsiProgress.cpp")))
      || progressMarker.binarySha256 !== digest(await readFile(msiProgress))) throw new Error("MSI 下载进度宿主的源码或文件校验失败。");
    await prepareBootstrapPayload(root, staging);
    const { fragment, files } = await payloadFragment(staging);
    const fragmentPath = join(work, "NodePayload.wxs"); await writeFile(fragmentPath, fragment);
    const upgradeTaskScript = await buildUpgradeTaskScript(root);
    await mkdir(dirname(destination), { recursive: true });
    // WiX 变量在 XML 解析后注入，实体编码会原样进入 MSI 命令。
    await execute(options.wix ?? "wix.exe", ["build", join(root, "installer", "Product.wxs"), fragmentPath, "-arch", "x64", "-d", `ProductVersion=${version}`, "-d", `NativeHelperPath=${resolve(options["native-helper"])}`, "-d", `MsiProgressPath=${msiProgress}`, "-d", `UpgradeTaskScript=${upgradeTaskScript}`, "-d", "DesktopEnabled=1", "-d", "OnlineDesktop=1", "-o", destination], { ...process.env, DOTNET_ROLL_FORWARD: "Major" });
    console.log(JSON.stringify({ file: destination, msiSha256: digest(await readFile(destination)), files, packaging: "msi-bootstrap", installerVersion: version, sourceCommit: options["source-commit"] }, null, 2));
  } finally { await rm(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 }); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
