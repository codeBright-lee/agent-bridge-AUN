using AgentBridge.Desktop;
using Avalonia.Controls;
using Avalonia.Interactivity;
using Avalonia.Input.Platform;
using Avalonia.Threading;
using Avalonia.VisualTree;
using System.Reflection;
using System.Text.Json.Nodes;

internal static class DesktopInspectionUiTests
{
    public static async Task<int> VerifyAsync(string node)
    {
        var root = Path.Combine(Path.GetTempPath(), "bridge-inspection-ui-" + Guid.NewGuid());
        Directory.CreateDirectory(root);
        MainWindow? window = null;
        var passed = 0;
        void Check(bool condition, string name) { if (!condition) throw new Exception(name); passed++; }
        try
        {
            var entry = Path.Combine(root, "fixture.cjs");
            await File.WriteAllTextAsync(entry, """
const fs=require('node:fs'),path=require('node:path');
const op=process.argv.at(-1),input=JSON.parse(fs.readFileSync(0,'utf8'));
fs.appendFileSync(path.join(__dirname,'commands.jsonl'),JSON.stringify({op,input})+'\n');
const runId='11111111-1111-4111-8111-111111111111';
let data={};
if(op==='status')data={agents:[]};
if(op==='chat-list'||op==='friends-status')data={agents:[]};
if(op==='inspection-status')data={root:__dirname,enabled:true,time:'10:00',report:{runId,startedAt:1000,finishedAt:2000,error:'批次工作进程失败',agents:[]}};
if(op==='inspection-list'){
 if(fs.existsSync(path.join(__dirname,'fail'))){console.log(JSON.stringify({protocolVersion:1,ok:false,message:'历史暂不可读'}));return;}
 data={root:__dirname,runs:[{runId,startedAt:1000,finishedAt:2000,counts:{passed:1,wrong:2,error:1,timeout:1,unknown:1,pending:3},error:'批次失败',reportPath:path.join(__dirname,'report.json')}],page:input.page,pageSize:20,total:21,hasNext:input.page===1};
}
if(op==='inspection-read')data={root:__dirname,reportPath:path.join(__dirname,'report.json'),workerLogPath:path.join(__dirname,'worker-stderr.log'),runDirectory:__dirname,report:{runId,startedAt:1000,finishedAt:2000,error:'批次失败',truncated:true,agents:[{aid:'doubao.agentid.cn',label:'豆包',status:'error',question:'测试问题',expected:'预期答案',reply:'实际回复',error:'目标错误',threadId:'thread-one',batchId:'batch-one'}]}};
console.log(JSON.stringify({protocolVersion:1,ok:true,data}));
""");
            window = new MainWindow(new BridgeLocation(root, node, entry));
            ((DispatcherTimer)Field(window, "refresh")!).Stop();
            window.Show(); await IdleAsync(window);
            await (Task)Invoke(window, "LoadServiceSettingsAsync")!;
            Check(Control<StackPanel>(window, "InspectionResults").GetVisualDescendants().OfType<TextBlock>().Any(text => text.Text?.Contains("批次工作进程失败") == true), "零目标批次也显示批次级错误");
            var rows = Control<StackPanel>(window, "InspectionHistoryRows");
            Check(rows.Children.Count == 1 && Control<TextBlock>(window, "InspectionHistoryPageText").Text?.Contains("21") == true, "历史显示批次与分页总数");
            Check(!Control<Button>(window, "InspectionHistoryPreviousButton").IsEnabled && Control<Button>(window, "InspectionHistoryNextButton").IsEnabled, "第一页只允许下一页");
            Check(Control<Button>(window, "InspectionHistoryOpenButton").IsEnabled && Field(window, "inspectionHistoryRoot")?.ToString() == root, "打开日志目录使用巡检历史根目录，不依赖后台日志路径");
            Check(rows.GetVisualDescendants().OfType<SelectableTextBlock>().Any(text => text.Text?.Contains("不符 2") == true && text.Text.Contains("等待 3")), "历史摘要显示回答不符与等待项");
            var first = rows.Children[0];
            await (Task)Invoke(window, "LoadInspectionHistoryAsync", 1)!;
            Check(ReferenceEquals(first, rows.Children[0]), "历史不变时保留原控件");
            Control<Button>(window, "InspectionHistoryNextButton").RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            await IdleAsync(window);
            Check(Control<TextBlock>(window, "InspectionHistoryPageText").Text?.Contains("第 2 页") == true && !Control<Button>(window, "InspectionHistoryNextButton").IsEnabled, "下一页使用对应页码");
            await (Task)Invoke(window, "LoadServiceSettingsAsync")!;
            Check(Control<TextBlock>(window, "InspectionHistoryPageText").Text?.Contains("第 2 页") == true, "后台刷新保留当前历史页码");
            var beforeRefresh = File.ReadAllLines(Path.Combine(root, "commands.jsonl")).Length;
            Control<Button>(window, "InspectionRefreshButton").RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            await IdleAsync(window);
            Check(File.ReadAllLines(Path.Combine(root, "commands.jsonl")).Skip(beforeRefresh).Select(line => JsonNode.Parse(line)!["op"]!.GetValue<string>()).Contains("inspection-list"), "刷新结果同时刷新历史");
            await File.WriteAllTextAsync(Path.Combine(root, "fail"), "失败");
            await (Task)Invoke(window, "LoadInspectionHistoryAsync", 1)!;
            Check(ReferenceEquals(first, rows.Children[0]) && Control<TextBlock>(window, "InspectionHistoryStatus").Text?.Contains("历史暂不可读") == true, "读取失败保留旧历史及真实错误");
            var details = rows.GetVisualDescendants().OfType<Button>().Single(button => button.Content?.ToString() == "查看详情");
            details.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            for (var index = 0; index < 200 && !window.OwnedWindows.Any(); index++) await Task.Delay(10);
            var dialog = window.OwnedWindows.Single();
            var text = dialog.GetVisualDescendants().OfType<TextBox>().Single().Text ?? "";
            Check(new[] { "批次失败", "测试问题", "预期答案", "实际回复", "目标错误", "thread-one", "batch-one", "report.json", "截断" }.All(text.Contains), "详情包含错误、关联编号及完整日志位置");
            var copy = dialog.GetVisualDescendants().OfType<Button>().Single(button => button.Content?.ToString() == "复制全部");
            copy.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            for (var index = 0; index < 200 && copy.Content?.ToString() != "已复制"; index++) await Task.Delay(10);
            Check(copy.Content?.ToString() == "已复制" && await dialog.Clipboard!.TryGetTextAsync() == text, "复制全部保留详情全文与换行");
            Check(dialog.GetVisualDescendants().OfType<Button>().Any(button => button.Content?.ToString() == "打开原始日志"), "详情提供原始报告入口");
            dialog.Close(); await Task.Delay(20);
            var commands = File.ReadAllLines(Path.Combine(root, "commands.jsonl")).Select(line => JsonNode.Parse(line)!).ToArray();
            Check(commands.All(call => call["op"]!.GetValue<string>() is not ("inspection-run" or "inspection-tick" or "chat-send")), "查看日志不会启动巡检或发送消息");
            return passed;
        }
        finally { window?.Close(); Directory.Delete(root, true); }
    }

    private static T Control<T>(MainWindow window, string name) where T : Control => window.FindControl<T>(name) ?? throw new Exception("缺少控件：" + name);
    private static object? Field(object target, string name) => target.GetType().GetField(name, BindingFlags.NonPublic | BindingFlags.Instance)!.GetValue(target);
    private static object? Invoke(object target, string name, params object[] args) => target.GetType().GetMethod(name, BindingFlags.NonPublic | BindingFlags.Instance)!.Invoke(target, args);
    private static async Task IdleAsync(MainWindow window)
    {
        for (var index = 0; index < 1000 && ((bool)Field(window, "busy")! || Field(window, "inspectionHistoryLoading") is true); index++) await Task.Delay(10);
    }
}
