using System.Diagnostics;
using System.Text.RegularExpressions;

namespace AgentBridge.Desktop;

internal static class DesktopUpdateRuntime
{
    public static string InstanceScope(BridgeLocation location) => location.InstallRoot + "\0" + Environment.GetEnvironmentVariable("AGENT_BRIDGE_STATE_DIR");
    public static string StableExecutable(BridgeLocation location) => Path.Combine(location.InstallRoot, "desktop", "agent-bridge-desktop.exe");
    private static string? Option(string[] args, string name) { var index = Array.IndexOf(args, name); return index >= 0 && index + 1 < args.Length ? args[index + 1] : null; }

    public static Process Start(string executable, BridgeLocation location, params string[] args)
    {
        var start = new ProcessStartInfo(executable) { UseShellExecute = false, WorkingDirectory = location.InstallRoot };
        var runtimeFile = Path.Combine(location.InstallRoot, "dotnet-root.txt");
        if (File.Exists(runtimeFile))
        {
            var runtime = File.ReadAllText(runtimeFile).Trim();
            if (!Path.IsPathFullyQualified(runtime) || !File.Exists(Path.Combine(runtime, "dotnet.exe"))) throw new IOException("桌面 .NET 运行时路径无效。");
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
                using var process = Start(Path.Combine(directory, "agent-bridge-desktop.exe"), location, "--tray", "--desktop-update-ready", token);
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
