import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const load = () => (new Function("url", "return import(url)") as (url: string) => Promise<any>)(pathToFileURL(resolve("scripts/build-installer.mjs")).href);

test("Windows 在线下载校验、切换失败恢复和卸载保留真实执行", { skip: process.platform !== "win32" }, async () => {
  const { stdout } = await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", "tests/windows-online-bootstrap.test.ps1"]);
  assert.match(stdout, /切换失败恢复和卸载保留验证通过/);
});

test("桌面在线 MSI 载荷只有下载引导，不包含桌面或任何运行配套", async () => {
  const { prepareBootstrapPayload, payloadFragment } = await load();
  const root = await mkdtemp(join(tmpdir(), "online-bootstrap-"));
  try {
    await mkdir(join(root, "installer"));
    await writeFile(join(root, "installer/online-bootstrap.ps1"), "# 在线下载测试");
    const output = join(root, "payload");
    await prepareBootstrapPayload(root, output);
    assert.deepEqual(await readdir(output), ["online-bootstrap.ps1"]);
    assert.equal(await readFile(join(output, "online-bootstrap.ps1"), "utf8"), "# 在线下载测试");
    const { fragment, files } = await payloadFragment(output);
    assert.equal(files, 1);
    assert.doesNotMatch(fragment, /node\.exe|desktop\.exe|mobile|node_modules|entry\.js/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("在线桌面下载在原向导前完成，原目录和关联入口保持不变", async () => {
  const source = await readFile("installer/Product.wxs", "utf8");
  assert.match(source, /CustomAction Id="DownloadDesktop"[^>]*DllEntry="RunWithProgress"[^>]*Return="check"/);
  assert.match(source, /Custom Action="DownloadDesktop" After="RollbackOnlineDesktop"/);
  assert.match(source, /CustomAction Id="RollbackOnlineDesktop"[^>]*Execute="rollback"/);
  assert.match(source, /CustomAction Id="CommitOnlineDesktop"[^>]*Execute="commit"/);
  assert.match(source, /Custom Action="CleanupOnlineDesktop" After="CleanupBridge"/);
  assert.match(source, /<CustomAction Id="LaunchWizard"[^>]*desktop\\agent-bridge-desktop\.exe[^>]*--install/);
  assert.match(source, /<Custom Action="LaunchWizard" After="ExecuteAction"/);
  assert.match(source, /Type="PathEdit"[^>]*Property="INSTALLFOLDER"/);
  assert.match(source, /Target="\[INSTALLFOLDER\]desktop\\agent-bridge-desktop\.exe"/);
});

test("MSI 等待窗口接收实时下载详情，不依赖另一个下载窗口", async () => {
  const wxs = await readFile("installer/Product.wxs", "utf8");
  const dialog = wxs.match(/<Dialog Id="ProgressDlg"[\s\S]*?<\/Dialog>/)?.[0] ?? "";
  assert.match(dialog, /Subscribe Event="ActionData" Attribute="Text"/);
  assert.match(wxs, /ProgressText Action="DownloadDesktop"[^>]*Template="\[1\]"/);
  assert.match(wxs, /Property="DownloadDesktop"[^>]*-MsiProgress/);
  const bootstrap = await readFile("installer/online-bootstrap.ps1", "utf8");
  assert.match(bootstrap, /\[switch\]\$MsiProgress/);
  assert.match(bootstrap, /\[Console\]::Out\.WriteLine/);
  assert.match(bootstrap, /\$UiLevel -ge 5 -and -not \$MsiProgress/);
  assert.match(bootstrap, /BRIDGE_DOWNLOAD_PROGRESS:/);
  const native = await readFile("installer/MsiProgress.cpp", "utf8");
  assert.match(native, /INSTALLMESSAGE_PROGRESS/);
  assert.match(native, /ticks - previous/);
});

test("在线下载脚本使用 npm 最新桌面并保留失败恢复和来源校验", async () => {
  const source = await readFile("installer/online-bootstrap.ps1", "utf8");
  assert.match(source, /agent-bridge-desktop-win32-x64@latest/);
  assert.match(source, /--registry=https:\/\/registry\.npmjs\.org/);
  assert.match(source, /--ignore-scripts/);
  assert.match(source, /setup-build\.json/);
  assert.match(source, /desktop-build\.json/);
  assert.match(source, /SHA256/);
  assert.match(source, /CreateNoWindow = \$true/);
  assert.doesNotMatch(source, /agent-bridge-desktop-win32-x64@\d/);
});

test("MSI 复用 Node.js 22.16+ 与 .NET 10，并将 .NET 作为不随卸载删除的独立依赖", async () => {
  const bootstrap = await readFile("installer/online-bootstrap.ps1", "utf8");
  assert.match(bootstrap, /Find-CompatibleNode/);
  assert.match(bootstrap, /22\.16\.0/);
  assert.match(bootstrap, /Find-InstalledDotnet10/);
  assert.match(bootstrap, /Install-DotnetRuntime/);
  assert.match(bootstrap, /\$desktopManifest\.runtimeBundled -eq \$true\) \{\s*\$dotnetDownload = \[IO\.Path\]::Combine\(\$desktop, 'dotnet-runtime'\)/);
  assert.ok(bootstrap.indexOf("Test-BootstrapFiles $desktop $desktopManifest.files") < bootstrap.indexOf("$desktopManifest.runtimeBundled"));
  const dotnetInstall = bootstrap.match(/function Install-DotnetRuntime[\s\S]*?\n}\n/)?.[0] ?? "";
  assert.match(dotnetInstall, /Add-Type -AssemblyName System\.IO\.Compression\.FileSystem/);
  assert.match(bootstrap, /Microsoft\.NETCore\.App/);
  assert.match(bootstrap, /dotnet-runtime-win-x64\.zip/);
  assert.match(bootstrap, /dotnet-root\.txt/);
  assert.match(bootstrap, /\$script:payloadNames = .*'dotnet-root\.txt'/);
  assert.match(bootstrap, /dotnet-runtime/);
  const payloadNames = bootstrap.match(/\$script:payloadNames = @\(([^)]*)\)/)?.[1] ?? "";
  assert.doesNotMatch(payloadNames, /dotnet-runtime/);
  assert.doesNotMatch(bootstrap, /\.dotnet-environment\.json|SetEnvironmentVariable/);
  assert.match(bootstrap, /if \(\$nodeInfo\.Source -eq 'download'\)/);

  const build = await readFile("scripts/build-desktop.mjs", "utf8");
  assert.match(build, /--self-contained", "false"/);
  assert.doesNotMatch(build, /--self-contained", "true"/);
  const project = await readFile("desktop/AgentBridge.Desktop/AgentBridge.Desktop.csproj", "utf8");
  assert.match(project, /<AppHostRelativeDotNet>dotnet-runtime<\/AppHostRelativeDotNet>/);
  assert.match(project, /<AppHostDotNetSearch>AppRelative;EnvironmentVariable;Global<\/AppHostDotNetSearch>/);
  assert.match(await readFile("desktop/AgentBridge.Desktop/DesktopUpdateRuntime.cs", "utf8"), /start\.Environment\["DOTNET_ROOT_X64"\]/);
});

test("即使复用现有 Node.js 和 .NET，安装桌面包前也先加载 ZIP 支持", async () => {
  const bootstrap = await readFile("installer/online-bootstrap.ps1", "utf8");
  const install = bootstrap.match(/function Install-OnlineDesktop[\s\S]*?\n}\n/)?.[0] ?? "";
  const loadZip = install.indexOf("Add-Type -AssemblyName System.IO.Compression.FileSystem");
  const findNode = install.indexOf("$nodeInfo = Find-CompatibleNode $Root");
  const extractSetup = install.indexOf("[IO.Compression.ZipFile]::ExtractToDirectory($setupArchive, $setup)");
  assert.ok(loadZip >= 0 && loadZip < findNode && findNode < extractSetup, "加载 ZIP 组件不能依赖 Node.js 或 .NET Runtime 的下载分支");
});

test("桌面归档实时下载后必须先校验再离线交给 npm", async () => {
  const source = await readFile("installer/online-bootstrap.ps1", "utf8");
  assert.match(source, /Get-BootstrapProgressText/);
  assert.match(source, /下载速度|速度/);
  assert.match(source, /ContentLength/);
  assert.match(source, /\/agent-bridge-desktop-win32-x64\/latest/);
  assert.match(source, /AllowAutoRedirect = \$false/);
  assert.match(source, /Test-BootstrapArchive \$archive \$release.dist.integrity/);
  assert.match(source, /'--offline'/);
  assert.ok(source.indexOf("Test-BootstrapArchive $archive $release.dist.integrity") < source.indexOf("Invoke-BootstrapProcess $node @($npm"));
});
