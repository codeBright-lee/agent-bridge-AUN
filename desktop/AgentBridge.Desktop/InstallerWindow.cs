using Avalonia.Controls;
using Avalonia.Controls.Documents;
using Avalonia.Media;
using Avalonia.Platform;
using System.Text;
using System.Security.Cryptography;
using Avalonia.Layout;
using System.Text.Json.Nodes;

namespace AgentBridge.Desktop;

public sealed class InstallerWindow : Window
{
    private readonly CliClient client;
    private readonly bool historyOnly;
    private readonly string historyPath;
    private readonly SelectableTextBlock progress = new() { TextWrapping = TextWrapping.Wrap, Inlines = new InlineCollection() };
    private readonly ScrollViewer progressScroll = new() { HorizontalScrollBarVisibility = Avalonia.Controls.Primitives.ScrollBarVisibility.Disabled };
    private readonly Button copyProgress = new() { Content = "复制全部记录" };
    private readonly StringBuilder history = new();
    private readonly Dictionary<string, string> previousSteps = new();
    private readonly Dictionary<string, JsonObject> itemResults = new();
    private readonly StackPanel resultRows = new() { Spacing = 6 };
    private string? previousMessage;
    private int attempts;
    private readonly TextBlock heading = new() { Text = "正在准备安装初始化", FontSize = 22 };
    private readonly Button retry = new() { Content = "重试初始化", IsVisible = false };
    private readonly Button finish = new() { Content = "关闭", IsEnabled = false };
    private readonly StackPanel agentRows = new() { Spacing = 4 };
    private readonly StackPanel selectionPanel = new() { Spacing = 10, IsVisible = false };
    private readonly Button associate = new() { Content = "关联所选并继续", IsVisible = false };
    private readonly Dictionary<string, (CheckBox selected, string aid)> agentChoices = new();
    private bool selectionReady;
    private bool connecting;
    private bool selectionFinished;
    private bool backendFailed;
    private bool retryRescan;
    private string? retryItemKey;
    private string? completionMessage;
    private bool busy;
    public bool Succeeded { get; private set; }

