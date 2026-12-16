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
        Width = 760; Height = 620; MinWidth = 600; MinHeight = 460;
        WindowStartupLocation = WindowStartupLocation.CenterScreen;
        var paths = new SelectableTextBlock
        {
            Text = $"程序目录：{location.InstallRoot}\n执行文件：{Path.Combine(location.InstallRoot, "desktop", "agent-bridge-desktop.exe")}\n个人数据：{Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".agent-bridge")}\n维护日志：{Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "agent-bridge-aun", "maintenance.log")}",
            TextWrapping = Avalonia.Media.TextWrapping.Wrap
        };
        var buttons = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 12, HorizontalAlignment = HorizontalAlignment.Right, Children = { copyProgress, retry, finish } };
        var panel = new DockPanel { Margin = new Avalonia.Thickness(24), LastChildFill = true };
        var titlePanel = new StackPanel { Spacing = 14, Margin = new Avalonia.Thickness(0, 0, 0, 16), Children = { heading, paths } };
        DockPanel.SetDock(titlePanel, Dock.Top); panel.Children.Add(titlePanel);
        DockPanel.SetDock(buttons, Dock.Bottom); panel.Children.Add(buttons);
        progressScroll.Content = progress; panel.Children.Add(progressScroll);
        Content = panel;
        Opened += async (_, _) => await InitializeAsync();
        retry.Click += async (_, _) => await InitializeAsync();
        copyProgress.Click += async (_, _) => { if (Clipboard is { } clipboard) await clipboard.SetTextAsync(history.ToString()); };
        finish.Click += (_, _) => Close();
        Closing += (_, e) => { if (busy) { e.Cancel = true; heading.Text = "初始化正在执行，请等待当前操作完成"; } };
    }

    public async Task InitializeAsync()
    {
        if (historyOnly) { ShowHistory(); return; }
        if (busy) return;
        busy = true; Succeeded = false; retry.IsVisible = false; finish.IsEnabled = false;
        finish.Content = "关闭";
        heading.Text = "正在下载后台并初始化，请保持联网";
        previousMessage = null; previousSteps.Clear();
        AppendProgress($"第 {++attempts} 次初始化：创建 Bridge 身份并关联已发现的 Agent；不重启客户端、不发送测试消息。连接待处理项可在安装结束后进入“桌面 Agent”确认重启，再单独测试。");
        try
        {
            var result = await client.RunAsync("setup", new JsonObject());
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
                    Directory.CreateDirectory(Path.GetDirectoryName(historyPath)!);
                    await File.WriteAllTextAsync(historyPath + ".tmp", history.ToString());
                    File.Move(historyPath + ".tmp", historyPath, true);
                    Succeeded = true;
                    heading.Text = message?.Contains("连接待处理", StringComparison.Ordinal) == true
                        ? "安装已完成；部分桌面连接待处理"
                        : "安装与身份初始化已完成";
                    finish.Content = "下一步"; return;
                }
                if (state != "running") throw new InvalidOperationException(Text(task, "error") ?? Text(task, "message") ?? "初始化未完成。");
                var id = Text(task, "id") ?? throw new InvalidOperationException("安装任务编号缺失。");
                await Task.Delay(1000);
                result = await client.RunAsync("task", new JsonObject { ["taskId"] = id });
            }
        }
        catch (Exception error)
        {
            heading.Text = "安装初始化未完成";
            AppendProgress(error.Message + "\n已有进度保留，修正问题后可重试；关闭将向安装程序返回失败。", true);
            retry.IsVisible = true;
        }
        finally { busy = false; finish.IsEnabled = true; }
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
