using AgentBridge.Desktop;
using Avalonia;
using Avalonia.Headless;
using Avalonia.Controls;
using Avalonia.Interactivity;
using Avalonia.Threading;
using Avalonia.VisualTree;
using System.Reflection;
using System.Text.Json.Nodes;

internal static class DesktopUiTests
{
    private static int passed;

    public static void Run(string node)
    {
        var builder = AppBuilder.Configure<TestApplication>();
        if (OperatingSystem.IsWindows()) builder.UsePlatformDetect();
        else builder.UseHeadless(new AvaloniaHeadlessPlatformOptions());
        builder.SetupWithoutStarting();
        using var stop = new CancellationTokenSource();
        Exception? failure = null;
        Dispatcher.UIThread.Post(async () =>
        {
            try { await VerifyAsync(node); }
            catch (Exception error) { failure = error; }
            finally { stop.Cancel(); }
        });
        Dispatcher.UIThread.MainLoop(stop.Token);
        if (failure is not null) throw new Exception("桌面界面回归失败。", failure);
        Console.WriteLine($"通过：{passed} 项桌面界面回归验证。");
    }

    private static async Task VerifyAsync(string node)
    {
        var root = Path.Combine(Path.GetTempPath(), "bridge-ui-" + Guid.NewGuid());
        Directory.CreateDirectory(root);
        var previousState = Environment.GetEnvironmentVariable("AGENT_BRIDGE_STATE_DIR");
        Environment.SetEnvironmentVariable("AGENT_BRIDGE_STATE_DIR", root);
        var windows = new List<MainWindow>();
        try
        {
            passed += await DesktopTableUiTests.VerifyAsync(node);
            var entry = Path.Combine(root, "桌面测试.cjs");
            await File.WriteAllTextAsync(entry, """
const fs=require('node:fs'),path=require('node:path');
const file=path.join(__dirname,'state.json'),calls=path.join(__dirname,'calls.jsonl');
const input=JSON.parse(fs.readFileSync(0,'utf8')),operation=process.argv.at(-1);
const state=JSON.parse(fs.readFileSync(file,'utf8'));
fs.appendFileSync(calls,JSON.stringify({operation,input})+'\n');
let data={};
const active=(kind)=>({id:'11111111-1111-4111-8111-111111111111',operation:kind,status:'running',message:'等待后台处理',steps:[]});
if(operation==='status')data={installed:true,running:true,supported:true,bridgeAid:state.bridgeAid,ownerAid:state.ownerAid,ownerEditable:state.ownerEditable??true,ownerTargetLocked:state.ownerTargetLocked??false,ownerRepair:state.ownerRepair,ownershipStatus:state.ownershipStatus??'consensus',bindingsAvailable:true,needsInitialization:state.needsInitialization??(!state.bridgeAid&&!state.ownerAid),agents:state.agents??[],task:state.task};
if(operation==='scan')data={agents:state.agents??[]};
if(operation==='setup'){state.task=active('setup');data={task:state.task};}
if(operation==='onboard'){state.task=active('onboard');data={task:state.task};}
if(operation==='owner-repair'){state.task={...active('owner-repair'),message:'已发送通知，等待 Owner 确认',operation_id:'operation-owner-123',notificationStatus:'已通知',steps:[{id:'repair',label:'归属修复',status:'running',detail:'等待确认 operation_id=operation-owner-123'}]};data={task:state.task};}
if(operation==='task')data={task:state.task};
fs.writeFileSync(file,JSON.stringify(state));
console.log(JSON.stringify({protocolVersion:1,ok:true,data}));
""");
            var statePath = Path.Combine(root, "state.json");
            async Task Save(JsonObject state) => await File.WriteAllTextAsync(statePath, state.ToJsonString());
            async Task<JsonObject> State() => JsonNode.Parse(await File.ReadAllTextAsync(statePath))!.AsObject();
            JsonObject[] Calls(string operation) => File.Exists(Path.Combine(root, "calls.jsonl"))
                ? File.ReadAllLines(Path.Combine(root, "calls.jsonl")).Select(line => JsonNode.Parse(line)!.AsObject()).Where(item => item["operation"]!.GetValue<string>() == operation).ToArray() : [];
            MainWindow Window(string install = "install")
            {
                Directory.CreateDirectory(Path.Combine(root, install));
                var window = new MainWindow(new BridgeLocation(Path.Combine(root, install), node, entry));
                ((DispatcherTimer)Field(window, "refresh")!).Stop(); windows.Add(window); return window;
            }
            await Save(new JsonObject
            {
                ["bridgeAid"] = "bridge.agentid.cn", ["ownerAid"] = "bridge.agentid.cn",
                ["agents"] = new JsonArray
                {
                    new JsonObject { ["id"] = "doubao", ["label"] = "豆包", ["bound"] = true, ["detected"] = false, ["aid"] = "doubao.agentid.cn" },
                    new JsonObject { ["id"] = "dsh", ["label"] = "DSH", ["bound"] = false, ["detected"] = true }
                }
            });
            var window = Window();
            Check(window.Title?.Contains("1.0.130") == true, "窗口标题显示实际桌面版本");
            await Click(window, "AboutClicked");
            var about = (Window?)Field(window, "aboutWindow");
            Check(about is not null && about.IsVisible, "主窗口关于入口打开版本窗口");
            var aboutText = string.Join("\n", about!.GetVisualDescendants().OfType<SelectableTextBlock>().Select(item => item.Text));
            Check(aboutText.Contains("1.0.130") && aboutText.Contains(window.GetType().Assembly.GetName().Name!) && aboutText.Contains(root), "关于显示程序集真实版本、程序名和安装路径");
            about!.Close();
            await window.RefreshAsync(); await window.ScanAsync();
            var selected = Control<StackPanel>(window, "AgentRows").Children.OfType<Grid>().Select(row => row.Children.OfType<CheckBox>().First()).ToArray();
            Check(selected[0].IsChecked == true, "已关联但未发现程序仍显示勾选");
            Check(selected[1].IsChecked != true, "未关联客户端不默认勾选");
            selected[1].IsChecked = true;
            await Click(window, "ConnectClicked");
            var onboard = Calls("onboard").Single()["input"]!["agents"]!.AsObject();
            Check(onboard.Count == 1 && onboard.ContainsKey("dsh"), "接入请求排除已关联客户端，避免作为新建重交");
            var current = await State(); current["task"]!["status"] = "completed"; await Save(current);
            await window.RefreshAsync();
            current = await State(); current["agents"]![1]!["bound"] = true; current["agents"]![1]!["aid"] = "dsh.agentid.cn"; await Save(current);
            await window.RefreshAsync();
            Check(selected[1].IsChecked == true && selected[1].IsEnabled, "状态刷新同步新建立的关联");
            await window.ScanAsync();
            selected = Control<StackPanel>(window, "AgentRows").Children.OfType<Grid>().Select(row => row.Children.OfType<CheckBox>().First()).ToArray();
            Check(selected.All(item => item.IsChecked == true), "重新扫描恢复后端关联的勾选状态");
            Control<TabControl>(window, "Pages").SelectedIndex = 0;
            for (var i = 0; i < 1000 && (bool)Field(window, "busy")!; i++) await Task.Delay(10);
            var target = Control<TextBox>(window, "OwnerRepairAid");
            target.Text = "owner-new.agentid.cn";
            await Task.Yield();
            current = await State(); current["ownerAid"] = "owner-live.agentid.cn"; current["ownershipStatus"] = "repair_pending"; await Save(current);
            await window.RefreshAsync();
            Check(target.Text == "owner-new.agentid.cn", "刷新不覆盖正在编辑的修复目标");
            Check(Control<TextBlock>(window, "IdentitySummary").Text!.Contains("owner-live.agentid.cn"), "第1页显示实时Owner");
            await Click(window, "OwnerRepairClicked");
            Check(Calls("owner-repair").Single()["input"]!["ownerAid"]!.GetValue<string>() == "owner-new.agentid.cn", "修复提交明确目标Owner");
            Check(Control<TabControl>(window, "Pages").SelectedIndex == 0, "归属修复保持在第1页");
            Check(Control<TextBox>(window, "IdentityProgress").Text!.Contains("operation-owner-123") && Control<TextBox>(window, "IdentityProgress").Text!.Contains("等待"), "第1页显示修复凭证与等待确认");
            current = await State(); current["ownerAid"] = "owner-new.agentid.cn"; current["ownershipStatus"] = "single_sided";
            current["ownerTargetLocked"] = true;
            current["ownerRepair"] = new JsonObject { ["ownerAid"] = "owner-new.agentid.cn", ["stage"] = "waiting", ["operationId"] = "operation-owner-123" }; await Save(current);
            target.Text = "other-owner.agentid.cn"; await Task.Yield(); await window.RefreshAsync();
            Check(target.IsReadOnly && target.Text == "owner-new.agentid.cn", "已有修复记录锁定原目标并覆盖过期草稿");
            var queried = Calls("task").Length;
            var repairResumed = Window(); await repairResumed.RefreshAsync();
            Check(repairResumed.HasActiveTask && Calls("task").Length == queried + 1 && Calls("owner-repair").Length == 1, "外部Owner声明未达共识时重新打开仍查询原任务");
            Check(Control<TextBox>(repairResumed, "OwnerRepairAid").IsReadOnly && Control<TextBox>(repairResumed, "OwnerRepairAid").Text == "owner-new.agentid.cn", "重新打开后沿用记录中的锁定目标");
            current = await State(); current.Remove("task"); await Save(current);
            var receiptOnly = Window(); await receiptOnly.RefreshAsync();
            Check(Control<TextBlock>(receiptOnly, "IdentitySummary").Text!.Contains("operation-owner-123") && Control<TextBlock>(receiptOnly, "IdentitySummary").Text!.Contains("等待"), "没有任务回执时仍显示原修复记录和操作凭证");
            current["task"] = new JsonObject { ["id"] = "11111111-1111-4111-8111-111111111111", ["operation"] = "owner-repair", ["status"] = "running", ["message"] = "等待 Owner 确认", ["steps"] = new JsonArray() }; await Save(current);
            current = await State(); current["task"]!["status"] = "failed"; await Save(current); await repairResumed.RefreshAsync();
            Check(Control<Button>(repairResumed, "OwnerRepairButton").IsEnabled && Control<Button>(repairResumed, "OwnerRepairButton").Content?.ToString() == "继续查询 Owner 修复", "任务停止后允许继续查询原修复");
            await Click(repairResumed, "OwnerRepairClicked");
            Check(Calls("owner-repair").Last()["input"]!["ownerAid"]!.GetValue<string>() == "owner-new.agentid.cn", "继续查询只提交记录中的原目标");
            current = await State(); current["ownerAid"] = "owner-new.agentid.cn"; current["task"]!["status"] = "completed"; current["task"]!["message"] = "Owner 修复成功"; await Save(current);
            await window.RefreshAsync();
            Check(Control<TextBox>(window, "IdentityProgress").Text!.Contains("修复成功"), "第1页直接显示修复完成");
            Check(Calls("onboard").Length == 1, "已有身份刷新绝不自动变更");

            await Save(new JsonObject { ["bridgeAid"] = "bridge.agentid.cn", ["ownerAid"] = "owner-existing.agentid.cn", ["ownerEditable"] = true, ["ownerTargetLocked"] = true });
            var confirmedOwner = Window("confirmed"); await confirmedOwner.RefreshAsync();
            Check(Control<TextBox>(confirmedOwner, "OwnerRepairAid").Text == "owner-existing.agentid.cn" && Control<TextBox>(confirmedOwner, "OwnerRepairAid").IsReadOnly, "没有修复记录的既有外部Owner只能核验同一目标");

            await Save(new JsonObject { ["needsInitialization"] = false });
            await confirmedOwner.RefreshAsync();
            Check(string.IsNullOrEmpty(Control<TextBox>(confirmedOwner, "BridgeAid").Text) && string.IsNullOrEmpty(Control<TextBox>(confirmedOwner, "OwnerAid").Text) && !Control<TextBox>(confirmedOwner, "BridgeAid").IsReadOnly, "后台明确解绑后清除旧身份展示并恢复手动输入");
            var unconfirmed = Window("unconfirmed"); await unconfirmed.RefreshAsync();
            Check(Calls("onboard").Length == 1, "后台未明确允许首次初始化时不自动提交");

            await Save(new JsonObject());
            var fresh = Window("fresh");
            var before = Calls("onboard").Length;
            await fresh.RefreshAsync();
            Check(Calls("onboard").Length == before + 1, "全新后台首次自动初始化");
            var automatic = Calls("onboard").Last()["input"]!.AsObject();
            Check(automatic["agents"]!.AsObject().Count == 0 && automatic["noDesktopRestart"]!.GetValue<bool>() && !automatic.ContainsKey("bridgeAid") && !automatic.ContainsKey("ownerAid"), "自动请求只初始化身份，不重启或接入Agent");
            await fresh.RefreshAsync();
            var resumed = Window("fresh"); await resumed.RefreshAsync();
            Check(Calls("onboard").Length == before + 1, "刷新和重启恢复任务，不重复提交");
            current = await State(); current.Remove("task"); await Save(current);
            var uncertain = Window("fresh"); await uncertain.RefreshAsync();
            Check(Calls("onboard").Length == before + 1, "丢失任务回执时保留提交意图，不自动重试");

            await Save(new JsonObject());
            var afterSetup = Window("setup");
            await Click(afterSetup, "PrepareClicked");
            current = await State(); current["task"]!["status"] = "completed"; current["task"]!["message"] = "后台准备完成"; await Save(current);
            before = Calls("onboard").Length;
            await afterSetup.RefreshAsync();
            Check(Calls("onboard").Length == before + 1, "后台准备完成自动继续身份初始化");
            Check(window.Title == "Agent Bridge 桌面 1.0.130", "统一用户可见桌面名称");
            passed += await DesktopFriendsUiTests.VerifyAsync(node);
        }
        finally
        {
            foreach (var window in windows)
            {
                window.Close();
            }
            Environment.SetEnvironmentVariable("AGENT_BRIDGE_STATE_DIR", previousState);
            Directory.Delete(root, true);
        }
    }

    private static T Control<T>(MainWindow window, string name) where T : Control => window.FindControl<T>(name) ?? throw new Exception("缺少界面控件：" + name);
    private static object? Field(object target, string name) => target.GetType().GetField(name, BindingFlags.NonPublic | BindingFlags.Instance)?.GetValue(target);
    private static async Task Click(MainWindow window, string name)
    {
        window.GetType().GetMethod(name, BindingFlags.NonPublic | BindingFlags.Instance)!.Invoke(window, [null, new RoutedEventArgs()]);
        for (var i = 0; i < 1000 && (bool)Field(window, "busy")!; i++) await Task.Delay(10);
        if ((bool)Field(window, "busy")!) throw new Exception("界面操作超时：" + name);
    }
    private static void Check(bool value, string label) { if (!value) throw new Exception(label); passed++; }
    private sealed class TestApplication : Application { }
}
