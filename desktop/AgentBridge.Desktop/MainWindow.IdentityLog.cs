using Avalonia.Controls;
using Avalonia.Interactivity;
using Avalonia.Media;
using Avalonia.Styling;
using Avalonia.Threading;
using System.Globalization;
using System.Text.Json.Nodes;

namespace AgentBridge.Desktop;

public partial class MainWindow
{
    private sealed record IdentityLogEntry(DateTimeOffset? At, string? State, string Message);

    private readonly List<IdentityLogEntry> identityNotices = [];
    private readonly Dictionary<string, IdentityLogEntry[]> identityTaskLogs = [];
    private IdentityLogEntry? identityOwnerReceipt;
    private string[] identityLogLines = [];

    private void AppendIdentityLog(string state, string message, bool once = false)
    {
        if (once && identityNotices.Any(entry => entry.State == state && entry.Message == message)) return;
        identityNotices.Add(new(DateTimeOffset.Now, state, message));
        if (identityNotices.Count > 100) identityNotices.RemoveAt(0);
        RenderIdentityLog();
    }

    private static DateTimeOffset? IdentityEventTime(JsonNode? node) => node is JsonValue value
        && value.TryGetValue<long>(out var milliseconds) && milliseconds is > 0 and <= 253402300799999
        ? DateTimeOffset.FromUnixTimeMilliseconds(milliseconds).ToLocalTime() : null;

    private void UpdateIdentityOwnerReceipt(JsonObject? record)
    {
        var entry = record is not null && Text(record, "ownerAid") is { Length: > 0 } owner
            && Text(record, "operationId") is { Length: > 0 } operation
            && DateTimeOffset.TryParse(Text(record, "submittedAt"), CultureInfo.InvariantCulture, DateTimeStyles.None, out var submittedAt)
            ? new IdentityLogEntry(submittedAt.ToLocalTime(), "info", $"Owner 修复提交回执：{owner}；操作凭证：{operation}") : null;
        if (identityOwnerReceipt == entry) return;
        identityOwnerReceipt = entry;
        RenderIdentityLog();
    }

    private void UpdateIdentityLog(JsonObject task)
    {
        if (Text(task, "id") is not { } id || Text(task, "operation") is not (null or "setup" or "onboard" or "owner-repair")) return;
        var entries = new List<IdentityLogEntry>();
        if (task["events"] is JsonArray { Count: > 0 } events)
        {
            foreach (var entry in events.OfType<JsonObject>())
                if (Text(entry, "message") is { Length: > 0 } message)
                    entries.Add(new(IdentityEventTime(entry["at"]), Text(entry, "state"), message));
        }
        else
        {
            foreach (var step in (task["steps"] as JsonArray ?? []).OfType<JsonObject>())
            {
                var label = Text(step, "label") ?? Text(step, "id");
                var detail = Text(step, "detail"); var error = Text(step, "error");
                if (!string.IsNullOrWhiteSpace(detail) || !string.IsNullOrWhiteSpace(error))
                    entries.Add(new(null, IdentityLogState(Text(step, "status")), $"{label}：{detail}" + (error is null || error == detail ? "" : $" {error}")));
            }
            if (Text(task, "operation_id") is { Length: > 0 } operation) entries.Add(new(null, "info", "操作凭证：" + operation));
            if (Text(task, "notificationStatus") is { Length: > 0 } notification) entries.Add(new(null, "info", "通知：" + notification));
            if ((Text(task, "error") ?? Text(task, "message")) is { Length: > 0 } summary) entries.Add(new(null, IdentityLogState(Text(task, "status")), summary));
        }
        if (identityTaskLogs.TryGetValue(id, out var previous) && previous.SequenceEqual(entries)) return;
        identityTaskLogs[id] = entries.ToArray();
        if (identityTaskLogs.Count > 8) identityTaskLogs.Remove(identityTaskLogs.Keys.First());
        RenderIdentityLog();
    }

    private static string IdentityLogState(string? state) => state switch
    {
        "running" or "pending" or "cancelling" => "waiting",
        "done" or "completed" => "success",
        "failed" => "error",
        _ => "info"
    };

    private void RenderIdentityLog()
    {
        var follow = IdentityLogScroll.Offset.Y + IdentityLogScroll.Viewport.Height >= IdentityLogScroll.Extent.Height - 24;
        var dark = ActualThemeVariant == ThemeVariant.Dark;
        var entries = identityNotices.Concat(identityTaskLogs.Values.SelectMany(task => task));
        if (identityOwnerReceipt is { } receipt) entries = entries.Append(receipt);
        var rows = new List<SelectableTextBlock>();
        foreach (var entry in entries.OrderBy(entry => entry.At).TakeLast(100))
        {
            var time = entry.At?.ToString("yyyy-MM-dd HH:mm:ss") ?? "时间未记录";
            var (label, color) = entry.State switch
            {
                "success" => ("完成", dark ? "#82D996" : "#246638"),
                "error" => ("失败", dark ? "#FFA1A1" : "#A02323"),
                "waiting" => ("等待", dark ? "#FFD18A" : "#88560C"),
                _ => ("说明", null)
            };
            var message = string.Join(" ", entry.Message.Split(['\r', '\n'], StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries));
            var row = new SelectableTextBlock { Text = $"{time}  [{label}] {message}", TextWrapping = TextWrapping.Wrap };
            if (color is not null) row.Foreground = Brush.Parse(color);
            rows.Add(row);
        }
        identityLogLines = rows.Select(row => row.Text!).ToArray();
        CopyIdentityLog.IsEnabled = rows.Count > 0;
        IdentityProgress.Children.Clear();
        if (rows.Count == 0) IdentityProgress.Children.Add(new TextBlock { Text = "暂无操作记录。", Opacity = 0.65 });
        else IdentityProgress.Children.AddRange(rows);
        if (follow) Dispatcher.UIThread.Post(() => IdentityLogScroll.ScrollToEnd(), DispatcherPriority.Loaded);
    }

    private async void CopyIdentityLogClicked(object? sender, RoutedEventArgs e)
    {
        try
        {
            if (Clipboard is not { } clipboard) throw new InvalidOperationException("当前无法访问剪贴板。");
            await clipboard.SetTextAsync(string.Join(Environment.NewLine, identityLogLines));
            Feedback.Text = "身份与归属日志已复制。";
        }
        catch (Exception error) { Feedback.Text = "复制日志失败：" + error.Message; }
    }

}
