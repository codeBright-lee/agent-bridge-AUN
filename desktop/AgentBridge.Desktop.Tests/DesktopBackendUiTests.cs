using AgentBridge.Desktop;
using Avalonia.Controls;

internal static class DesktopBackendUiTests
{
    public static async Task<int> VerifyAsync(string node)
    {
        var root = Path.Combine(Path.GetTempPath(), "bridge-backend-" + Guid.NewGuid());
        Directory.CreateDirectory(root);
        var entry = Path.Combine(root, "backend.cjs");
        await File.WriteAllTextAsync(entry, """
const fs=require('node:fs'),op=process.argv.at(-1);
JSON.parse(fs.readFileSync(0,'utf8'));
fs.appendFileSync(__filename+'.calls',op+'\n');
if(op==='ensure-running') fs.writeFileSync(__filename+'.running','');
const status={installed:true,running:fs.existsSync(__filename+'.running'),backendStopped:fs.existsSync(__filename+'.stopped'),agents:[]};
console.log(JSON.stringify({protocolVersion:1,ok:true,data:op==='scan'?{agents:[]}:status}));
""");
        var window = new MainWindow(new BridgeLocation(root, node, entry));
        try
        {
            await window.RefreshAsync();
            if (!File.Exists(entry + ".running") || !window.FindControl<TextBlock>("BackendState")!.Text!.Contains("后台运行中"))
                throw new Exception("桌面发现后台缺失后必须自动启动并刷新运行状态。");
            File.Delete(entry + ".running");
            await File.WriteAllTextAsync(entry + ".stopped", "");
            await window.RefreshAsync();
            if (File.Exists(entry + ".running")) throw new Exception("手动停止后台时桌面不能强行恢复。");
            if ((await File.ReadAllLinesAsync(entry + ".calls")).Count(line => line == "ensure-running") != 1)
                throw new Exception("桌面不能重复拉起正在运行或手动停止的后台。");
            return 3;
        }
        finally { window.Close(); Directory.Delete(root, true); }
    }
}
