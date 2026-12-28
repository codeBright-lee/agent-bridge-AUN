using Avalonia;
using Avalonia.Controls;
using Avalonia.Interactivity;
using Avalonia.Media;
using Avalonia.Threading;
using System.Diagnostics;
using System.Text.Json.Nodes;

namespace AgentBridge.Desktop;

public partial class MainWindow : Window
{
    private static readonly IBrush TableRowLight = Brush.Parse("#10566F8E");
    private static readonly IBrush TableRowDark = Brush.Parse("#24566F8E");
    private static IBrush TableRowBackground(int index) => index % 2 == 0 ? TableRowLight : TableRowDark;

    private readonly CliClient client;
    private readonly BridgeLocation location;
    private readonly DispatcherTimer refresh = new() { Interval = TimeSpan.FromSeconds(5) };
    private JsonObject status = new();
    private string? taskId;
    private bool busy;
    private bool mutating;
    private DateTime nextBackendCheck;
    private bool recoveryPrepared;
    public bool HasActiveTask => taskId is not null;
    public event Action<string?>? StatusChanged;

    public MainWindow() : this(Program.Location ?? BridgeLocation.Resolve([])) { }

    public MainWindow(BridgeLocation location)
    {
        InitializeComponent(); Title += " " + DesktopVersion; VersionText.Text = "版本 " + DesktopVersion; this.location = location; client = new CliClient(location);
        InitializeIdentityUi();
        InitializeAgents();
        InitializeServices();
        InitializeFriends();
        InitializeCalls();
        InitializeDesktopUpdates();
        Opened += async (_, _) =>
        {
            await RefreshAsync();
            await RefreshFriendsIfNeededAsync();
        };
        Pages.SelectionChanged += async (_, change) =>
        {
            if (change.Source == Pages && Pages.SelectedIndex == 0 && !busy) await RefreshAsync();
        };
        refresh.Tick += async (_, _) => await BackgroundTickAsync();
        Closed += (_, _) => refresh.Stop();
        refresh.Start();
    }

    private async Task BackgroundTickAsync()
    {
        if (!busy && (taskId is not null || DateTime.UtcNow >= nextBackendCheck)) await RefreshAsync();
        await RefreshServicesIfNeededAsync();
        await RefreshFriendsIfNeededAsync();
    }

    private async Task ExecuteAsync(Func<Task> action, bool background = false)
    {
        if (busy || desktopUpdateBusy)
        {
            if (!background)
            {
                Feedback.Text = "上一项操作仍在处理，请稍候。";
                if (Pages.SelectedIndex == 0) AppendIdentityLog("waiting", Feedback.Text, once: true);
            }
            return;
        }
        busy = true; mutating = !background; if (mutating) SetActions(false);
        try { await action(); }
        catch (Exception error)
        {
            Feedback.Text = error.Message; ProgressText.Text = error.ToString();
            if (Pages.SelectedIndex == 0) AppendIdentityLog("error", error.Message, once: background);
        }
        finally { busy = false; mutating = false; SetActions(taskId is null); }
    }

    private void SetActions(bool enabled)
    {
        PrepareButton.IsEnabled = enabled; InitializeButton.IsEnabled = enabled;
        AgentRows.IsEnabled = enabled; CancelButton.IsEnabled = taskId is not null;
        OwnerRepairButton.IsEnabled = enabled && Flag(status, "ownerEditable") && !string.IsNullOrEmpty(Text(status, "bridgeAid"));
        OwnerRepairAid.IsReadOnly = string.IsNullOrEmpty(Text(status, "bridgeAid"));
        UpdateServiceActions();
        UpdateFriendActions();
    }

    public Task RefreshAsync() => ExecuteAsync(ReadStatusAsync, background: true);

