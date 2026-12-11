using Avalonia;
using Avalonia.Controls;
using Avalonia.Interactivity;
using Avalonia.Layout;
using Avalonia.Threading;
using Avalonia.Platform.Storage;
using System.Diagnostics;
using System.Text.Json.Nodes;

namespace AgentBridge.Desktop;

public partial class MainWindow : Window
{
    private readonly CliClient client;
    private readonly BridgeLocation location;
    private readonly DispatcherTimer refresh = new() { Interval = TimeSpan.FromSeconds(5) };
    private readonly Dictionary<string, (CheckBox selected, ComboBox mode, TextBox aid, bool detected, bool bound)> choices = new();
    private JsonObject status = new();
    private string? taskId;
    private bool busy;
    private DateTime lastCheck;
    public bool HasActiveTask => taskId is not null;
    public event Action<string?>? StatusChanged;

    public MainWindow() : this(Program.Location ?? BridgeLocation.Resolve([])) { }

    public MainWindow(BridgeLocation location)
    {
        InitializeComponent(); Title += " " + DesktopVersion; VersionText.Text = "版本 " + DesktopVersion; this.location = location; client = new CliClient(location);
        InitializeIdentityUi();
        InitializeServices();
        InitializeFriends();
        Opened += async (_, _) => await RefreshAsync();
        refresh.Tick += async (_, _) =>
        {
            if (!busy && DateTime.UtcNow - lastCheck > TimeSpan.FromSeconds(taskId is not null ? 3 : IsVisible ? 8 : 30)) await RefreshAsync();
            await RefreshServicesIfNeededAsync();
            await RefreshFriendsIfNeededAsync();
        };
        refresh.Start();
    }

    private async Task ExecuteAsync(Func<Task> action)
    {
        if (busy) { Feedback.Text = "上一项操作仍在处理，请稍候。"; return; }
        busy = true; SetActions(false);
        try { await action(); }
        catch (Exception error) { Feedback.Text = error.Message; ProgressText.Text = error.ToString(); if (Pages.SelectedIndex == 0) IdentityProgress.Text = error.Message; }
        finally { busy = false; SetActions(taskId is null); }
    }

    private void SetActions(bool enabled)
    {
        PrepareButton.IsEnabled = enabled; InitializeButton.IsEnabled = enabled;
        ConnectButton.IsEnabled = enabled; CancelButton.IsEnabled = taskId is not null;
        OwnerRepairButton.IsEnabled = enabled && Flag(status, "ownerEditable") && !string.IsNullOrEmpty(Text(status, "bridgeAid"));
        OwnerRepairAid.IsReadOnly = !enabled || !Flag(status, "ownerEditable") || Flag(status, "ownerTargetLocked");
        UpdateServiceActions();
        UpdateFriendActions();
    }

    public Task RefreshAsync() => ExecuteAsync(async () =>
    {
        lastCheck = DateTime.UtcNow;
        status = await client.RunAsync("status");
        var running = Flag(status, "running");
        BackendState.Text = running ? "● 后台运行中" : Flag(status, "installed") ? "后台已停止" : "尚未准备后台";
        StatusChanged?.Invoke(BackendState.Text);
        RefreshIdentityFields();
        SynchronizeBoundChoices(status["agents"] as JsonArray);
        AutoStart.IsChecked = Flag(status, "autostart") && DesktopAutostart.IsEnabled;
        AutoStart.IsEnabled = Flag(status, "autostartAvailable") && taskId is null;
        Details.Text = $"安装目录：{location.InstallRoot}\nCLI：{location.Entry}\n界面：Avalonia 11.3.23 / .NET {Environment.Version}\n平台：{System.Runtime.InteropServices.RuntimeInformation.OSDescription}\n{Text(status, "error") ?? Text(status, "message")}";
        if (status["task"] is JsonObject current) UpdateTask(current);
        if (taskId is not null)
        {
            var data = await client.RunAsync("task", new JsonObject { ["taskId"] = taskId });
            if (data["task"] is JsonObject task) UpdateTask(task);
        }
        await ContinueAutomaticInitializationAsync();
        if (string.IsNullOrEmpty(Feedback.Text) || Feedback.Text.StartsWith("正在读取")) Feedback.Text = "状态已刷新；关闭窗口后后台继续运行。";
    });

