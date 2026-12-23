import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import test from "node:test";

const run = promisify(execFile);
const load = () => (new Function("url", "return import(url)") as (url: string) => Promise<any>)(pathToFileURL(resolve("scripts/build-desktop-portable.mjs")).href);
const digest = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

async function fixture() {
  const directory = await mkdtemp(join(process.env.TMPDIR ?? "/tmp", "desktop-portable-"));
  const project = join(directory, "project"), desktop = join(directory, "desktop"), runtime = join(directory, "runtime"), dependencies = join(directory, "dependencies"), output = join(directory, "output");
  const native = join(directory, "windows-host.exe");
  const files: Record<string, string> = {
    "desktop/AgentBridge.Desktop/Program.cs": "桌面源码",
    "desktop/AgentBridge.Desktop/AgentBridge.Desktop.csproj": "<Project><Version>1.0.126</Version></Project>",
    "installer/node/entry.ts": "export {};",
    "installer/node/desktop.ts": "export {};",
    "installer/node/nested/future.ts": "export {};",
    "installer/WindowsHost.cpp": "系统辅助源码",
    "package.json": '{"name":"便携包测试","version":"1.0.126"}',
    ".gitignore": "dist/\n",
  };
  for (const [name, text] of Object.entries(files)) { await mkdir(join(project, name, ".."), { recursive: true }); await writeFile(join(project, name), text); }
  await run("git", ["init", "--quiet"], { cwd: project });
  await run("git", ["add", "."], { cwd: project });
  await run("git", ["-c", "user.name=便携包测试", "-c", "user.email=portable@example.invalid", "commit", "--quiet", "-m", "建立测试源码"], { cwd: project });
  const commit = (await run("git", ["rev-parse", "HEAD"], { cwd: project })).stdout.trim();
  for (const folder of ["dist/installer/node/nested"]) await mkdir(join(project, folder), { recursive: true });
  await writeFile(join(project, "dist/installer/node/entry.js"), "module.exports={};");
  await writeFile(join(project, "dist/installer/node/desktop.js"), "module.exports={};");
  await writeFile(join(project, "dist/installer/node/nested/future.js"), "module.exports={future:true};");
  await writeFile(join(project, "dist/installer/node/entry.js.map"), "调试文件不能进入交付");
  await mkdir(desktop);
  const desktopFiles = Object.fromEntries(["agent-bridge-desktop.exe", "agent-bridge-desktop.dll", "agent-bridge-desktop.deps.json", "agent-bridge-desktop.runtimeconfig.json", "Avalonia.Controls.dll", "Avalonia.Base.dll", "libSkiaSharp.dll", "hostfxr.dll", "hostpolicy.dll", "coreclr.dll", "System.Private.CoreLib.dll", "dotnet-runtime/dotnet.exe", "dotnet-runtime/host/fxr/10.0.16/hostfxr.dll", "dotnet-runtime/shared/Microsoft.NETCore.App/10.0.16/Microsoft.NETCore.App.runtimeconfig.json"].map(name => [name, digest(name)]));
  for (const name of Object.keys(desktopFiles)) { await mkdir(join(desktop, name, ".."), { recursive: true }); await writeFile(join(desktop, name), name === "agent-bridge-desktop.runtimeconfig.json" ? JSON.stringify({ runtimeOptions: { framework: { name: "Microsoft.NETCore.App", version: "10.0.0" } } }) : name); }
  desktopFiles["agent-bridge-desktop.runtimeconfig.json"] = digest(await readFile(join(desktop, "agent-bridge-desktop.runtimeconfig.json")));
  await writeFile(join(desktop, "desktop-build.json"), JSON.stringify({ version: "1.0.126", protocolVersion: 1, rid: "win-x64", sourceCommit: commit, runtime: { framework: "Microsoft.NETCore.App", minimumVersion: "10.0.0" }, sourceFiles: { "desktop/AgentBridge.Desktop/AgentBridge.Desktop.csproj": digest(files["desktop/AgentBridge.Desktop/AgentBridge.Desktop.csproj"]), "desktop/AgentBridge.Desktop/Program.cs": digest("桌面源码") }, files: desktopFiles }));
  await mkdir(join(runtime, "node_modules/npm/bin"), { recursive: true });
  await writeFile(join(runtime, "node.exe"), "Windows Node.js");
  await writeFile(join(runtime, "node_modules/npm/bin/npm-cli.js"), "npm 配套");
  for (const name of ["ws", "qrcode"]) {
    await mkdir(join(dependencies, name), { recursive: true });
    await writeFile(join(dependencies, name, "package.json"), JSON.stringify({ name, version: "1.0.0", main: "index.js" }));
    await writeFile(join(dependencies, name, "index.js"), "module.exports={};");
  }
  await writeFile(native, "系统辅助程序");
  await writeFile(native + ".json", JSON.stringify({ sourceSha256: digest(files["installer/WindowsHost.cpp"]), binarySha256: digest("系统辅助程序") }));
  const options = { desktop, runtime, dependencies, output, "native-helper": native, "source-commit": commit };
  return { directory, project, desktop, runtime, dependencies, output, native, commit, options, close: () => rm(directory, { recursive: true, force: true }) };
}

