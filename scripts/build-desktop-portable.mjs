// 将已构建的桌面、维护 CLI 和运行时合成完整便携交付，不下载后台或依赖。
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { cp, lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { verifyDesktopPayload } from "./build-desktop.mjs";
import { verifyDesktopMobile } from "./build-desktop-mobile.mjs";

const run = promisify(execFile);
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const hash = value => createHash("sha256").update(value).digest("hex");
const required = ["desktop/agent-bridge-desktop.exe", "desktop/desktop-build.json", "node/entry.js", "node/desktop.js", "runtime/node.exe", "windows-host.exe", "windows-host.exe.json", "install-source.json"];
const sourcePaths = ["installer/node", "installer/WindowsHost.cpp", "desktop/AgentBridge.Desktop", "scripts/build-desktop.mjs", "scripts/build-desktop-portable.mjs", "scripts/build-desktop-mobile.mjs", "scripts/desktop-mobile.lock.json", "tsconfig.json", "tsconfig.installer.json", "package.json", "package-lock.json"];

function safePath(directory, name) {
  if (typeof name !== "string" || !name || isAbsolute(name) || name.includes("\\") || name.split("/").some(part => !part || part === "." || part === "..")) throw new Error("便携清单存在无效路径。");
  return join(directory, name);
}
async function snapshot(directory, filter = () => true, prefix = "") {
  const result = {};
  for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(directory, entry.name), name = prefix + entry.name;
    if (entry.isSymbolicLink()) throw new Error("便携载荷不接受目录链接：" + name);
    if (entry.isDirectory()) Object.assign(result, await snapshot(path, filter, name + "/"));
    else if (entry.isFile() && filter(name)) result[name] = hash(await readFile(path));
    else if (!entry.isFile()) throw new Error("便携载荷仅接受普通文件：" + name);
  }
  return result;
}
async function sourceSnapshot(project) {
  const source = await snapshot(join(project, "installer", "node"), name => name.endsWith(".ts"));
  return Object.fromEntries(Object.entries(source).map(([name, digest]) => ["installer/node/" + name, digest]));
}
function fingerprint(files) { return hash(JSON.stringify(Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b))))); }
async function currentCommit(project, requested) {
  const commit = (await run("git", ["rev-parse", "HEAD"], { cwd: project })).stdout.trim();
  if (!/^[a-f0-9]{40}$/.test(commit) || requested !== undefined && requested !== commit) throw new Error("便携包源码提交必须等于当前 HEAD。");
  const dirty = (await run("git", ["status", "--porcelain", "--untracked-files=all", "--", ...sourcePaths], { cwd: project })).stdout.trim();
  if (dirty) throw new Error("请先提交相关桌面、CLI、构建脚本和依赖源码，再构建可追溯的便携包。");
  return commit;
}
async function normalDirectory(directory, label) {
  const info = await lstat(directory).catch(() => undefined);
  if (!info?.isDirectory() || info.isSymbolicLink()) throw new Error(label + "目录不存在或不是普通目录。");
}
async function validateRequired(directory) {
  for (const name of required) {
    const file = await lstat(safePath(directory, name)).catch(() => undefined);
    if (!file?.isFile() || file.isSymbolicLink()) throw new Error("便携包缺少配套文件：" + name);
  }
}
export async function verifyNodeModules(directory, modules) {
  const code = `const Module = require('node:module');
const { resolve, relative, isAbsolute, sep } = require('node:path');
const root = process.argv[1], requireAt = Module.createRequire(resolve(root, 'node', 'entry.js'));
const originalResolve = Module._resolveFilename;
Module._resolveFilename = function(...args) {
  const target = originalResolve.apply(this, args), local = relative(root, target);
  if (!Module.isBuiltin(target) && (local === '..' || local.startsWith('..' + sep) || isAbsolute(local))) throw new Error('依赖不属于便携包：' + target);
  return target;
};
for (const name of ['ws', 'qrcode']) {
  const target = requireAt.resolve(name), local = relative(resolve(root, 'node_modules'), target);
  if (!local || local.startsWith('..') || isAbsolute(local)) throw new Error('依赖不属于便携包：' + name);
  requireAt(name);
}
for (const name of JSON.parse(process.argv[2])) requireAt(resolve(root, name));`;
  try { await run(process.execPath, ["-e", code, directory, JSON.stringify(modules)], { cwd: directory, timeout: 30_000, maxBuffer: 1024 * 1024 }); }
  catch (error) { throw new Error("便携包必要模块或依赖无法加载：" + (error.stderr ?? error.message), { cause: error }); }
}
async function verifyNative(project, directory) {
  const marker = JSON.parse(await readFile(join(directory, "windows-host.exe.json"), "utf8"));
  if (marker.sourceSha256 !== hash(await readFile(join(project, "installer", "WindowsHost.cpp")))
    || marker.binarySha256 !== hash(await readFile(join(directory, "windows-host.exe")))) throw new Error("系统辅助程序源码或文件校验失败。");
  return marker;
}