    private void UpdateTask(JsonObject task)
    {
        var state = Text(task, "status");
        var message = Text(task, "message") ?? "任务处理中。";
        ProgressText.Text = message + "\n" + string.Join("\n", (task["steps"] as JsonArray ?? []).OfType<JsonObject>().Select(step => $"{Text(step, "label") ?? Text(step, "id")}：{Text(step, "status")} · {Text(step, "detail")}\n{Text(step, "error")}"));
        if (!string.IsNullOrEmpty(Text(task, "error"))) ProgressText.Text += "\n" + Text(task, "error");
        IdentityProgress.Text = ProgressText.Text
            + (Text(task, "operation_id") is { Length: > 0 } operation ? "\n操作凭证：" + operation : "")
            + (Text(task, "notificationStatus") is { Length: > 0 } notification ? "\n通知：" + notification : "");
        RememberIdentityTask(task);
        taskId = state is "running" or "pending" or "cancelling" ? Text(task, "id") : null;
        Feedback.Text = message;
        SetActions(taskId is null && !busy);
    }

    private async Task BeginTaskAsync(string operation, JsonObject request)
    {
        if (taskId is not null) throw new InvalidOperationException("当前任务尚未结束，请先查看进度。");
        Feedback.Text = operation == "setup" ? "正在准备后台安装任务…" : "正在提交身份与接入任务…";
        var data = await client.RunAsync(operation, request, TimeSpan.FromMinutes(2));
        if (data["task"] is not JsonObject task) throw new InvalidOperationException("CLI 未返回任务凭证，请刷新状态核对，不要重复提交。");
        UpdateTask(task); Pages.SelectedIndex = operation is "setup" or "owner-repair" || operation == "onboard" && request["agents"] is JsonObject { Count: 0 } ? 0 : 2;
    }

    private JsonObject IdentityRequest()
    {
        var request = new JsonObject();
        if (!string.IsNullOrWhiteSpace(BridgeAid.Text)) request["bridgeAid"] = BridgeAid.Text.Trim();
        if (!string.IsNullOrWhiteSpace(OwnerAid.Text)) request["ownerAid"] = OwnerAid.Text.Trim();
        return request;
    }

