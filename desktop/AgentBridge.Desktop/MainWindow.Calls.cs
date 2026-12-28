using Avalonia;
using Avalonia.Controls;
using Avalonia.Interactivity;
using Avalonia.Layout;
using Avalonia.Media;
using System.Globalization;
using System.Text.Json.Nodes;

namespace AgentBridge.Desktop;

public partial class MainWindow
{
    private static readonly IBrush[] CallIdentityColors =
        [Brush.Parse("#4761A5FA"), Brush.Parse("#4748C990"), Brush.Parse("#47EAB42D"), Brush.Parse("#47D18AE5"),
         Brush.Parse("#47EF7957"), Brush.Parse("#474FCBD9"), Brush.Parse("#47DC718E"), Brush.Parse("#47A3B74D"),
         Brush.Parse("#4787A2DF"), Brush.Parse("#47F49B43"), Brush.Parse("#47A67AE9"), Brush.Parse("#474ABDAB")];
    private JsonArray? renderedCalls;
    private bool callsLoaded;
    private bool callsLoading;
    private bool callDetailLoading;
    private int callsPage = 1;
    private bool callsHasNext;

    private void InitializeCalls()
    {
        Pages.SelectionChanged += async (_, change) =>
        {
            if (change.Source == Pages && Pages.SelectedItem == CallsPage && !callsLoaded) await LoadCallsAsync(1);
        };
    }

    private async Task LoadCallsAsync(int page)
    {
        if (callsLoading) return;
        callsLoading = true; UpdateCallActions();
        CallsStatus.Text = "正在读取通话记录…";
        try
        {
            var data = await client.RunAsync("calls-list", new JsonObject { ["page"] = page });
            if (data["calls"] is not JsonArray records
                || data["page"] is not JsonValue pageValue || !pageValue.TryGetValue<int>(out var currentPage) || currentPage < 1
                || data["pageSize"] is not JsonValue sizeValue || !sizeValue.TryGetValue<int>(out var pageSize) || pageSize < 1
                || data["total"] is not JsonValue totalValue || !totalValue.TryGetValue<int>(out var total) || total < 0
                || data["hasNext"] is not JsonValue nextValue || !nextValue.TryGetValue<bool>(out var hasNext)
                || records.Any(record => record is not JsonObject call || string.IsNullOrEmpty(Text(call, "id"))))
                throw new InvalidOperationException("后台返回的通话记录无效，请刷新或检查后台版本。");
            if (!JsonNode.DeepEquals(renderedCalls, records))
            {
                renderedCalls = (JsonArray)records.DeepClone();
                CallRows.Children.Clear();
                foreach (var call in records.OfType<JsonObject>())
                {
                    var row = new Grid { ColumnDefinitions = new ColumnDefinitions("160,210,210,230,230,85,90,80,90"), ColumnSpacing = 8, MinHeight = 76, Margin = new Thickness(8, 0) };
                    row.Background = TableRowBackground(CallRows.Children.Count);
                    var (source, target) = CallEndpoints(call);
                    var cells = new[] { CallTime(call["startedAt"]), source, target, Text(call, "requestPreview") ?? "—", Text(call, "responsePreview") ?? "—", CallState(call), CallDuration(call), CallCredits(call) };
                    for (var column = 0; column < cells.Length; column++)
                    {
                        var cell = new TextBlock { Text = cells[column], TextWrapping = TextWrapping.Wrap, TextTrimming = TextTrimming.CharacterEllipsis, MaxLines = 3, VerticalAlignment = VerticalAlignment.Center };
                        if (column is 1 or 2 && cells[column] != "未记录")
                        {
                            cell.Background = CallIdentityColor(cells[column]);
                            cell.Padding = new Thickness(6, 4);
                            cell.HorizontalAlignment = HorizontalAlignment.Left;
                        }
                        ToolTip.SetTip(cell, cells[column]);
                        Grid.SetColumn(cell, column); row.Children.Add(cell);
                    }
                    var details = new Button { Content = "查看详情", Padding = new Thickness(8, 9), VerticalAlignment = VerticalAlignment.Center };
                    details.Click += async (_, _) => await ShowCallDetailsAsync(Text(call, "id")!, details);
                    Grid.SetColumn(details, 8); row.Children.Add(details); CallRows.Children.Add(row);
                }
                if (records.Count == 0) CallRows.Children.Add(new TextBlock { Text = "暂无通话记录。", Margin = new Thickness(12), Opacity = 0.65 });
            }
            callsPage = currentPage; callsHasNext = hasNext; callsLoaded = true;
            CallsPageText.Text = $"第 {currentPage} 页 · 每页 {pageSize} 条 · 共 {total} 条";
            CallsStatus.Text = "已读取本机通话记录；点击查看详情可复制请求与回复。";
        }
        catch (Exception error) { CallsStatus.Text = "读取通话记录失败：" + error.Message + (callsLoaded ? "\n下方保留上次读取的结果。" : ""); }
        finally { callsLoading = false; UpdateCallActions(); }
    }

