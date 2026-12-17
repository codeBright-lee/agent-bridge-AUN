using Avalonia;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Layout;
using Avalonia.Media;
using Avalonia.Platform.Storage;
using System.Text.Json.Nodes;

namespace AgentBridge.Desktop;

public partial class MainWindow
{
    private sealed record AgentChoice(CheckBox selected, ComboBox mode, TextBox aid, bool detected, bool bound, string[] aids, TextBlock state, bool manualOnly);
    private readonly Dictionary<string, AgentChoice> choices = new();
    private readonly HashSet<string> pendingAgents = new();
    private bool agentsLoaded;
    private bool automaticDiscoveryChecked;
    private readonly Dictionary<string, CheckBox> reconnectChoices = new();

    private void InitializeAgents()
    {
        Pages.SelectionChanged += async (_, change) =>
        {
            if (change.Source == Pages && Pages.SelectedIndex == 1 && !busy) await ScanAsync();
        };
    }

    public Task ScanAsync() => ExecuteAsync(() => LoadAgentsAsync(), background: true);

    private async Task DiscoverAgentsIfNeededAsync()
    {
        if (automaticDiscoveryChecked || taskId is not null || !Flag(status, "running")
            || string.IsNullOrEmpty(Text(status, "bridgeAid")) || !string.IsNullOrEmpty(Text(status, "error"))) return;
        automaticDiscoveryChecked = true;
        await LoadAgentsAsync(showPage: false);
    }

