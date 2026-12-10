using System.Text.Json.Nodes;

namespace AgentBridge.Desktop;

public sealed record BridgeLocation(string InstallRoot, string Node, string Entry)
{
    public bool Available => File.Exists(Node) && File.Exists(Entry);

    public static BridgeLocation Resolve(string[] args)
    {
        string? Option(string name) { var index = Array.IndexOf(args, name); return index >= 0 && index + 1 < args.Length ? args[index + 1] : null; }
        var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        var explicitRoot = Option("--install-root");
        var root = Path.GetFullPath(explicitRoot ?? (OperatingSystem.IsWindows()
            ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "mu-agent-bridge")
            : Path.Combine(home, ".agent-bridge", "desktop")));
        var node = Path.Combine(root, "runtime", OperatingSystem.IsWindows() ? "node.exe" : "node");
        var entry = Path.Combine(root, "node", "entry.js");
        if (explicitRoot is null && !File.Exists(entry))
        {
            var beside = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, ".."));
            if (File.Exists(Path.Combine(beside, "node", "entry.js"))) { root = beside; node = Path.Combine(root, "runtime", OperatingSystem.IsWindows() ? "node.exe" : "node"); entry = Path.Combine(root, "node", "entry.js"); }
        }
        if (explicitRoot is null && !File.Exists(entry))
        {
            try
            {
                var saved = JsonNode.Parse(File.ReadAllText(Path.Combine(home, ".agent-bridge", "paths.json")));
                if (saved?["node"]?.GetValue<string>() is { } savedNode && Path.IsPathFullyQualified(savedNode))
                {
                    var savedRoot = Path.GetFullPath(Path.Combine(Path.GetDirectoryName(savedNode)!, ".."));
                    var savedEntry = Path.Combine(savedRoot, "node", "entry.js");
                    if (File.Exists(savedNode) && File.Exists(savedEntry)) { root = savedRoot; node = savedNode; entry = savedEntry; }
                }
            }
            catch (Exception error) when (error is IOException or System.Text.Json.JsonException or InvalidOperationException or UnauthorizedAccessException or ArgumentException) { }
        }
        return new(root, Path.GetFullPath(Option("--node") ?? node), Path.GetFullPath(Option("--entry") ?? entry));
    }
}