export async function verifyDesktopPortable(project, directory, sourceCommit) {
  project = resolve(project); directory = resolve(directory);
  const manifest = JSON.parse(await readFile(join(directory, "portable-build.json"), "utf8"));
  const commit = await currentCommit(project, sourceCommit ?? manifest.sourceCommit);
  if (manifest.protocolVersion !== 1 || manifest.rid !== "win-x64" || manifest.sourceCommit !== commit) throw new Error("便携构建平台或源码提交不一致。");
  if (!manifest.files || !manifest.cliSourceFiles || manifest.cliSourceSha256 !== fingerprint(manifest.cliSourceFiles)) throw new Error("便携构建源码清单缺失或无效。");
  for (const name of Object.keys(manifest.files)) safePath(directory, name);
  for (const name of Object.keys(manifest.cliSourceFiles)) safePath(project, name);
  const source = await sourceSnapshot(project);
  if (fingerprint(source) !== manifest.cliSourceSha256) throw new Error("维护 CLI 源码已变化，请重新构建便携包。");
  for (const name of Object.keys(source)) {
    const compiled = "node/" + name.slice("installer/node/".length).replace(/\.ts$/, ".js");
    if (!manifest.files[compiled]) throw new Error("维护 CLI 缺少对应编译模块：" + compiled);
  }
  await validateRequired(directory);
  const actual = await snapshot(directory, name => name !== "portable-build.json");
  if (Object.keys(actual).sort().join("\n") !== Object.keys(manifest.files).sort().join("\n")) throw new Error("便携包文件与构建清单不一致。");
  for (const [name, digest] of Object.entries(actual)) if (manifest.files[name] !== digest) throw new Error("便携文件校验失败：" + name);
  await verifyDesktopPayload(project, join(directory, "desktop"), commit);
  await verifyNative(project, directory);
  if (manifest.mobile) {
    const mobile = await verifyDesktopMobile(join(directory, "mobile"));
    if (mobile.sourceCommit !== manifest.mobile.sourceCommit || mobile.manifestSha256 !== manifest.mobile.manifestSha256) throw new Error("手机组件来源与便携包清单不一致。");
  } else if (Object.keys(actual).some(name => name.startsWith("mobile/"))) throw new Error("便携包手机组件来源未记录。");
  await verifyNodeModules(directory, Object.keys(actual).filter(name => name.startsWith("node/") && name.endsWith(".js")));
  return manifest;
}

