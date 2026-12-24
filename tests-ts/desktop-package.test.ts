import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

const load = () => (new Function("url", "return import(url)") as (url: string) => Promise<any>)(pathToFileURL(resolve("scripts/build-desktop.mjs")).href);
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
async function fixture() {
  const directory = await mkdtemp(join(process.env.TMPDIR ?? "/tmp", "desktop-package-"));
  const project = join(directory, "project"), payload = join(directory, "payload");
  await mkdir(join(project, "desktop", "AgentBridge.Desktop"), { recursive: true }); await mkdir(payload);
  const source = "desktop/AgentBridge.Desktop/Program.cs";
  await writeFile(join(project, source), "桌面源码");
  const files = Object.fromEntries(["agent-bridge-desktop.exe", "agent-bridge-desktop.dll", "agent-bridge-desktop.deps.json", "agent-bridge-desktop.runtimeconfig.json", "Avalonia.Controls.dll", "Avalonia.Base.dll", "libSkiaSharp.dll"].map(name => [name, hash(name)]));
  for (const name of Object.keys(files)) {
    await mkdir(join(payload, name, ".."), { recursive: true });
    await writeFile(join(payload, name), name === "agent-bridge-desktop.runtimeconfig.json" ? JSON.stringify({ runtimeOptions: { framework: { name: "Microsoft.NETCore.App", version: "10.0.0" } } }) : name);
  }
  files["agent-bridge-desktop.runtimeconfig.json"] = hash(await readFile(join(payload, "agent-bridge-desktop.runtimeconfig.json")));
  const csproj = "desktop/AgentBridge.Desktop/AgentBridge.Desktop.csproj", projectText = "<Project><Version>1.0.128</Version></Project>";
  await writeFile(join(project, csproj), projectText);
  const manifest: any = { version: "1.0.128", protocolVersion: 1, rid: "win-x64", sourceCommit: "a".repeat(40), runtime: { framework: "Microsoft.NETCore.App", minimumVersion: "10.0.0" }, sourceFiles: { [csproj]: hash(projectText), [source]: hash("桌面源码") }, files };
  const save = () => writeFile(join(payload, "desktop-build.json"), JSON.stringify(manifest)); await save();
  return { directory, project, payload, manifest, save, close: () => rm(directory, { recursive: true, force: true }) };
}

test("桌面载荷校验源码、.NET 10 框架配置及全部文件哈希", async () => {
  const { verifyDesktopPayload } = await load(); const f = await fixture();
  try {
    assert.equal((await verifyDesktopPayload(f.project, f.payload, "a".repeat(40))).rid, "win-x64");
    await assert.rejects(verifyDesktopPayload(f.project, f.payload, "b".repeat(40)), /源码提交/);
    await writeFile(join(f.payload, "Avalonia.Controls.dll"), "被替换的桌面依赖");
    await assert.rejects(verifyDesktopPayload(f.project, f.payload, "a".repeat(40)), /校验/);
    await writeFile(join(f.payload, "Avalonia.Controls.dll"), "Avalonia.Controls.dll");
    await writeFile(join(f.project, "desktop/AgentBridge.Desktop/Program.cs"), "尚未重新发布的源码");
    await assert.rejects(verifyDesktopPayload(f.project, f.payload, "a".repeat(40)), /源码/);
  } finally { await f.close(); }
});

test("精简桌面包不包含 .NET，系统缺少运行时由安装器单独准备", async () => {
  const { verifyDesktopPayload } = await load(), f = await fixture();
  try {
    assert.equal((await verifyDesktopPayload(f.project, f.payload, "a".repeat(40))).version, f.manifest.version);
    assert.equal(Object.keys(f.manifest.files).some(name => name.startsWith("dotnet-runtime/") || ["hostfxr.dll", "hostpolicy.dll", "coreclr.dll", "System.Private.CoreLib.dll"].includes(name)), false);
    await writeFile(join(f.payload, "dotnet-runtime.zip"), "不允许的捆绑运行时");
    await assert.rejects(verifyDesktopPayload(f.project, f.payload, "a".repeat(40)), /清单/);
  } finally { await f.close(); }
});

