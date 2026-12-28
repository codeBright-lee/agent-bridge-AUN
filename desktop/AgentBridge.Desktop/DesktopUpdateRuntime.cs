using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;

namespace AgentBridge.Desktop;

internal static class DesktopUpdateRuntime
{
    public static string InstanceScope(BridgeLocation location) => location.InstallRoot + "\0" + Environment.GetEnvironmentVariable("AGENT_BRIDGE_STATE_DIR");
    public static string StableExecutable(BridgeLocation location) => Path.Combine(location.InstallRoot, "desktop", "agent-bridge-desktop.exe");
    private static string? Option(string[] args, string name) { var index = Array.IndexOf(args, name); return index >= 0 && index + 1 < args.Length ? args[index + 1] : null; }

    internal static string PrepareRuntime(string installRoot, string activeRoot)
    {
        var independent = Path.Combine(installRoot, "dotnet-runtime");
        var marker = Path.Combine(installRoot, "dotnet-root.txt");
        bool Within(string path, string parent) => Path.GetRelativePath(parent, path) is var relative && relative != ".." && !relative.StartsWith(".." + Path.DirectorySeparatorChar) && !Path.IsPathRooted(relative);
        bool Temporary(string path) => Within(path, Path.Combine(installRoot, "desktop")) || Within(path, new DesktopUpdates(installRoot).Root);
        bool Complete(string path)
        {
            if (!Path.IsPathFullyQualified(path) || !File.Exists(Path.Combine(path, "dotnet.exe"))) return false;
            var hosts = Path.Combine(path, "host", "fxr");
            var shared = Path.Combine(path, "shared", "Microsoft.NETCore.App");
            return Directory.Exists(hosts) && Directory.Exists(shared)
                && Directory.EnumerateDirectories(hosts, "10.*").Any(directory => File.Exists(Path.Combine(directory, "hostfxr.dll")))
                && Directory.EnumerateDirectories(shared, "10.*").Any(directory => File.Exists(Path.Combine(directory, "coreclr.dll")) && File.Exists(Path.Combine(directory, "System.Private.CoreLib.dll")));
        }
        Directory.CreateDirectory(installRoot);
        using var runtimeLock = new FileStream(Path.Combine(installRoot, ".dotnet-runtime.lock"), FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
        var previous = File.Exists(marker) ? File.ReadAllText(marker).Trim() : "";
        var runtime = Complete(previous) && !Temporary(previous) ? previous
            : Complete(activeRoot) && !Temporary(activeRoot) ? activeRoot
            : Complete(independent) ? independent : null;
        if (runtime is null)
        {
            if (!Complete(activeRoot)) throw new IOException("无法定位正在使用的完整 .NET 10 运行时，请通过安装包修复独立依赖。");
            var staging = independent + "." + Guid.NewGuid().ToString("N");
            try
            {
                foreach (var file in Directory.EnumerateFiles(activeRoot, "*", SearchOption.AllDirectories))
                {
                    var destination = Path.Combine(staging, Path.GetRelativePath(activeRoot, file));
                    Directory.CreateDirectory(Path.GetDirectoryName(destination)!); File.Copy(file, destination);
                }
                if (!Complete(staging)) throw new IOException("迁移后的 .NET 10 运行时不完整，保留原桌面运行时。");
                Directory.Move(staging, independent);
            }
            finally { if (Directory.Exists(staging)) Directory.Delete(staging, true); }
            runtime = independent;
        }
        var temporary = marker + "." + Guid.NewGuid().ToString("N");
        try { File.WriteAllText(temporary, runtime); File.Move(temporary, marker, true); }
        finally { File.Delete(temporary); }
        return runtime;
    }

    public static Process Start(string executable, BridgeLocation location, params string[] args)
    {
        var start = new ProcessStartInfo(executable) { UseShellExecute = false, WorkingDirectory = location.InstallRoot };
        if (OperatingSystem.IsWindows())
        {
            var activeRoot = Path.GetFullPath(Path.Combine(RuntimeEnvironment.GetRuntimeDirectory(), "..", "..", ".."));
            var runtime = PrepareRuntime(location.InstallRoot, activeRoot);
            start.Environment["DOTNET_ROOT_X64"] = runtime;
            start.Environment["DOTNET_ROOT"] = runtime;
        }
        foreach (var argument in new[] { "--install-root", location.InstallRoot }.Concat(args)) start.ArgumentList.Add(argument);
        return Process.Start(start) ?? throw new IOException("无法启动桌面程序。");
    }

    public static async Task<bool> ForwardAsync(BridgeLocation location, string[] args)
    {
        if (Program.InstallationRequested || args.Any(arg => arg is "--apply-desktop-update" or "--desktop-update-ready" or "--remove-desktop-updates" or "--remove-login-start")) return false;
        var updates = new DesktopUpdates(location.InstallRoot);
        try
        {
            var version = await updates.CurrentVersionAsync();
            if (version is null || DesktopUpdates.ParseVersion(version) <= DesktopUpdates.ParseVersion(MainWindow.DesktopVersion)) return false;
            var directory = updates.VersionPath(version);
            await DesktopUpdates.VerifyAsync(directory, version);
            using var process = Start(Path.Combine(directory, "agent-bridge-desktop.exe"), location, args);
            return true;
        }
        catch (Exception error) { Log(location, "桌面版本入口不可用，使用安装版本：" + error.Message); return false; }
    }

    public static Process RequestApply(BridgeLocation location, string version)
    {
        var updates = new DesktopUpdates(location.InstallRoot);
        using var self = Process.GetCurrentProcess();
        return Start(Path.Combine(updates.VersionPath(version), "agent-bridge-desktop.exe"), location,
            "--apply-desktop-update", version, "--update-parent", self.Id.ToString(), "--update-parent-start", self.StartTime.ToUniversalTime().Ticks.ToString());
    }

    public static async Task<int> ApplyAsync(BridgeLocation location, string[] args)
    {
        var updates = new DesktopUpdates(location.InstallRoot);
        var version = Option(args, "--apply-desktop-update") ?? throw new IOException("缺少桌面更新版本。");
        var candidate = updates.VersionPath(version);
        await DesktopUpdates.VerifyAsync(candidate, version);
        if (!Path.GetFullPath(AppContext.BaseDirectory).TrimEnd(Path.DirectorySeparatorChar).Equals(Path.GetFullPath(candidate).TrimEnd(Path.DirectorySeparatorChar), StringComparison.OrdinalIgnoreCase)) throw new IOException("桌面更新助手不属于候选版本。");
        var parentId = int.Parse(Option(args, "--update-parent")!);
        var ticks = long.Parse(Option(args, "--update-parent-start")!);
        using (var instance = new SingleInstance(InstanceScope(location)))
        {
            if (!instance.IsPrimary)
            {
                using var parent = Process.GetProcessById(parentId);
                if (parent.StartTime.ToUniversalTime().Ticks != ticks) throw new IOException("桌面更新进程凭证已失效。");
                if (await instance.NotifyAsync(true) != parentId) throw new IOException("桌面更新的原进程不匹配。");
                await parent.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(15));
            }
        }
        try
        {
            await updates.ActivateAsync(version, async directory =>
            {
                var token = Guid.NewGuid().ToString("N");
                var receipt = Path.Combine(updates.Root, "ready-" + token);
                var initialView = args.Contains("--show-friends") ? "--show-friends" : "--tray";
                using var process = Start(Path.Combine(directory, "agent-bridge-desktop.exe"), location, initialView, "--desktop-update-ready", token);
                var confirmed = false;
                try
                {
                    for (var attempt = 0; attempt < 150; attempt++)
                    {
                        if (process.HasExited) return false;
                        if (File.Exists(receipt))
                        {
                            try { if (await File.ReadAllTextAsync(receipt) == process.Id.ToString()) { confirmed = true; return true; } }
                            catch (IOException) { }
                        }
                        await Task.Delay(200);
                    }
                    return false;
                }
                finally
                {
                    if (!confirmed && !process.HasExited) { process.Kill(); await process.WaitForExitAsync(); }
                    File.Delete(receipt);
                }
            });
            Log(location, "桌面已升级至 " + version);
            return 0;
        }
        catch (Exception error)
        {
            Log(location, "桌面更新失败，恢复原入口：" + error.Message);
            using var fallback = Start(StableExecutable(location), location, "--tray");
            return 1;
        }
    }

