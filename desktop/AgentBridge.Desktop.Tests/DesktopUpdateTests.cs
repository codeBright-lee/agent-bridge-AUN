using AgentBridge.Desktop;
using System.Formats.Tar;
using System.IO.Compression;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

internal static class DesktopUpdateTests
{
    public static async Task RunAsync()
    {
        RuntimeMigration();
        var root = Path.Combine(Path.GetTempPath(), "bridge-update-" + Guid.NewGuid());
        Directory.CreateDirectory(root);
        try
        {
            var payload = Path.Combine(root, "payload"); Directory.CreateDirectory(payload);
            var files = new Dictionary<string, string>();
            foreach (var name in DesktopUpdates.RequiredFiles)
            {
                var bytes = Encoding.UTF8.GetBytes(name == "agent-bridge-desktop.runtimeconfig.json"
                    ? "{\"runtimeOptions\":{\"framework\":{\"name\":\"Microsoft.NETCore.App\",\"version\":\"10.0.0\"}}}"
                    : "测试发布文件：" + name);
                await File.WriteAllBytesAsync(Path.Combine(payload, name), bytes);
                files[name] = Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
            }
            var runtime = new { framework = "Microsoft.NETCore.App", minimumVersion = "10.0.0" };
            var manifest = new { protocolVersion = 1, version = "1.0.145", rid = "win-x64", sourceCommit = new string('a', 40), runtime, files };
            await File.WriteAllTextAsync(Path.Combine(payload, "desktop-build.json"), JsonSerializer.Serialize(manifest));
            var archive = Path.Combine(root, "desktop.tgz");
            using (var output = File.Create(archive))
            using (var gzip = new GZipStream(output, CompressionMode.Compress))
            using (var tar = new TarWriter(gzip))
            {
                var package = new MemoryStream(Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new { name = DesktopUpdates.PackageName, version = "1.0.145" })));
                tar.WriteEntry(new PaxTarEntry(TarEntryType.RegularFile, "package/package.json") { DataStream = package });
                foreach (var file in Directory.GetFiles(payload)) tar.WriteEntry(file, "package/payload/" + Path.GetFileName(file));
            }
            var archiveBytes = await File.ReadAllBytesAsync(archive);
            var integrity = "sha512-" + Convert.ToBase64String(SHA512.HashData(archiveBytes));
            using var http = new HttpClient(new FixtureHandler(archiveBytes, integrity));
            var updates = new DesktopUpdates(root, Path.Combine(root, "updates"), http);
            var release = await updates.CheckAsync("1.0.144") ?? throw new Exception("未发现较新版本");
            Check(await updates.CheckAsync("1.0.145") is null && await updates.CheckAsync("1.0.146") is null, "同版本及较高本地版本不降级");
            var staged = await updates.StageAsync(release);
            Check((await DesktopUpdates.VerifyAsync(staged, release.Version)).Version == release.Version, "解包并逐文件校验完成");
            var old = updates.VersionPath("1.0.143"); Directory.CreateDirectory(old);
            foreach (var file in Directory.GetFiles(payload)) File.Copy(file, Path.Combine(old, Path.GetFileName(file)));
            await File.WriteAllTextAsync(Path.Combine(old, "desktop-build.json"), JsonSerializer.Serialize(new { protocolVersion = 1, version = "1.0.143", rid = "win-x64", sourceCommit = new string('a', 40), runtime, files }));
            await updates.ActivateAsync(release.Version, async _ =>
            {
                Check(await updates.CurrentVersionAsync() is null, "新版本就绪前不持久化指针，助手中断仍可启动旧版");
                return true;
            });
            Check(await updates.CurrentVersionAsync() == release.Version, "成功确认后持久化版本指针");
            Check(!Directory.Exists(old), "成功确认后清理更旧的完整版本");
            await File.WriteAllTextAsync(updates.PointerPath, "{\"version\":\"1.0.144\"}");
            await Fails(() => updates.ActivateAsync(release.Version, _ => Task.FromResult(false)), "启动确认");
            Check(await updates.CurrentVersionAsync() == "1.0.144", "启动失败恢复原指针");
            await File.WriteAllTextAsync(Path.Combine(staged, "agent-bridge-desktop.dll"), "未完成的下载");
            await Fails(() => DesktopUpdates.VerifyAsync(staged, release.Version), "校验");
            Check(await updates.CurrentVersionAsync() == "1.0.144", "载荷损坏不改变当前版本");
            Check(await updates.StageAsync(release) == staged, "重新下载可修复同版本损坏缓存");
            await DesktopUpdates.VerifyAsync(staged, release.Version);
            await File.WriteAllTextAsync(updates.PointerPath, "未完整写入的旧指针");
            var broken = updates.VersionPath("1.0.142"); Directory.CreateDirectory(broken);
            await File.WriteAllTextAsync(Path.Combine(broken, "desktop-build.json"), "不完整的旧清单");
            await updates.ActivateAsync(release.Version, _ => Task.FromResult(true));
            Check(await updates.CurrentVersionAsync() == release.Version, "损坏的旧指针与旧清单不撤销已经就绪的新版本");
            await File.WriteAllTextAsync(updates.PointerPath, "{\"version\":\"1.0.144\"}");
            var invalid = release with { Integrity = "sha512-" + Convert.ToBase64String(new byte[64]) };
            await Fails(() => updates.StageAsync(invalid), "完整性");
            Check(await updates.CurrentVersionAsync() == "1.0.144", "下载失败保持当前版本");
            Directory.CreateDirectory(updates.Root);
            var heldLock = new FileStream(updates.Root + ".lock", FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
            var stopped = false;
            var removing = updates.RemoveAsync(() => { stopped = true; Check(Directory.Exists(updates.Root), "卸载持锁时保留更新目录"); return Task.CompletedTask; });
            await Task.Delay(300);
            Check(!stopped, "卸载等待正在执行的更新锁");
            heldLock.Dispose();
            await removing;
            Check(stopped && !Directory.Exists(updates.Root), "更新结束后卸载再停止桌面并清理目录");
            Directory.CreateDirectory(updates.Root);
            var stalledLock = new FileStream(updates.Root + ".lock", FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
            var stalledStop = false;
            using (var cancellation = new CancellationTokenSource(TimeSpan.FromMilliseconds(300)))
            {
                try { await updates.RemoveAsync(() => { stalledStop = true; return Task.CompletedTask; }, cancellation.Token); throw new Exception("卸载未能及时退出等待中的更新锁。"); }
                catch (OperationCanceledException) { }
            }
            Check(!stalledStop && Directory.Exists(updates.Root), "卸载锁等待取消后保留桌面和更新目录");
            stalledLock.Dispose();
            await updates.RemoveAsync(() => Task.CompletedTask);
            Check(DesktopUpdates.Scope(root) != DesktopUpdates.Scope(root + "-other"), "不同安装目录的版本和缓存隔离");
            Console.WriteLine("通过：桌面 npm 检查、完整性、解包、切换与失败恢复验证。");
        }
        finally { Directory.Delete(root, true); }
    }

