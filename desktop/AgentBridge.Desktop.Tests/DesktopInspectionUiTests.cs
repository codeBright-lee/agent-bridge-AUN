using AgentBridge.Desktop;
using Avalonia.Controls;
using Avalonia.Interactivity;
using Avalonia.Input;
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
const finished=fs.existsSync(path.join(__dirname,'finished')),watching=finished||fs.existsSync(path.join(__dirname,'running'));
let data={};
if(op==='status')data={agents:[]};
if(op==='chat-list'||op==='friends-status')data={agents:[]};
if(op==='inspection-status'||op==='inspection-tick')data={root:__dirname,enabled:true,time:'10:00',running:watching&&!finished,report:{runId,startedAt:1000,finishedAt:watching&&!finished?undefined:2000,error:'批次工作进程失败',agents:[]}};
if(op==='inspection-list'){
 if(fs.existsSync(path.join(__dirname,'fail'))){console.log(JSON.stringify({protocolVersion:1,ok:false,message:'历史暂不可读'}));return;}
 data={root:__dirname,runs:[{runId,startedAt:1000,finishedAt:2000,counts:watching?{passed:finished?1:0,pending:finished?0:1}:{passed:1,wrong:2,error:1,timeout:1,unknown:1,pending:3},error:'批次失败',reportPath:path.join(__dirname,'report.json')}],page:input.page,pageSize:20,total:21,hasNext:input.page===1};
}
if(op==='inspection-read')data={root:__dirname,reportPath:path.join(__dirname,'report.json'),workerLogPath:path.join(__dirname,'worker-stderr.log'),runDirectory:__dirname,report:{runId,startedAt:1000,finishedAt:2000,error:'批次失败',truncated:true,agents:[{aid:'doubao.agentid.cn',label:'豆包',status:'error',question:'测试问题',expected:'预期答案',reply:'实际回复',error:'目标错误',threadId:'thread-one',batchId:'batch-one'}]}};
console.log(JSON.stringify({protocolVersion:1,ok:true,data}));
""");
            window = new MainWindow(new BridgeLocation(root, node, entry));
            ((DispatcherTimer)Field(window, "refresh")!).Stop();
            window.Show(); await IdleAsync(window);
            await (Task)Invoke(window, "LoadServiceSettingsAsync")!;
            Check(Control<SelectableTextBlock>(window, "InspectionReportSummary").Text?.Contains("批次工作进程失败") == true, "零目标批次也显示批次级错误");
            var rows = Control<StackPanel>(window, "InspectionHistoryRows");
            Check(rows.Children.Count == 1 && Control<TextBlock>(window, "InspectionHistoryPageText").Text?.Contains("21") == true, "历史显示批次与分页总数");
            Check(!Control<Button>(window, "InspectionHistoryPreviousButton").IsEnabled && Control<Button>(window, "InspectionHistoryNextButton").IsEnabled, "第一页只允许下一页");
            Check(Control<Button>(window, "InspectionHistoryOpenButton").IsEnabled && Field(window, "inspectionHistoryRoot")?.ToString() == root, "打开日志目录使用巡检历史根目录，不依赖后台日志路径");
            var historyHeader = Control<Grid>(window, "InspectionHistoryTableHeader");
            Check(historyHeader.ColumnDefinitions.Count == 10 && new[] { "时间", "批次", "通过", "不符", "错误", "超时", "未知", "等待", "批次错误", "详情" }.All(label => historyHeader.Children.OfType<TextBlock>().Any(cell => cell.Text == label)), "巡检历史使用约定列的表格表头");
            var historyRow = rows.Children.OfType<Grid>().Single();
            Check(Cell(historyRow, 3) == "2" && Cell(historyRow, 7) == "3" && Cell(historyRow, 8) == "批次失败", "历史表格行显示回答不符、等待数和批次错误");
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
            var text = (dialog.GetVisualDescendants().OfType<TextBox>().Single().Text ?? "") + string.Join("\n", dialog.GetVisualDescendants().OfType<SelectableTextBlock>().Select(cell => cell.Text)) + string.Join("\n", dialog.GetVisualDescendants().OfType<Grid>().Select(row => ToolTip.GetTip(row)?.ToString()));
            Check(dialog.GetVisualDescendants().OfType<Grid>().Count(row => row.ColumnDefinitions.Count == 7) == 2, "巡检详情表头与结果行使用相同七列");
            Check(new[] { "批次失败", "测试问题", "预期答案", "实际回复", "目标错误", "thread-one", "batch-one", "report.json", "截断" }.All(text.Contains), "详情包含错误、关联编号及完整日志位置");
            var copy = dialog.GetVisualDescendants().OfType<Button>().Single(button => button.Content?.ToString() == "复制全部");
            copy.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            for (var index = 0; index < 200 && copy.Content?.ToString() != "已复制"; index++) await Task.Delay(10);
            Check(copy.Content?.ToString() == "已复制" && new[] { "批次失败", "测试问题", "预期答案", "实际回复", "目标错误", "thread-one", "batch-one", "report.json", "截断" }.All((await dialog.Clipboard!.TryGetTextAsync() ?? "").Contains), "复制全部保留详情全文与换行");
            Check(dialog.GetVisualDescendants().OfType<Button>().Any(button => button.Content?.ToString() == "打开原始日志"), "详情提供原始报告入口");
            dialog.Close(); await Task.Delay(20);
            var commands = File.ReadAllLines(Path.Combine(root, "commands.jsonl")).Select(line => JsonNode.Parse(line)!).ToArray();
            Check(commands.All(call => call["op"]!.GetValue<string>() is not ("inspection-run" or "inspection-tick" or "chat-send")), "查看日志不会启动巡检或发送消息");
            var latestReport = new JsonObject { ["runId"] = "latest-run", ["startedAt"] = 1000, ["finishedAt"] = 2000, ["agents"] = new JsonArray(new JsonObject
            {
                ["label"] = "豆包", ["aid"] = "doubao.agentid.cn", ["status"] = "wrong", ["question"] = "测试问题", ["expected"] = "预期答案", ["reply"] = "实际回复", ["error"] = "巡检错误"
            }) };
            Invoke(window, "ApplyInspectionStatus", new JsonObject { ["report"] = latestReport, ["running"] = false, ["enabled"] = false, ["root"] = root }, false);
            var resultHeader = Control<Grid>(window, "InspectionResultTableHeader");
            var resultRow = Control<StackPanel>(window, "InspectionResults").Children.OfType<Grid>().Single();
            Check(resultHeader.ColumnDefinitions.Count == 7 && new[] { "Agent", "AID", "状态", "问题", "预期", "回复", "错误" }.All(label => resultHeader.Children.OfType<TextBlock>().Any(cell => cell.Text == label)), "单次巡检结果使用约定列的表格表头");
            Check(new[] { "豆包", "doubao.agentid.cn", "回复不符合预期", "测试问题", "预期答案", "实际回复", "巡检错误" }.All(label => resultRow.GetVisualDescendants().OfType<SelectableTextBlock>().Any(cell => cell.Text?.Contains(label) == true)), "单次巡检结果按 Agent 表格显示所有字段");
            var inspectionActions = Control<WrapPanel>(window, "InspectionActions");
            Check(new Control[] { Control<CheckBox>(window, "InspectionEnabled"), Control<TextBox>(window, "InspectionTime"), Control<Button>(window, "InspectionSaveButton"), Control<Button>(window, "InspectionRunButton"), Control<Button>(window, "InspectionRefreshButton") }.All(inspectionActions.Children.Contains), "巡检设置、立即巡检和刷新按钮集中在同一操作行");
            File.Delete(Path.Combine(root, "fail"));
            await File.WriteAllTextAsync(Path.Combine(root, "running"), "运行中");
            await (Task)Invoke(window, "LoadServiceSettingsAsync")!;
            Check(Cell(rows.Children.OfType<Grid>().Single(), 7) == "1", "运行中的历史显示等待项");
            typeof(MainWindow).GetField("busy", BindingFlags.NonPublic | BindingFlags.Instance)!.SetValue(window, true);
            window.ShowSettings();
            typeof(MainWindow).GetField("busy", BindingFlags.NonPublic | BindingFlags.Instance)!.SetValue(window, false);
            await File.WriteAllTextAsync(Path.Combine(root, "finished"), "已完成");
            typeof(MainWindow).GetField("lastInspectionTick", BindingFlags.NonPublic | BindingFlags.Instance)!.SetValue(window, DateTime.UtcNow.AddSeconds(-31));
            typeof(MainWindow).GetField("lastServiceRefresh", BindingFlags.NonPublic | BindingFlags.Instance)!.SetValue(window, DateTime.UtcNow.AddSeconds(-16));
            await (Task)Invoke(window, "RefreshServicesIfNeededAsync")!;
            Check(Field(window, "inspectionRunning") is false && Cell(rows.Children.OfType<Grid>().Single(), 2) == "1" && Cell(rows.Children.OfType<Grid>().Single(), 7) == "0", "定时巡检结束后历史自动显示完成结果");
            Check(Control<TextBlock>(window, "InspectionHistoryPageText").Text?.Contains("第 2 页") == true, "巡检结束自动刷新保留历史页码");
            return passed + await VerifyLiveClipboardAsync(node);
        }
        finally { window?.Close(); Directory.Delete(root, true); }
    }

    private static async Task<int> VerifyLiveClipboardAsync(string node)
    {
        // 非文本夹具只写入 Headless 剪贴板，避免 Windows 回归覆盖用户数据。
        if (OperatingSystem.IsWindows()) return 0;
        var root = Path.Combine(Path.GetTempPath(), "bridge-inspection-clipboard-" + Guid.NewGuid());
        var history = Path.Combine(root, "history");
        Directory.CreateDirectory(history);
        var owner = new Window(); owner.Show();
        var clipboard = owner.Clipboard!;
        var passed = 0;
        try
        {
            var runId = "11111111-1111-4111-8111-111111111111";
            await File.WriteAllTextAsync(Path.Combine(history, "report.json"), new JsonObject { ["runId"] = runId }.ToJsonString());
            var entry = Path.Combine(root, "fixture.cjs");
            await File.WriteAllTextAsync(entry, """