    public Task ScanAsync() => ExecuteAsync(async () =>
    {
        Feedback.Text = "正在只读扫描本机客户端…";
        var data = await client.RunAsync("scan", timeout: TimeSpan.FromMinutes(3));
        choices.Clear(); AgentRows.Children.Clear();
        foreach (var agent in (data["agents"] as JsonArray ?? []).OfType<JsonObject>())
        {
            var id = Text(agent, "id")!; var aid = Text(agent, "aid"); var detected = Flag(agent, "detected"); var bound = Flag(agent, "bound");
            var manualOnly = Text(agent, "status") == "manual-only";
            var selected = new CheckBox { Content = Text(agent, "label") ?? id, IsChecked = bound, IsEnabled = detected && !bound };
            if (manualOnly) selected.IsEnabled = false;
            var mode = new ComboBox { ItemsSource = new[] { "新建并绑定", "使用本地已有 AID", "暂不绑定" }, SelectedIndex = string.IsNullOrEmpty(aid) ? 0 : 1, MinWidth = 160, IsEnabled = detected && !bound && string.IsNullOrEmpty(aid) };
            var identity = new TextBox { Text = aid, Watermark = "新建可留空；已有身份填写完整 AID", MinWidth = 230, IsReadOnly = !string.IsNullOrEmpty(aid) };
            var row = new StackPanel { Spacing = 8, Margin = new Thickness(0, 0, 0, 10) };
            row.Children.Add(selected);
            if (manualOnly) row.Children.Add(new TextBlock { Text = "此客户端暂需单独配置，不参与自动接入。", Opacity = 0.75 });
            row.Children.Add(new TextBlock { Text = bound ? $"已关联：{aid ?? "由后台核验"}；保留当前关联" + (detected ? "。" : "，尚未发现程序。") : Text(agent, "error") ?? (!string.IsNullOrEmpty(aid) ? $"本地身份：{aid} · 尚未关联" : detected ? "已发现程序 · 尚未接入" : "未找到程序或当前平台未支持"), TextWrapping = Avalonia.Media.TextWrapping.Wrap, Opacity = 0.75 });
            if (detected)
            {
                var controls = new WrapPanel { Orientation = Orientation.Horizontal };
                controls.Children.Add(mode); identity.Margin = new Thickness(10, 0, 0, 0); controls.Children.Add(identity); row.Children.Add(controls);
                row.Children.Add(new TextBlock { Text = Text(agent, "executablePath") ?? "由现有适配器确认连接", Opacity = 0.55, TextWrapping = Avalonia.Media.TextWrapping.Wrap });
            }
            else if (OperatingSystem.IsWindows() && !manualOnly && !bound)
            {
                var choose = new Button { Content = "选择程序位置…" };
                choose.Click += async (_, _) => await ExecuteAsync(async () =>
                {
                    var files = await StorageProvider.OpenFilePickerAsync(new FilePickerOpenOptions { Title = "选择 " + (Text(agent, "label") ?? id) + " 主程序", AllowMultiple = false, FileTypeFilter = [new FilePickerFileType("Windows 程序") { Patterns = ["*.exe"] }] });
                    var path = files.FirstOrDefault()?.TryGetLocalPath();
                    if (path is null) return;
                    // 只把本次明确选择的位置随接入请求提交；选择文件本身不修改配置。
                    selected.IsEnabled = true; mode.IsEnabled = true;
                    choose.Tag = path; choose.Content = path;
                    Feedback.Text = "程序位置已选择，确认接入后才保存。";
                });
                row.Children.Add(choose);
                selected.Tag = choose;
                var controls = new WrapPanel { Orientation = Orientation.Horizontal };
                controls.Children.Add(mode); controls.Children.Add(identity); row.Children.Add(controls);
            }
            if (agent["existingAids"] is JsonArray existing && existing.Count > 0 && string.IsNullOrEmpty(aid) && !manualOnly)
            {
                var local = new ComboBox { ItemsSource = existing.Select(item => item?.GetValue<string>()).ToArray(), PlaceholderText = "选择未绑定的本地身份", MinWidth = 280 };
                local.SelectionChanged += (_, _) => { if (local.SelectedItem is string chosen) { identity.Text = chosen; mode.SelectedIndex = 1; } };
                row.Children.Add(local);
            }
            AgentRows.Children.Add(row); choices[id] = (selected, mode, identity, detected, bound);
        }
        if (choices.Count == 0) AgentRows.Children.Add(new TextBlock { Text = "当前未返回受支持客户端。请查看诊断与日志。" });
        Pages.SelectedIndex = 1; Feedback.Text = "扫描完成，尚未安装插件、创建身份或重启客户端。";
    });

    public async Task<bool> ControlAsync(string operation)
    {
        var completed = false;
        await ExecuteAsync(async () =>
        {
            if (taskId is not null) throw new InvalidOperationException("维护任务正在运行，暂不能启停后台。");
            var result = await client.RunAsync(operation, timeout: TimeSpan.FromMinutes(4));
            Feedback.Text = Text(result, "message") ?? "后台操作已完成，请稍后刷新状态。";
            lastCheck = DateTime.MinValue; completed = true;
        });
        return completed;
    }

    public async Task CopyAidAsync()
    {
        try { if (Clipboard is not null && !string.IsNullOrWhiteSpace(BridgeAid.Text)) { await Clipboard.SetTextAsync(BridgeAid.Text); Feedback.Text = "桥接 AID 已复制。"; } }
        catch (Exception error) { Feedback.Text = "复制失败：" + error.Message; }
    }

