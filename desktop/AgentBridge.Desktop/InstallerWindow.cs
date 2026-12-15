using Avalonia.Controls;
using Avalonia.Layout;
using System.Text.Json.Nodes;

namespace AgentBridge.Desktop;

public sealed class InstallerWindow : Window
{
    private readonly CliClient client;
    private readonly SelectableTextBlock progress = new() { TextWrapping = Avalonia.Media.TextWrapping.Wrap };
    private readonly TextBlock heading = new() { Text = "正在准备安装初始化", FontSize = 22 };
    private readonly Button retry = new() { Content = "重试初始化", IsVisible = false };
    private readonly Button finish = new() { Content = "关闭", IsEnabled = false };
    private bool busy;
    public bool Succeeded { get; private set; }

    public InstallerWindow(BridgeLocation location)
    {
        client = new CliClient(location);
        Title = "Agent Bridge 桌面 · 安装初始化";
        Width = 760; Height = 620; MinWidth = 600; MinHeight = 460;
        WindowStartupLocation = WindowStartupLocation.CenterScreen;
        var paths = new SelectableTextBlock
        {
            Text = $"程序目录：{location.InstallRoot}\n执行文件：{Path.Combine(location.InstallRoot, "desktop", "agent-bridge-desktop.exe")}\n个人数据：{Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".agent-bridge")}\n维护日志：{Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "agent-bridge-aun", "maintenance.log")}",
            TextWrapping = Avalonia.Media.TextWrapping.Wrap
        };
        var buttons = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 12, HorizontalAlignment = HorizontalAlignment.Right, Children = { retry, finish } };
        var panel = new DockPanel { Margin = new Avalonia.Thickness(24), LastChildFill = true };
        var titlePanel = new StackPanel { Spacing = 14, Margin = new Avalonia.Thickness(0, 0, 0, 16), Children = { heading, paths } };
        DockPanel.SetDock(titlePanel, Dock.Top); panel.Children.Add(titlePanel);
        DockPanel.SetDock(buttons, Dock.Bottom); panel.Children.Add(buttons);
        panel.Children.Add(new ScrollViewer { Content = progress, HorizontalScrollBarVisibility = Avalonia.Controls.Primitives.ScrollBarVisibility.Disabled });
        Content = panel;
        Opened += async (_, _) => await InitializeAsync();
        retry.Click += async (_, _) => await InitializeAsync();
        finish.Click += (_, _) => Close();
        Closing += (_, e) => { if (busy) { e.Cancel = true; heading.Text = "初始化正在执行，请等待当前操作完成"; } };
    }

    public async Task InitializeAsync()
    {
        if (busy) return;
        busy = true; Succeeded = false; retry.IsVisible = false; finish.IsEnabled = false;
        heading.Text = "正在下载后台并初始化，请保持联网";
        progress.Text = "随后将创建 Bridge 身份、连接已发现的 Agent，并逐个发送验证消息。可能重启对应客户端。";
        try
        {
            var result = await client.RunAsync("setup", new JsonObject());
            while (true)
            {
                var task = result["task"] as JsonObject ?? throw new InvalidOperationException("安装任务未返回有效进度。");
                string? Text(JsonObject item, string name) => item[name]?.GetValue<string>();
                progress.Text = Text(task, "message") + "\n\n" + string.Join("\n\n", (task["steps"] as JsonArray ?? []).OfType<JsonObject>().Select(step =>
                    $"{Text(step, "label")}：{StateLabel(Text(step, "status"))}\n{Text(step, "detail")}\n{Text(step, "error")}"));
                var state = Text(task, "status");
                if (state == "completed") { Succeeded = true; heading.Text = "安装初始化及消息验证已完成"; finish.Content = "继续安装"; return; }
                if (state != "running") throw new InvalidOperationException(Text(task, "error") ?? Text(task, "message") ?? "初始化未完成。");
                var id = Text(task, "id") ?? throw new InvalidOperationException("安装任务编号缺失。");
                await Task.Delay(1000);
                result = await client.RunAsync("task", new JsonObject { ["taskId"] = id });
            }
        }
        catch (Exception error)
        {
            heading.Text = "安装初始化未完成";
            progress.Text += "\n\n" + error.Message + "\n已有进度保留，修正问题后可重试；关闭将向安装程序返回失败。";
            retry.IsVisible = true;
        }
        finally { busy = false; finish.IsEnabled = true; }
    }

    private static string? StateLabel(string? state) => state switch
    {
        "running" => "执行中", "completed" => "完成", "failed" => "失败", "skipped" => "跳过", _ => state
    };
}