test("旧更新器兼容过渡包可携带独立运行时和旧版必需文件", async () => {
  const { verifyDesktopPayload } = await load(), f = await fixture();
  try {
    for (const name of ["hostfxr.dll", "hostpolicy.dll", "coreclr.dll", "System.Private.CoreLib.dll", "dotnet-runtime/dotnet.exe"]) {
      await mkdir(join(f.payload, name, ".."), { recursive: true }); await writeFile(join(f.payload, name), name);
      f.manifest.files[name] = hash(name);
    }
    await f.save();
    assert.equal((await verifyDesktopPayload(f.project, f.payload, "a".repeat(40))).version, f.manifest.version);
  } finally { await f.close(); }
});

test("声明旧更新器兼容运行时的桌面清单必须包含完整运行时入口", async () => {
  const { verifyDesktopPayload } = await load(), f = await fixture();
  try {
    f.manifest.runtimeBundled = true;
    await f.save();
    await assert.rejects(verifyDesktopPayload(f.project, f.payload, "a".repeat(40)), /兼容运行时/);
  } finally { await f.close(); }
});

test("过渡运行时下载失败或官方摘要不符时不写入桌面载荷", async t => {
  const { bundleRuntime } = await load(), f = await fixture();
  try {
    const fetchMock = t.mock.method(globalThis, "fetch", async () => new Response("下载失败", { status: 503 }));
    await assert.rejects(bundleRuntime(f.payload), /下载桌面运行时失败/);
    fetchMock.mock.mockImplementation(async () => new Response("错误的运行时归档"));
    await assert.rejects(bundleRuntime(f.payload), /官方归档校验失败/);
    await assert.rejects(readFile(join(f.payload, "dotnet-runtime/dotnet.exe")), { code: "ENOENT" });
  } finally { await f.close(); }
});

test("桌面载荷拒绝缺失程序文件、清单外文件和越界路径", async () => {
  const { verifyDesktopPayload } = await load(); const f = await fixture();
  try {
    delete f.manifest.files["Avalonia.Controls.dll"]; await rm(join(f.payload, "Avalonia.Controls.dll")); await f.save();
    await assert.rejects(verifyDesktopPayload(f.project, f.payload, "a".repeat(40)), /桌面程序文件/);
    f.manifest.files["Avalonia.Controls.dll"] = hash("Avalonia.Controls.dll"); await writeFile(join(f.payload, "Avalonia.Controls.dll"), "Avalonia.Controls.dll"); await f.save();
    await writeFile(join(f.payload, "unexpected.exe"), "额外文件");
    await assert.rejects(verifyDesktopPayload(f.project, f.payload, "a".repeat(40)), /清单/);
    await rm(join(f.payload, "unexpected.exe")); f.manifest.files["../outside"] = hash("outside"); await f.save();
    await assert.rejects(verifyDesktopPayload(f.project, f.payload, "a".repeat(40)), /路径/);
  } finally { await f.close(); }
});

test("桌面输出名与插件一致，项目及命名空间保留原标识", async () => {
  const project = await readFile("desktop/AgentBridge.Desktop/AgentBridge.Desktop.csproj", "utf8");
  assert.match(project, /<AssemblyName>agent-bridge-desktop<\/AssemblyName>/);
  assert.match(project, /<RootNamespace>AgentBridge.Desktop<\/RootNamespace>/);
});


test("桌面构建清单的版本必须与源码中的桌面版本一致", async () => {
  const { verifyDesktopPayload } = await load(), f = await fixture();
  try {
    const name = "desktop/AgentBridge.Desktop/AgentBridge.Desktop.csproj", source = "<Project><PropertyGroup><Version>1.0.128</Version></PropertyGroup></Project>";
    await writeFile(join(f.project, name), source);
    f.manifest.sourceFiles[name] = hash(source);
    f.manifest.sourceFiles = Object.fromEntries(Object.entries(f.manifest.sourceFiles).sort(([a], [b]) => a.localeCompare(b)));
    f.manifest.version = "1.0.127"; await f.save();
    await assert.rejects(verifyDesktopPayload(f.project, f.payload, "a".repeat(40)), /版本/);
    f.manifest.version = "1.0.128"; await f.save();
    assert.equal((await verifyDesktopPayload(f.project, f.payload, "a".repeat(40))).version, "1.0.128");
  } finally { await f.close(); }
});

test("桌面更新的维护源码同样纳入构建追溯", async () => {
  const { sourceSnapshot } = await load(), f = await fixture();
  try {
    const name = "installer/node/entry.ts";
    await mkdir(join(f.project, "installer/node"), { recursive: true });
    await writeFile(join(f.project, name), "桌面配套维护源码");
    assert.equal((await sourceSnapshot(f.project))[name], hash("桌面配套维护源码"));
  } finally { await f.close(); }
});