    public void ShowSettings() => Pages.SelectedIndex = 2;
    public void OpenLogs() => OpenExternal(Text(status, "logPath") is { } log ? Path.GetDirectoryName(log)! : location.InstallRoot);
    public void OpenWeb()
    {
        if (Uri.TryCreate(Text(status, "webUrl"), UriKind.Absolute, out var uri) && uri.Scheme == "http" && uri.IsLoopback) OpenExternal(uri.ToString());
        else Feedback.Text = "尚未取得本机 ABWeb 地址，请先启动后台与 ABWeb 插件。";
    }

    private void OpenExternal(string target)
    {
        try { Process.Start(new ProcessStartInfo(target) { UseShellExecute = true }); }
        catch (Exception error) { Feedback.Text = "无法打开：" + error.Message; }
    }

    private async void PrepareClicked(object? sender, RoutedEventArgs e) => await ExecuteAsync(() => BeginTaskAsync("setup", new JsonObject()));
    private async void InitializeClicked(object? sender, RoutedEventArgs e) => await ExecuteAsync(async () => { var request = IdentityRequest(); request["agents"] = new JsonObject(); request["noDesktopRestart"] = true; await BeginTaskAsync("onboard", request); });
    private async void ScanClicked(object? sender, RoutedEventArgs e) => await ScanAsync();
    private async void ConnectClicked(object? sender, RoutedEventArgs e) => await ExecuteAsync(async () =>
    {
        var agents = new JsonObject();
        foreach (var (id, choice) in choices.Where(item => item.Value.selected.IsChecked == true && !item.Value.bound))
        {
            var mode = choice.mode.SelectedIndex switch { 1 => "bind", 2 => "skip", _ => "create" };
            var selection = new JsonObject { ["mode"] = mode };
            if (mode != "skip" && !string.IsNullOrWhiteSpace(choice.aid.Text)) selection["aid"] = choice.aid.Text.Trim();
            if (mode != "skip" && choice.selected.Tag is Button { Tag: string path }) selection["executablePath"] = path;
            agents[id] = selection;
        }
        if (agents.Count == 0) throw new InvalidOperationException("已关联的客户端保持原配置；请勾选尚未接入的客户端。");
        var request = IdentityRequest(); request["agents"] = agents; request["noDesktopRestart"] = AllowRestart.IsChecked != true;
        await BeginTaskAsync("onboard", request);
    });
    private async void StartClicked(object? sender, RoutedEventArgs e) => await ControlAsync("start");
    private async void StopClicked(object? sender, RoutedEventArgs e) => await ControlAsync("stop");
    private async void RestartClicked(object? sender, RoutedEventArgs e) => await ControlAsync("restart");
    private async void CopyClicked(object? sender, RoutedEventArgs e) => await CopyAidAsync();
    private void HideClicked(object? sender, RoutedEventArgs e) => Hide();
    private void LogsClicked(object? sender, RoutedEventArgs e) => OpenLogs();
    private void WebClicked(object? sender, RoutedEventArgs e) => OpenWeb();
    private async void CancelClicked(object? sender, RoutedEventArgs e) => await ExecuteAsync(async () =>
    {
        if (taskId is null) return;
        var data = await client.RunAsync("cancel", new JsonObject { ["taskId"] = taskId });
        if (data["task"] is JsonObject task) UpdateTask(task);
        Feedback.Text = "已请求取消，等待执行器保存进度。";
    });
    private async void AutostartClicked(object? sender, RoutedEventArgs e) => await ExecuteAsync(async () =>
    {
        var enabled = AutoStart.IsChecked == true;
        var previous = DesktopAutostart.IsEnabled;
        try
        {
            DesktopAutostart.Set(enabled);
            await client.RunAsync("autostart", new JsonObject { ["enabled"] = enabled });
        }
        catch { DesktopAutostart.Set(previous); AutoStart.IsChecked = previous; throw; }
        Feedback.Text = "登录启动设置已保存。";
    });
    private static string? Text(JsonObject data, string key) => data[key] is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;
    private static bool Flag(JsonObject data, string key) => data[key] is JsonValue value && value.TryGetValue<bool>(out var flag) && flag;
}