export async function prepareDesktopPortable(project, options) {
  project = resolve(project);
  for (const name of ["desktop", "runtime", "native-helper", "dependencies", "output"]) if (typeof options[name] !== "string" || !options[name]) throw new Error("请提供 --desktop、--runtime、--native-helper、--dependencies 和 --output。");
  const commit = await currentCommit(project, options["source-commit"]);
  const desktop = resolve(options.desktop), runtime = resolve(options.runtime), dependencies = resolve(options.dependencies), output = resolve(options.output), native = resolve(options["native-helper"]);
  const mobile = options.mobile === undefined ? undefined : resolve(options.mobile);
  const mobileMarker = mobile ? await verifyDesktopMobile(mobile) : undefined;
  for (const [directory, label] of [[desktop, "桌面"], [runtime, "运行时"], [dependencies, "依赖"]]) await normalDirectory(directory, label);
  for (const input of [desktop, runtime, dependencies, ...(mobile ? [mobile] : []), join(project, "dist", "installer", "node")]) {
    const inside = relative(input, output);
    if (inside === "" || !inside.startsWith("..") && !isAbsolute(inside)) throw new Error("便携输出目录不能位于输入目录中。");
  }
  await verifyDesktopPayload(project, desktop, commit);
  const nativeMarker = JSON.parse(await readFile(native + ".json", "utf8"));
  if (nativeMarker.sourceSha256 !== hash(await readFile(join(project, "installer", "WindowsHost.cpp")))
    || nativeMarker.binarySha256 !== hash(await readFile(native))) throw new Error("系统辅助程序源码或文件校验失败。");
  const runtimeFiles = await snapshot(runtime), desktopFiles = await snapshot(desktop), dependencyFiles = await snapshot(dependencies);
  if (!runtimeFiles["node.exe"]) throw new Error("运行时缺少 node.exe。");
  for (const name of ["ws", "qrcode"]) if (!dependencyFiles[name + "/package.json"]) throw new Error("依赖目录缺少 " + name + "。");
  const sourceFiles = await sourceSnapshot(project), compiled = join(project, "dist", "installer", "node"), cliFiles = await snapshot(compiled, name => name.endsWith(".js"));
  for (const name of Object.keys(sourceFiles)) {
    const entry = name.slice("installer/node/".length).replace(/\.ts$/, ".js");
    if (!cliFiles[entry]) throw new Error("维护 CLI 缺少对应编译模块：" + entry);
  }
  for (const name of ["entry.js", "desktop.js"]) if (!cliFiles[name]) throw new Error("维护 CLI 缺少入口：" + name);
  await mkdir(output, { recursive: true });
  await normalDirectory(output, "输出");
  if ((await readdir(output)).length) throw new Error("便携输出目录必须为空，避免混入旧文件。");
  await cp(desktop, join(output, "desktop"), { recursive: true });
  await cp(runtime, join(output, "runtime"), { recursive: true });
  await cp(dependencies, join(output, "node_modules"), { recursive: true });
  if (mobile) await cp(mobile, join(output, "mobile"), { recursive: true });
  await cp(compiled, join(output, "node"), { recursive: true, filter: async source => source.endsWith(".js") || (await lstat(source)).isDirectory() });
  await cp(native, join(output, "windows-host.exe"));
  await cp(native + ".json", join(output, "windows-host.exe.json"));
  const packageInfo = JSON.parse(await readFile(join(project, "package.json"), "utf8"));
  await writeFile(join(output, "install-source.json"), JSON.stringify({ packaging: "desktop-portable", installerVersion: packageInfo.version, sourceCommit: commit, nativeSourceSha256: nativeMarker.sourceSha256, nativeSha256: nativeMarker.binarySha256 }, null, 2));
  const files = await snapshot(output);
  for (const [base, expected] of [["desktop", desktopFiles], ["runtime", runtimeFiles], ["node_modules", dependencyFiles], ["node", cliFiles]]) {
    for (const [name, digest] of Object.entries(expected)) if (files[base + "/" + name] !== digest) throw new Error("便携复制校验失败：" + base + "/" + name);
  }
  const manifest = { protocolVersion: 1, rid: "win-x64", sourceCommit: commit, cliSourceSha256: fingerprint(sourceFiles), cliSourceFiles: sourceFiles, ...(mobileMarker ? { mobile: { sourceCommit: mobileMarker.sourceCommit, manifestSha256: mobileMarker.manifestSha256 } } : {}), files };
  await writeFile(join(output, "portable-build.json"), JSON.stringify(manifest, null, 2));
  await verifyDesktopPortable(project, output, commit);
  return manifest;
}

async function main() {
  const options = {};
  for (let index = 2; index < process.argv.length; index += 2) {
    const name = process.argv[index];
    if (!/^--(?:desktop|runtime|native-helper|dependencies|mobile|output|source-commit)$/.test(name) || !process.argv[index + 1] || process.argv[index + 1].startsWith("--") || options[name.slice(2)] !== undefined) throw new Error("参数无效：请按 --desktop、--runtime、--native-helper、--dependencies、--mobile、--output、--source-commit 指定输入。");
    options[name.slice(2)] = process.argv[index + 1];
  }
  const manifest = await prepareDesktopPortable(projectRoot, options);
  console.log(JSON.stringify({ directory: resolve(options.output), sourceCommit: manifest.sourceCommit, cliSourceSha256: manifest.cliSourceSha256, files: Object.keys(manifest.files).length }));
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