    private static void RuntimeMigration()
    {
        var root = Path.Combine(Path.GetTempPath(), "bridge-runtime-" + Guid.NewGuid());
        var install = Path.Combine(root, "install");
        var bundled = Path.Combine(install, "desktop", "dotnet-runtime");
        var independent = Path.Combine(install, "dotnet-runtime");
        var system = Path.Combine(root, "system-dotnet");
        void Runtime(string directory)
        {
            foreach (var name in new[] { "dotnet.exe", "host/fxr/10.0.16/hostfxr.dll", "shared/Microsoft.NETCore.App/10.0.16/coreclr.dll", "shared/Microsoft.NETCore.App/10.0.16/System.Private.CoreLib.dll" })
            {
                var file = Path.Combine(directory, name); Directory.CreateDirectory(Path.GetDirectoryName(file)!); File.WriteAllText(file, name);
            }
        }
        try
        {
            Runtime(bundled);
            Check(DesktopUpdateRuntime.PrepareRuntime(install, bundled) == independent, "旧桌面自带运行时迁出桌面版本目录");
            Check(File.Exists(Path.Combine(bundled, "dotnet.exe")), "迁移保留旧运行时，允许原进程和回滚继续使用");
            Directory.Delete(Path.Combine(install, "desktop"), true);
            Check(File.Exists(Path.Combine(independent, "dotnet.exe")), "清理旧桌面后独立运行时仍可用");
            Check(DesktopUpdateRuntime.PrepareRuntime(install, independent) == independent, "再次更新复用独立运行时");
            Runtime(system);
            File.WriteAllText(Path.Combine(install, "dotnet-root.txt"), system);
            Check(DesktopUpdateRuntime.PrepareRuntime(install, system) == system, "系统运行时直接复用，无需再次打包或复制");
            File.WriteAllText(Path.Combine(install, "dotnet-root.txt"), Path.Combine(root, "missing"));
            Check(DesktopUpdateRuntime.PrepareRuntime(install, system) == system, "运行时路径标记失效时用当前真实运行时修复");
            File.WriteAllText(Path.Combine(install, "dotnet-root.txt"), bundled);
            Check(DesktopUpdateRuntime.PrepareRuntime(install, Path.Combine(root, "incomplete")) == independent, "当前运行时不完整时仍可复用已保留的完整运行时");
            Directory.Delete(independent, true);
            try { DesktopUpdateRuntime.PrepareRuntime(install, Path.Combine(root, "incomplete")); throw new Exception("不应接受缺失的运行时"); }
            catch (IOException) { }
            Check(File.ReadAllText(Path.Combine(install, "dotnet-root.txt")) == independent, "无法迁移时保留上次路径，不写入无效候选");
        }
        finally { Directory.Delete(root, true); }
    }

    private static void Check(bool value, string message) { if (!value) throw new Exception(message); }
    private static async Task Fails(Func<Task> action, string expected)
    {
        try { await action(); } catch (Exception error) when (error.Message.Contains(expected)) { return; }
        throw new Exception("未观察到预期失败：" + expected);
    }
    private sealed class FixtureHandler(byte[] archive, string integrity) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            if (!request.RequestUri!.AbsolutePath.EndsWith(".tgz"))
                Check(request.RequestUri.AbsolutePath == "/" + DesktopUpdates.PackageName + "/latest", "桌面更新与在线安装使用同一个正式版本入口");
            var content = request.RequestUri!.AbsolutePath.EndsWith(".tgz")
                ? archive
                : Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new { name = DesktopUpdates.PackageName, version = "1.0.145", dist = new { tarball = "https://registry.npmjs.org/desktop.tgz", integrity } }));
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new ByteArrayContent(content) });
        }
    }
}