    private async Task LoadAgentsAsync(bool showPage = true)
    {
        var data = await client.RunAsync("scan", timeout: TimeSpan.FromMinutes(3));
        choices.Clear(); reconnectChoices.Clear(); AgentRows.Children.Clear();
        foreach (var agent in (data["agents"] as JsonArray ?? []).OfType<JsonObject>().Where(agent => Flag(agent, "detected") || Flag(agent, "bound")))
        {
            var id = Text(agent, "id")!; var aid = Text(agent, "aid"); var detected = Flag(agent, "detected"); var bound = Flag(agent, "bound");
            var manualOnly = Text(agent, "status") == "manual-only";
            var selected = new CheckBox { IsChecked = bound, IsEnabled = bound || detected && !manualOnly && !Flag(agent, "identityPrepared"), VerticalAlignment = VerticalAlignment.Center };
            AutomationProperties.SetName(selected, (Text(agent, "label") ?? id) + "关联");
            var mode = new ComboBox { ItemsSource = new[] { "新建 AID 并关联", "使用已有 AID" }, SelectedIndex = string.IsNullOrEmpty(aid) ? 0 : 1, IsEnabled = !bound && !manualOnly, HorizontalAlignment = HorizontalAlignment.Stretch };
            var identity = new TextBox { Text = aid, Watermark = "新建可留空；已有 AID 填写完整身份", IsReadOnly = bound, VerticalAlignment = VerticalAlignment.Center };
            var row = new Grid { ColumnDefinitions = new ColumnDefinitions("48,140,130,260,210"), ColumnSpacing = 8, MinHeight = 76, Margin = new Thickness(8, 0), Background = new SolidColorBrush(Color.Parse(choices.Count % 2 == 0 ? "#06000000" : "#00000000")) };
            var name = new StackPanel { Spacing = 3, VerticalAlignment = VerticalAlignment.Center };
            name.Children.Add(new TextBlock { Text = Text(agent, "label") ?? id, FontWeight = FontWeight.SemiBold, TextWrapping = TextWrapping.Wrap });
            name.Children.Add(new TextBlock { Text = detected ? "已发现程序" : "未发现程序", Opacity = 0.6 });
            ToolTip.SetTip(name, Text(agent, "executablePath") ?? "由现有适配器确认连接");
            var state = new TextBlock { Text = AgentState(agent), VerticalAlignment = VerticalAlignment.Center, TextWrapping = TextWrapping.Wrap };
            ToolTip.SetTip(state, Text(agent, "connectionError") ?? Text(agent, "error"));
            var controls = new StackPanel { Spacing = 5, Margin = new Thickness(0, 8), VerticalAlignment = VerticalAlignment.Center };
            controls.Children.Add(mode);
            if (!bound && Flag(agent, "identityPrepared"))
            {
                identity.IsReadOnly = true; mode.IsEnabled = false;
                var later = new Button { Content = "关联并连接", HorizontalAlignment = HorizontalAlignment.Stretch };
                later.Click += async (_, _) => await ExecuteAsync(() => AssociatePreparedAgentAsync(id));
                controls.Children.Add(later);
            }
            if (bound)
            {
                if (id is "qwenwork" or "doubao" or "workbuddy" or "dsh" or "chatgpt" or "zcode")
                {
                    var reconnect = new CheckBox { Content = "选择重启并连接", IsChecked = Text(agent, "connectionStatus") != "ready" };
                    reconnectChoices[id] = reconnect; controls.Children.Add(reconnect);
                    var retry = new Button { Content = "重启并连接", HorizontalAlignment = HorizontalAlignment.Stretch };
                    retry.Click += async (_, _) => await ExecuteAsync(() => ReconnectAgentsAsync([id]));
                    controls.Children.Add(retry);
                }
                var test = new Button { Content = Flag(agent, "testPassed") ? "连通性测试已通过" : "单独测试消息连通性", IsEnabled = Text(agent, "connectionStatus") == "ready", HorizontalAlignment = HorizontalAlignment.Stretch };
                test.Click += async (_, _) => await ExecuteAsync(() => BeginTaskAsync("agent-test", new JsonObject { ["pluginId"] = id }));
                controls.Children.Add(test);
            }
            if (OperatingSystem.IsWindows() && !detected && !manualOnly)
            {
                var choose = new Button { Content = "选择程序位置…", HorizontalAlignment = HorizontalAlignment.Stretch };
                choose.Click += async (_, _) => await ExecuteAsync(async () =>
                {
                    var files = await StorageProvider.OpenFilePickerAsync(new FilePickerOpenOptions { Title = "选择 " + (Text(agent, "label") ?? id) + " 主程序", AllowMultiple = false, FileTypeFilter = [new FilePickerFileType("Windows 程序") { Patterns = ["*.exe"] }] });
                    var path = files.FirstOrDefault()?.TryGetLocalPath(); if (path is null) return;
                    choose.Tag = path; choose.Content = "已选择程序"; ToolTip.SetTip(choose, path); selected.IsEnabled = true; mode.IsEnabled = true;
                    Feedback.Text = "程序位置已选择，勾选关联后才保存。";
                });
                controls.Children.Add(choose); selected.Tag = choose;
            }
            if (agent["existingAids"] is JsonArray existing && existing.Count > 0 && !bound && !manualOnly)
            {
                var local = new ComboBox { ItemsSource = existing.Select(item => item?.GetValue<string>()).ToArray(), PlaceholderText = "选择未关联的本地 AID", HorizontalAlignment = HorizontalAlignment.Stretch };
                local.SelectionChanged += (_, _) => { if (local.SelectedItem is string chosen) { identity.Text = chosen; mode.SelectedIndex = 1; } };
                controls.Children.Add(local);
            }
            Control[] cells = [selected, name, state, identity, controls];
            for (var column = 0; column < cells.Length; column++) { Grid.SetColumn(cells[column], column); row.Children.Add(cells[column]); }
            choices[id] = new AgentChoice(selected, mode, identity, detected, bound, AgentAids(agent), state, manualOnly);
            selected.Click += async (_, _) => await ChangeAgentAsync(id);
            AgentRows.Children.Add(row);
        }
        if (choices.Count == 0) AgentRows.Children.Add(new TextBlock { Text = "当前未发现已安装的受支持桌面 Agent；安装程序后点击“重新扫描”。", Margin = new Thickness(12) });
        agentsLoaded = true; if (showPage) Pages.SelectedIndex = 1;
        Feedback.Text = "关联与连接分开管理；连接待处理可确认后重启，消息连通性测试单独执行。";
    }