test("便携包包含完整配套与未来 CLI 模块，并核对源码和逐文件清单", async () => {
  const { prepareDesktopPortable, verifyDesktopPortable } = await load(), f = await fixture();
  try {
    const manifest = await prepareDesktopPortable(f.project, f.options);
    assert.equal(manifest.sourceCommit, f.commit);
    assert.match(manifest.cliSourceSha256, /^[a-f0-9]{64}$/);
    assert.ok(manifest.cliSourceFiles["installer/node/nested/future.ts"]);
    assert.equal(await readFile(join(f.output, "node/nested/future.js"), "utf8"), "module.exports={future:true};");
    assert.equal(await readFile(join(f.output, "runtime/node_modules/npm/bin/npm-cli.js"), "utf8"), "npm 配套");
    assert.equal(manifest.files["node/entry.js.map"], undefined);
    for (const name of ["desktop/agent-bridge-desktop.exe", "node/entry.js", "node/desktop.js", "runtime/node.exe", "windows-host.exe", "windows-host.exe.json", "node_modules/ws/index.js", "node_modules/qrcode/index.js", "install-source.json"]) assert.ok(manifest.files[name], name);
    assert.equal((await verifyDesktopPortable(f.project, f.output, f.commit)).cliSourceSha256, manifest.cliSourceSha256);
    await assert.rejects(verifyDesktopPortable(f.project, f.output, "f".repeat(40)), /提交/);
  } finally { await f.close(); }
});

test("便携包拒绝缺少 Node、维护入口、未来编译模块或必要依赖", async () => {
  const { prepareDesktopPortable } = await load();
  for (const missing of ["runtime/node.exe", "cli/entry.js", "cli/desktop.js", "cli/nested/future.js", "dependencies/ws", "dependencies/qrcode"]) {
    const f = await fixture();
    try {
      const [kind, ...name] = missing.split("/");
      const root = kind === "runtime" ? f.runtime : kind === "cli" ? join(f.project, "dist/installer/node") : f.dependencies;
      await rm(join(root, ...name), { recursive: true, force: true });
      await assert.rejects(prepareDesktopPortable(f.project, f.options), /缺少|不存在|无法加载|依赖/, missing);
    } finally { await f.close(); }
  }
});

test("便携包拒绝混入旧输出，核验可发现篡改、遗漏和清单外文件", async () => {
  const { prepareDesktopPortable, verifyDesktopPortable } = await load(), f = await fixture();
  try {
    await mkdir(f.output);
    await writeFile(join(f.output, "旧文件.txt"), "必须保留原输出");
    await assert.rejects(prepareDesktopPortable(f.project, f.options), /为空/);
    assert.equal(await readFile(join(f.output, "旧文件.txt"), "utf8"), "必须保留原输出");
    await rm(join(f.output, "旧文件.txt"));
    await prepareDesktopPortable(f.project, f.options);
    await writeFile(join(f.output, "node/entry.js"), "被替换的 CLI");
    await assert.rejects(verifyDesktopPortable(f.project, f.output, f.commit), /校验|清单/);
    await cp(join(f.project, "dist/installer/node/entry.js"), join(f.output, "node/entry.js"));
    await rm(join(f.output, "runtime/node.exe"));
    await assert.rejects(verifyDesktopPortable(f.project, f.output, f.commit), /缺少|清单/);
    await cp(join(f.runtime, "node.exe"), join(f.output, "runtime/node.exe"));
    await writeFile(join(f.output, "old.exe"), "额外文件");
    await assert.rejects(verifyDesktopPortable(f.project, f.output, f.commit), /清单/);
  } finally { await f.close(); }
});

