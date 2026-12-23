using Avalonia;
using Avalonia.Controls;
using Avalonia.Interactivity;
using Avalonia.Layout;
using Avalonia.Media;
using Avalonia.Media.Imaging;
using System.Globalization;
using System.Text.Json.Nodes;

namespace AgentBridge.Desktop;

public partial class MainWindow
{
    private string[]? renderedPeers;
    private JsonNode? renderedInspectionReport;
    private bool inspectionReportRendered;
    private bool servicesLoaded;
    private bool inspectionLoaded;
    private bool inspectionRunning;
    private bool inspectionSettingsDirty;
    private bool loadingInspectionSettings;
    private bool networkAvailable;
    private bool networkRunning;
    private bool networkEnabled;
    private string? networkState;
    private Bitmap? networkQrBitmap;
    private DateTimeOffset? networkQrExpiresAt;
    private DateTime lastInspectionTick = DateTime.UtcNow;
    private DateTime lastServiceRefresh;
    private JsonArray? renderedInspectionHistory;
    private bool inspectionHistoryLoading;
    private int inspectionHistoryPage = 1;
    private bool inspectionHistoryHasNext;
    private string? inspectionHistoryRoot;

    private void InitializeServices()
    {
        Pages.SelectionChanged += async (_, change) =>
        {
            if (change.Source == Pages && Pages.SelectedIndex == 2 && !busy && taskId is null)
                await ExecuteAsync(LoadServiceSettingsAsync, background: true);
        };
        PropertyChanged += (_, change) =>
        {
            if (change.Property == IsVisibleProperty && !IsVisible) ClearNetworkQr();
        };
        Closed += (_, _) => ClearNetworkQr();
        UpdateServiceActions();
    }

    private async Task RefreshServicesIfNeededAsync()
    {
        UpdateNetworkQrExpiry();
        if (busy || taskId is not null) return;
        var now = DateTime.UtcNow;
        if (now - lastInspectionTick >= TimeSpan.FromSeconds(30))
        {
            lastInspectionTick = now;
            await ExecuteAsync(async () =>
            {
                ApplyInspectionStatus(await client.RunAsync("inspection-tick"));
                if (IsVisible && Pages.SelectedIndex == 2) await LoadInspectionHistoryAsync(inspectionHistoryPage);
            }, background: true);
        }
        if (busy || taskId is not null || !IsVisible || Pages.SelectedIndex != 2) return;
        if (!servicesLoaded || (networkState is "starting" or "connecting" || networkQrExpiresAt is not null || inspectionRunning) && now - lastServiceRefresh >= TimeSpan.FromSeconds(15))
            await ExecuteAsync(LoadServiceSettingsAsync, background: true);
    }

    private async Task LoadServiceSettingsAsync()
    {
        lastServiceRefresh = DateTime.UtcNow;
        try { ApplyNetworkStatus(await client.RunAsync("network-status")); }
        catch (Exception error)
        {
            networkAvailable = false; networkRunning = false; networkEnabled = false; ClearNetworkQr();
            NetworkStatus.Text = "读取共享状态失败：" + error.Message;
        }
        try { ApplyInspectionStatus(await client.RunAsync("inspection-status")); await LoadInspectionAgentsAsync(); }
        catch (Exception error) { InspectionStatus.Text = "读取巡检状态失败：" + error.Message; }
        await LoadInspectionHistoryAsync(inspectionHistoryPage);
        servicesLoaded = true;
        UpdateServiceActions();
    }

    private Task RunServiceActionAsync(Func<Task> action)
    {
        if (busy || taskId is not null)
        {
            Feedback.Text = "当前操作尚未结束，请稍候再试。";
            return Task.CompletedTask;
        }
        return ExecuteAsync(action);
    }

    private void UpdateServiceActions()
    {
        if (NetworkStartButton is null || InspectionRunButton is null) return;
        var available = !mutating && taskId is null;
        NetworkStartButton.IsEnabled = available && networkAvailable && !networkEnabled;
        NetworkStopButton.IsEnabled = available && networkRunning;
        NetworkQrButton.IsEnabled = available && networkEnabled && networkState == "ready";
        NetworkPeers.IsEnabled = available;
        InspectionEnabled.IsEnabled = available && inspectionLoaded;
        InspectionTime.IsReadOnly = !available;
        InspectionSaveButton.IsEnabled = available && inspectionLoaded;
        InspectionRunButton.IsEnabled = available && inspectionLoaded && !inspectionRunning && InspectionChoices.Any(box => box.IsChecked == true);
        InspectionRefreshButton.IsEnabled = available;
    }

