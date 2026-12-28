using AgentBridge.Desktop;
using Avalonia;
using Avalonia.Controls;
using Avalonia.Headless;
using Avalonia.Input.Platform;
using Avalonia.Interactivity;
using Avalonia.Threading;
using Avalonia.VisualTree;
using System.Reflection;
using System.Text.Json.Nodes;

internal static class DesktopCallsUiTests
{
    public static void Run(string node)
    {
        AppBuilder.Configure<TestApplication>().UseHeadless(new AvaloniaHeadlessPlatformOptions()).SetupWithoutStarting();
        using var stop = new CancellationTokenSource();
        Exception? failure = null;
        var passed = 0;
        Dispatcher.UIThread.Post(async () =>
        {
            try { passed = await VerifyAsync(node); }
            catch (Exception error) { failure = error; }
            finally { stop.Cancel(); }
        });
        Dispatcher.UIThread.MainLoop(stop.Token);
        if (failure is not null) throw new Exception("通话记录界面回归失败。", failure);
        Console.WriteLine($"通过：{passed} 项通话记录界面回归验证。");
    }

    public static async Task<int> VerifyAsync(string node)
    {
        var root = Path.Combine(Path.GetTempPath(), "bridge-calls-ui-" + Guid.NewGuid());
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
const input=JSON.parse(fs.readFileSync(0,'utf8')),op=process.argv.at(-1);
fs.appendFileSync(path.join(__dirname,'commands.jsonl'),JSON.stringify({op,input})+'\n');
let data={};
const first={id:'call-one',startedAt:'2026-12-22T02:00:00.000Z',endedAt:'2026-12-22T02:00:01.250Z',direction:'inbound',channel:'aun',pluginId:'codex',peerAid:'peer.agentid.cn',agentAid:'codex.agentid.cn',requestId:'request-one',threadId:'thread-one',sessionId:'session-one',status:'completed',durationMs:1250,requestPreview:'请求预览',responsePreview:'回复预览',requestTruncated:true,usage:{credits:0,originalCredits:5,source:'调用回执'}};
if(['status','ensure-running'].includes(op))data={installed:true,running:true,bridgeAid:'bridge.agentid.cn',ownerAid:'bridge.agentid.cn',agents:[]};
if(op==='scan')data={agents:[]};
if(op==='friends-status')data={agents:[]};
if(op==='calls-list'){
 if(fs.existsSync(path.join(__dirname,'fail'))){console.log(JSON.stringify({protocolVersion:1,ok:false,message:'后台暂不可用'}));return;}
 if(fs.existsSync(path.join(__dirname,'invalid'))){data={calls:[{id:'broken'}]};}
 else {
 const calls=input.page===2?[{...first,id:'last-call',direction:'local',peerAid:undefined,status:'failed',usage:{credits:2.5,source:'结构化结果'}}]:[first,{...first,id:'call-two',direction:'outbound',status:'running',durationMs:undefined,usage:undefined},{...first,id:'call-three',startedAt:Date.parse(first.startedAt),direction:'outbound',peerAid:undefined,status:'unknown',usage:{source:'未提供积分'}},{...first,id:'call-four',direction:'local',status:'waiting',durationMs:0,usage:undefined}];
 data={calls,page:input.page,pageSize:25,total:26,hasNext:input.page===1};
 if(fs.existsSync(path.join(__dirname,'empty')))data={calls:[],page:1,pageSize:25,total:0,hasNext:false};
 }
}
if(op==='calls-read'){
 if(fs.existsSync(path.join(__dirname,'detail-fail'))){console.log(JSON.stringify({protocolVersion:1,ok:false,message:'详情暂不可用'}));return;}
 data={call:{...first,request:'完整请求\n第二行',response:'完整回复',error:'回复中的错误说明',attachments:[{filename:'附件.txt',contentType:'text/plain',sizeBytes:12}]}};
}
console.log(JSON.stringify({protocolVersion:1,ok:true,data}));
""");
            JsonObject[] Commands(string operation) => File.Exists(Path.Combine(root, "commands.jsonl"))
                ? File.ReadAllLines(Path.Combine(root, "commands.jsonl")).Select(line => JsonNode.Parse(line)!.AsObject()).Where(call => call["op"]!.GetValue<string>() == operation).ToArray() : [];
            window = new MainWindow(new BridgeLocation(root, node, entry));
            ((DispatcherTimer)Field(window, "refresh")!).Stop();
            var pages = Control<TabControl>(window, "Pages");
            var tabs = pages.Items.OfType<TabItem>().ToArray();
            Check(tabs.Take(4).Select(page => page.Header?.ToString()).SequenceEqual(new[] { "桥接身份", "桌面 Agent", "诊断与设置", "通话记录" })
                && tabs.Last() == Control<TabItem>(window, "FriendRequestsPage"), "好友申请与通话记录并列，不改变原有页签索引");
            Check(Commands("calls-list").Length == 0, "首次选中通话记录前不发起查询");
            window.Show(); await WaitAsync(window, "busy");
            pages.SelectedIndex = 3; await WaitAsync(window, "callsLoading");
            Check(Commands("calls-list").Single()["input"]!["page"]!.GetValue<int>() == 1, "首次进入通过维护 CLI 加载第一页");
            var rows = Control<StackPanel>(window, "CallRows");
            var grids = rows.Children.OfType<Grid>().ToArray();
            Check(grids.Length == 4 && window.FindControl<Grid>("CallsTableHeader") is not null, "每次调用显示一个表格行");
            TextBlock TableCell(Grid row, int column) => row.Children.OfType<TextBlock>().Single(cell => Grid.GetColumn(cell) == column);
            string Cell(Grid row, int column) => TableCell(row, column).Text ?? "";
            Check(grids.All(row => row.Background is not null) && grids[0].Background != grids[1].Background
                && grids[0].Background == grids[2].Background && grids[1].Background == grids[3].Background, "通话记录相邻行交替着色");
            var peerColor = TableCell(grids[0], 1).Background;
            var agentColor = TableCell(grids[0], 2).Background;
            Check(peerColor is not null && agentColor is not null && peerColor.ToString() != agentColor.ToString()
                && peerColor == TableCell(grids[1], 2).Background && agentColor == TableCell(grids[1], 1).Background
                && TableCell(grids[2], 2).Background is null, "同一身份跨列同色，不同身份区分，未记录身份不着色");
            Check(Cell(grids[0], 1) == "peer.agentid.cn" && Cell(grids[0], 2) == "codex.agentid.cn", "入站调用显示来源和目标");
            var localEndpoints = (ValueTuple<string, string>)typeof(MainWindow).GetMethod("CallEndpoints", BindingFlags.NonPublic | BindingFlags.Static)!.Invoke(null, [new JsonObject { ["direction"] = "local", ["pluginId"] = "manager", ["executionPluginId"] = "workbuddy" }])!;
            Check(localEndpoints.Item1 == "本机" && localEndpoints.Item2 == "workbuddy", "本地转发没有 AID 时仍显示实际执行插件");
            Check(Cell(grids[1], 1) == "codex.agentid.cn" && Cell(grids[1], 2) == "peer.agentid.cn", "出站调用按方向显示来源和目标");
            Check(Cell(grids[2], 2) == "未记录", "未知远端身份不会推测为完整路由");
            Check(Cell(grids[0], 3).Contains("请求预览") && Cell(grids[0], 4) == "回复预览", "列表显示请求和回复预览");
            Check(Cell(grids[0], 5) == "已完成" && Cell(grids[1], 5) == "进行中" && Cell(grids[2], 5) == "未知" && Cell(grids[3], 5) == "等待中", "显示中文调用状态");
            var localTime = DateTimeOffset.Parse("2026-12-22T02:00:00.000Z").ToLocalTime().ToString("yyyy-MM-dd HH:mm:ss");
            Check(Cell(grids[0], 0) == localTime && Cell(grids[2], 0) == localTime && Cell(grids[0], 6) == "1.25 秒" && Cell(grids[1], 6) == "—" && Cell(grids[3], 6) == "0 毫秒", "兼容字符串与毫秒时间戳，保留零耗时并区分缺失耗时");
            Check(Cell(grids[0], 7) == "0" && Cell(grids[1], 7) == "—" && Cell(grids[2], 7) == "—", "结构化零积分保留为零，缺失积分显示横线");
            Check(!Control<Button>(window, "CallsPreviousButton").IsEnabled && Control<Button>(window, "CallsNextButton").IsEnabled, "第一页仅允许向后翻页");
            Check(Control<TextBlock>(window, "CallsPageText").Text?.Contains("26") == true, "显示总记录数和分页信息");
            var firstRow = rows.Children[0];
            Control<Button>(window, "CallsRefreshButton").RaiseEvent(new RoutedEventArgs(Button.ClickEvent)); await WaitAsync(window, "callsLoading");
            Check(ReferenceEquals(firstRow, rows.Children[0]), "刷新结果不变时保留原表格行");
            var listsBefore = Commands("calls-list").Length;
            await (Task)window.GetType().GetMethod("BackgroundTickAsync", BindingFlags.NonPublic | BindingFlags.Instance)!.Invoke(window, null)!;
            Check(Commands("calls-list").Length == listsBefore, "空闲时钟不会周期性重画通话列表");
            Control<Button>(window, "CallsNextButton").RaiseEvent(new RoutedEventArgs(Button.ClickEvent)); await WaitAsync(window, "callsLoading");
            Check(Commands("calls-list").Last()["input"]!["page"]!.GetValue<int>() == 2 && rows.Children.OfType<Grid>().Count() == 1, "下一页查询对应页码并替换表格");
            var last = rows.Children.OfType<Grid>().Single();
            Check(Cell(last, 1) == "本机" && Cell(last, 5) == "失败" && Cell(last, 7) == "2.5", "本机调用显示本机来源、失败和结构化积分");
            Check(Control<Button>(window, "CallsPreviousButton").IsEnabled && !Control<Button>(window, "CallsNextButton").IsEnabled, "末页关闭下一页并允许返回");
            Control<Button>(window, "CallsPreviousButton").RaiseEvent(new RoutedEventArgs(Button.ClickEvent)); await WaitAsync(window, "callsLoading");
            Check(Commands("calls-list").Last()["input"]!["page"]!.GetValue<int>() == 1 && rows.Children.OfType<Grid>().Count() == 4, "上一页恢复第一页");
            firstRow = rows.Children[0];
            await File.WriteAllTextAsync(Path.Combine(root, "fail"), "");
            Control<Button>(window, "CallsRefreshButton").RaiseEvent(new RoutedEventArgs(Button.ClickEvent)); await WaitAsync(window, "callsLoading");
            Check(ReferenceEquals(firstRow, rows.Children[0]) && Control<TextBlock>(window, "CallsStatus").Text!.Contains("后台暂不可用"), "读取失败保留已有记录并显示原因");
            Check(Control<Button>(window, "CallsRefreshButton").IsEnabled, "读取失败后可再次刷新");
            File.Delete(Path.Combine(root, "fail"));
            await File.WriteAllTextAsync(Path.Combine(root, "invalid"), "");
            Control<Button>(window, "CallsRefreshButton").RaiseEvent(new RoutedEventArgs(Button.ClickEvent)); await WaitAsync(window, "callsLoading");
            Check(ReferenceEquals(firstRow, rows.Children[0]) && Control<TextBlock>(window, "CallsStatus").Text!.Contains("无效"), "协议数据不完整时保留旧记录并报告错误");
            File.Delete(Path.Combine(root, "invalid"));
            Control<Button>(window, "CallsRefreshButton").RaiseEvent(new RoutedEventArgs(Button.ClickEvent)); await WaitAsync(window, "callsLoading");
            Check(!Control<TextBlock>(window, "CallsStatus").Text!.Contains("失败"), "恢复读取后清除错误提示");
            var detail = rows.Children.OfType<Grid>().First().Children.OfType<Button>().Single();
            detail.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            for (var i = 0; i < 500 && !window.OwnedWindows.Any(); i++) await Task.Delay(10);
            var dialog = window.OwnedWindows.Single();
            Check(Commands("calls-read").Single()["input"]!["id"]!.GetValue<string>() == "call-one", "详情按调用 ID 单独读取完整记录");
            var boxes = dialog.GetVisualDescendants().OfType<TextBox>().ToArray();
            var detailText = string.Join("\n", boxes.Select(box => box.Text));
            Check(boxes.Length > 0 && boxes.All(box => box.IsReadOnly) && detailText.Contains("完整请求\n第二行") && detailText.Contains("完整回复"), "详情以可选择复制的只读文本显示完整请求和回复");
            Check(detailText.Contains("附件.txt") && detailText.Contains("text/plain") && detailText.Contains("12") && detailText.Contains("回复中的错误说明"), "详情显示附件元数据和错误信息");
            Check(detailText.Contains("原始积分：5") && detailText.Contains("调用回执") && detailText.Contains("request-one") && detailText.Contains("thread-one") && detailText.Contains("session-one"), "详情显示积分来源、原始积分和关联标识");
            Check(detailText.Contains("截断"), "详情标识后台记录中的内容截断");
            var copy = dialog.GetVisualDescendants().OfType<Button>().Single(button => button.Content?.ToString() == "复制全部");
            copy.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            for (var i = 0; i < 500 && copy.Content?.ToString() != "已复制"; i++) await Task.Delay(10);
            Check(copy.Content?.ToString() == "已复制" && await dialog.Clipboard!.TryGetTextAsync() == detailText, "复制全部保留详情全文与换行");
            dialog.Close();
            await WaitAsync(window, "callDetailLoading");
            await File.WriteAllTextAsync(Path.Combine(root, "detail-fail"), "");
            detail.RaiseEvent(new RoutedEventArgs(Button.ClickEvent)); await WaitAsync(window, "callDetailLoading");
            Check(!window.OwnedWindows.Any() && Control<TextBlock>(window, "CallsStatus").Text!.Contains("详情暂不可用") && detail.IsEnabled, "详情读取失败显示原因并允许重试");
            await File.WriteAllTextAsync(Path.Combine(root, "empty"), "");
            Control<Button>(window, "CallsRefreshButton").RaiseEvent(new RoutedEventArgs(Button.ClickEvent)); await WaitAsync(window, "callsLoading");
            Check(!rows.Children.OfType<Grid>().Any() && rows.Children.OfType<TextBlock>().Single().Text == "暂无通话记录。", "空记录替换旧表格并显示说明");
            Check(!Control<Button>(window, "CallsPreviousButton").IsEnabled && !Control<Button>(window, "CallsNextButton").IsEnabled && Control<TextBlock>(window, "CallsPageText").Text!.Contains("共 0 条"), "空记录页显示零条并禁用翻页");
            return passed;
        }
        finally
        {
            if (window is not null) { foreach (var dialog in window.OwnedWindows.ToArray()) dialog.Close(); window.Close(); }
            Environment.SetEnvironmentVariable("AGENT_BRIDGE_STATE_DIR", previous);
            Directory.Delete(root, true);
        }
    }

    private static T Control<T>(MainWindow window, string name) where T : Control => window.FindControl<T>(name) ?? throw new Exception("缺少通话记录控件：" + name);
    private static object? Field(object target, string name) => target.GetType().GetField(name, BindingFlags.NonPublic | BindingFlags.Instance)?.GetValue(target);
    private static async Task WaitAsync(MainWindow window, string field)
    {
        for (var i = 0; i < 1000 && Field(window, field) is true; i++) await Task.Delay(10);
        if (Field(window, field) is true) throw new Exception("通话记录操作超时：" + field);
    }
    private sealed class TestApplication : Application { }
}
