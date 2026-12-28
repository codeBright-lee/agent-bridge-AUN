using Avalonia;
using System.Diagnostics;
using System.Text.Json;

namespace AgentBridge.Desktop;

internal static class Program
{
    public static BridgeLocation? Location { get; private set; }
    public static SingleInstance? Instance { get; private set; }
    public static bool InstallationRequested { get; private set; }
    [STAThread]
    public static int Main(string[] args)
    {
        InstallationRequested = args.Contains("--install") || args.Contains("--setup") || args.Contains("--installation-history");
        if (args.Contains("--remove-login-start"))
        {
            try { DesktopAutostart.RemoveOwned(); return 0; }
            catch (Exception error) { Console.Error.WriteLine("清理桌面登录入口失败：" + error.Message); return 1; }
        }
        if (args.Length >= 2 && args[0] == "--probe-cli")
        {
            var info = new ProcessStartInfo(args[1]) { UseShellExecute = false, RedirectStandardOutput = true, CreateNoWindow = true };
            foreach (var argument in args.Skip(2)) info.ArgumentList.Add(argument);
            using var process = Process.Start(info) ?? throw new InvalidOperationException("无法启动 CLI。");
            var output = process.StandardOutput.ReadToEnd();
            process.WaitForExit();
            Console.WriteLine(JsonSerializer.Serialize(new { ok = process.ExitCode == 0, exitCode = process.ExitCode, output }));
            return process.ExitCode;
        }
        Location = BridgeLocation.Resolve(args);
        var recoveryIndex = Array.IndexOf(args, "--recover-desktop");
        var recoveryToken = recoveryIndex >= 0 && recoveryIndex + 1 < args.Length ? args[recoveryIndex + 1] : "";
        try
        {
            if (args.Contains("--apply-desktop-update")) return DesktopUpdateRuntime.ApplyAsync(Location, args).GetAwaiter().GetResult();
            if (args.Contains("--remove-desktop-updates")) { DesktopUpdateRuntime.RemoveAsync(Location).GetAwaiter().GetResult(); return 0; }
            if (recoveryIndex < 0 && DesktopUpdateRuntime.ForwardAsync(Location, args).GetAwaiter().GetResult()) return 0;
        }
        catch (Exception error) { DesktopUpdateRuntime.Log(Location, error.ToString()); return 1; }
        using var instance = new SingleInstance(DesktopUpdateRuntime.InstanceScope(Location) + (InstallationRequested ? "\0installer" : ""));
        Instance = instance;
        if (!instance.IsPrimary)
        {
            if (recoveryIndex >= 0) return 0;
            try
            {
                var pid = instance.NotifyAsync(args.Contains("--close-for-update"), activate: !args.Contains("--tray")).GetAwaiter().GetResult();
                if (args.Contains("--close-for-update"))
                {
                    try { using var running = Process.GetProcessById(pid); if (!running.WaitForExit(10_000)) return 1; }
                    catch (ArgumentException) { }
                }
                return 0;
            }
            catch { return 1; }
        }
        if (args.Contains("--close-for-update")) { DesktopRecovery.Disarm(Location); return 0; }
        if (recoveryIndex >= 0 && !DesktopRecovery.CanResume(Location, recoveryToken)) return 0;
        if (!InstallationRequested) DesktopRecovery.Arm(Location);
        try { return BuildAvaloniaApp().StartWithClassicDesktopLifetime(args); }
        catch (Exception error)
        {
            var logs = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "agent-bridge-aun");
            Directory.CreateDirectory(logs); File.AppendAllText(Path.Combine(logs, "desktop-error.log"), DateTimeOffset.Now + " " + error + Environment.NewLine);
            return 1;
        }
    }

    public static AppBuilder BuildAvaloniaApp() => AppBuilder.Configure<App>().UsePlatformDetect();
}