    private void ApplyNetworkStatus(JsonObject data)
    {
        networkAvailable = Flag(data, "available") || Flag(data, "installed");
        networkRunning = Flag(data, "running"); networkEnabled = Flag(data, "enabled"); networkState = Text(data, "state");
        var label = networkState switch { "ready" => "已就绪", "connecting" => "正在连接", "starting" => "正在启动", "error" => "连接异常", _ => networkEnabled ? "等待连接" : "已关闭" };
        NetworkStatus.Text = "手机共享：" + label + (Text(data, "error") is { Length: > 0 } error ? "\n" + error : "");
        NetworkDetails.Text = "共享 AID：" + (Text(data, "hostAid") ?? "尚未创建")
            + "\n环境：" + (Text(data, "label") ?? Text(data, "environmentId") ?? "尚未启动")
            + (Text(data, "deviceId") is { Length: > 0 } device ? "\n设备：" + device : "");
        if (!networkEnabled || networkState != "ready") ClearNetworkQr();
        var peers = (data["allowedPeers"] as JsonArray ?? []).OfType<JsonValue>()
            .Where(value => value.TryGetValue<string>(out var aid) && !string.IsNullOrWhiteSpace(aid)).Select(value => value.GetValue<string>()).ToArray();
        NetworkPeersSummary.Text = $"已授权 {peers.Length} 台手机；可继续生成二维码添加其他手机，每台可单独撤销。";
        if (renderedPeers is null || !renderedPeers.SequenceEqual(peers))
        {
            renderedPeers = peers; NetworkPeers.Children.Clear();
            for (var index = 0; index < peers.Length; index++)
            {
                var aid = peers[index];
                var row = new Grid { ColumnDefinitions = new ColumnDefinitions("52,*,Auto"), ColumnSpacing = 10, MinHeight = 44 };
                row.Children.Add(new TextBlock { Text = (index + 1).ToString(), VerticalAlignment = VerticalAlignment.Center });
                var identity = new SelectableTextBlock { Text = aid, TextWrapping = TextWrapping.Wrap, VerticalAlignment = VerticalAlignment.Center };
                Grid.SetColumn(identity, 1); row.Children.Add(identity);
                var revoke = new Button { Content = "撤销授权" }; Grid.SetColumn(revoke, 2);
                revoke.Click += async (_, _) => await RunServiceActionAsync(async () =>
                {
                    ApplyNetworkStatus(await client.RunAsync("network-revoke", new JsonObject { ["peerAid"] = aid }));
                    Feedback.Text = "该手机的共享授权已撤销，其他手机保留。";
                });
                row.Children.Add(revoke); NetworkPeers.Children.Add(row);
            }
            if (peers.Length == 0) NetworkPeers.Children.Add(new TextBlock { Text = "尚无授权手机，可生成二维码添加。", Opacity = 0.65 });
        }
        UpdateServiceActions();
    }

    private void ClearNetworkQr()
    {
        NetworkQrPanel.IsVisible = false; NetworkQrImage.Source = null;
        networkQrBitmap?.Dispose(); networkQrBitmap = null; networkQrExpiresAt = null;
        NetworkQrExpiry.Text = "";
    }

    private void UpdateNetworkQrExpiry()
    {
        if (networkQrExpiresAt is not { } expires) return;
        var remaining = expires - DateTimeOffset.UtcNow;
        if (remaining <= TimeSpan.Zero) { ClearNetworkQr(); return; }
        NetworkQrExpiry.Text = $"扫码凭证剩余 {Math.Ceiling(remaining.TotalSeconds)} 秒，有效期最多 5 分钟。";
    }

    private async void NetworkQrClicked(object? sender, RoutedEventArgs e) => await RunServiceActionAsync(async () =>
    {
        ClearNetworkQr();
        try
        {
            var data = await client.RunAsync("network-qr");
            if (data["expiresAt"] is not JsonValue expiry || !expiry.TryGetValue<long>(out var timestamp)
                || Text(data, "qrPngBase64") is not { Length: > 0 } encoded || encoded.Length > 1024 * 1024)
                throw new InvalidOperationException();
            var expires = DateTimeOffset.FromUnixTimeMilliseconds(timestamp);
            var maximum = DateTimeOffset.UtcNow.AddMinutes(5);
            if (expires <= DateTimeOffset.UtcNow) throw new InvalidOperationException();
            using var stream = new MemoryStream(Convert.FromBase64String(encoded));
            networkQrBitmap = new Bitmap(stream); networkQrExpiresAt = expires < maximum ? expires : maximum;
            NetworkQrImage.Source = networkQrBitmap; NetworkQrPanel.IsVisible = true;
            UpdateNetworkQrExpiry(); Feedback.Text = "请用手机扫描界面中的二维码；过期后可重新生成。";
        }
        catch
        {
            ClearNetworkQr();
            // 一次性凭证只在界面显示，错误诊断不附带 CLI 返回内容。
            throw new InvalidOperationException("生成扫码凭证失败，请确认共享已就绪后重试。");
        }
    });

