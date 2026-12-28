using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace AgentBridge.Desktop;

internal static class DesktopRecovery
{
    private static string RecordPath(BridgeLocation location)
    {
        var configured = Environment.GetEnvironmentVariable("AGENT_BRIDGE_STATE_DIR");
        var state = string.IsNullOrWhiteSpace(configured) ? "" : Path.GetFullPath(configured);
        var scope = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(state.ToUpperInvariant())))[..24].ToLowerInvariant();
        return Path.Combine(new DesktopUpdates(location.InstallRoot).Root, "recovery-" + scope + ".json");
    }

    public static void Arm(BridgeLocation location)
    {
        if (!OperatingSystem.IsWindows() || !location.Available || !Environment.UserInteractive
            || Environment.ProcessPath is not { } executable
            || !Path.GetFileName(executable).Equals("agent-bridge-desktop.exe", StringComparison.OrdinalIgnoreCase)) return;
        using var self = Process.GetCurrentProcess();
        if (self.SessionId == 0) return;
        var file = RecordPath(location);
        var temporary = file + "." + Guid.NewGuid().ToString("N");
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(file)!);
            File.WriteAllText(temporary, JsonSerializer.Serialize(new
            {
                pid = self.Id, started = self.StartTime.ToUniversalTime().ToFileTimeUtc().ToString(),
                session = self.SessionId, executable, token = Guid.NewGuid().ToString("N")
            }));
            File.Move(temporary, file, true);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            Trace.TraceError("无法登记桌面恢复：" + error.Message);
        }
        finally { Delete(temporary); }
    }

    public static bool CanResume(BridgeLocation location, string token)
    {
        if (!OperatingSystem.IsWindows() || !Environment.UserInteractive || string.IsNullOrEmpty(token)) return false;
        try
        {
            using var self = Process.GetCurrentProcess();
            if (self.SessionId == 0) return false;
            using var data = JsonDocument.Parse(File.ReadAllText(RecordPath(location)));
            return data.RootElement.GetProperty("token").GetString() == token
                && string.Equals(data.RootElement.GetProperty("executable").GetString(), Environment.ProcessPath, StringComparison.OrdinalIgnoreCase)
                && data.RootElement.GetProperty("session").GetInt32() == self.SessionId;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException or InvalidOperationException or KeyNotFoundException or ArgumentException)
        {
            return false;
        }
    }

    public static void Disarm(BridgeLocation location)
    {
        if (OperatingSystem.IsWindows()) Delete(RecordPath(location));
    }

    private static void Delete(string file)
    {
        try { File.Delete(file); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            Trace.TraceError("无法清除桌面恢复记录：" + error.Message);
        }
    }
}