    public static void MarkReady(BridgeLocation location, string[] args)
    {
        var token = Option(args, "--desktop-update-ready");
        if (token is null) return;
        if (!Regex.IsMatch(token, "^[a-f0-9]{32}$")) throw new IOException("桌面启动确认凭证无效。");
        var updates = new DesktopUpdates(location.InstallRoot);
        Directory.CreateDirectory(updates.Root);
        var receipt = Path.Combine(updates.Root, "ready-" + token);
        var temporary = receipt + "." + Guid.NewGuid().ToString("N");
        try { File.WriteAllText(temporary, Environment.ProcessId.ToString()); File.Move(temporary, receipt, true); }
        finally { File.Delete(temporary); }
    }

    public static async Task RemoveAsync(BridgeLocation location)
    {
        var updates = new DesktopUpdates(location.InstallRoot);
        await updates.RemoveAsync(async () =>
        {
            using var instance = new SingleInstance(InstanceScope(location));
            if (!instance.IsPrimary)
            {
                var pid = await instance.NotifyAsync(true);
                try { using var process = Process.GetProcessById(pid); await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(15)); }
                catch (ArgumentException) { }
            }
        });
    }

    public static void Log(BridgeLocation location, string message)
    {
        var directory = new DesktopUpdates(location.InstallRoot).Root;
        Directory.CreateDirectory(directory);
        File.AppendAllText(Path.Combine(directory, "update.log"), DateTimeOffset.Now + " " + message + Environment.NewLine);
    }
}