    private static string AgentState(JsonObject agent) => !Flag(agent, "bound")
        ? Text(agent, "status") == "manual-only" ? "需单独配置" : Flag(agent, "identityPrepared") ? "已创建 AID\n待关联" : "尚未关联"
        : "已关联\n" + (Text(agent, "connectionStatus") switch { "ready" => "连接已就绪", "unavailable" => "连接待处理", _ => "连接待检查" })
            + (Flag(agent, "testPassed") ? "\n消息测试已通过" : "\n消息测试未验证");

    private async void ReconnectSelectedClicked(object? sender, Avalonia.Interactivity.RoutedEventArgs e) =>
        await ExecuteAsync(() => ReconnectAgentsAsync(reconnectChoices.Where(item => item.Value.IsChecked == true).Select(item => item.Key)));

    private async Task ReconnectAgentsAsync(IEnumerable<string> selected)
    {
        var ids = selected.ToArray();
        if (ids.Length == 0) throw new InvalidOperationException("请先选择需要重启连接的客户端。");
        var dialog = new Window { Title = "确认重启桌面 Agent", Width = 510, Height = 260, CanResize = false, WindowStartupLocation = WindowStartupLocation.CenterOwner };
        var confirm = new Button { Content = "已保存工作，重启并连接" };
        var cancel = new Button { Content = "取消" };
        dialog.Content = new StackPanel { Margin = new Thickness(24), Spacing = 20, Children =
        {
            new TextBlock { Text = "即将关闭并重新打开：" + string.Join("、", ids.Select(id => choices[id].aid.Text is { } aid ? id + "（" + aid + "）" : id)) + "。\n请先保存工作。会保留用户数据、AID 和会话记录；此步骤不发送测试消息。", TextWrapping = TextWrapping.Wrap },
            new StackPanel { Orientation = Orientation.Horizontal, Spacing = 12, Children = { cancel, confirm } }
        } };
        confirm.Click += (_, _) => dialog.Close(true);
        cancel.Click += (_, _) => dialog.Close(false);
        if (!await dialog.ShowDialog<bool>(this)) return;
        await BeginTaskAsync("agent-connect", new JsonObject { ["pluginIds"] = new JsonArray(ids.Select(id => (JsonNode?)JsonValue.Create(id)).ToArray()) });
    }

    private async Task AssociatePreparedAgentAsync(string id)
    {
        var choice = choices[id];
        var dialog = new Window { Title = "确认关联并连接", Width = 510, Height = 260, CanResize = false, WindowStartupLocation = WindowStartupLocation.CenterOwner };
        var confirm = new Button { Content = "已保存工作，关联并连接" }; var cancel = new Button { Content = "取消" };
        dialog.Content = new StackPanel { Margin = new Thickness(24), Spacing = 20, Children =
        {
            new TextBlock { Text = $"将使用安装时已创建的 AID：{choice.aid.Text}\n关联 {id}，并在需要时重启客户端以启用 CDP 调试参数。请先保存工作；此步骤不发送聊天消息。", TextWrapping = TextWrapping.Wrap },
            new StackPanel { Orientation = Orientation.Horizontal, Spacing = 12, Children = { cancel, confirm } }
        } };
        cancel.Click += (_, _) => dialog.Close(false); confirm.Click += (_, _) => dialog.Close(true);
        if (!await dialog.ShowDialog<bool>(this)) return;
        var request = IdentityRequest();
        request["agents"] = new JsonObject { [id] = new JsonObject { ["mode"] = "bind", ["aid"] = choice.aid.Text } };
        request["noDesktopRestart"] = false;
        await BeginTaskAsync("onboard", request);
    }

