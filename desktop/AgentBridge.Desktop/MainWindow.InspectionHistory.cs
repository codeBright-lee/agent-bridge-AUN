using Avalonia;
using Avalonia.Controls;
using Avalonia.Interactivity;
using Avalonia.Layout;
using Avalonia.Media;
using System.Text;
using System.Text.Json.Nodes;

namespace AgentBridge.Desktop;

public partial class MainWindow
{
    private async Task LoadInspectionHistoryAsync(int page)
    {
        if (inspectionHistoryLoading) return;
        inspectionHistoryLoading = true;
        UpdateInspectionHistoryActions();
        InspectionHistoryStatus.Text = "正在读取巡检历史…";
        try
        {
            var data = await client.RunAsync("inspection-list", new JsonObject { ["page"] = page });
            if (data["runs"] is not JsonArray runs
                || data["page"] is not JsonValue pageValue || !pageValue.TryGetValue<int>(out var currentPage) || currentPage < 1
                || data["pageSize"] is not JsonValue sizeValue || !sizeValue.TryGetValue<int>(out var pageSize) || pageSize < 1
                || data["total"] is not JsonValue totalValue || !totalValue.TryGetValue<int>(out var total) || total < 0
                || data["hasNext"] is not JsonValue nextValue || !nextValue.TryGetValue<bool>(out var hasNext)
                || string.IsNullOrEmpty(Text(data, "root"))
                || runs.Any(item => item is not JsonObject run || string.IsNullOrEmpty(Text(run, "runId"))))
                throw new InvalidOperationException("后台返回的巡检历史无效。");
            if (!JsonNode.DeepEquals(renderedInspectionHistory, runs))
            {
                renderedInspectionHistory = runs.DeepClone().AsArray();
                InspectionHistoryRows.Children.Clear();
                foreach (var item in runs.OfType<JsonObject>())
                {
                    var runId = Text(item, "runId") ?? "未知批次";
                    var counts = item["counts"] as JsonObject;
                    var row = InspectionTableRow(InspectionHistoryTableHeader.ColumnDefinitions.ToString(), ServiceTimestamp(item["startedAt"]), runId,
                        Number(counts, "passed").ToString(), Number(counts, "wrong").ToString(), Number(counts, "error").ToString(),
                        Number(counts, "timeout").ToString(), Number(counts, "unknown").ToString(), Number(counts, "pending").ToString(),
                        Text(item, "error") ?? "—");
                    row.Background = TableRowBackground(InspectionHistoryRows.Children.Count);
                    var details = new Button { Content = "查看详情", Padding = new Thickness(8, 6), Margin = new Thickness(6), VerticalAlignment = VerticalAlignment.Center };
                    details.Click += async (_, _) => await ShowInspectionDetailsAsync(runId, details);
                    Grid.SetColumn(details, 9); row.Children.Add(details); InspectionHistoryRows.Children.Add(row);
                }
                if (runs.Count == 0) InspectionHistoryRows.Children.Add(new TextBlock { Text = "尚无巡检历史。", Margin = new Thickness(10), Opacity = 0.65 });
            }
            inspectionHistoryPage = currentPage; inspectionHistoryHasNext = hasNext;
            inspectionHistoryRoot = Text(data, "root");
            InspectionRoot.Text = "记录位置：" + inspectionHistoryRoot;
            InspectionHistoryPageText.Text = $"第 {currentPage} 页 · 每页 {pageSize} 条 · 共 {total} 条";
            InspectionHistoryStatus.Text = "已读取本页巡检历史；查看详情不会重新发送消息。";
        }
        catch (Exception error)
        {
            InspectionHistoryStatus.Text = "读取巡检历史失败：" + error.Message + (renderedInspectionHistory is not null ? "\n下方保留上次读取的结果。" : "");
        }
        finally { inspectionHistoryLoading = false; UpdateInspectionHistoryActions(); }
    }

