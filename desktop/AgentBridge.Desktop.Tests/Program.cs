using AgentBridge.Desktop;
using System.Text.Json.Nodes;

if (args.Contains("--updates")) { await DesktopUpdateTests.RunAsync(); return; }

if (args.FirstOrDefault() == "--inspection-live")
{
    if (args.Length != 5) throw new ArgumentException("用法：--inspection-live <安装根目录> <Node路径> <维护入口> <结果文件>");
    DesktopInspectionLiveTests.Run(new BridgeLocation(args[1], args[2], args[3]), args[4]);
    return;
}

if (args.Contains("--calls-ui"))
{
    DesktopCallsUiTests.Run(Environment.GetEnvironmentVariable("BRIDGE_TEST_NODE") ?? (OperatingSystem.IsWindows() ? @"C:\Program Files\nodejs\node.exe" : "/usr/bin/node"));
    return;
}

if (args.Contains("--ui") || args.Contains("--friends-ui"))
{
    DesktopUiTests.Run(Environment.GetEnvironmentVariable("BRIDGE_TEST_NODE") ?? (OperatingSystem.IsWindows() ? @"C:\Program Files\nodejs\node.exe" : "/usr/bin/node"), friendsOnly: args.Contains("--friends-ui"));
    return;
}

var directory = Path.Combine(Path.GetTempPath(), "bridge-cli-" + Guid.NewGuid());
Directory.CreateDirectory(directory);
var fixture = Path.Combine(directory, "中文 CLI.cjs");
await File.WriteAllTextAsync(fixture, """
const fs = require('node:fs');
const operation=process.argv.at(-1);
if(operation==='invalid'){console.log('不是JSON');return}
if(operation==='empty'){process.exit(1)}
if(operation==='empty-success'){console.log('   ');return}
if(operation==='failure'){console.error('测试错误');process.exit(2)}
if(operation==='timeout'){setTimeout(()=>{},10000);return}
if(operation==='overflow'){process.stdout.write('x'.repeat(2*1024*1024));return}
if(operation==='overflow-after-stderr'){fs.closeSync(2);setTimeout(()=>process.stdout.write('x'.repeat(2*1024*1024)),150);setInterval(()=>{},1000);return}
if(operation==='overflow-after-stdout'){fs.closeSync(1);setTimeout(()=>process.stderr.write('x'.repeat(2*1024*1024)),150);setInterval(()=>{},1000);return}
if(operation==='wrong-protocol'){console.log(JSON.stringify({protocolVersion:2,ok:true,data:{}}));return}
const request=JSON.parse(fs.readFileSync(0,'utf8'));
console.log(JSON.stringify({protocolVersion:1,ok:true,data:{argv:process.argv.slice(2),request,installRoot:process.env.AGENT_BRIDGE_INSTALL_ROOT,nodePath:process.env.NODE_PATH}}));
""");
var node = Environment.GetEnvironmentVariable("BRIDGE_TEST_NODE") ?? (OperatingSystem.IsWindows() ? @"C:\Program Files\nodejs\node.exe" : "/usr/bin/node");
try
{
    var client = new CliClient(new BridgeLocation(directory, node, fixture));
    var data = await client.RunAsync("status", new JsonObject { ["name"] = "中文 带空格", ["aid"] = "bridge.agentid.cn" });
    Check(data["request"]?["name"]?.GetValue<string>() == "中文 带空格", "中文 stdin 完整传递");
    Check(data["argv"]?[0]?.GetValue<string>() == "desktop" && data["argv"]?[1]?.GetValue<string>() == "status", "参数列表传递，无 shell 拼接");
    Check(data["installRoot"]?.GetValue<string>() == directory && data["nodePath"]?.GetValue<string>()?.Split(Path.PathSeparator).First() == Path.Combine(directory, "node_modules"), "维护命令沿用原安装根与原依赖目录");
    await Fails(() => client.RunAsync("empty"), "维护 CLI 未返回结果", "桌面协议", "配套不完整", "退出码 1");
    await Fails(() => client.RunAsync("empty-success"), "维护 CLI 未返回结果", "退出码 0");
    await Fails(() => client.RunAsync("invalid"), "JSON 无效", "不是JSON");
    await Fails(() => client.RunAsync("failure"), "维护 CLI 未返回结果", "测试错误", "退出码 2");
    await Fails(() => client.RunAsync("timeout", timeout: TimeSpan.FromMilliseconds(300)), "超时");
    using var cancellation = new CancellationTokenSource(200);
    await Fails(() => client.RunAsync("timeout", cancellationToken: cancellation.Token), "取消");
    await Fails(() => client.RunAsync("overflow", timeout: TimeSpan.FromSeconds(3)), "1 MiB");
    await Fails(() => client.RunAsync("wrong-protocol"), "协议");
    foreach (var operation in new[] { "overflow-after-stderr", "overflow-after-stdout" })
    {
        var elapsed = System.Diagnostics.Stopwatch.StartNew();
        await Fails(() => client.RunAsync(operation, timeout: TimeSpan.FromSeconds(4)), "1 MiB");
        Check(elapsed.Elapsed < TimeSpan.FromSeconds(2), "任意输出流超限后应立即释放查询进程");
    }
    Check(BridgeLocation.Resolve(["--install-root", directory]).InstallRoot == directory, "明确安装目录优先");
    var packaged = Path.Combine(directory, "解压安装");
    Directory.CreateDirectory(Path.Combine(packaged, "node")); Directory.CreateDirectory(Path.Combine(packaged, "desktop"));
    await File.WriteAllTextAsync(Path.Combine(packaged, "node", "entry.js"), "");
    Check(BridgeLocation.Resolve([], Path.Combine(packaged, "desktop")).InstallRoot == packaged, "优先使用本桌面相邻维护入口");
    Check(BridgeLocation.Resolve(["--install-root", directory], Path.Combine(packaged, "desktop")).InstallRoot == directory, "显式路径仍优先于相邻入口");
    var flattened = Path.Combine(directory, "扁平安装");
    Directory.CreateDirectory(Path.Combine(flattened, "node")); Directory.CreateDirectory(Path.Combine(flattened, "runtime"));
    await File.WriteAllTextAsync(Path.Combine(flattened, "node", "entry.js"), "");
    var flatNode = Path.Combine(flattened, "runtime", OperatingSystem.IsWindows() ? "node.exe" : "node");
    await File.WriteAllTextAsync(flatNode, "");
    var flatLocation = BridgeLocation.Resolve([], flattened);
    Check(flatLocation.InstallRoot == flattened && flatLocation.Available && flatLocation.Node == flatNode, "使用桌面同目录的完整维护配套");
    Check(BridgeLocation.Resolve(["--install-root", directory], flattened).InstallRoot == directory, "显式路径优先于同目录配套");
    Check(BridgeLocation.Resolve(["--install-root", packaged], flattened).InstallRoot == packaged, "显式指定标准安装时不使用扁平配套");
    Directory.CreateDirectory(Path.Combine(flattened, "desktop"));
    Check(BridgeLocation.Resolve([], Path.Combine(flattened, "desktop")).InstallRoot == flattened, "标准桌面子目录仍使用上级配套");
    var updated = Path.Combine(directory, "新桌面版本");
    Directory.CreateDirectory(Path.Combine(updated, "maintenance"));
    var updatedEntry = Path.Combine(updated, "maintenance", "entry.js");
    await File.WriteAllTextAsync(updatedEntry, "");
    var updatedLocation = BridgeLocation.Resolve(["--install-root", packaged], updated);
    Check(updatedLocation.InstallRoot == packaged && updatedLocation.Node == Path.Combine(packaged, "runtime", OperatingSystem.IsWindows() ? "node.exe" : "node") && updatedLocation.Entry == updatedEntry, "桌面更新使用同版维护入口并保留 MSI 安装根和 Node");
    Check(BridgeLocation.Resolve(["--install-root", packaged, "--entry", fixture], updated).Entry == fixture, "显式维护入口仍优先于桌面自带配套");
    var scope = Guid.NewGuid().ToString();
    using (var primary = new SingleInstance(scope))
    using (var secondary = new SingleInstance(scope))
    using (var isolated = new SingleInstance(scope + "-isolated"))
    {
        Check(primary.IsPrimary && !secondary.IsPrimary && isolated.IsPrimary, "同作用域单实例及不同作用域隔离");
        var shown = new TaskCompletionSource(); var closed = new TaskCompletionSource(); var activations = 0;
        var listener = primary.ListenAsync(close => { if (close) closed.TrySetResult(); else { activations++; shown.TrySetResult(); } });
        Check(await secondary.NotifyAsync(activate: false) == Environment.ProcessId && activations == 0, "重复托盘启动只确认存活，不弹出主窗口");
        Check(await secondary.NotifyAsync() == Environment.ProcessId, "返回当前桌面进程凭证");
        await shown.Task.WaitAsync(TimeSpan.FromSeconds(3));
        await secondary.NotifyAsync(true);
        await closed.Task.WaitAsync(TimeSpan.FromSeconds(3));
        primary.Dispose(); await listener.WaitAsync(TimeSpan.FromSeconds(3));
    }
    Console.WriteLine("通过：26 项 CLI、路径与单实例通信验证。");
}
finally { Directory.Delete(directory, true); }

static void Check(bool condition, string label) { if (!condition) throw new Exception(label); }
static async Task Fails(Func<Task<JsonObject>> action, params string[] expected)
{
    try { await action(); }
    catch (Exception error) when (expected.All(error.Message.Contains)) { return; }
    throw new Exception("未观察到预期失败：" + string.Join("、", expected));
}