    private async Task ReadStatusAsync()
    {
        nextBackendCheck = DateTime.UtcNow.AddSeconds(30);
        status = await client.RunAsync("status");
        if (Flag(status, "installed") && (!recoveryPrepared || !Flag(status, "running")) && !Flag(status, "backendStopped") && taskId is null
            && status["task"]?["status"]?.GetValue<string>() is not ("running" or "pending" or "cancelling"))
        {
            Feedback.Text = "检测到后台未运行，正在自动恢复…";
            status = await client.RunAsync("ensure-running", timeout: TimeSpan.FromMinutes(4));
            recoveryPrepared = true;
        }
        var running = Flag(status, "running");
        BackendState.Text = running ? "● 后台运行中" : Flag(status, "installed") ? "后台已停止" : "尚未准备后台";
        StatusChanged?.Invoke(BackendState.Text);
        RefreshIdentityFields();
        SynchronizeBoundChoices(status["agents"] as JsonArray);
        AutoStart.IsChecked = Flag(status, "autostart") && DesktopAutostart.IsEnabled;
        AutoStart.IsEnabled = Flag(status, "autostartAvailable") && taskId is null;
        Details.Text = $"安装目录：{location.InstallRoot}\nCLI：{location.Entry}\n界面：Avalonia 11.3.23 / .NET {Environment.Version}\n平台：{System.Runtime.InteropServices.RuntimeInformation.OSDescription}\n{Text(status, "error") ?? Text(status, "message")}";
        var previousTask = taskId;
        if (status["task"] is JsonObject current) UpdateTask(current);
        if (taskId is not null)
        {
            var data = await client.RunAsync("task", new JsonObject { ["taskId"] = taskId });
            if (data["task"] is JsonObject task) UpdateTask(task);
        }
        await ContinueAutomaticInitializationAsync();
        await DiscoverAgentsIfNeededAsync();
        if (previousTask is not null && taskId is null && agentsLoaded) await LoadAgentsAsync(showPage: false);
        SynchronizeBoundChoices(status["agents"] as JsonArray);
        if (Pages.SelectedIndex == 1 && !agentsLoaded) await LoadAgentsAsync();
        if (string.IsNullOrEmpty(Feedback.Text) || Feedback.Text.StartsWith("正在读取")) Feedback.Text = "状态已刷新；关闭窗口后后台继续运行。";
    }

    private void UpdateTask(JsonObject task)
    {
        var state = Text(task, "status");
        var message = Text(task, "message") ?? "任务处理中。";
        ProgressText.Text = message + "\n" + string.Join("\n", (task["steps"] as JsonArray ?? []).OfType<JsonObject>().Select(step => $"{Text(step, "label") ?? Text(step, "id")}：{Text(step, "status")} · {Text(step, "detail")}\n{Text(step, "error")}"));
        if (!string.IsNullOrEmpty(Text(task, "error"))) ProgressText.Text += "\n" + Text(task, "error");
        UpdateIdentityLog(task);
        taskId = state is "running" or "pending" or "cancelling" ? Text(task, "id") : null;
        Feedback.Text = message;
        SetActions(taskId is null && !mutating);
    }

    private async Task BeginTaskAsync(string operation, JsonObject request)
    {
        if (taskId is not null) throw new InvalidOperationException("当前任务尚未结束，请先查看进度。");
        Feedback.Text = operation == "setup" ? "正在准备后台安装任务…" : "正在提交身份与接入任务…";
        if (operation is "setup" or "onboard") AppendIdentityLog("waiting", Feedback.Text);
        var data = await client.RunAsync(operation, request, TimeSpan.FromMinutes(2));
        if (data["task"] is not JsonObject task) throw new InvalidOperationException("CLI 未返回任务凭证，请刷新状态核对，不要重复提交。");
        UpdateTask(task); Pages.SelectedIndex = operation is "agent-connect" or "agent-test" || operation == "onboard" && request["agents"] is JsonObject { Count: > 0 } ? 1 : 0;
    }

    private JsonObject IdentityRequest()
    {
        var request = new JsonObject();
        if (!string.IsNullOrWhiteSpace(BridgeAid.Text)) request["bridgeAid"] = BridgeAid.Text.Trim();
        if (!string.IsNullOrWhiteSpace(OwnerAid.Text)) request["ownerAid"] = OwnerAid.Text.Trim();
        return request;
    }

    public async Task<bool> ControlAsync(string operation)
    {
        var completed = false;
        await ExecuteAsync(async () =>
        {
            if (taskId is not null) throw new InvalidOperationException("维护任务正在运行，暂不能启停后台。");
            var result = await client.RunAsync(operation, timeout: TimeSpan.FromMinutes(4));
            Feedback.Text = Text(result, "message") ?? "后台操作已完成，请稍后刷新状态。";
            await ReadStatusAsync(); completed = true;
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
    private async void InitializeClicked(object? sender, RoutedEventArgs e) => await ExecuteAsync(async () => { var request = IdentityRequest(); request["agents"] = new JsonObject(); request["autoDiscover"] = true; request["identitiesOnly"] = true; request["noDesktopRestart"] = true; await BeginTaskAsync("onboard", request); });
    private async void ScanClicked(object? sender, RoutedEventArgs e) => await ScanAsync();
    private async void ConnectClicked(object? sender, RoutedEventArgs e) => await ExecuteAsync(() => ConnectAgentsAsync(choices.Where(item => item.Value.selected.IsChecked == true && !item.Value.bound).Select(item => item.Key)));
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
