using AgentBridge.Desktop;
using Avalonia.Controls;
using Avalonia.Interactivity;
using Avalonia.Threading;
using System.Reflection;
using System.Text.Json.Nodes;

internal static class DesktopTableUiTests
{
    public static async Task<int> VerifyAsync(string node)
    {
        var root = Path.Combine(Path.GetTempPath(), "bridge-table-" + Guid.NewGuid());
        Directory.CreateDirectory(root);
        var previous = Environment.GetEnvironmentVariable("AGENT_BRIDGE_STATE_DIR");
        Environment.SetEnvironmentVariable("AGENT_BRIDGE_STATE_DIR", root);
        MainWindow? window = null;
        var passed = 0;
        void Check(bool condition, string name) { if (!condition) throw new Exception(name); passed++; }
        try
        {
            var entry = Path.Combine(root, "fixture.cjs");
            await File.WriteAllTextAsync(entry, """
const fs=require('node:fs'),path=require('node:path');
const file=path.join(__dirname,'state.json'),calls=path.join(__dirname,'calls.jsonl');
const state=JSON.parse(fs.readFileSync(file,'utf8')),op=process.argv.at(-1),input=JSON.parse(fs.readFileSync(0,'utf8'));
fs.appendFileSync(calls,JSON.stringify({op,input})+'\n');
let data={};
if(['status','ensure-running'].includes(op))data={installed:true,running:true,bindingsAvailable:true,bridgeAid:'bridge.agentid.cn',ownerAid:'bridge.agentid.cn',agents:state.agents,task:state.task};
if(op==='scan')data={agents:state.agents};
if(op==='agent-unbind'){
 if(state.fail){console.log(JSON.stringify({protocolVersion:1,ok:false,message:'解除关联失败，请核对'}));return;}
 state.agents[0].bound=false;data={pluginId:input.pluginId,aids:input.aids};
}
if(op==='network-revoke'){state.peers=(state.peers??['phone-one.agentid.cn','phone-two.agentid.cn']).filter(aid=>aid!==input.peerAid);data={available:true,running:true,enabled:true,state:'ready',allowedPeers:state.peers};}
if(['onboard','agent-connect','agent-test'].includes(op)){state.task={id:'11111111-1111-4111-8111-111111111111',operation:op,status:'running',steps:[]};data={task:state.task};}
if(op==='task')data={task:state.task};
fs.writeFileSync(file,JSON.stringify(state));
console.log(JSON.stringify({protocolVersion:1,ok:true,data}));
""");
            var stateFile = Path.Combine(root, "state.json");
            var state = new JsonObject { ["agents"] = new JsonArray
            {
                new JsonObject { ["id"] = "doubao", ["label"] = "豆包", ["bound"] = true, ["detected"] = true, ["aid"] = "doubao.agentid.cn", ["aids"] = new JsonArray("doubao.agentid.cn") },
                new JsonObject { ["id"] = "dsh", ["label"] = "DSH", ["bound"] = false, ["detected"] = true, ["identityPrepared"] = true, ["aid"] = "dsh-abc123.agentid.cn" },
                new JsonObject { ["id"] = "workbuddy", ["label"] = "WorkBuddy", ["bound"] = true, ["detected"] = true, ["aid"] = "wb12345.agentid.cn", ["connectionStatus"] = "unavailable", ["connectionError"] = "CDP 不可用", ["testPassed"] = false },
                new JsonObject { ["id"] = "qwenwork", ["label"] = "千问", ["bound"] = false, ["detected"] = false }
            }};
            async Task Save() => await File.WriteAllTextAsync(stateFile, state.ToJsonString());
            int Calls(string op) => File.ReadAllLines(Path.Combine(root, "calls.jsonl")).Count(line => JsonNode.Parse(line)?["op"]?.GetValue<string>() == op);
            await Save();
            window = new MainWindow(new BridgeLocation(root, node, entry));
            ((DispatcherTimer)Field(window, "refresh")!).Stop();
            await window.RefreshAsync();
            var reading = window.RefreshAsync();
            var remainedEnabled = Control<Button>(window, "PrepareButton").IsEnabled;
            await reading;
            Check(remainedEnabled, "只读状态查询期间不禁用整页按钮，避免周期性灰闪");
            var network = new JsonObject { ["available"] = true, ["running"] = true, ["enabled"] = true, ["state"] = "ready", ["allowedPeers"] = new JsonArray("phone-one.agentid.cn", "phone-two.agentid.cn") };
            Invoke(window, "ApplyNetworkStatus", network);
            var peers = Control<StackPanel>(window, "NetworkPeers");
            Check(peers.Children.OfType<Grid>().Count() == 2, "多个授权手机分别显示列表行");
            var firstPeer = peers.Children[0];
            Invoke(window, "ApplyNetworkStatus", network.DeepClone().AsObject());
            Check(ReferenceEquals(firstPeer, peers.Children[0]), "授权内容未变化时保留原列表控件");
            Check(Control<TextBlock>(window, "NetworkPeersSummary").Text?.Contains("2") == true, "显示授权手机数量与可继续添加说明");
            peers.Children.OfType<Grid>().First().Children.OfType<Button>().Single().RaiseEvent(new RoutedEventArgs(Button.ClickEvent)); await WaitAsync(window);
            Check(peers.Children.OfType<Grid>().Count() == 1 && peers.Children.OfType<Grid>().Single().Children.OfType<SelectableTextBlock>().Single().Text == "phone-two.agentid.cn", "撤销一台手机保留另一台授权");
            var inspection = new JsonObject { ["report"] = new JsonObject { ["runId"] = "sample", ["agents"] = new JsonArray() } };
            Invoke(window, "ApplyInspectionStatus", inspection, false);
            var reports = Control<StackPanel>(window, "InspectionResults"); var firstReport = reports.Children[0];
            Invoke(window, "ApplyInspectionStatus", inspection.DeepClone().AsObject(), false);
            Check(ReferenceEquals(firstReport, reports.Children[0]), "巡检结果不变时不重建控件");
            var friends = new JsonObject { ["agents"] = new JsonArray(new JsonObject
            {
                ["aid"] = "doubao.agentid.cn", ["ownerAid"] = "bridge.agentid.cn", ["allowedAids"] = new JsonArray(), ["deniedAids"] = new JsonArray(), ["requests"] = new JsonArray()
            }) };
            Invoke(window, "ApplyFriendsStatus", friends);
            var rows = Control<StackPanel>(window, "FriendRows"); var firstFriend = rows.Children[0];
            Invoke(window, "ApplyFriendsStatus", friends.DeepClone().AsObject());
            Check(ReferenceEquals(firstFriend, rows.Children[0]), "好友通知检测结果不变时不重建列表");
            await window.ScanAsync();
            var agentRows = Control<StackPanel>(window, "AgentRows");
            Check(agentRows.Children.OfType<Grid>().Count() == 3 && window.FindControl<Grid>("AgentTableHeader") is not null, "桌面 Agent 表格显示已发现程序和待重连的已关联程序");
            var selected = agentRows.Children.OfType<Grid>().Select(row => row.Children.OfType<CheckBox>().Single()).ToArray();
            Check(selected[0].IsChecked == true && selected[0].IsEnabled && selected[1].IsChecked != true, "已关联勾选保持可操作，未关联不勾选");
            var pendingRow = agentRows.Children.OfType<Grid>().Last();
            Check(pendingRow.Children.OfType<TextBlock>().Any(item => item.Text?.Contains("连接待处理") == true), "未发现但已关联的 Agent 显示 CDP 连接待处理状态");
            var pendingControls = pendingRow.Children.OfType<StackPanel>().Last().Children;
            Check(pendingControls.OfType<CheckBox>().Single().IsChecked == true, "待连接项默认勾选重启");
            Check(!pendingControls.OfType<Button>().Single(button => button.Content?.ToString() == "单独测试消息连通性").IsEnabled, "连接前禁止消息测试");
            Check(Calls("agent-connect") == 0 && Calls("agent-test") == 0, "扫描不自动重启或发送测试消息");
            var preparedRow = agentRows.Children.OfType<Grid>().ElementAt(1);
            Check(preparedRow.Children.OfType<TextBlock>().Any(item => item.Text?.Contains("已创建 AID") == true), "预创建 AID 行显示待关联状态");
            Check(preparedRow.Children.OfType<StackPanel>().Last().Children.OfType<Button>().Any(button => button.Content?.ToString() == "关联并连接"), "预创建 AID 提供单独关联入口");
            state["fail"] = true; await Save();
            selected[0].IsChecked = false; selected[0].RaiseEvent(new RoutedEventArgs(Button.ClickEvent)); await WaitAsync(window);
            Check(selected[0].IsChecked == true && Calls("agent-unbind") == 1, "解除失败恢复后端真实勾选状态");
            state["fail"] = false; await Save();
            selected[0].IsChecked = false; selected[0].RaiseEvent(new RoutedEventArgs(Button.ClickEvent)); await WaitAsync(window);
            Check(selected[0].IsChecked == false && selected[0].IsEnabled && Calls("agent-unbind") == 2, "取消勾选可以解除关联");
            selected[0].IsChecked = true; selected[0].RaiseEvent(new RoutedEventArgs(Button.ClickEvent)); await WaitAsync(window);
            Check(Calls("onboard") == 1 && Control<TabControl>(window, "Pages").SelectedIndex == 1, "用户明确勾选关联后提交任务并留在关联表格");
            state = JsonNode.Parse(await File.ReadAllTextAsync(stateFile))!.AsObject();
            state["agents"]![0]!["bound"] = true; state["task"]!["status"] = "completed"; await Save(); await window.RefreshAsync();
            Set(window, "lastFriendsRefresh", DateTime.UtcNow); Set(window, "lastInspectionTick", DateTime.UtcNow); Set(window, "lastServiceRefresh", DateTime.UtcNow);
            var before = Calls("status");
            await (Task)Invoke(window, "BackgroundTickAsync")!;
            Check(Calls("status") == before, "空闲时钟不轮询和刷新整页状态");
            state["agents"]![2]!["detected"] = true; await Save(); await window.ScanAsync();
            var discoveredRows = agentRows.Children.OfType<Grid>().ToArray();
            Check(discoveredRows.Length == 3 && discoveredRows[2].Children.OfType<CheckBox>().Single().IsChecked == true, "重新扫描发现原隐藏程序后显示并保留真实关联状态");
            foreach (var agent in state["agents"]!.AsArray().OfType<JsonObject>()) agent["detected"] = false;
            await Save(); await window.ScanAsync();
            Check(agentRows.Children.OfType<Grid>().Count() == 0 && agentRows.Children.OfType<TextBlock>().Any(item => item.Text?.Contains("当前未发现") == true), "重新扫描未发现程序时从列表移除已卸载 Agent");
            state["agents"]![2]!["detected"] = true; await Save(); await window.ScanAsync();
            window.Show(); await Task.Delay(30); await WaitAsync(window);
            var reconnect = (Task)Invoke(window, "ReconnectAgentsAsync", (object)new[] { "workbuddy" })!;
            var dialog = window.OwnedWindows.Single();
            Check(Calls("agent-connect") == 0, "点击重连先打开确认框，不立即结束桌面进程");
            ((StackPanel)((StackPanel)dialog.Content!).Children.Last()).Children.OfType<Button>().First().RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            await reconnect;
            Check(Calls("agent-connect") == 0, "取消重启后不提交连接操作");
            reconnect = (Task)Invoke(window, "ReconnectAgentsAsync", (object)new[] { "workbuddy" })!;
            dialog = window.OwnedWindows.Single();
            ((StackPanel)((StackPanel)dialog.Content!).Children.Last()).Children.OfType<Button>().Last().RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            await reconnect;
            Check(Calls("agent-connect") == 1 && Control<TabControl>(window, "Pages").SelectedIndex == 1, "确认重启后仅提交一次，留在桌面 Agent 页查看进度");
            state = JsonNode.Parse(await File.ReadAllTextAsync(stateFile))!.AsObject();
            state["task"]!["status"] = "completed"; state["agents"]![2]!["connectionStatus"] = "ready";
            await Save(); await window.RefreshAsync();
            var test = agentRows.Children.OfType<Grid>().Last().Children.OfType<StackPanel>().Last().Children.OfType<Button>().Single(button => button.Content?.ToString() == "单独测试消息连通性");
            Check(test.IsEnabled && Calls("agent-test") == 0, "重连结束刷新实际连接状态，允许单独测试且不自动发消息");
            test.RaiseEvent(new RoutedEventArgs(Button.ClickEvent)); await WaitAsync(window);
            Check(Calls("agent-test") == 1 && Control<TabControl>(window, "Pages").SelectedIndex == 1, "消息测试单独提交并留在桌面 Agent 页");
            state = JsonNode.Parse(await File.ReadAllTextAsync(stateFile))!.AsObject();
            state["task"]!["status"] = "completed"; state["agents"]![1]!["detected"] = true;
            await Save(); await window.RefreshAsync(); await window.ScanAsync();
            var onboardBefore = Calls("onboard");
            var later = (Task)Invoke(window, "AssociatePreparedAgentAsync", "dsh")!;
            dialog = window.OwnedWindows.Single();
            Check(Calls("onboard") == onboardBefore, "稍后关联先确认重启，不立即执行");
            ((StackPanel)((StackPanel)dialog.Content!).Children.Last()).Children.OfType<Button>().First().RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            await later;
            Check(Calls("onboard") == onboardBefore, "取消稍后关联保留原 AID 和任务");
            later = (Task)Invoke(window, "AssociatePreparedAgentAsync", "dsh")!; dialog = window.OwnedWindows.Single();
            ((StackPanel)((StackPanel)dialog.Content!).Children.Last()).Children.OfType<Button>().Last().RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            await later;
            var associated = File.ReadAllLines(Path.Combine(root, "calls.jsonl")).Select(line => JsonNode.Parse(line)!).Last(call => call["op"]!.GetValue<string>() == "onboard")["input"]!;
            Check(associated["agents"]!["dsh"]!["aid"]!.GetValue<string>() == "dsh-abc123.agentid.cn" && !associated["noDesktopRestart"]!.GetValue<bool>(), "稍后确认复用安装时 AID 并允许按需重启");
            return passed;
        }
        finally { window?.Close(); Environment.SetEnvironmentVariable("AGENT_BRIDGE_STATE_DIR", previous); Directory.Delete(root, true); }
    }
    private static T Control<T>(MainWindow window, string name) where T : Control => window.FindControl<T>(name) ?? throw new Exception("缺少控件：" + name);
    private static object? Field(object target, string name) => target.GetType().GetField(name, BindingFlags.NonPublic | BindingFlags.Instance)!.GetValue(target);
    private static void Set(object target, string name, object value) => target.GetType().GetField(name, BindingFlags.NonPublic | BindingFlags.Instance)!.SetValue(target, value);
    private static object? Invoke(object target, string name, params object[] args) => target.GetType().GetMethod(name, BindingFlags.NonPublic | BindingFlags.Instance)!.Invoke(target, args);
    private static async Task WaitAsync(MainWindow window)
    {
        for (var i = 0; i < 1000 && (bool)Field(window, "busy")!; i++) await Task.Delay(10);
        if ((bool)Field(window, "busy")!) throw new Exception("表格操作超时。");
    }
}