    private void UpdateInspectionHistoryActions()
    {
        InspectionHistoryPreviousButton.IsEnabled = !inspectionHistoryLoading && inspectionHistoryPage > 1;
        InspectionHistoryNextButton.IsEnabled = !inspectionHistoryLoading && inspectionHistoryHasNext;
        InspectionHistoryOpenButton.IsEnabled = !inspectionHistoryLoading && !string.IsNullOrEmpty(inspectionHistoryRoot);
    }

    private async Task ShowInspectionDetailsAsync(string runId, Button button)
    {
        if (inspectionHistoryLoading) return;
        inspectionHistoryLoading = true; button.IsEnabled = false;
        UpdateInspectionHistoryActions();
        try
        {
            var data = await client.RunAsync("inspection-read", new JsonObject { ["runId"] = runId });
            if (data["report"] is not JsonObject report || Text(report, "runId") != runId) throw new InvalidOperationException("后台返回的巡检详情无效。");
            var bodyText = InspectionDetailText(data, report);
            var summary = new TextBox { Text = InspectionDetailText(data, report, includeAgents: false), IsReadOnly = true, AcceptsReturn = true, TextWrapping = TextWrapping.Wrap, MaxHeight = 180 };
            ScrollViewer.SetVerticalScrollBarVisibility(summary, Avalonia.Controls.Primitives.ScrollBarVisibility.Auto);
            var rows = new StackPanel();
            var header = InspectionTableRow(InspectionResultTableHeader.ColumnDefinitions.ToString(), "Agent", "AID", "状态", "问题", "预期", "回复", "错误");
            header.Background = new SolidColorBrush(Color.Parse("#18808080"));
            foreach (var cell in header.Children.OfType<Border>().Select(cell => cell.Child).OfType<SelectableTextBlock>()) cell.FontWeight = FontWeight.SemiBold;
            rows.Children.Add(header);
            foreach (var agent in (report["agents"] as JsonArray ?? []).OfType<JsonObject>()) rows.Children.Add(InspectionResultRow(agent, rows.Children.Count - 1));
            if (rows.Children.Count == 1) rows.Children.Add(new TextBlock { Text = "本批次没有 Agent 结果。", Margin = new Thickness(10) });
            var table = new ScrollViewer { Content = rows, HorizontalScrollBarVisibility = Avalonia.Controls.Primitives.ScrollBarVisibility.Auto, VerticalScrollBarVisibility = Avalonia.Controls.Primitives.ScrollBarVisibility.Auto };
            var body = new Grid { RowDefinitions = new RowDefinitions("Auto,*"), RowSpacing = 10 };
            body.Children.Add(summary); Grid.SetRow(table, 1); body.Children.Add(table);
            var copy = new Button { Content = "复制全部" }; var close = new Button { Content = "关闭" }; var open = new Button { Content = "打开原始日志" };
            var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10, HorizontalAlignment = HorizontalAlignment.Right };
            actions.Children.Add(copy); actions.Children.Add(open); actions.Children.Add(close);
            var content = new Grid { RowDefinitions = new RowDefinitions("*,Auto"), Margin = new Thickness(18), RowSpacing = 12 };
            content.Children.Add(body); Grid.SetRow(actions, 1); content.Children.Add(actions);
            var dialog = new Window { Title = "巡检批次详情", Width = 900, Height = 680, MinWidth = 520, MinHeight = 380, WindowStartupLocation = WindowStartupLocation.CenterOwner, Content = content };
            copy.Click += async (_, _) =>
            {
                try { if (dialog.Clipboard is not { } clipboard) throw new InvalidOperationException("当前无法访问剪贴板。"); await clipboard.SetTextAsync(bodyText); copy.Content = "已复制"; }
                catch (Exception error) { InspectionHistoryStatus.Text = "复制巡检详情失败：" + error.Message; }
            };
            open.Click += (_, _) => { if (Text(data, "reportPath") is { Length: > 0 } path) OpenExternal(path); };
            close.Click += (_, _) => dialog.Close();
            await dialog.ShowDialog(this);
        }
        catch (Exception error) { InspectionHistoryStatus.Text = "读取巡检详情失败：" + error.Message; }
        finally { inspectionHistoryLoading = false; button.IsEnabled = true; UpdateInspectionHistoryActions(); }
    }

    private static string InspectionDetailText(JsonObject data, JsonObject report, bool includeAgents = true)
    {
        var builder = new StringBuilder();
        builder.AppendLine("巡检批次：" + (Text(report, "runId") ?? "未知"));
        builder.AppendLine("开始：" + ServiceTimestamp(report["startedAt"]));
        if (report["finishedAt"] is { } finished) builder.AppendLine("结束：" + ServiceTimestamp(finished));
        if (Text(report, "error") is { Length: > 0 } batchError) builder.AppendLine("批次错误：" + batchError);
        foreach (var (field, label) in new[] { ("reportPath", "原始报告"), ("workerLogPath", "工作进程日志"), ("processStartedPath", "启动回执"), ("processExitPath", "退出回执") })
            if (Text(data, field) is { Length: > 0 } value) builder.AppendLine(label + "：" + value);
        if (report["truncated"] is JsonValue truncated && truncated.TryGetValue<bool>(out var wasTruncated) && wasTruncated) builder.AppendLine("提示：当前预览有截断，完整内容请打开原始日志文件。");
        if (!includeAgents) return builder.ToString();
        foreach (var agent in (report["agents"] as JsonArray ?? []).OfType<JsonObject>())
        {
            builder.AppendLine(); builder.AppendLine("目标：" + (Text(agent, "label") ?? Text(agent, "aid") ?? "Agent") + " · " + InspectionState(Text(agent, "status")));
            foreach (var (field, label) in new[] { ("aid", "AID"), ("batchId", "消息批次号"), ("threadId", "话题编号"), ("question", "问题"), ("expected", "预期"), ("reply", "回复"), ("error", "错误") })
                if (Text(agent, field) is { } value) builder.AppendLine(label + "：" + value);
        }
        return builder.ToString();
    }

    private static Grid InspectionTableRow(string columns, params string[] values)
    {
        var row = new Grid { ColumnDefinitions = new ColumnDefinitions(columns), MinHeight = 40 };
        for (var column = 0; column < values.Length; column++)
        {
            var cell = new Border
            {
                Padding = new Thickness(8, 7), BorderBrush = new SolidColorBrush(Color.Parse("#30808080")), BorderThickness = new Thickness(0, 0, 1, 1),
                Child = new SelectableTextBlock { Text = values[column], TextWrapping = TextWrapping.Wrap, VerticalAlignment = VerticalAlignment.Center }
            };
            Grid.SetColumn(cell, column); row.Children.Add(cell);
        }
        return row;
    }

    private Grid InspectionResultRow(JsonObject agent, int index)
    {
        var row = InspectionTableRow(InspectionResultTableHeader.ColumnDefinitions.ToString(), Text(agent, "label") ?? Text(agent, "aid") ?? "Agent",
            Text(agent, "aid") ?? "—", InspectionState(Text(agent, "status")), Text(agent, "question") ?? "尚未出题",
            Text(agent, "expected") ?? "尚未取得", Text(agent, "reply") ?? "尚未收到回复", Text(agent, "error") ?? "—");
        row.Background = TableRowBackground(index);
        ToolTip.SetTip(row, "消息批次号：" + (Text(agent, "batchId") ?? "尚未取得") + "\n话题编号：" + (Text(agent, "threadId") ?? "尚未取得"));
        return row;
    }

    private static int Number(JsonObject? value, string key) => value?[key] is JsonValue number && number.TryGetValue<int>(out var result) ? result : 0;
    private async void InspectionHistoryPreviousClicked(object? sender, RoutedEventArgs e) => await LoadInspectionHistoryAsync(inspectionHistoryPage - 1);
    private async void InspectionHistoryNextClicked(object? sender, RoutedEventArgs e) => await LoadInspectionHistoryAsync(inspectionHistoryPage + 1);
    private void InspectionHistoryOpenClicked(object? sender, RoutedEventArgs e)
    {
        if (inspectionHistoryRoot is { Length: > 0 } path) OpenExternal(path);
    }
}