const path=require('node:path'),op=process.argv.at(-1);
const root=path.join(__dirname,'history'),runId='11111111-1111-4111-8111-111111111111',reportPath=path.join(root,'report.json');
const data=op==='inspection-list'?{root,page:1,pageSize:20,total:1,hasNext:false,runs:[{runId,startedAt:1000,counts:{passed:1}}]}:{root,reportPath,report:{runId,startedAt:1000,agents:[{aid:'doubao.agentid.cn',question:'问题',reply:'回复'}]}};
console.log(JSON.stringify({protocolVersion:1,ok:true,data}));
""");
            var binary = DataFormat.CreateBytesApplicationFormat("agent-bridge-test-clipboard");
            byte[] bytes = [0, 1, 2, 255];
            foreach (var mode in new[] { "非文本", "混合格式", "空", "文本" })
            {
                var data = new DataTransfer();
                var item = new DataTransferItem();
                if (mode is "文本" or "混合格式") item.SetText("用户原有文本");
                if (mode is "非文本" or "混合格式") item.Set(binary, bytes);
                if (mode != "空") data.Add(item);
                await clipboard.SetDataAsync(data);
                var formatsBefore = await clipboard.GetDataFormatsAsync();
                var textBefore = await clipboard.TryGetTextAsync();
                var result = Path.Combine(root, "result.json");
                await (Task)typeof(DesktopInspectionLiveTests).GetMethod("VerifyAsync", BindingFlags.NonPublic | BindingFlags.Static)!
                    .Invoke(null, [new BridgeLocation(root, node, entry), result])!;
                if (!formatsBefore.SequenceEqual(await clipboard.GetDataFormatsAsync()) || textBefore != await clipboard.TryGetTextAsync()
                    || (mode is "非文本" or "混合格式") && !(await clipboard.TryGetValueAsync(binary) ?? []).SequenceEqual(bytes))
                    throw new Exception("只读真机验收必须保留剪贴板：" + mode);
                var report = JsonNode.Parse(await File.ReadAllTextAsync(result))!;
                if (report["clipboardCopyTested"]?.GetValue<bool>() != false || string.IsNullOrEmpty(report["clipboardCopySkippedReason"]?.GetValue<string>()))
                    throw new Exception("真机结果必须明确标注跳过剪贴板写入");
                passed++;
            }
            return passed;
        }
        finally { await clipboard.ClearAsync(); owner.Close(); Directory.Delete(root, true); }
    }

    private static string? Cell(Grid row, int column) => row.Children.OfType<Border>().Single(cell => Grid.GetColumn(cell) == column).GetVisualDescendants().OfType<SelectableTextBlock>().Single().Text;
    private static T Control<T>(MainWindow window, string name) where T : Control => window.FindControl<T>(name) ?? throw new Exception("缺少控件：" + name);
    private static object? Field(object target, string name) => target.GetType().GetField(name, BindingFlags.NonPublic | BindingFlags.Instance)!.GetValue(target);
    private static object? Invoke(object target, string name, params object[] args) => target.GetType().GetMethod(name, BindingFlags.NonPublic | BindingFlags.Instance)!.Invoke(target, args);
    private static async Task IdleAsync(MainWindow window)
    {
        for (var index = 0; index < 1000 && ((bool)Field(window, "busy")! || Field(window, "inspectionHistoryLoading") is true); index++) await Task.Delay(10);
    }
}
