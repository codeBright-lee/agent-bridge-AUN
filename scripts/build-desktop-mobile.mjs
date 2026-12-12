// 只组装固定的桥接聊天组件；不修改 T3、不安装依赖，也不携带浏览器或 Electron。
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const defaultLock = new URL("./desktop-mobile.lock.json", import.meta.url);
const hash = value => createHash("sha256").update(value).digest("hex");
// 固定清单按英文排序生成，摘要不得受构建机系统语言影响。
const fingerprint = files => hash(JSON.stringify(Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b, "en-US")))));
function safePath(root, name) {
  if (typeof name !== "string" || !name || isAbsolute(name) || name.includes("\\") || name.split("/").some(part => !part || part === "." || part === "..")) throw new Error("手机组件清单路径无效。");
  return join(root, name);
}
function contains(root, target) { const path = relative(root, target); return path === "" || !path.startsWith("..") && !isAbsolute(path); }
async function snapshot(root, prefix = "") {
  const files = {};
  for (const entry of (await readdir(root, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const name = prefix + entry.name, path = join(root, entry.name);
    if (entry.isSymbolicLink()) throw new Error("手机组件不接受目录或文件链接：" + name);
    if (entry.isDirectory()) Object.assign(files, await snapshot(path, name + "/"));
    else if (entry.isFile()) files[name] = hash(await readFile(path));
    else throw new Error("手机组件仅接受普通文件：" + name);
  }
  return files;
}
async function checkFile(root, name, expected) {
  const path = safePath(root, name), stat = await lstat(path).catch(() => undefined);
  if (!stat?.isFile() || stat.isSymbolicLink()) throw new Error("手机组件缺少入口或来源文件：" + name);
  if (hash(await readFile(path)) !== expected) throw new Error("手机组件文件校验失败：" + name);
}
async function lockValue(value) { return value ?? JSON.parse(await readFile(defaultLock, "utf8")); }
function placements(lock) {
  const primary = { ...lock.roots }, result = new Map();
  for (const [id, pkg] of Object.entries(lock.packages)) primary[pkg.name] ??= id;
  function put(id, directory, ancestors = []) {
    if (result.has(directory)) return;
    const pkg = lock.packages[id];
    if (!pkg || ancestors.includes(id)) throw new Error("手机组件依赖清单缺失或循环：" + id);
    result.set(directory, pkg);
    for (const [name, dependency] of Object.entries(pkg.dependencies)) if (primary[name] !== dependency) put(dependency, directory + "/node_modules/" + name, [...ancestors, id]);
  }
  for (const [name, id] of Object.entries(primary)) put(id, "server/node_modules/" + name);
  return result;
}

export async function verifyDesktopMobile(directory, suppliedLock) {
  directory = resolve(directory);
  const lock = await lockValue(suppliedLock);
  const marker = JSON.parse(await readFile(join(directory, "provenance.json"), "utf8"));
  if (marker.protocolVersion !== 1 || marker.rid !== lock.rid || marker.sourceCommit !== lock.sourceCommit || marker.manifestSha256 !== hash(JSON.stringify(lock))) throw new Error("手机组件来源提交或固定清单不匹配。");
  const files = await snapshot(directory); delete files["provenance.json"];
  if (Object.keys(files).sort().join("\n") !== Object.keys(marker.files ?? {}).sort().join("\n")) throw new Error("手机组件文件与清单不一致。");
  for (const [name, digest] of Object.entries(files)) if (marker.files[name] !== digest) throw new Error("手机组件文件校验失败：" + name);
  for (const [name, digest] of Object.entries(lock.serverFiles)) await checkFile(directory, "server/" + name, digest);
  for (const [name, digest] of Object.entries(lock.runtime.files)) await checkFile(directory, "runtime/" + name, digest);
  await checkFile(directory, "licenses/T3-LICENSE", lock.sourceFiles.LICENSE);
  await checkFile(directory, "licenses/third-party-licenses.json", lock.sourceFiles["apps/server/dist/client/third-party-licenses.json"]);
  const packages = placements(lock);
  for (const [path, pkg] of packages) {
    const info = JSON.parse(await readFile(safePath(directory, path + "/package.json"), "utf8"));
    if (info.name !== pkg.name || info.version !== pkg.version) throw new Error("手机组件依赖来源版本不匹配：" + pkg.name);
    // 嵌套安装的另一版本属于独立包，不能算进上层包的原始内容摘要。
    const nested = [...packages.keys()].filter(child => child.startsWith(path + "/"));
    const content = Object.fromEntries(Object.entries(files).filter(([name]) => name.startsWith(path + "/") && !nested.some(child => name.startsWith(child + "/"))).map(([name, digest]) => [name.slice(path.length + 1), digest]));
    if (fingerprint(content) !== pkg.sourceSha256) throw new Error("手机组件依赖来源校验失败：" + pkg.name);
  }
  return marker;
}

export async function prepareDesktopMobile(options, suppliedLock) {
  const lock = await lockValue(suppliedLock);
  if (lock.protocolVersion !== 1 || lock.rid !== "win-x64" || !lock.serverFiles["bin.mjs"] || !lock.serverFiles["claude-history-worker.mjs"]) throw new Error("手机组件固定清单缺少入口或平台无效。");
  for (const name of ["source", "runtime", "dependencies", "output"]) if (typeof options[name] !== "string" || !options[name]) throw new Error("请提供 --source、--runtime、--dependencies 和 --output。");
  const source = resolve(options.source), runtime = resolve(options.runtime), dependencies = resolve(options.dependencies), output = resolve(options.output), mobile = join(output, "mobile");
  for (const input of [source, runtime, dependencies]) if (contains(input, output) || contains(output, input)) throw new Error("手机组件输出与输入目录不能互相包含。");
  if ((await readdir(output).catch(error => { if (error.code === "ENOENT") return []; throw error; })).length) throw new Error("手机组件输出目录必须为空。");
  const commit = (await run("git", ["rev-parse", "HEAD"], { cwd: source })).stdout.trim();
  const info = JSON.parse(await readFile(join(source, "apps/server/package.json"), "utf8"));
  if (commit !== lock.sourceCommit || info.version !== lock.serverVersion) throw new Error("T3 来源提交或服务端版本不匹配。");
  await checkFile(source, "pnpm-lock.yaml", lock.lockSha256);
  for (const [name, digest] of Object.entries(lock.serverFiles)) await checkFile(join(source, "apps/server/dist"), name, digest);
  for (const [name, digest] of Object.entries(lock.sourceFiles)) await checkFile(source, name, digest);
  for (const [name, digest] of Object.entries(lock.runtime.files)) await checkFile(runtime, name, digest);
  await mkdir(mobile, { recursive: true });
  for (const [name] of Object.entries(lock.serverFiles)) { const to = safePath(mobile, "server/" + name); await mkdir(dirname(to), { recursive: true }); await cp(safePath(join(source, "apps/server/dist"), name), to); }
  for (const name of Object.keys(lock.runtime.files)) { const to = safePath(mobile, "runtime/" + name); await mkdir(dirname(to), { recursive: true }); await cp(safePath(runtime, name), to); }
  await mkdir(join(mobile, "licenses"));
  await cp(join(source, "LICENSE"), join(mobile, "licenses/T3-LICENSE"));
  await cp(join(source, "apps/server/dist/client/third-party-licenses.json"), join(mobile, "licenses/third-party-licenses.json"));
  const provenance = [];
  for (const [path, pkg] of placements(lock)) {
    const target = safePath(mobile, path);
    await mkdir(dirname(target), { recursive: true });
    if (pkg.source === "t3") {
      const from = safePath(source, pkg.path);
      const allFiles = await snapshot(from);
      const files = pkg.includedFiles ? Object.fromEntries(pkg.includedFiles.map(name => [name, allFiles[name]])) : allFiles;
      if (Object.values(files).some(value => !value) || fingerprint(files) !== pkg.sourceSha256) throw new Error("手机组件依赖来源校验失败：" + pkg.name);
      if (pkg.includedFiles) {
        for (const name of pkg.includedFiles) { const to = safePath(target, name); await mkdir(dirname(to), { recursive: true }); await cp(safePath(from, name), to); }
      } else await cp(from, target, { recursive: true });
    } else if (pkg.source === "npm") {
      const archive = safePath(dependencies, pkg.archive), data = await readFile(archive);
      const [algorithm, expected] = pkg.integrity.split("-");
      if (algorithm !== "sha512" || createHash(algorithm).update(data).digest("base64") !== expected) throw new Error("手机组件原生包来源校验失败：" + pkg.name);
      const temp = await mkdtemp(join(tmpdir(), "agent-bridge-mobile-"));
      try {
        const listing = (await run("tar", ["-tzf", archive], { maxBuffer: 1024 * 1024 })).stdout.trim().split(/\r?\n/);
        for (const name of listing) safePath(temp, name.replace(/\/$/, ""));
        await run("tar", ["-xzf", archive, "-C", temp]);
        await snapshot(join(temp, "package"));
        await cp(join(temp, "package"), target, { recursive: true });
      } finally { await rm(temp, { recursive: true, force: true }); }
    } else throw new Error("手机组件依赖来源类型无效。");
    const packageInfo = JSON.parse(await readFile(join(target, "package.json"), "utf8"));
    if (packageInfo.name !== pkg.name || packageInfo.version !== pkg.version) throw new Error("手机组件依赖来源版本不匹配：" + pkg.name);
    provenance.push({ path, ...pkg });
  }
  const files = await snapshot(mobile);
  const marker = { protocolVersion: 1, rid: lock.rid, scope: "仅用于本工程桥接 Agent 的文本聊天和好友审批；未验收 T3 的 Cursor、浏览器、语音、PTY 和资源遥测扩展。", sourceCommit: commit, serverVersion: lock.serverVersion, cliVersion: lock.cliVersion, runtime: lock.runtime, manifestSha256: hash(JSON.stringify(lock)), dependencies: provenance, files };
  await writeFile(join(mobile, "provenance.json"), JSON.stringify(marker, null, 2) + "\n");
  await verifyDesktopMobile(mobile, lock);
  return marker;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const options = {};
  for (let index = 2; index < process.argv.length; index += 2) {
    const name = process.argv[index];
    if (!/^--(?:source|runtime|dependencies|output)$/.test(name) || !process.argv[index + 1] || options[name.slice(2)] !== undefined) throw new Error("请按 --source、--runtime、--dependencies、--output 指定目录。");
    options[name.slice(2)] = process.argv[index + 1];
  }
  const result = await prepareDesktopMobile(options);
  console.log(JSON.stringify({ directory: join(resolve(options.output), "mobile"), sourceCommit: result.sourceCommit, files: Object.keys(result.files).length }));
}
