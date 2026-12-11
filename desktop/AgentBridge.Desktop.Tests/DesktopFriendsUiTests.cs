using AgentBridge.Desktop;
using Avalonia.Controls;
using Avalonia.Interactivity;
using Avalonia.LogicalTree;
using Avalonia.Threading;
using System.Reflection;
using System.Text.Json.Nodes;

internal static class DesktopFriendsUiTests
{
    public static async Task<int> VerifyAsync(string node)
    {
        var passed = 0;
        void Check(bool value, string label) { if (!value) throw new Exception(label); passed++; }
        var root = Path.Combine(Path.GetTempPath(), "bridge-friends-ui-" + Guid.NewGuid());
        Directory.CreateDirectory(root);
        var entry = Path.Combine(root, "好友界面.cjs");
        await File.WriteAllTextAsync(entry, """
const fs=require('node:fs'),path=require('node:path');
const file=path.join(__dirname,'state.json'),calls=path.join(__dirname,'calls.jsonl');
const state=JSON.parse(fs.readFileSync(file,'utf8')),input=JSON.parse(fs.readFileSync(0,'utf8')),operation=process.argv.at(-1);
fs.appendFileSync(calls,JSON.stringify({operation,input})+'\n');
if(state.fail){console.log(JSON.stringify({protocolVersion:1,ok:false,message:'好友名单暂时不可读取'}));process.exit(1);}
if(operation==='friends-decide'){
 const agent=state.agents.find(agent=>agent.aid===input.aid),request=agent?.requests.find(request=>request.id===input.requestId);
 if(!agent?.canApprove||!request)throw Error('审批目标不准确');
 request.state=input.decision==='approve'?'approved':'rejected';
 if(input.decision==='approve')agent.allowedAids.push(request.peer);
 fs.writeFileSync(file,JSON.stringify(state));
}
console.log(JSON.stringify({protocolVersion:1,ok:true,data:{agents:state.agents}}));
""");
        var window = new MainWindow(new BridgeLocation(root, node, entry));
        ((DispatcherTimer)Field(window, "refresh")!).Stop();
        var notices = new List<string>();
        var available = window.GetType().GetEvent("FriendRequestsAvailable");
        if (available is null) throw new Exception("好友待办通知事件尚未实现");
        Action<string> notified = notices.Add;
        available.AddEventHandler(window, notified);
        var statePath = Path.Combine(root, "state.json");
        async Task Save(JsonObject value) => await File.WriteAllTextAsync(statePath, value.ToJsonString());
        JsonObject Read() => JsonNode.Parse(File.ReadAllText(statePath))!.AsObject();
        JsonObject[] Calls(string operation) => File.ReadAllLines(Path.Combine(root, "calls.jsonl")).Select(line => JsonNode.Parse(line)!.AsObject()).Where(item => item["operation"]!.GetValue<string>() == operation).ToArray();
        JsonObject Request(string id, string peer, long expiry, string state = "pending") => new() { ["id"] = id, ["peer"] = peer, ["state"] = state, ["createdAt"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), ["expiresAt"] = expiry };
        var future = DateTimeOffset.UtcNow.AddHours(1).ToUnixTimeMilliseconds();
        try
        {
            await Save(new JsonObject { ["agents"] = new JsonArray
            {
                new JsonObject { ["aid"] = "agent-a.agentid.cn", ["pluginId"] = "doubao", ["label"] = "豆包", ["ownerAid"] = "owner-a.agentid.cn", ["canApprove"] = true, ["allowInternalContacts"] = true, ["allowExternalContacts"] = false, ["allowAllContacts"] = false,
                    ["allowedAids"] = new JsonArray("friend-a.agentid.cn"), ["deniedAids"] = new JsonArray("blocked-a.agentid.cn"),
                    ["requests"] = new JsonArray(Request("approve-a", "new-a.agentid.cn", future), Request("reject-a", "reject-a.agentid.cn", future), Request("expired-a", "expired-a.agentid.cn", 1), Request("done-a", "done-a.agentid.cn", future, "approved")) },
                new JsonObject { ["aid"] = "agent-b.agentid.cn", ["pluginId"] = "hermes", ["ownerAid"] = "owner-b.agentid.cn", ["canApprove"] = false, ["allowInternalContacts"] = true,
                    ["allowedAids"] = new JsonArray("friend-b.agentid.cn"), ["deniedAids"] = new JsonArray(), ["requests"] = new JsonArray(Request("foreign-b", "foreign-b.agentid.cn", future)) }
            } });
            await Invoke(window, "RefreshFriendsAsync");
            var rows = window.FindControl<StackPanel>("FriendRows")!;
            Check(rows.Children.OfType<Border>().Count() == 2, "好友分组来自已绑定身份而无需程序扫描");
            var text = string.Join("\n", rows.GetLogicalDescendants().OfType<TextBlock>().Select(item => item.Text));
            Check(text.Contains("agent-a.agentid.cn") && text.Contains("owner-a.agentid.cn") && text.Contains("friend-a.agentid.cn") && text.Contains("friend-b.agentid.cn"), "按Agent显示真实Owner与各自显式白名单");
            Check(text.Contains("同 Owner") && text.Contains("自动准入") && text.Contains("显式"), "内部自动准入与显式好友分开说明");
            Check(text.Contains("真实 Owner") && text.Contains("owner-b.agentid.cn"), "非本机Owner提示真实Owner客户端处理");
            var first = rows.Children.OfType<Border>().First();
            Check(first.GetLogicalDescendants().OfType<Button>().Count() == 4, "仅pending且未过期的两条申请显示审批按钮");
            var second = rows.Children.OfType<Border>().Last();
            Check(second.GetLogicalDescendants().OfType<Button>().All(button => !button.IsEnabled), "canApprove为false时不能审批");
            await Click(second.GetLogicalDescendants().OfType<Button>().First(), window);
            Check(Calls("friends-decide").Length == 0, "不可审批按钮即使收到点击事件也不提交");
            Check(notices.Count == 1, "收起时首次发现待办产生一次通知");
            await Invoke(window, "RefreshFriendsAsync");
            Check(notices.Count == 1, "重复刷新同一申请不反复通知");
            first = rows.Children.OfType<Border>().First();
            await Click(first.GetLogicalDescendants().OfType<Button>().First(button => button.Content?.ToString() == "同意"), window);
            var approved = Calls("friends-decide").Single()["input"]!.AsObject();
            Check(approved.Count == 3 && approved["aid"]!.GetValue<string>() == "agent-a.agentid.cn" && approved["requestId"]!.GetValue<string>() == "approve-a" && approved["decision"]!.GetValue<string>() == "approve", "批准仅提交准确Agent和申请凭证");
            first = rows.Children.OfType<Border>().First();
            await Click(first.GetLogicalDescendants().OfType<Button>().First(button => button.Content?.ToString() == "拒绝"), window);
            var rejected = Calls("friends-decide").Last()["input"]!.AsObject();
            Check(rejected["aid"]!.GetValue<string>() == "agent-a.agentid.cn" && rejected["requestId"]!.GetValue<string>() == "reject-a" && rejected["decision"]!.GetValue<string>() == "reject", "拒绝仅提交准确Agent和申请凭证");
            Check(rows.GetLogicalDescendants().OfType<TextBlock>().Any(item => item.Text?.Contains("new-a.agentid.cn") == true) && Read()["agents"]![1]!["allowedAids"]!.AsArray().Count == 1, "批准刷新对应Agent白名单并保留其他Agent");
            var state = Read(); state["agents"]![0]!["requests"]!.AsArray().Add(Request("new-hidden", "later.agentid.cn", future)); await Save(state);
            var polls = Calls("friends-status").Length;
            await Invoke(window, "RefreshFriendsIfNeededAsync");
            Check(Calls("friends-status").Length == polls, "15秒内不重复轮询");
            window.GetType().GetField("lastFriendsRefresh", BindingFlags.NonPublic | BindingFlags.Instance)!.SetValue(window, DateTime.MinValue);
            await Invoke(window, "RefreshFriendsIfNeededAsync");
            Check(Calls("friends-status").Length == polls + 1 && notices.Count == 2, "主窗隐藏时仍轮询并提示新申请");
            window.GetType().GetField("taskId", BindingFlags.NonPublic | BindingFlags.Instance)!.SetValue(window, "11111111-1111-4111-8111-111111111111");
            window.GetType().GetField("lastFriendsRefresh", BindingFlags.NonPublic | BindingFlags.Instance)!.SetValue(window, DateTime.MinValue);
            polls = Calls("friends-status").Length;
            await Invoke(window, "RefreshFriendsIfNeededAsync");
            Check(Calls("friends-status").Length == polls + 1 && !rows.IsEnabled, "后台维护任务等待期间仍只读轮询但不提交审批");
            window.GetType().GetField("taskId", BindingFlags.NonPublic | BindingFlags.Instance)!.SetValue(window, null);
            state = Read(); state["agents"]![0]!["requests"]!.AsArray().Add(Request("new-visible", "visible.agentid.cn", future)); await Save(state);
            window.Show();
            for (var attempt = 0; attempt < 1000 && (bool)Field(window, "busy")!; attempt++) await Task.Delay(10);
            await Invoke(window, "RefreshFriendsAsync");
            Check(notices.Count == 3, "窗口打开时新申请仍提供一次轻量提示");
            window.Hide(); await Invoke(window, "RefreshFriendsAsync");
            Check(notices.Count == 3, "已在窗口中出现的申请收起后不再次提示");
            state = Read(); state["agents"]!.AsArray().Add(new JsonObject { ["aid"] = "agent-unknown.agentid.cn", ["pluginId"] = "unknown", ["canApprove"] = false, ["error"] = "归属材料尚未核验", ["requests"] = new JsonArray() }); await Save(state);
            await Invoke(window, "RefreshFriendsAsync");
            var unknown = rows.Children.OfType<Border>().Last();
            text = string.Join("\n", unknown.GetLogicalDescendants().OfType<TextBlock>().Select(item => item.Text));
            Check(rows.Children.OfType<Border>().Count() == 3 && rows.IsEnabled && text.Contains("归属未知") && text.Contains("归属材料尚未核验") && !text.Contains("白名单：暂无") && !unknown.GetLogicalDescendants().OfType<Button>().Any(), "未知归属单独报错且不把未核验策略显示成空白名单");
            Check(rows.Children.OfType<Border>().First().GetLogicalDescendants().OfType<TextBlock>().Any(item => item.Text?.Contains("friend-a.agentid.cn") == true), "单个Agent归属错误不影响其他Agent名单");
            state = Read(); state["fail"] = true; await Save(state); await Invoke(window, "RefreshFriendsAsync");
            Check(window.FindControl<TextBlock>("FriendsStatus")!.Text!.Contains("失败") && rows.Children.OfType<Border>().Count() == 3 && !rows.IsEnabled, "读取失败明确报错且保留旧名单为不可操作状态");
            var opened = false;
            var noticeType = typeof(MainWindow).Assembly.GetType("AgentBridge.Desktop.FriendRequestNotification") ?? throw new Exception("好友非模态通知窗口尚未实现");
            var notification = (Window)Activator.CreateInstance(noticeType, "收到一条好友申请", (Action)(() => opened = true))!;
            Check(!notification.ShowActivated && !notification.ShowInTaskbar, "通知不抢焦点且不增加任务栏窗口");
            notification.Show();
            await Click(notification.GetLogicalDescendants().OfType<Button>().First(button => button.Content?.ToString() == "查看申请"), window);
            Check(opened && !notification.IsVisible, "通知查看按钮打开申请并关闭轻量提示");
            passed += await WindowsTrayTests.VerifyAsync(window);
        }
        finally { window.Close(); Directory.Delete(root, true); }
        return passed;
    }

    private static object? Field(object target, string name) => target.GetType().GetField(name, BindingFlags.NonPublic | BindingFlags.Instance)?.GetValue(target);
    private static Task Invoke(object target, string name) => (Task)(target.GetType().GetMethod(name, BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance)?.Invoke(target, null) ?? throw new Exception("缺少界面行为：" + name));
    private static async Task Click(Button button, MainWindow window)
    {
        button.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        for (var attempt = 0; attempt < 1000 && (bool)Field(window, "busy")!; attempt++) await Task.Delay(10);
        if ((bool)Field(window, "busy")!) throw new Exception("好友审批界面操作超时");
    }
}