    private async void NetworkStartClicked(object? sender, RoutedEventArgs e) => await RunServiceActionAsync(async () =>
    {
        ClearNetworkQr(); NetworkStatus.Text = "正在核验共享身份并启动手机共享…";
        try { ApplyNetworkStatus(await client.RunAsync("network-start", timeout: TimeSpan.FromMinutes(2))); }
        catch (Exception error) { NetworkStatus.Text = "开启共享失败：" + error.Message; throw; }
        Feedback.Text = "手机共享已开启，状态就绪后可生成扫码凭证。";
    });

    private async void NetworkStopClicked(object? sender, RoutedEventArgs e) => await RunServiceActionAsync(async () =>
    {
        ClearNetworkQr(); ApplyNetworkStatus(await client.RunAsync("network-stop", timeout: TimeSpan.FromMinutes(2)));
        Feedback.Text = "手机共享已关闭。";
    });

    private async void NetworkRefreshClicked(object? sender, RoutedEventArgs e) => await RunServiceActionAsync(async () => ApplyNetworkStatus(await client.RunAsync("network-status")));

    private HashSet<string>? savedInspectionAids;
    private IEnumerable<CheckBox> InspectionChoices => InspectionAgents.Children.OfType<CheckBox>();
    private JsonArray SelectedInspectionAids() => new JsonArray(InspectionChoices.Where(box => box.IsChecked == true)
        .Select(box => (JsonNode?)JsonValue.Create((string)box.Tag!)).ToArray());

    private async Task LoadInspectionAgentsAsync()
    {
        var listing = await client.RunAsync("chat-list");
        var previous = InspectionChoices.ToDictionary(box => (string)box.Tag!, box => box.IsChecked == true);
        InspectionAgents.Children.Clear();
        foreach (var agent in (listing["agents"] as JsonArray ?? []).OfType<JsonObject>())
        {
            if (Text(agent, "aid") is not { Length: > 0 } aid || aid == Text(listing, "bridgeAid") || Text(agent, "id") == "manager") continue;
            var selected = previous.TryGetValue(aid, out var value) ? value : (savedInspectionAids?.Contains(aid) ?? Text(agent, "id") != "personal-assistant");
            var box = new CheckBox { Tag = aid, Content = (Text(agent, "label") ?? aid) + " · " + aid, IsChecked = selected, Margin = new Thickness(0, 0, 16, 4) };
            box.Click += (_, _) => UpdateServiceActions();
            InspectionAgents.Children.Add(box);
        }
        UpdateServiceActions();
    }

    private void SelectInspectionAgents(object? sender, RoutedEventArgs e) { foreach (var box in InspectionChoices) box.IsChecked = true; UpdateServiceActions(); }
    private void ClearInspectionAgents(object? sender, RoutedEventArgs e) { foreach (var box in InspectionChoices) box.IsChecked = false; UpdateServiceActions(); }

