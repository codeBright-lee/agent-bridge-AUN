using AgentBridge.Desktop;
using Avalonia;
using Avalonia.Controls;
using Avalonia.Input.Platform;
using Avalonia.Interactivity;
using Avalonia.Threading;
using Avalonia.VisualTree;
using System.Diagnostics;
using System.Reflection;
using System.Security.Cryptography;
using System.Text.Json.Nodes;

// 使用真实 Windows 窗口与已有巡检记录验收，只调用两个只读维护入口。
internal static class DesktopInspectionLiveTests
{
    public static void Run(BridgeLocation location, string resultPath)
    {
        if (!OperatingSystem.IsWindows()) throw new PlatformNotSupportedException("真机验收需要 Windows 交互桌面。");
        Exception? failure = null;
        var thread = new Thread(() =>
        {
            try { RunUi(location, resultPath); }
            catch (Exception error) { failure = error; File.WriteAllText(resultPath, new JsonObject { ["ok"] = false, ["error"] = error.ToString() }.ToJsonString()); }
        });
        // 与正式桌面入口一致，Windows 剪贴板需要 STA 线程。
        thread.SetApartmentState(ApartmentState.STA);
        thread.Start(); thread.Join();
        if (failure is not null) throw new Exception("巡检历史真机验收失败。", failure);
    }

    private static void RunUi(BridgeLocation location, string resultPath)
    {
        AppBuilder.Configure<TestApplication>().UsePlatformDetect().SetupWithoutStarting();
        using var stop = new CancellationTokenSource();
        Exception? failure = null;
        Dispatcher.UIThread.Post(async () =>
        {
            try { await VerifyAsync(location, resultPath); }
            catch (Exception error) { failure = error; }
            finally { stop.Cancel(); }
        });
        Dispatcher.UIThread.MainLoop(stop.Token);
        if (failure is not null) throw new Exception("巡检历史真机验收失败。", failure);
    }

    private static async Task VerifyAsync(BridgeLocation location, string resultPath)
    {
        var checks = new JsonArray();
        void Check(bool condition, string label)
        {
            if (!condition) throw new Exception(label);
            checks.Add(label);
        }
        var client = new CliClient(location);
        var list = await client.RunAsync("inspection-list", new JsonObject { ["page"] = 1 });
        var root = list["root"]!.GetValue<string>();
        var before = Snapshot(root);
        var runs = list["runs"]!.AsArray();
        Check(runs.Count > 0, "只读 CLI 返回真实历史批次");
        var runId = runs[0]!["runId"]!.GetValue<string>();
        var detail = await client.RunAsync("inspection-read", new JsonObject { ["runId"] = runId });
        var reportPath = detail["reportPath"]!.GetValue<string>();
        var raw = JsonNode.Parse(await File.ReadAllTextAsync(reportPath))!;
        Check(raw["runId"]!.GetValue<string>() == runId && detail["report"]!["runId"]!.GetValue<string>() == runId, "详情与原始报告的批次号一致");
        MainWindow? window = null;
        Window? dialog = null;
        string? clipboardBefore = null;
        var copied = false;
        try
        {
            window = new MainWindow(location);
            ((DispatcherTimer)Field(window, "refresh")!).Stop();
            // 阻止 Opened 与页签切换触发初始化、巡检 tick 或其他后台操作。
            typeof(MainWindow).GetField("busy", BindingFlags.NonPublic | BindingFlags.Instance)!.SetValue(window, true);
            window.ShowSettings(); window.Show();
            await (Task)Invoke(window, "LoadInspectionHistoryAsync", 1)!;
            var rows = window.FindControl<StackPanel>("InspectionHistoryRows")!;
            Check(rows.GetVisualDescendants().OfType<SelectableTextBlock>().Any(text => text.Text?.Contains(runId) == true), "真实窗口显示已有批次与分页列表");
            Check(window.FindControl<Button>("InspectionHistoryOpenButton")!.IsEnabled && Field(window, "inspectionHistoryRoot")?.ToString() == root, "日志目录按钮绑定真实历史目录");
            rows.GetVisualDescendants().OfType<Button>().First(button => button.Content?.ToString() == "查看详情").RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            await UntilAsync(() => window.OwnedWindows.Any());
            dialog = window.OwnedWindows.Single();
            var text = dialog.GetVisualDescendants().OfType<TextBox>().Single().Text ?? "";
            Check(text.Contains(runId) && text.Contains(reportPath), "真实详情窗口显示批次号与原始报告路径");
            foreach (var agent in detail["report"]!["agents"]!.AsArray().OfType<JsonObject>())
                foreach (var key in new[] { "aid", "question", "reply", "error" })
                    if (agent[key] is JsonValue value && value.TryGetValue<string>(out var expected) && !string.IsNullOrEmpty(expected))
                        Check(text.Contains(expected), "详情保留目标字段：" + key);
            var clipboard = dialog.Clipboard ?? throw new Exception("真实窗口无法访问剪贴板。");
            clipboardBefore = await clipboard.TryGetTextAsync();
            var copy = dialog.GetVisualDescendants().OfType<Button>().Single(button => button.Content?.ToString() == "复制全部");
            copy.RaiseEvent(new RoutedEventArgs(Button.ClickEvent)); copied = true;
            await UntilAsync(() => copy.Content?.ToString() == "已复制");
            Check(await clipboard.TryGetTextAsync() == text, "Windows 剪贴板完整收到详情与换行");
            Check(dialog.GetVisualDescendants().OfType<Button>().Any(button => button.Content?.ToString() == "打开原始日志") && File.Exists(reportPath), "原始日志按钮存在且目标文件可读取");
            Check(before.SequenceEqual(Snapshot(root)), "验收前后全部历史文件摘要一致");
            await File.WriteAllTextAsync(resultPath, new JsonObject { ["ok"] = true, ["runId"] = runId, ["root"] = root, ["reportPath"] = reportPath, ["checks"] = checks, ["shellOpenTested"] = false }.ToJsonString());
            Console.WriteLine($"通过：{checks.Count} 项真实巡检历史与界面验证。");
        }
        finally
        {
            if (copied && clipboardBefore is not null && dialog?.Clipboard is { } clipboard) await clipboard.SetTextAsync(clipboardBefore);
            dialog?.Close(); window?.Close();
        }
    }

    private static string[] Snapshot(string root) => Directory.GetFiles(root, "*", SearchOption.AllDirectories).Order(StringComparer.Ordinal).Select(path => path + ":" + Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(path)))).ToArray();
    private static object? Field(object target, string name) => target.GetType().GetField(name, BindingFlags.NonPublic | BindingFlags.Instance)!.GetValue(target);
    private static object? Invoke(object target, string name, params object[] args) => target.GetType().GetMethod(name, BindingFlags.NonPublic | BindingFlags.Instance)!.Invoke(target, args);
    private static async Task UntilAsync(Func<bool> ready)
    {
        var elapsed = Stopwatch.StartNew();
        while (!ready()) { if (elapsed.Elapsed > TimeSpan.FromSeconds(15)) throw new TimeoutException("等待巡检历史界面超时。"); await Task.Delay(25); }
    }
    private sealed class TestApplication : Application { }
}
