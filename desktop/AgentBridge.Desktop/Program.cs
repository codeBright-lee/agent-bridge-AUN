using Avalonia;
using System.Diagnostics;
using System.Text.Json;

namespace AgentBridge.Desktop;

internal static class Program
{
    [STAThread]
    public static int Main(string[] args)
    {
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
        BuildAvaloniaApp().StartWithClassicDesktopLifetime(args);
        return 0;
    }

    public static AppBuilder BuildAvaloniaApp() => AppBuilder.Configure<App>().UsePlatformDetect();
}