    private async Task ChangeAgentAsync(string id)
    {
        if (!choices.TryGetValue(id, out var choice)) return;
        if (busy || taskId is not null) { choice.selected.IsChecked = choice.bound || pendingAgents.Contains(id); Feedback.Text = "当前操作尚未结束，请稍候再试。"; return; }
        await ExecuteAsync(async () =>
        {
            try
            {
                if (choice.bound && choice.selected.IsChecked != true)
                {
                    await client.RunAsync("agent-unbind", new JsonObject { ["pluginId"] = id, ["aids"] = new JsonArray(choice.aids.Select(aid => (JsonNode?)JsonValue.Create(aid)).ToArray()) });
                    await ReadStatusAsync(); friendsLoaded = false;
                    Feedback.Text = "已解除关联，原 AID 和会话记录保留。";
                }
                else if (!choice.bound && choice.selected.IsChecked == true) await ConnectAgentsAsync([id]);
            }
            catch
            {
                try { await ReadStatusAsync(); } catch { choice.selected.IsChecked = choice.bound; }
                throw;
            }
        });
    }

    private async Task ConnectAgentsAsync(IEnumerable<string> ids)
    {
        var agents = new JsonObject();
        foreach (var id in ids)
        {
            var choice = choices[id]; if (choice.bound || choice.manualOnly) continue;
            var mode = choice.mode.SelectedIndex == 1 ? "bind" : "create";
            var selection = new JsonObject { ["mode"] = mode };
            if (!string.IsNullOrWhiteSpace(choice.aid.Text)) selection["aid"] = choice.aid.Text.Trim();
            if (choice.selected.Tag is Button { Tag: string path }) selection["executablePath"] = path;
            agents[id] = selection;
        }
        if (agents.Count == 0) throw new InvalidOperationException("请勾选尚未关联的客户端。");
        var request = IdentityRequest(); request["agents"] = agents; request["noDesktopRestart"] = true;
        foreach (var id in agents.Select(item => item.Key)) { pendingAgents.Add(id); choices[id].state.Text = "正在关联…"; }
        try { await BeginTaskAsync("onboard", request); }
        catch { foreach (var id in agents.Select(item => item.Key)) pendingAgents.Remove(id); throw; }
    }

    private void SynchronizeBoundChoices(JsonArray? agents)
    {
        foreach (var agent in (agents ?? []).OfType<JsonObject>())
        {
            var id = Text(agent, "id");
            if (id is null || !choices.TryGetValue(id, out var choice) || agent["bound"] is not JsonValue) continue;
            var bound = Flag(agent, "bound"); var pending = pendingAgents.Contains(id) && taskId is not null;
            choice.selected.IsChecked = bound || pending;
            choice.selected.IsEnabled = bound || !choice.manualOnly && !Flag(agent, "identityPrepared") && (choice.detected || choice.selected.Tag is Button { Tag: string });
            var aids = AgentAids(agent);
            if (bound) { choice.aid.Text = string.Join(", ", aids); choice.mode.SelectedIndex = 1; }
            else if (choice.bound) { choice.aid.Text = choice.aids.FirstOrDefault(); choice.mode.SelectedIndex = string.IsNullOrEmpty(choice.aid.Text) ? 0 : 1; }
            choice.aid.IsReadOnly = bound || Flag(agent, "identityPrepared"); choice.mode.IsEnabled = !bound && !choice.manualOnly && !Flag(agent, "identityPrepared");
            if (agent["connectionStatus"] is not null || !bound) choice.state.Text = pending && !bound ? "正在关联…" : AgentState(agent);
            choices[id] = choice with { bound = bound, aids = aids };
            if (!pending) pendingAgents.Remove(id);
        }
    }

    private static string[] AgentAids(JsonObject agent) => agent["aids"] is JsonArray aids && aids.Count > 0
        ? aids.OfType<JsonValue>().Select(value => value.GetValue<string>()).ToArray()
        : Text(agent, "aid") is { Length: > 0 } aid ? [aid] : [];
}
