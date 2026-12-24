import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { createHash } from "node:crypto";

test("桌面首次安装配套独立分发，不重复打包桌面和 Node 运行时", async () => {
  const { writeDesktopSetup } = await (new Function("url", "return import(url)") as (url: string) => Promise<any>)(pathToFileURL(resolve("scripts/build-desktop-npm.mjs")).href);
  const root = await mkdtemp(join(tmpdir(), "desktop-setup-"));
  try {
    const portable = join(root, "portable"), output = join(root, "package");
    const contents: Record<string, string> = { "node/entry.js": "维护入口", "mobile/server/bin.mjs": "共享服务", "windows-host.exe": "辅助程序", "install-source.json": "{}", "desktop/agent-bridge-desktop.exe": "桌面", "runtime/node.exe": "Node" };
    const files: Record<string, string> = {};
    for (const [name, value] of Object.entries(contents)) { await mkdir(join(portable, name, ".."), { recursive: true }); await writeFile(join(portable, name), value); files[name] = createHash("sha256").update(value).digest("hex"); }
    await writeDesktopSetup(process.cwd(), portable, output, { files, sourceCommit: "a".repeat(40), rid: "win-x64" }, "1.0.155");
    const manifest = JSON.parse(await readFile(join(output, "setup/setup-build.json"), "utf8"));
    assert.equal(manifest.version, "1.0.155");
    assert.deepEqual(Object.keys(manifest.files).sort(), ["install-source.json", "mobile/server/bin.mjs", "node/entry.js", "uninstall.ps1", "windows-host.exe"]);
    assert.equal(await readFile(join(output, "setup/node/entry.js"), "utf8"), "维护入口");
    await assert.rejects(readFile(join(output, "setup/runtime/node.exe")), { code: "ENOENT" });
    await assert.rejects(readFile(join(output, "setup/desktop/agent-bridge-desktop.exe")), { code: "ENOENT" });
    await writeFile(join(portable, "node/entry.js"), "未校验的新文件");
    await assert.rejects(writeDesktopSetup(process.cwd(), portable, join(root, "damaged"), { files, sourceCommit: "a".repeat(40), rid: "win-x64" }, "1.0.155"), /校验/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("桌面 npm 包只分发完整桌面文件，并验证源码与版本", async () => {
  const { buildDesktopNpm } = await (new Function("url", "return import(url)") as (url: string) => Promise<any>)(pathToFileURL(resolve("scripts/build-desktop-npm.mjs")).href);
  const root = await mkdtemp(join(tmpdir(), "desktop-npm-"));
  try {
    const project = join(root, "project"), payload = join(root, "payload"), output = join(root, "output");
    const folder = join(project, "desktop/AgentBridge.Desktop"); await mkdir(folder, { recursive: true }); await mkdir(payload);
    const source = "<Project><Version>1.0.153</Version></Project>";
    await writeFile(join(folder, "AgentBridge.Desktop.csproj"), source);
    const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
    const names = ["agent-bridge-desktop.exe", "agent-bridge-desktop.dll", "agent-bridge-desktop.deps.json", "agent-bridge-desktop.runtimeconfig.json", "Avalonia.Controls.dll", "Avalonia.Base.dll", "libSkiaSharp.dll"];
    for (const name of names) { await mkdir(join(payload, name, ".."), { recursive: true }); await writeFile(join(payload, name), name === "agent-bridge-desktop.runtimeconfig.json" ? JSON.stringify({ runtimeOptions: { framework: { name: "Microsoft.NETCore.App", version: "10.0.0" } } }) : name); }
    await mkdir(join(project, "installer/node"), { recursive: true });
    await writeFile(join(project, "installer/node/entry.ts"), "维护源码");
    await mkdir(join(payload, "maintenance"));
    for (const name of ["entry.js", "desktop.js", "desktop-friends.js", "common.js"]) {
      names.push("maintenance/" + name); await writeFile(join(payload, "maintenance", name), "maintenance/" + name);
    }
    const manifest = { protocolVersion: 1, version: "1.0.153", rid: "win-x64", sourceCommit: "a".repeat(40), runtime: { framework: "Microsoft.NETCore.App", minimumVersion: "10.0.0" }, sourceFiles: { "desktop/AgentBridge.Desktop/AgentBridge.Desktop.csproj": digest(source), "installer/node/entry.ts": digest("维护源码") }, files: Object.fromEntries(await Promise.all(names.map(async name => [name, digest(await readFile(join(payload, name)))]))) };
    await writeFile(join(payload, "desktop-build.json"), JSON.stringify(manifest));
    await buildDesktopNpm(project, payload, output, manifest.sourceCommit);
    const metadata = JSON.parse(await readFile(join(output, "package.json"), "utf8"));
    assert.equal(metadata.name, "agent-bridge-desktop-win32-x64"); assert.equal(metadata.version, manifest.version);
    assert.deepEqual(metadata.files, ["payload/", "README.md"]); assert.equal(metadata.scripts, undefined); assert.equal(metadata.dependencies, undefined);
    assert.equal(metadata.publishConfig.tag, "stable");
    assert.equal(metadata.agentBridge.runtime.framework, "Microsoft.NETCore.App");
    assert.doesNotMatch(await readFile(join(output, "README.md"), "utf8"), /包含经过微软官方 SHA-512 校验的私有 \.NET/);
    assert.equal(await readFile(join(output, "payload/agent-bridge-desktop.dll"), "utf8"), "agent-bridge-desktop.dll");
    assert.equal(await readFile(join(output, "payload/maintenance/desktop-friends.js"), "utf8"), "maintenance/desktop-friends.js");
    await assert.rejects(buildDesktopNpm(project, payload, output, manifest.sourceCommit), /空目录/);
    await writeFile(join(payload, "agent-bridge-desktop.dll"), "未重新构建的 DLL");
    await assert.rejects(buildDesktopNpm(project, payload, join(root, "invalid"), manifest.sourceCommit), /校验/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("兼容过渡包完整携带运行时并默认发布到旧更新器使用的 latest", async () => {
  const { buildDesktopNpm } = await (new Function("url", "return import(url)") as (url: string) => Promise<any>)(pathToFileURL(resolve("scripts/build-desktop-npm.mjs")).href);
  const root = await mkdtemp(join(tmpdir(), "desktop-npm-transition-"));
  try {
    const project = join(root, "project"), payload = join(root, "payload"), output = join(root, "output");
    const folder = join(project, "desktop/AgentBridge.Desktop"); await mkdir(folder, { recursive: true }); await mkdir(payload);
    const source = "<Project><Version>1.0.168</Version></Project>";
    await writeFile(join(folder, "AgentBridge.Desktop.csproj"), source);
    const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
    const names = ["agent-bridge-desktop.exe", "agent-bridge-desktop.dll", "agent-bridge-desktop.deps.json", "agent-bridge-desktop.runtimeconfig.json", "Avalonia.Controls.dll", "Avalonia.Base.dll", "libSkiaSharp.dll", "hostfxr.dll", "hostpolicy.dll", "coreclr.dll", "System.Private.CoreLib.dll", "dotnet-runtime/dotnet.exe", "dotnet-runtime/host/fxr/10.0.16/hostfxr.dll", "dotnet-runtime/shared/Microsoft.NETCore.App/10.0.16/Microsoft.NETCore.App.runtimeconfig.json", "dotnet-runtime/shared/Microsoft.NETCore.App/10.0.16/coreclr.dll", "dotnet-runtime/shared/Microsoft.NETCore.App/10.0.16/System.Private.CoreLib.dll"];
    for (const name of names) { await mkdir(join(payload, name, ".."), { recursive: true }); await writeFile(join(payload, name), name === "agent-bridge-desktop.runtimeconfig.json" ? JSON.stringify({ runtimeOptions: { framework: { name: "Microsoft.NETCore.App", version: "10.0.0" } } }) : name); }
    const manifest = { protocolVersion: 1, version: "1.0.168", rid: "win-x64", sourceCommit: "a".repeat(40), runtimeBundled: true, runtime: { framework: "Microsoft.NETCore.App", minimumVersion: "10.0.0" }, sourceFiles: { "desktop/AgentBridge.Desktop/AgentBridge.Desktop.csproj": digest(source) }, files: Object.fromEntries(await Promise.all(names.map(async name => [name, digest(await readFile(join(payload, name)))]))) };
    await writeFile(join(payload, "desktop-build.json"), JSON.stringify(manifest));
    await buildDesktopNpm(project, payload, output, manifest.sourceCommit);
    const metadata = JSON.parse(await readFile(join(output, "package.json"), "utf8"));
    assert.equal(metadata.publishConfig.tag, "latest");
    assert.equal(metadata.agentBridge.runtimeBundled, true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("MSI 成功初始化后以托盘模式启动，卸载清理独立更新目录", async () => {
  const wxs = await readFile("installer/Product.wxs", "utf8");
  assert.match(wxs, /Id="LaunchDesktopTray"[^>]*--tray[^>]*Return="asyncNoWait"/);
  assert.match(wxs, /Action="LaunchDesktopTray" After="LaunchConfiguration" Condition="NOT REMOVE AND NOT UPGRADINGPRODUCTCODE AND BRIDGE_ACTION&lt;&gt;&quot;modify&quot;"/);
  assert.match(wxs, /Action="LaunchDesktopTraySilent" After="InitializeSilent"/);
  assert.match(wxs, /Id="RemoveDesktopUpdates"[^>]*--remove-desktop-updates/);
  assert.match(wxs, /Action="RemoveDesktopUpdates" Before="CleanupBridge"/);
});

test("首次安装配套归档保留 npm 会过滤的依赖文件", async () => {
  const { archiveDesktopSetup } = await (new Function("url", "return import(url)") as (url: string) => Promise<any>)(pathToFileURL(resolve("scripts/build-desktop-npm.mjs")).href);
  const root = await mkdtemp(join(tmpdir(), "desktop-setup-archive-"));
  try {
    const setup = join(root, "setup"); await mkdir(setup);
    await writeFile(join(setup, ".npmignore"), "依赖原文件");
    await writeFile(join(setup, "setup-build.json"), "{}");
    await archiveDesktopSetup(root);
    assert.ok((await readFile(join(root, "setup.zip"))).length > 0);
    await assert.rejects(readFile(join(setup, ".npmignore")), { code: "ENOENT" });
    const { execFile } = await import("node:child_process"), { promisify } = await import("node:util");
    if (process.platform === "win32") {
      const code = "Add-Type -AssemblyName System.IO.Compression.FileSystem; $z=[IO.Compression.ZipFile]::OpenRead($env:BRIDGE_SETUP_ARCHIVE); try { $r=[IO.StreamReader]::new($z.GetEntry('.npmignore').Open()); try { [Console]::OutputEncoding=[Text.Encoding]::UTF8; [Console]::Write($r.ReadToEnd()) } finally { $r.Dispose() } } finally { $z.Dispose() }";
      const { stdout } = await promisify(execFile)("powershell.exe", ["-NoProfile", "-EncodedCommand", Buffer.from(code, "utf16le").toString("base64")], { env: { ...process.env, BRIDGE_SETUP_ARCHIVE: join(root, "setup.zip") } });
      assert.equal(stdout.replace(/^\uFEFF/, ""), "依赖原文件");
    } else {
      const { stdout } = await promisify(execFile)("7z", ["x", "-so", join(root, "setup.zip"), ".npmignore"]);
      assert.equal(stdout, "依赖原文件");
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});
