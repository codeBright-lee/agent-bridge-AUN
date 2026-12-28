using Avalonia;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Interactivity;
using Avalonia.Layout;
using Avalonia.Media;
using System.Text.Json.Nodes;

namespace AgentBridge.Desktop;

public partial class MainWindow
{
    private readonly List<(FriendRequestNotice Notice, CheckBox Selection, Button Approve, Button Reject)> friendRequestActions = new();

    private void RenderFriendRequests(List<(JsonObject Request, FriendRequestNotice Notice, string Identity, bool Pending)> requests, int unavailableCount)
    {
        var selected = friendRequestActions.Where(entry => entry.Selection.IsChecked == true).Select(entry => entry.Notice).ToHashSet();
        friendRequestActions.Clear();
        FriendRequestRows.Children.Clear();
        foreach (var (request, notice, identity, pending) in requests.OrderByDescending(item => item.Pending && item.Notice.CanApprove)
            .ThenByDescending(item => item.Pending)
            .ThenByDescending(item => item.Request["createdAt"] is JsonValue time && time.TryGetValue<long>(out var timestamp) ? timestamp : long.MinValue))
        {
            var row = new Grid { ColumnDefinitions = new ColumnDefinitions(FriendRequestTableHeader.ColumnDefinitions.ToString()), MinHeight = 64,
                Background = TableRowBackground(FriendRequestRows.Children.Count) };
            void AddCell(Control cell, int column)
            {
                cell.Margin = new Thickness(8, 7, 4, 7);
                cell.VerticalAlignment = VerticalAlignment.Center;
                Grid.SetColumn(cell, column); row.Children.Add(cell);
            }

            var applicant = new StackPanel { Spacing = 3 };
            applicant.Children.Add(FriendText(notice.PeerAid, pending));
            var id = FriendText(notice.RequestId);
            id.Opacity = 0.7; applicant.Children.Add(id);
            AddCell(applicant, 1);
            AddCell(FriendText(identity + "\n" + notice.Aid), 2);
            AddCell(FriendText(ServiceTimestamp(request["createdAt"])), 3);
            var state = FriendRequestState(request, pending, notice.CanApprove);
            var reciprocal = ReciprocalFriendState(request);
            AddCell(FriendText(reciprocal is null ? state : state + "\n" + reciprocal, pending), 4);

            var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 4 };
            AddCell(actions, 5);
            Button ActionButton(string label)
            {
                var button = new Button { Content = label, Padding = new Thickness(7, 5) };
                actions.Children.Add(button);
                return button;
            }
            var view = ActionButton("查看");
            AutomationProperties.SetName(view, "查看申请 " + notice.RequestId);
            view.Click += async (_, _) => await ShowFriendRequestAsync(request, notice, identity, state, reciprocal);
            if (pending && notice.CanApprove)
            {
                var selection = new CheckBox { IsChecked = selected.Contains(notice), MinWidth = 0, Padding = new Thickness(0) };
                AutomationProperties.SetName(selection, "勾选 " + notice.PeerAid + " 发给 " + notice.Aid + " 的申请");
                AddCell(selection, 0);
                var approve = ActionButton("同意");
                var reject = ActionButton("拒绝");
                approve.Click += async (_, _) => await DecideFriendRequestInTableAsync(notice, "approve");
                reject.Click += async (_, _) => await DecideFriendRequestInTableAsync(notice, "reject");
                friendRequestActions.Add((notice, selection, approve, reject));
                selection.IsCheckedChanged += (_, _) => UpdateBatchFriendRequestAction();
            }
            FriendRequestRows.Children.Add(row);
        }
        if (requests.Count == 0) FriendRequestRows.Children.Add(new TextBlock { Text = "暂无已核验的好友申请。", Margin = new Thickness(12), Opacity = 0.7 });
        var pendingCount = friendRequestActions.Count;
        FriendRequestBadge.Text = pendingCount.ToString();
        FriendRequestBadgePill.IsVisible = pendingCount > 0;
        PendingFriendRequestsChanged?.Invoke(pendingCount);
        AutomationProperties.SetName(FriendRequestsPage, $"好友申请，{pendingCount} 条本机待处理");
        FriendRequestStatus.Text = $"{pendingCount} 条本机待处理 · {requests.Count - pendingCount} 条其他记录。本机待处理置顶，同组按申请时间从新到旧排列。"
            + (unavailableCount > 0 ? $"\n另有 {unavailableCount} 个身份未核验，未计入此表。" : "");
    }

    private static string FriendRequestState(JsonObject request, bool pending, bool canApprove) => pending
        ? (canApprove ? "待处理" : "由所有者处理\n本机仅查看")
        : Text(request, "state") switch
        {
            "pending" or "expired" => "已过期",
            "approved" => "已同意",
            "rejected" => "已拒绝",
            "processing" => "已提交，等待确认",
            _ => "状态待核验"
        };

    private static string? ReciprocalFriendState(JsonObject request) => request["reciprocal"] is not JsonObject reciprocal ? null : Text(reciprocal, "state") switch
    {
        "queued" => "反向好友申请等待发送",
        "pending" => "反向好友申请已发出，等待对方 Owner 确认",
        "accepted" => "对方 Owner 已同意反向好友申请，双向好友已确认",
        "rejected" => "对方 Owner 拒绝了反向好友申请",
        "temporary" => "对方 Owner 仅允许临时联系",
        "expired" => "反向好友申请已过期",
        "invalidated" => "反向好友申请因 Owner 或关联变化失效",
        _ => "反向好友申请状态待核验"
    };

    private Task ShowFriendRequestAsync(JsonObject request, FriendRequestNotice notice, string identity, string state, string? reciprocal)
    {
        var text = $"申请人：{notice.PeerAid}\n申请 ID：{notice.RequestId}\n目标身份：{identity} · {notice.Aid}\n真实 Owner：{notice.OwnerAid}"
            + $"\n申请时间：{ServiceTimestamp(request["createdAt"])}\n有效期至：{ServiceTimestamp(request["expiresAt"])}\n状态：{state}"
            + (reciprocal is not null ? $"\n{reciprocal}\n反向申请有效期至：{ServiceTimestamp(request["reciprocal"]?["expiresAt"])}" : "")
            + "\n\n申请说明：" + (Text(request, "introduction") is { Length: > 0 } introduction ? introduction : "未填写");
        var content = new Grid { RowDefinitions = new RowDefinitions("*,Auto"), Margin = new Thickness(18), RowSpacing = 12 };
        content.Children.Add(new TextBox { Text = text, IsReadOnly = true, AcceptsReturn = true, TextWrapping = TextWrapping.Wrap });
        var close = new Button { Content = "关闭", HorizontalAlignment = HorizontalAlignment.Right, IsCancel = true };
        Grid.SetRow(close, 1); content.Children.Add(close);
        var dialog = new Window { Title = "查看好友申请", Width = 620, Height = 420, WindowStartupLocation = WindowStartupLocation.CenterOwner, Content = content };
        close.Click += (_, _) => dialog.Close();
        return dialog.ShowDialog(this);
    }

    private async Task DecideFriendRequestInTableAsync(FriendRequestNotice notice, string decision)
    {
        try { FriendRequestResult.Text = await DecideFriendRequestAsync(notice, decision); }
        catch (Exception error) { FriendRequestResult.Text = $"申请 {notice.RequestId} 未确认处理：{error.Message}"; }
    }

    private void UpdateBatchFriendRequestAction() => ApproveSelectedFriendRequestsButton.IsEnabled =
        friendRequestActions.Any(entry => entry.Selection.IsEnabled && entry.Selection.IsChecked == true);

    private async void ApproveSelectedFriendRequestsClicked(object? sender, RoutedEventArgs e)
    {
        var selected = friendRequestActions.Where(entry => entry.Selection.IsEnabled && entry.Selection.IsChecked == true).Select(entry => entry.Notice).ToArray();
        if (selected.Length == 0) return;
        await ExecuteAsync(async () =>
        {
            FriendRequestResult.Text = $"正在逐条提交 {selected.Length} 条好友申请…";
            var approved = 0;
            var processing = 0;
            var failures = new List<string>();
            foreach (var notice in selected)
            {
                try
                {
                    if (await SubmitFriendDecisionAsync(notice, "approve") == "approved") approved++;
                    else processing++;
                }
                catch (Exception error) { failures.Add($"{notice.RequestId} · {notice.Aid}：{error.Message}"); }
            }
            FriendRequestResult.Text = $"批量同意：已同意 {approved} 条，等待确认 {processing} 条，未确认处理 {failures.Count} 条。"
                + (failures.Count > 0 ? "\n" + string.Join("\n", failures) : "");
            await ReadFriendsStatusAsync();
        });
    }
}
