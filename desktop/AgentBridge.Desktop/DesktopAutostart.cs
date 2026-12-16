using Microsoft.Win32;

namespace AgentBridge.Desktop;

internal static class DesktopAutostart
{
    public static void RemoveOwned()
    {
        if (!OperatingSystem.IsWindows()) return;
        using var key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run", true);
        if (key?.GetValue("AgentBridge.Desktop") is string value && value.Equals($"\"{Environment.ProcessPath}\" --tray", StringComparison.OrdinalIgnoreCase))
            key.DeleteValue("AgentBridge.Desktop", false);
    }

    public static bool IsEnabled
    {
        get
        {
            if (!OperatingSystem.IsWindows()) return false;
            using var key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run");
            var executable = Program.Location is { } location ? DesktopUpdateRuntime.StableExecutable(location) : Environment.ProcessPath;
            return key?.GetValue("AgentBridge.Desktop") is string value && value == $"\"{executable}\" --tray";
        }
    }

    private static string Command()
    {
        var executable = Program.Location is { } location ? DesktopUpdateRuntime.StableExecutable(location) : Environment.ProcessPath ?? throw new InvalidOperationException("无法确认桌面运行位置。");
        if (Path.GetFileNameWithoutExtension(executable).Equals("dotnet", StringComparison.OrdinalIgnoreCase)) throw new InvalidOperationException("开发模式不登记登录启动，请使用发布后的桌面。");
        if (!File.Exists(executable) || Environment.GetCommandLineArgs().Any(arg => arg is "--node" or "--entry") || Environment.GetEnvironmentVariable("AGENT_BRIDGE_STATE_DIR") is not null)
            throw new InvalidOperationException("自定义安装路径或隔离状态下不登记登录启动，请使用标准安装入口。");
        return $"\"{executable}\" --tray";
    }

    public static void Set(bool enabled)
    {
        if (!OperatingSystem.IsWindows()) throw new InvalidOperationException("当前平台的桌面登录启动尚未适配。");
        using var key = Registry.CurrentUser.CreateSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run");
        if (enabled)
        {
            key.SetValue("AgentBridge.Desktop", Command());
        }
        else key.DeleteValue("AgentBridge.Desktop", false);
    }
}