    private void ApplyInspectionStatus(JsonObject data, bool saved = false)
    {
        savedInspectionAids = (data["aids"] as JsonArray)?.OfType<JsonValue>().Select(aid => aid.GetValue<string>()).ToHashSet();
        inspectionRunning = Flag(data, "running");
        if (!inspectionLoaded || saved || !inspectionSettingsDirty)
        {
            loadingInspectionSettings = true;
            try { InspectionEnabled.IsChecked = Flag(data, "enabled"); InspectionTime.Text = Text(data, "time") ?? "10:00"; }
            finally { loadingInspectionSettings = false; }
            inspectionSettingsDirty = false;
        }
        inspectionLoaded = true;
        var enabled = Flag(data, "enabled");
        InspectionStatus.Text = (inspectionRunning ? "巡检正在后台执行，可收起窗口后稍后刷新结果。" : "当前没有正在执行的巡检。")
            + (enabled ? "\n每日巡检：" + (Text(data, "time") ?? "10:00") + "（本机时间）" : "\n每日巡检已关闭。");
        InspectionRoot.Text = "记录位置：" + (Text(data, "root") ?? "尚未取得");
        if (!inspectionReportRendered || !JsonNode.DeepEquals(renderedInspectionReport, data["report"]))
        {
            renderedInspectionReport = data["report"]?.DeepClone(); inspectionReportRendered = true;
            InspectionResults.Children.Clear();
            if (data["report"] is JsonObject report)
            {
                InspectionResults.Children.Add(new TextBlock
                {
                    Text = "最近巡检：" + (Text(report, "runId") ?? "") + "\n开始：" + ServiceTimestamp(report["startedAt"])
                        + (report["finishedAt"] is { } finished ? "\n结束：" + ServiceTimestamp(finished) : "")
                        + (Text(report, "error") is { Length: > 0 } batchError ? "\n批次错误：" + batchError : ""), TextWrapping = TextWrapping.Wrap, Opacity = 0.7
                });
                foreach (var agent in (report["agents"] as JsonArray ?? []).OfType<JsonObject>())
                {
                    var content = new StackPanel { Spacing = 5 };
                    content.Children.Add(new TextBlock { Text = (Text(agent, "label") ?? Text(agent, "aid") ?? "Agent") + " · " + InspectionState(Text(agent, "status")), FontWeight = FontWeight.SemiBold });
                    content.Children.Add(new TextBlock { Text = Text(agent, "aid") ?? "", Opacity = 0.65, TextWrapping = TextWrapping.Wrap });
                    content.Children.Add(new TextBlock { Text = "问题：" + (Text(agent, "question") ?? "尚未出题") + "\n预期：" + (Text(agent, "expected") ?? "尚未取得"), TextWrapping = TextWrapping.Wrap });
                    content.Children.Add(new SelectableTextBlock { Text = "回复：" + (Text(agent, "reply") ?? "尚未收到回复"), TextWrapping = TextWrapping.Wrap });
                    if (Text(agent, "error") is { Length: > 0 } error) content.Children.Add(new TextBlock { Text = "说明：" + error, TextWrapping = TextWrapping.Wrap });
                    InspectionResults.Children.Add(new Border { Child = content, Padding = new Thickness(12), CornerRadius = new CornerRadius(7), Background = new SolidColorBrush(Color.Parse("#0A000000")) });
                }
            }
            if (InspectionResults.Children.Count == 0) InspectionResults.Children.Add(new TextBlock { Text = "尚无巡检记录。", Opacity = 0.65 });
        }
        UpdateServiceActions();
    }

    private async Task SaveInspectionSettingsAsync()
    {
        var time = InspectionTime.Text?.Trim() ?? "";
        if (!TimeOnly.TryParseExact(time, "HH:mm", CultureInfo.InvariantCulture, DateTimeStyles.None, out _))
        { Feedback.Text = "巡检时间请填写 24 小时制 HH:mm，例如 10:00。"; return; }
        await RunServiceActionAsync(async () =>
        {
            ApplyInspectionStatus(await client.RunAsync("inspection-configure", new JsonObject { ["enabled"] = InspectionEnabled.IsChecked == true, ["time"] = time, ["aids"] = SelectedInspectionAids() }), saved: true);
            Feedback.Text = "每日巡检设置已保存。";
        });
    }

    private static string InspectionState(string? value) => value switch
    {
        "passed" => "通过", "wrong" => "回复不符合预期", "timeout" => "等待超时", "unknown" => "结果未知", "pending" => "等待回复", "error" => "执行失败", _ => "尚未完成"
    };

    private static string ServiceTimestamp(JsonNode? value)
    {
        try
        {
            if (value is JsonValue number && number.TryGetValue<long>(out var timestamp)) return DateTimeOffset.FromUnixTimeMilliseconds(timestamp).ToLocalTime().ToString("yyyy-MM-dd HH:mm:ss");
            if (value is JsonValue text && text.TryGetValue<string>(out var raw) && DateTimeOffset.TryParse(raw, out var date)) return date.ToLocalTime().ToString("yyyy-MM-dd HH:mm:ss");
        }
        catch (ArgumentOutOfRangeException) { }
        return "尚未取得";
    }

    private void InspectionTimeChanged(object? sender, TextChangedEventArgs e)
    {
        if (!loadingInspectionSettings && inspectionLoaded) inspectionSettingsDirty = true;
    }

    private async void InspectionEnabledClicked(object? sender, RoutedEventArgs e) { inspectionSettingsDirty = true; await SaveInspectionSettingsAsync(); }
    private async void InspectionSaveClicked(object? sender, RoutedEventArgs e) => await SaveInspectionSettingsAsync();
    private async void InspectionRefreshClicked(object? sender, RoutedEventArgs e) => await RunServiceActionAsync(async () =>
    {
        try { ApplyInspectionStatus(await client.RunAsync("inspection-status")); }
        finally { await LoadInspectionHistoryAsync(inspectionHistoryPage); }
    });
    private async void InspectionRunClicked(object? sender, RoutedEventArgs e) => await RunServiceActionAsync(async () =>
    {
        ApplyInspectionStatus(await client.RunAsync("inspection-run", new JsonObject { ["aids"] = SelectedInspectionAids() }));
        Feedback.Text = "已启动后台巡检，回复结果稍后更新。";
    });
}
