import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { constants } from "node:fs";
import { copyFile, cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const options = Object.fromEntries(process.argv.slice(2).map((arg, index, args) => arg.startsWith("--") ? [arg.slice(2), args[index + 1]] : []).filter(pair => pair.length));
if (!options.msi && !options.payload) throw new Error("请提供 --msi <现有 MSI> 或 --payload <已提取的载荷目录>。");
if (!process.env.TMPDIR) throw new Error("请设置本次构建使用的 TMPDIR。");
if (!/^[a-f0-9]{40}$/.test(options["source-commit"] ?? "") || !/^\d+\.\d+\.\d+$/.test(options["installer-version"] ?? "")) throw new Error("请提供 --source-commit 和 --installer-version。");

const temporary = join(process.env.TMPDIR, `mab-workbuddy-package-${randomUUID()}`);
let payloadRoot;
let archive;
let scriptFile;
let archiveCreated = false;
let scriptCreated = false;
let success = false;
try {
  if (options.msi) {
    const msi = resolve(options.msi);
    const match = basename(msi).match(/^(\d+\.\d+\.\d+)-Bridge安装维护\.msi$/u);
    if (!match || !existsSync(msi)) throw new Error("MSI 文件名须为 <版本>-Bridge安装维护.msi，且文件必须存在。");
    await mkdir(temporary, { recursive: true });
    try { await run("msiextract", ["--directory", temporary, msi], { maxBuffer: 8 * 1024 * 1024 }); }
    catch (error) { throw new Error(`无法从 MSI 提取已验证载荷；请安装 msiextract 或传入 --payload：${error.message}`, { cause: error }); }
    payloadRoot = join(temporary, "LocalApp", "agent-bridge-aun");
  } else {
    payloadRoot = join(temporary, "payload");
    await cp(resolve(options.payload), payloadRoot, { recursive: true });
  }

  const bundle = JSON.parse(await readFile(join(payloadRoot, "bundle.json"), "utf8"));
  const metadata = JSON.parse(await readFile(join(payloadRoot, "app", "node_modules", "agent-bridge-aun", "package.json"), "utf8"));
  if (!/^\d+\.\d+\.\d+$/.test(bundle.installerVersion ?? "") || !/^[a-f0-9]{40}$/.test(bundle.sourceCommit ?? "") || metadata.name !== "agent-bridge-aun" || metadata.version !== bundle.version) throw new Error("载荷清单、后台包名或版本不匹配。");
  if (options.msi && bundle.installerVersion !== basename(resolve(options.msi)).match(/^(\d+\.\d+\.\d+)/u)?.[1]) throw new Error("MSI 文件名版本与内嵌载荷版本不匹配。");
  for (const file of ["runtime/node.exe", "node/entry.js", "windows-host.exe"]) if (!existsSync(join(payloadRoot, file))) throw new Error(`载荷缺少必需文件：${file}`);
  const helperSource = createHash("sha256").update(await readFile(join(root, "installer", "WindowsHost.cpp"))).digest("hex");
  const helperHash = createHash("sha256").update(await readFile(join(payloadRoot, "windows-host.exe"))).digest("hex");
  if (bundle.nativeSourceSha256 !== helperSource || bundle.nativeSha256 !== helperHash) throw new Error("Windows 辅助程序与本次源码或载荷清单不匹配。");
  const compiled = join(root, "dist", "installer", "node");
  for (const file of ["entry.js", "common.js", "automatic.js", "ui.js", "windows.js", "console.js"]) {
    if (!existsSync(join(compiled, file))) throw new Error("请先运行 npm run build，生成最新安装器 JavaScript。");
  }
  await cp(compiled, join(payloadRoot, "node"), { recursive: true });
  await cp(join(root, "installer", "uninstall.ps1"), join(payloadRoot, "uninstall.ps1"));
  bundle.payloadSourceCommit = bundle.sourceCommit;
  bundle.sourceCommit = options["source-commit"];
  bundle.installerVersion = options["installer-version"];
  bundle.packaging = "script";
  await writeFile(join(payloadRoot, "bundle.json"), JSON.stringify(bundle, null, 2));
  const manifest = [];
  async function countFiles(directory, relative = "") {
    let count = 0;
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw new Error(`安装载荷不接受目录链接：${entry.name}`);
      const name = relative ? relative + "/" + entry.name : entry.name;
      if (entry.isDirectory()) count += await countFiles(join(directory, entry.name), name);
      else {
        if (name === "script-files.json") continue;
        manifest.push({ path: name, sha256: createHash("sha256").update(await readFile(join(directory, entry.name))).digest("hex") });
        count++;
      }
    }
    return count;
  }
  const files = await countFiles(payloadRoot);
  if (files < 5) throw new Error("安装载荷文件数量异常。");
  await writeFile(join(payloadRoot, "script-files.json"), JSON.stringify(manifest));

  const outputDirectory = resolve(options["output-dir"] ?? join(root, "dist", "installer"));
  const version = bundle.installerVersion;
  // 交付文件名保持固定；安装器版本仍记录在载荷清单和脚本校验字段中。
  archive = join(outputDirectory, "agent-bridge-payload.zip");
  scriptFile = join(outputDirectory, "agent-bridge-install.mjs");
  if (existsSync(archive) || existsSync(scriptFile)) throw new Error(`目标文件已存在，不覆盖：${archive} 或 ${scriptFile}`);
  await mkdir(outputDirectory, { recursive: true });
  const archiveWork = join(temporary, "WorkBuddy-Payload.zip");
  try { await run("7z", ["a", "-tzip", "-mx=5", archiveWork, "*"], { cwd: payloadRoot, maxBuffer: 8 * 1024 * 1024 }); }
  catch (error) { throw new Error(`压缩载荷失败：请确认构建机已安装 7-Zip（7z 命令）。${error.message}`, { cause: error }); }
  await copyFile(archiveWork, archive, constants.COPYFILE_EXCL);
  archiveCreated = true;
  const payloadSha256 = createHash("sha256").update(await readFile(archive)).digest("hex");
  const template = await readFile(join(root, "installer", "workbuddy-install.template.mjs"), "utf8");
  const script = template
    .replaceAll("__INSTALLER_VERSION__", version)
    .replaceAll("__SOURCE_COMMIT__", bundle.sourceCommit)
    .replaceAll("__PAYLOAD_SHA256__", payloadSha256)
    .replaceAll("__PAYLOAD_NAME__", basename(archive));
  if (script.includes("__")) throw new Error("安装脚本模板仍有未替换字段。");
  await writeFile(scriptFile, script, { encoding: "utf8", flag: "wx" });
  scriptCreated = true;
  process.stdout.write(`${JSON.stringify({ script: scriptFile, payload: archive, installerVersion: version, daemonVersion: bundle.version, sourceCommit: bundle.sourceCommit, payloadSha256, files }, null, 2)}\n`);
  success = true;
} finally {
  await rm(temporary, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  if (!success) {
    if (archiveCreated) await rm(archive, { force: true }).catch(() => undefined);
    if (scriptCreated) await rm(scriptFile, { force: true }).catch(() => undefined);
  }
}
