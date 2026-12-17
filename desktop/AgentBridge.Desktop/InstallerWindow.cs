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
        progressScroll.Content = progress; panel.Children.Add(progressScroll);
        Content = panel;
        Opened += async (_, _) => await InitializeAsync();
        retry.Click += async (_, _) => { if (connecting) await ContinueAsync(); else await InitializeAsync(); };
        associate.Click += async (_, _) => await ContinueAsync();
        copyProgress.Click += async (_, _) => { if (Clipboard is { } clipboard) await clipboard.SetTextAsync(history.ToString()); };
        finish.Click += async (_, _) => { if (selectionReady && !Succeeded) await RunSelectionAsync(skip: true); else Close(); };
        Closing += (_, e) => { if (busy) { e.Cancel = true; heading.Text = "初始化正在执行，请等待当前操作完成"; } };
    }

    public async Task InitializeAsync(bool rescan = false)
    {
        if (historyOnly) { ShowHistory(); return; }
        if (busy) return;
        busy = true; Succeeded = false; retry.IsVisible = false; finish.IsEnabled = false;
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
            heading.Text = "身份已准备，请选择现在关联的 Agent";
            finish.Content = "暂不关联，继续";
        }
        catch (Exception error) { Failed(error); }
        finally { busy = false; finish.IsEnabled = true; }
    }

    private async Task<string?> RunTaskAsync(string operation, JsonObject input)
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
            }
            var state = Text(task, "status");
            if (state == "completed")
            {
                return message;
            }
            if (state != "running") throw new InvalidOperationException(Text(task, "error") ?? Text(task, "message") ?? "初始化未完成。");
            var id = Text(task, "id") ?? throw new InvalidOperationException("安装任务编号缺失。");
            await Task.Delay(1000);
            result = await client.RunAsync("task", new JsonObject { ["taskId"] = id });
        }
    }


    private async Task LoadChoicesAsync()
    {
        var data = await client.RunAsync("scan", timeout: TimeSpan.FromMinutes(3));
        agentRows.Children.Clear(); agentChoices.Clear();
        foreach (var agent in (data["agents"] as JsonArray ?? []).OfType<JsonObject>().Where(item => item["detected"]?.GetValue<bool>() == true || item["bound"]?.GetValue<bool>() == true))
        {
            var id = agent["id"]?.GetValue<string>(); var aid = agent["aid"]?.GetValue<string>();
            var bound = agent["bound"]?.GetValue<bool>() == true;
            var ready = bound || agent["identityPrepared"]?.GetValue<bool>() == true;
            var selected = new CheckBox { IsChecked = false, IsEnabled = ready && !string.IsNullOrEmpty(aid) };
            var row = new Grid { ColumnDefinitions = new ColumnDefinitions("40,150,*"), ColumnSpacing = 8, MinHeight = 56 };
            row.Children.Add(selected);
            var label = new TextBlock { Text = agent["label"]?.GetValue<string>() ?? id, TextWrapping = TextWrapping.Wrap, VerticalAlignment = VerticalAlignment.Center };
            Grid.SetColumn(label, 1); row.Children.Add(label);
            var identity = new SelectableTextBlock { Text = $"{aid ?? "身份尚未准备，请重试初始化"}\n{(bound ? "已有关联；勾选检查连接并允许必要重启" : ready ? "AID 已创建，待关联" : agent["error"]?.GetValue<string>())}", TextWrapping = TextWrapping.Wrap };
            Grid.SetColumn(identity, 2); row.Children.Add(identity); agentRows.Children.Add(row);
            if (id is not null && ready && aid is not null) agentChoices[id] = (selected, aid);
        }
        if (agentRows.Children.Count == 0) agentRows.Children.Add(new TextBlock { Text = "未发现受支持的桌面 Agent，可继续完成安装，以后重新扫描。" });
    }

    private Task ContinueAsync() => RunSelectionAsync(skip: false);
    private async Task RunSelectionAsync(bool skip)
    {
        if (busy || !selectionReady) return;
        busy = true; connecting = true; retry.IsVisible = false; finish.IsEnabled = false; associate.IsEnabled = false; selectionPanel.IsEnabled = false;
        try
        {
            var agents = new JsonObject();
            if (!skip) foreach (var (id, choice) in agentChoices.Where(item => item.Value.selected.IsChecked == true))
                agents[id] = new JsonObject { ["mode"] = "bind", ["aid"] = choice.aid };
            string? message = null;
            if (agents.Count > 0)
            {
                heading.Text = "正在关联所选 Agent 并恢复连接";
                AppendProgress("已确认关联并按需重启：" + string.Join("、", agents.Select(item => item.Key)));
                message = await RunTaskAsync("onboard", new JsonObject { ["agents"] = agents, ["noDesktopRestart"] = false });
            }
            else AppendProgress("已选择暂不关联；预创建 AID 保留，未启动或重启桌面 Agent。以后可在桌面 Agent 页选择“关联并连接”。");
            Directory.CreateDirectory(Path.GetDirectoryName(historyPath)!);
            await File.WriteAllTextAsync(historyPath + ".tmp", history.ToString());
            File.Move(historyPath + ".tmp", historyPath, true);
            Succeeded = true; connecting = false; selectionPanel.IsVisible = false; associate.IsVisible = false;
            heading.Text = message?.Contains("连接待处理", StringComparison.Ordinal) == true ? "安装已完成；部分桌面连接待处理" : "安装与身份初始化已完成";
            finish.Content = "下一步";
        }
        catch (Exception error) { Failed(error); }
        finally { busy = false; finish.IsEnabled = true; associate.IsEnabled = true; selectionPanel.IsEnabled = true; }
    }

    private void Failed(Exception error)
    {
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
        "running" => "执行中", "completed" => "完成", "failed" => "失败", "skipped" => "跳过", _ => state
    };
}