test("便携包拒绝未提交源码、不同提交、旧桌面来源及辅助程序标记不一致", async () => {
  const { prepareDesktopPortable } = await load(), f = await fixture();
  try {
    await assert.rejects(prepareDesktopPortable(f.project, { ...f.options, "source-commit": "f".repeat(40) }), /提交/);
    await writeFile(join(f.project, "installer/node/desktop.ts"), "未提交的修改");
    await assert.rejects(prepareDesktopPortable(f.project, f.options), /提交/);
    await writeFile(join(f.project, "installer/node/desktop.ts"), "export {};");
    await writeFile(f.native, "辅助程序已变更");
    await assert.rejects(prepareDesktopPortable(f.project, f.options), /辅助程序|校验/);
    await writeFile(f.native, "系统辅助程序");
    const file = join(f.desktop, "desktop-build.json"), desktop = JSON.parse(await readFile(file, "utf8"));
    desktop.sourceCommit = "f".repeat(40); await writeFile(file, JSON.stringify(desktop));
    await assert.rejects(prepareDesktopPortable(f.project, f.options), /桌面.*提交/);
    assert.deepEqual((await readdir(f.directory)).sort(), ["dependencies", "desktop", "project", "runtime", "windows-host.exe", "windows-host.exe.json"]);
  } finally { await f.close(); }
});

test("便携包实际加载每个维护模块及生产依赖，核验不可缺少源码对应的编译文件", async () => {
  const { prepareDesktopPortable, verifyDesktopPortable } = await load();
  for (const invalid of ["dependencies/ws/index.js", "cli/nested/future.js"]) {
    const f = await fixture();
    try {
      const [kind, ...name] = invalid.split("/");
      const root = kind === "cli" ? join(f.project, "dist/installer/node") : f.dependencies;
      await writeFile(join(root, ...name), "require('./missing-support');");
      await assert.rejects(prepareDesktopPortable(f.project, f.options), /无法加载/, invalid);
    } finally { await f.close(); }
  }
  const f = await fixture();
  try {
    const manifest = await prepareDesktopPortable(f.project, f.options);
    await rm(join(f.output, "node/nested/future.js"));
    delete manifest.files["node/nested/future.js"];
    await writeFile(join(f.output, "portable-build.json"), JSON.stringify(manifest));
    await assert.rejects(verifyDesktopPortable(f.project, f.output, f.commit), /缺少.*编译模块/);
  } finally { await f.close(); }
});

test("便携包不能借用上级目录依赖通过加载核验", async () => {
  const { prepareDesktopPortable } = await load(), f = await fixture();
  try {
    await mkdir(join(f.directory, "node_modules/portable-test-support"), { recursive: true });
    await writeFile(join(f.directory, "node_modules/portable-test-support/index.js"), "module.exports={};");
    await writeFile(join(f.dependencies, "ws/index.js"), "require('portable-test-support');");
    await assert.rejects(prepareDesktopPortable(f.project, f.options), /无法加载/);
  } finally { await f.close(); }
});

test("指定手机组件时先核验完整来源，不能交付不完整的共享后台", async () => {
  const { prepareDesktopPortable } = await load(), f = await fixture();
  try {
    const mobile = join(f.directory, "mobile");
    await mkdir(mobile); await writeFile(join(mobile, "provenance.json"), "{}");
    await assert.rejects(prepareDesktopPortable(f.project, { ...f.options, mobile }), /手机组件/);
    assert.equal((await readdir(f.directory)).includes("output"), false);
  } finally { await f.close(); }
});