    public InstallerWindow(BridgeLocation location, bool historyOnly = false)
    {
        client = new CliClient(location);
        this.historyOnly = historyOnly;
        var state = Environment.GetEnvironmentVariable("AGENT_BRIDGE_STATE_DIR");
        var scope = Path.TrimEndingDirectorySeparator(location.InstallRoot) + "\0" + state;
        if (OperatingSystem.IsWindows()) scope = scope.ToUpperInvariant();
        var key = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(scope)))[..24];
        var recordRoot = !string.IsNullOrEmpty(state) ? state : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "agent-bridge-aun");
        historyPath = Path.Combine(recordRoot, "desktop-installation", key + ".log");
        Title = "Agent Bridge 桌面 · 安装初始化";
        using (var icon = AssetLoader.Open(new Uri("avares://agent-bridge-desktop/Assets/agent-bridge.ico"))) Icon = new WindowIcon(icon);
        Width = 900; Height = 780; MinWidth = 720; MinHeight = 560;
        WindowStartupLocation = WindowStartupLocation.CenterScreen;
        var paths = new SelectableTextBlock
        {
            Text = $"程序目录：{location.InstallRoot}\n执行文件：{Path.Combine(location.InstallRoot, "desktop", "agent-bridge-desktop.exe")}\n个人数据：{Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".agent-bridge")}\n维护日志：{Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "agent-bridge-aun", "maintenance.log")}",
            TextWrapping = Avalonia.Media.TextWrapping.Wrap
        };
        var buttons = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 12, HorizontalAlignment = HorizontalAlignment.Right, Children = { copyProgress, retry, associate, finish } };
        var panel = new DockPanel { Margin = new Avalonia.Thickness(24), LastChildFill = true };
        var titlePanel = new StackPanel { Spacing = 14, Margin = new Avalonia.Thickness(0, 0, 0, 16), Children = { heading, paths } };
        DockPanel.SetDock(titlePanel, Dock.Top); panel.Children.Add(titlePanel);
        DockPanel.SetDock(buttons, Dock.Bottom); panel.Children.Add(buttons);
        var all = new Button { Content = "全选" }; var none = new Button { Content = "全不选" };
        var rescan = new Button { Content = "重新扫描并准备 AID" };
        all.Click += (_, _) => { foreach (var choice in agentChoices.Values) if (choice.selected.IsEnabled) choice.selected.IsChecked = true; };
        none.Click += (_, _) => { foreach (var choice in agentChoices.Values) choice.selected.IsChecked = false; };
        rescan.Click += async (_, _) => await InitializeAsync(rescan: true);
        selectionPanel.Children.Add(new TextBlock { Text = "第三步：选择现在关联的桌面 Agent", FontSize = 20 });
        selectionPanel.Children.Add(new TextBlock { Text = "已发现的 Agent 均先创建 AID。勾选后将关联并连接，必要时会重启客户端以启用 CDP 调试参数，请先保存工作。未勾选项不会重启，可稍后在桌面页关联；原有已关联项保持关联。", TextWrapping = TextWrapping.Wrap });
        selectionPanel.Children.Add(new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10, Children = { all, none, rescan } });
        selectionPanel.Children.Add(new ScrollViewer { Content = agentRows, MaxHeight = 220 });
        selectionPanel.Margin = new Avalonia.Thickness(0, 0, 0, 14);
        DockPanel.SetDock(selectionPanel, Dock.Top); panel.Children.Add(selectionPanel);
        var resultsScroll = new ScrollViewer { Content = resultRows, MaxHeight = 180, HorizontalScrollBarVisibility = Avalonia.Controls.Primitives.ScrollBarVisibility.Disabled };
        DockPanel.SetDock(resultsScroll, Dock.Top); panel.Children.Add(resultsScroll);
        progressScroll.Content = progress; panel.Children.Add(progressScroll);
        Content = panel;
        Opened += async (_, _) => await InitializeAsync();
        retry.Click += async (_, _) => { if (retryItemKey is { } key) await RetryItemAsync(key); else if (connecting) await ContinueAsync(); else await InitializeAsync(retryRescan); };
        associate.Click += async (_, _) => await ContinueAsync();
        copyProgress.Click += async (_, _) => { if (Clipboard is { } clipboard) await clipboard.SetTextAsync(history.ToString()); };
        finish.Click += async (_, _) => { if (selectionReady && !Succeeded) await RunSelectionAsync(skip: true); else Close(); };
        Closing += (_, e) => { if (busy) { e.Cancel = true; heading.Text = "初始化正在执行，请等待当前操作完成"; } };
    }

    public async Task InitializeAsync(bool rescan = false)
    {
        if (historyOnly) { ShowHistory(); return; }
        if (busy) return;
        SetBusy(true); Succeeded = false; retry.IsVisible = false; retryItemKey = null; retryRescan = rescan;
        selectionFinished = false; completionMessage = null;
        connecting = false; selectionReady = false; selectionPanel.IsVisible = false; associate.IsVisible = false;
        finish.Content = "关闭";
        heading.Text = rescan ? "正在重新扫描并准备身份" : "正在下载后台并初始化，请保持联网";
        previousMessage = null; previousSteps.Clear();
        AppendProgress($"第 {++attempts} 次初始化：准备 Bridge 和已发现 Agent 的 AID；尚不关联或重启。完成后请选择现在关联的客户端，安装过程不发送聊天测试消息。");
        try
        {
            await RunTaskAsync(rescan ? "onboard" : "setup", rescan ? new JsonObject { ["agents"] = new JsonObject(), ["autoDiscover"] = true, ["identitiesOnly"] = true, ["noDesktopRestart"] = true } : new JsonObject());
            await LoadChoicesAsync();
            selectionReady = true; selectionPanel.IsVisible = true; associate.IsVisible = true;
            finish.Content = "暂不关联，继续";
            UpdateCompletionState();
        }
        catch (Exception error) { Failed(error); }
        finally { await SaveHistoryAsync(); SetBusy(false); }
    }

    private async Task<JsonObject> RunTaskAsync(string operation, JsonObject input)
    {
        previousMessage = null; previousSteps.Clear();
        var result = await client.RunAsync(operation, input);
        while (true)
        {
            var task = result["task"] as JsonObject ?? throw new InvalidOperationException("安装任务未返回有效进度。");
            string? Text(JsonObject item, string name) => item[name]?.GetValue<string>();
            var message = Text(task, "message");
            if (message != previousMessage) { AppendProgress(message); previousMessage = message; }
            foreach (var step in (task["steps"] as JsonArray ?? []).OfType<JsonObject>())
            {
                var detail = $"{Text(step, "label")}：{StateLabel(Text(step, "status"))}\n{Text(step, "detail")}\n{Text(step, "error")}";
                var key = Text(step, "id") ?? Text(step, "label") ?? "步骤";
                if (previousSteps.GetValueOrDefault(key) != detail)
                {
                    AppendProgress(detail, Text(step, "status") == "failed"); previousSteps[key] = detail;
                }
                RecordItem(operation, input, step);
            }
            RenderItemResults();
            var state = Text(task, "status");
            if (state == "completed")
            {
                var unfinished = (task["steps"] as JsonArray ?? []).OfType<JsonObject>().FirstOrDefault(step => Text(step, "status") is "pending" or "running");
                var fatal = (task["steps"] as JsonArray ?? []).OfType<JsonObject>().FirstOrDefault(step => Text(step, "status") == "failed" && !IsItemStep(Text(step, "id")));
                if (fatal is not null) throw new InvalidOperationException(Text(fatal, "error") ?? Text(fatal, "detail") ?? "后台初始化失败。");
                if (unfinished is not null) throw new InvalidOperationException("任务已结束，但部分步骤尚未完成，请重试后台操作。");
                backendFailed = false; retry.IsVisible = false; retryItemKey = null;
                return task;
            }
            if (state != "running") throw new InvalidOperationException(Text(task, "error") ?? Text(task, "message") ?? "初始化未完成。");
            var id = Text(task, "id") ?? throw new InvalidOperationException("安装任务编号缺失。");
            await Task.Delay(1000);
            result = await client.RunAsync("task", new JsonObject { ["taskId"] = id });
        }
    }

    private static bool IsItemStep(string? id) => !string.IsNullOrEmpty(id) && id is not ("backend" or "bridge" or "discovery" or "aid-renewal" or "mobile-aid-renewal");

    private void RecordItem(string operation, JsonObject input, JsonObject step)
    {
        var id = step["id"]?.GetValue<string>();
        if (!IsItemStep(id)) return;
        var pluginUpdate = id!.StartsWith("plugin-update:", StringComparison.Ordinal);
        var pluginId = pluginUpdate ? id["plugin-update:".Length..] : id;
        var association = operation == "onboard" && input["autoDiscover"]?.GetValue<bool>() != true && input["identitiesOnly"]?.GetValue<bool>() != true;
        var choice = association ? input["agents"]?[pluginId] as JsonObject : null;
        if (association && !pluginUpdate && choice is null) return;
        var action = pluginUpdate ? "plugin-update" : association ? "onboard" : "setup-agent";
        var key = action + ":" + pluginId;
        var item = (JsonObject)step.DeepClone();
        item["operation"] = action; item["pluginId"] = pluginId;
        item["input"] = association && !pluginUpdate
            ? new JsonObject { ["agents"] = new JsonObject { [pluginId] = choice!.DeepClone() }, ["noDesktopRestart"] = false }
            : new JsonObject { ["pluginId"] = pluginId };
        itemResults[key] = item;
    }


    private async Task LoadChoicesAsync()
    {
        var data = await client.RunAsync("scan", timeout: TimeSpan.FromMinutes(3));
        var selectedIds = agentChoices.Where(item => item.Value.selected.IsChecked == true).Select(item => item.Key).ToHashSet();
        agentRows.Children.Clear(); agentChoices.Clear();
        foreach (var agent in (data["agents"] as JsonArray ?? []).OfType<JsonObject>().Where(item => item["detected"]?.GetValue<bool>() == true || item["bound"]?.GetValue<bool>() == true))
        {
            var id = agent["id"]?.GetValue<string>(); var aid = agent["aid"]?.GetValue<string>();
            var bound = agent["bound"]?.GetValue<bool>() == true;
            var ready = bound || agent["identityPrepared"]?.GetValue<bool>() == true;
            var skipped = id is not null && itemResults.GetValueOrDefault("setup-agent:" + id)?["status"]?.GetValue<string>() == "skipped";
            var selected = new CheckBox { IsChecked = !skipped && id is not null && selectedIds.Contains(id), IsEnabled = ready && !string.IsNullOrEmpty(aid) && !skipped };
            var row = new Grid { ColumnDefinitions = new ColumnDefinitions("40,150,*"), ColumnSpacing = 8, MinHeight = 56 };
            row.Children.Add(selected);
            var label = new TextBlock { Text = agent["label"]?.GetValue<string>() ?? id, TextWrapping = TextWrapping.Wrap, VerticalAlignment = VerticalAlignment.Center };
            Grid.SetColumn(label, 1); row.Children.Add(label);
            var identity = new SelectableTextBlock { Text = $"{aid ?? "身份尚未准备，可在逐项结果中重试或跳过"}\n{(bound ? "已有关联；勾选检查连接并允许必要重启" : ready ? "AID 已创建，待关联" : agent["error"]?.GetValue<string>())}", TextWrapping = TextWrapping.Wrap };
            Grid.SetColumn(identity, 2); row.Children.Add(identity); agentRows.Children.Add(row);
            if (id is not null && ready && aid is not null) agentChoices[id] = (selected, aid);
        }
        if (agentRows.Children.Count == 0) agentRows.Children.Add(new TextBlock { Text = "未发现受支持的桌面 Agent，可继续完成安装，以后重新扫描。" });
    }

    private Task ContinueAsync() => RunSelectionAsync(skip: false);
    private async Task RunSelectionAsync(bool skip)
    {
        if (busy || !selectionReady) return;
        var retryBackend = backendFailed && connecting;
        SetBusy(true); connecting = true; retry.IsVisible = false;
        try
        {
            var agents = new JsonObject();
            if (!skip) foreach (var (id, choice) in agentChoices.Where(item => item.Value.selected.IsChecked == true && item.Value.selected.IsEnabled))
                if (itemResults.GetValueOrDefault("onboard:" + id)?["status"]?.GetValue<string>() is not ("done" or "preserved" or "skipped"))
                    agents[id] = new JsonObject { ["mode"] = "bind", ["aid"] = choice.aid };
            if (agents.Count > 0 || retryBackend)
            {
                heading.Text = "正在关联所选 Agent 并恢复连接";
                AppendProgress("已确认关联并按需重启：" + string.Join("、", agents.Select(item => item.Key)));
                var task = await RunTaskAsync("onboard", new JsonObject { ["agents"] = agents, ["noDesktopRestart"] = false });
                completionMessage = task["message"]?.GetValue<string>();
            }
            else AppendProgress("已选择暂不关联；预创建 AID 保留，未启动或重启桌面 Agent。以后可在桌面 Agent 页选择“关联并连接”。");
            selectionFinished = true; selectionReady = false; connecting = false;
            selectionPanel.IsVisible = false; associate.IsVisible = false;
            UpdateCompletionState();
        }
        catch (Exception error) { Failed(error); }
        finally { await SaveHistoryAsync(); SetBusy(false); }
    }

    private async Task RetryItemAsync(string key)
    {
        if (busy || backendFailed && retryItemKey != key || !itemResults.TryGetValue(key, out var item) || item["status"]?.GetValue<string>() != "failed") return;
        SetBusy(true); retry.IsVisible = false;
        try
        {
            var operation = item["operation"]!.GetValue<string>();
            AppendProgress($"只重试此项：{ItemLabel(item)}（{key}）；其它成功项保持不变。");
            var task = await RunTaskAsync(operation, (JsonObject)item["input"]!.DeepClone());
            if (operation == "onboard") completionMessage = task["message"]?.GetValue<string>();
            if (!selectionFinished && selectionReady && operation != "onboard") await LoadChoicesAsync();
            UpdateCompletionState();
        }
        catch (Exception error)
        {
            item = itemResults[key];
            item["status"] = "failed"; item["detail"] = "单项重试未完成；其它项目仍可单独处理。"; item["error"] = error.Message;
            retryItemKey = null; AppendProgress($"{ItemLabel(item)}重试失败：{error.Message}", true); UpdateCompletionState();
        }
        finally { await SaveHistoryAsync(); SetBusy(false); }
    }

    private async Task SkipItemAsync(string key)
    {
        if (busy || backendFailed || !itemResults.TryGetValue(key, out var item) || item["status"]?.GetValue<string>() != "failed") return;
        SetBusy(true);
        try
        {
            item["status"] = "skipped";
            AppendProgress($"跳过此项：{ItemLabel(item)}（{key}）；原失败详情：{item["detail"]?.GetValue<string>()}\n{item["error"]?.GetValue<string>()}");
            if (item["operation"]?.GetValue<string>() == "setup-agent" && agentChoices.TryGetValue(item["pluginId"]!.GetValue<string>(), out var choice))
            {
                choice.selected.IsChecked = false; choice.selected.IsEnabled = false;
            }
            UpdateCompletionState();
        }
        catch (Exception error) { Failed(error); }
        finally { await SaveHistoryAsync(); SetBusy(false); }
    }

    private void RenderItemResults()
    {
        resultRows.Children.Clear();
        foreach (var (key, item) in itemResults)
        {
            var row = new StackPanel { Spacing = 4 };
            row.Children.Add(new SelectableTextBlock { Text = $"{ItemLabel(item)}：{StateLabel(item["status"]?.GetValue<string>())}\n{item["detail"]?.GetValue<string>()}\n{item["error"]?.GetValue<string>()}", TextWrapping = TextWrapping.Wrap });
            if (item["status"]?.GetValue<string>() == "failed")
            {
                var retryItem = new Button { Content = "只重试此项" }; retryItem.Click += async (_, _) => await RetryItemAsync(key);
                var skipItem = new Button { Content = "跳过此项" }; skipItem.Click += async (_, _) => await SkipItemAsync(key);
                row.Children.Add(retryItem); row.Children.Add(skipItem);
            }
            resultRows.Children.Add(row);
        }
        resultRows.IsVisible = resultRows.Children.Count > 0;
    }

    private void SetBusy(bool value)
    {
        busy = value; copyProgress.IsEnabled = !value;
        finish.IsEnabled = !value; associate.IsEnabled = !value; selectionPanel.IsEnabled = !value;
        retry.IsEnabled = !value; resultRows.IsEnabled = !value && !backendFailed;
    }

    private async Task SaveHistoryAsync()
    {
        var report = new StringBuilder();
        foreach (var (label, states) in new[] { ("成功", new[] { "done", "preserved" }), ("失败", new[] { "failed" }), ("跳过", new[] { "skipped" }) })
        {
            var items = itemResults.Where(pair => states.Contains(pair.Value["status"]?.GetValue<string>()));
            report.Append(label).Append("：").AppendLine(items.Any() ? string.Join("；", items.Select(pair => $"{ItemLabel(pair.Value)}（{pair.Key}） {pair.Value["detail"]?.GetValue<string>()} {pair.Value["error"]?.GetValue<string>()}")) : "无");
        }
        AppendProgress(report.ToString());
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(historyPath)!);
            await File.WriteAllTextAsync(historyPath + ".tmp", history.ToString());
            File.Move(historyPath + ".tmp", historyPath, true);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { Failed(new IOException("未能保存安装报告：" + error.Message, error)); }
    }

    private void UpdateCompletionState()
    {
        RenderItemResults();
        var unresolved = itemResults.Values.Any(item => item["status"]?.GetValue<string>() is not ("done" or "preserved" or "skipped"));
        Succeeded = selectionFinished && !backendFailed && !unresolved;
        if (!selectionFinished)
        {
            heading.Text = unresolved ? "部分身份准备失败；可逐项处理，并选择其它可用 Agent" : "身份已准备，请选择现在关联的 Agent";
            return;
        }
        heading.Text = !Succeeded ? "仍有失败项目；请逐项重试或跳过" : itemResults.Values.Any(item => item["status"]?.GetValue<string>() == "skipped")
            ? "安装已完成；部分项目已跳过，失败详情已保存" : completionMessage?.Contains("连接待处理", StringComparison.Ordinal) == true ? "安装已完成；部分桌面连接待处理" : "安装与身份初始化已完成";
        finish.Content = Succeeded ? "下一步" : "关闭（返回失败）";
    }

    private static string ItemLabel(JsonObject item) => $"{item["label"]?.GetValue<string>() ?? item["pluginId"]?.GetValue<string>()}（{item["operation"]?.GetValue<string>() switch { "plugin-update" => "插件更新", "onboard" => "关联", _ => "身份准备" }}）";

    private void Failed(Exception error)
    {
        Succeeded = false; backendFailed = true;
        heading.Text = "安装初始化未完成";
        AppendProgress(error.Message + "\n已有进度保留，修正问题后可重试；关闭将向安装程序返回失败。", true);
        retry.IsVisible = true;
    }


    private void ShowHistory()
    {
        Succeeded = true; finish.IsEnabled = true; finish.Content = "下一步";
        heading.Text = "安装初始化记录";
        history.Clear();
        try { history.Append(File.ReadAllText(historyPath)); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            history.Append($"未能读取本次初始化记录：{error.Message}\n记录位置：{historyPath}");
        }
        progress.Text = history.ToString();
    }

    private void AppendProgress(string? message, bool failed = false)
    {
        if (string.IsNullOrWhiteSpace(message)) return;
        var follow = progressScroll.Offset.Y + progressScroll.Viewport.Height >= progressScroll.Extent.Height - 24;
        var stamp = $"[{DateTime.Now:HH:mm:ss}] ";
        history.Append(stamp).AppendLine(message.Trim()).AppendLine();
        progress.Inlines!.Add(new Run { Text = stamp, Foreground = Brushes.Gray });
        var text = new Run { Text = message.Trim() + "\n\n" };
        // 普通记录继承主题文字颜色；显式设置 null 会使正文无法绘制。
        if (failed) text.Foreground = Brushes.Firebrick;
        progress.Inlines.Add(text);
        if (follow) Avalonia.Threading.Dispatcher.UIThread.Post(() => progressScroll.ScrollToEnd());
    }

    private static string? StateLabel(string? state) => state switch
    {
        "pending" => "等待", "running" => "执行中", "completed" or "done" => "完成", "preserved" => "保留", "failed" => "失败", "skipped" => "跳过", _ => state
    };
}