    private void UpdateCallActions()
    {
        CallsRefreshButton.IsEnabled = !callsLoading;
        CallsPreviousButton.IsEnabled = !callsLoading && callsLoaded && callsPage > 1;
        CallsNextButton.IsEnabled = !callsLoading && callsLoaded && callsHasNext;
    }

    private async Task ShowCallDetailsAsync(string id, Button button)
    {
        if (callDetailLoading) return;
        callDetailLoading = true; button.IsEnabled = false;
        try
        {
            var data = await client.RunAsync("calls-read", new JsonObject { ["id"] = id });
            if (data["call"] is not JsonObject call || Text(call, "id") != id || Text(call, "request") is null)
                throw new InvalidOperationException("后台返回的通话详情无效。");
            var text = CallDetailText(call);
            var content = new Grid { RowDefinitions = new RowDefinitions("*,Auto"), Margin = new Thickness(18), RowSpacing = 12 };
            var body = new TextBox { Text = text, IsReadOnly = true, AcceptsReturn = true, TextWrapping = TextWrapping.Wrap };
            ScrollViewer.SetVerticalScrollBarVisibility(body, Avalonia.Controls.Primitives.ScrollBarVisibility.Auto);
            content.Children.Add(body);
            var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10, HorizontalAlignment = HorizontalAlignment.Right };
            Grid.SetRow(actions, 1); content.Children.Add(actions);
            var copy = new Button { Content = "复制全部" };
            var close = new Button { Content = "关闭" };
            actions.Children.Add(copy); actions.Children.Add(close);
            var dialog = new Window { Title = "通话详情", Width = 820, Height = 600, MinWidth = 480, MinHeight = 360, WindowStartupLocation = WindowStartupLocation.CenterOwner, Content = content };
            copy.Click += async (_, _) =>
            {
                try
                {
                    if (dialog.Clipboard is not { } clipboard) throw new InvalidOperationException("当前无法访问剪贴板。");
                    await clipboard.SetTextAsync(text); copy.Content = "已复制";
                }
                catch (Exception error) { CallsStatus.Text = "复制通话详情失败：" + error.Message; }
            };
            close.Click += (_, _) => dialog.Close();
            await dialog.ShowDialog(this);
        }
        catch (Exception error) { CallsStatus.Text = "读取通话详情失败：" + error.Message; }
        finally { callDetailLoading = false; button.IsEnabled = true; }
    }

    private static string CallDetailText(JsonObject call)
    {
        var (source, target) = CallEndpoints(call);
        var usage = call["usage"] as JsonObject;
        var direction = Text(call, "direction") switch { "inbound" => "入站", "outbound" => "出站", "local" => "本机", _ => "未知" };
        var lines = new List<string>
        {
            "仅记录经过本机的调用；未记录的远端身份与路由无法确认。",
            "调用 ID：" + Text(call, "id"), "方向：" + direction, "来源：" + source, "目标：" + target,
            "渠道：" + (Text(call, "channel") ?? "未记录"), "插件：" + (Text(call, "pluginId") ?? "未记录"),
            "状态：" + CallState(call), "开始时间：" + CallTime(call["startedAt"]), "结束时间：" + CallTime(call["endedAt"]),
            "耗时：" + CallDuration(call), "积分：" + CallCredits(call),
            "原始积分：" + (CallNumber(usage, "originalCredits") ?? "—"), "积分来源：" + (usage is null ? "未提供" : Text(usage, "source") ?? "未提供"),
            "请求 ID：" + (Text(call, "requestId") ?? "未记录"), "线程 ID：" + (Text(call, "threadId") ?? "未记录"), "会话 ID：" + (Text(call, "sessionId") ?? "未记录"),
            "", "请求" + (Flag(call, "requestTruncated") ? "（记录已截断）" : ""), Text(call, "request") ?? "—",
            "", "回复" + (Flag(call, "responseTruncated") ? "（记录已截断）" : ""), Text(call, "response") ?? "—"
        };
        if (Text(call, "error") is { Length: > 0 } error) lines.AddRange(["", "错误", error]);
        if (call["attachments"] is JsonArray attachments && attachments.Count > 0)
        {
            lines.AddRange(["", "附件"]);
            foreach (var attachment in attachments.OfType<JsonObject>())
                lines.Add($"{Text(attachment, "filename") ?? "未命名"} · {Text(attachment, "contentType") ?? "未知类型"} · {CallNumber(attachment, "sizeBytes") ?? "—"} 字节");
        }
        return string.Join("\n", lines);
    }

    private static (string Source, string Target) CallEndpoints(JsonObject call)
    {
        var agent = Text(call, "agentAid") ?? "未记录";
        var peer = Text(call, "peerAid") ?? "未记录";
        var target = Text(call, "executionPluginId") ?? Text(call, "pluginId") ?? agent;
        return Text(call, "direction") switch { "inbound" => (peer, agent == "未记录" ? target : agent), "outbound" => (agent, peer), "local" => (Text(call, "peerAid") ?? "本机", target), _ => ("未记录", "未记录") };
    }

    private static IBrush CallIdentityColor(string identity)
    {
        uint index = 0;
        foreach (var character in identity) index = unchecked(index * 31 + char.ToUpperInvariant(character));
        return CallIdentityColors[index % CallIdentityColors.Length];
    }

    private static string CallState(JsonObject call) => Text(call, "status") switch { "running" => "进行中", "completed" => "已完成", "failed" => "失败", "waiting" => "等待中", _ => "未知" };
    private static string? CallNumber(JsonObject? data, string key) => data?[key] is JsonValue value && value.TryGetValue<decimal>(out var number) ? number.ToString(CultureInfo.InvariantCulture) : null;
    private static string CallCredits(JsonObject call) => CallNumber(call["usage"] as JsonObject, "credits") ?? "—";

    private static string CallDuration(JsonObject call)
    {
        if (call["durationMs"] is not JsonValue value || !value.TryGetValue<double>(out var milliseconds) || !double.IsFinite(milliseconds) || milliseconds < 0) return "—";
        return milliseconds < 1000 ? milliseconds.ToString("0.###", CultureInfo.InvariantCulture) + " 毫秒" : (milliseconds / 1000).ToString("0.###", CultureInfo.InvariantCulture) + " 秒";
    }

    private static string CallTime(JsonNode? node)
    {
        if (node is not JsonValue value) return "—";
        if (value.TryGetValue<string>(out var text) && DateTimeOffset.TryParse(text, CultureInfo.InvariantCulture, DateTimeStyles.None, out var date))
            return date.ToLocalTime().ToString("yyyy-MM-dd HH:mm:ss");
        if (value.TryGetValue<long>(out var timestamp) && timestamp is >= -62135596800000 and <= 253402300799999)
            return DateTimeOffset.FromUnixTimeMilliseconds(timestamp).ToLocalTime().ToString("yyyy-MM-dd HH:mm:ss");
        return "—";
    }

    private async void CallsRefreshClicked(object? sender, RoutedEventArgs e) => await LoadCallsAsync(callsPage);
    private async void CallsPreviousClicked(object? sender, RoutedEventArgs e) { if (callsPage > 1) await LoadCallsAsync(callsPage - 1); }
    private async void CallsNextClicked(object? sender, RoutedEventArgs e) { if (callsHasNext) await LoadCallsAsync(callsPage + 1); }
}
