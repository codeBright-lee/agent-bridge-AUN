using Avalonia;
using Avalonia.Controls;
using Avalonia.Interactivity;
using Avalonia.Layout;
using Avalonia.Media;
using System.Text.Json.Nodes;

namespace AgentBridge.Desktop;

public partial class MainWindow
{
    private readonly HashSet<string> notifiedFriendRequests = new();
    private JsonNode? renderedFriendAgents;
    private string? renderedPendingFriends;
    private DateTime lastFriendsRefresh;
    private bool friendsLoaded;
    private bool friendsAvailable;
    private readonly Dictionary<string, (string Peer, string Note)> friendInviteDrafts = new();
    public event Action<IReadOnlyList<FriendRequestNotice>>? FriendRequestsAvailable;
    internal event Action<int>? PendingFriendRequestsChanged;

    private void InitializeFriends()
    {
        Pages.SelectionChanged += async (_, change) =>
        {
            if (change.Source != Pages) return;
            if (Pages.SelectedItem != FriendRequestsPage) return;
            FriendRequestScroll.ScrollToHome();
            if (!friendsLoaded) await RefreshFriendsAsync();
        };
    }

    private async Task RefreshFriendsIfNeededAsync()
    {
        if (!busy && DateTime.UtcNow - lastFriendsRefresh >= TimeSpan.FromSeconds(15)) await RefreshFriendsAsync();
    }

    public Task RefreshFriendsAsync() => ExecuteAsync(ReadFriendsStatusAsync, background: true);

    private async Task<bool> ReadFriendsStatusAsync()
    {
        lastFriendsRefresh = DateTime.UtcNow;
        try { ApplyFriendsStatus(await client.RunAsync("friends-status")); return true; }
        catch (Exception error)
        {
            friendsAvailable = false; renderedFriendAgents = null;
            FriendsStatus.Text = "读取好友与申请失败：" + error.Message + (friendsLoaded ? "\n下方保留上次读取的结果，暂不可操作。" : "");
            FriendRequestStatus.Text = FriendsStatus.Text;
            return false;
        }
    }

    private void UpdateFriendActions()
    {
        if (RefreshFriendRequestsButton is null) return;
        var available = !mutating && taskId is null;
        FriendRows.IsEnabled = available && friendsAvailable;
        RefreshFriendRequestsButton.IsEnabled = !mutating;
        foreach (var entry in friendRequestActions)
            entry.Selection.IsEnabled = entry.Approve.IsEnabled = entry.Reject.IsEnabled = available && friendsAvailable && entry.Notice.CanApprove;
        UpdateBatchFriendRequestAction();
    }

    private void ApplyFriendsStatus(JsonObject data)
    {
        if (data["agents"] is not JsonArray agents) throw new InvalidOperationException("后台未返回有效的好友名单。");
        foreach (var node in agents)
        {
            if (node is not JsonObject agent || string.IsNullOrEmpty(Text(agent, "aid"))) throw new InvalidOperationException("后台好友身份记录无效。");
            if (!string.IsNullOrEmpty(Text(agent, "error"))) continue;
            if (string.IsNullOrEmpty(Text(agent, "ownerAid")) || agent["allowedAids"] is not JsonArray allowed || allowed.Any(value => value is not JsonValue text || !text.TryGetValue<string>(out _))
                || agent["deniedAids"] is not JsonArray || agent["requests"] is not JsonArray requests
                || requests.Any(value => value is not JsonObject request || string.IsNullOrEmpty(Text(request, "id")) || string.IsNullOrEmpty(Text(request, "peer"))
                    || string.IsNullOrEmpty(Text(request, "state")) || request["expiresAt"] is not JsonValue expiry || !expiry.TryGetValue<long>(out _)
                    || request["reciprocal"] is JsonObject reciprocal && (string.IsNullOrEmpty(Text(reciprocal, "inviteId"))
                        || string.IsNullOrEmpty(Text(reciprocal, "state")) || reciprocal["expiresAt"] is not JsonValue reciprocalExpiry || !reciprocalExpiry.TryGetValue<long>(out _))))
                throw new InvalidOperationException("后台好友或申请记录无效。");
        }
        var pendingKey = string.Join("\n", agents.OfType<JsonObject>().Where(agent => string.IsNullOrEmpty(Text(agent, "error")))
            .SelectMany(agent => ((JsonArray)agent["requests"]!).OfType<JsonObject>().Where(PendingFriendRequest)
                .Select(request => Text(agent, "aid") + "\n" + Text(request, "id"))));
        if (JsonNode.DeepEquals(renderedFriendAgents, agents) && renderedPendingFriends == pendingKey)
        {
            friendsLoaded = true; friendsAvailable = true; UpdateFriendActions(); return;
        }
        renderedFriendAgents = agents.DeepClone(); renderedPendingFriends = pendingKey;
        FriendRows.Children.Clear();
        var newRequests = new List<FriendRequestNotice>();
        var requestsForTable = new List<(JsonObject Request, FriendRequestNotice Notice, string Identity, bool Pending)>();
        var unavailableCount = 0;
        foreach (var agent in agents.OfType<JsonObject>().OrderBy(agent => Text(agent, "pluginId") == "manager" ? 0 : 1))
        {
            var aid = Text(agent, "aid")!;
            var content = new StackPanel { Spacing = 8 };
            var identityLabel = Text(agent, "pluginId") == "manager" ? "桥接管理员（Bridge / Manager）" : Text(agent, "label") ?? Text(agent, "pluginId") ?? "Agent";
            content.Children.Add(FriendText(identityLabel + " · " + aid, true));
            var card = new Border { Child = content, Padding = new Thickness(12), CornerRadius = new CornerRadius(7), Background = new SolidColorBrush(Color.Parse("#0A000000")) };
            FriendRows.Children.Add(card);
            if (Text(agent, "error") is { Length: > 0 } error)
            {
                unavailableCount++;
                content.Children.Add(FriendText("归属未知或尚未连接，名单未核验，暂不可审批。\n" + error));
                continue;
            }
            content.Children.Add(FriendText("真实 Owner：" + Text(agent, "ownerAid")));
            var allowed = (JsonArray)agent["allowedAids"]!;
            content.Children.Add(FriendText("显式好友白名单：" + (allowed.Count == 0 ? "暂无" : string.Join("、", allowed.Select(value => value!.GetValue<string>())))));
            content.Children.Add(FriendText(Flag(agent, "allowInternalContacts") ? "同 Owner 内部联系人：自动准入，不计入显式好友白名单。" : "同 Owner 内部联系人：自动准入已关闭。"));
            content.Children.Add(FriendText(Flag(agent, "allowAllContacts") ? "当前策略允许全部联系人。" : Flag(agent, "allowExternalContacts") ? "当前策略允许外部联系人。" : "外部联系人须按此 Agent 的白名单与审批结果准入。"));
            AddFriendInviteComposer(content, aid);
            if (agent["invitations"] is JsonArray invitations)
                foreach (var invite in invitations.OfType<JsonObject>())
                    content.Children.Add(FriendText($"发给 {Text(invite, "peer")} · {FriendInviteState(Text(invite, "state"))}\n邀请 ID：{Text(invite, "inviteId")}\n有效期至：{ServiceTimestamp(invite["expiresAt"])}"));
            var canApprove = Flag(agent, "canApprove");
            if (!canApprove) content.Children.Add(FriendText("当前桌面不可审批，请由真实 Owner 客户端处理申请。"));
            foreach (var request in ((JsonArray)agent["requests"]!).OfType<JsonObject>())
            {
                var pending = PendingFriendRequest(request);
                var requestId = Text(request, "id")!;
                var notice = new FriendRequestNotice(aid, Text(agent, "ownerAid")!, Text(request, "peer")!, requestId, Text(request, "revision") ?? "legacy", canApprove);
                requestsForTable.Add((request, notice, Text(agent, "pluginId") == "manager" ? "桥接管理员" : identityLabel, pending));
                if (pending && notifiedFriendRequests.Add(aid + "\n" + requestId)) newRequests.Add(notice);
            }
        }
        friendsLoaded = true; friendsAvailable = true;
        FriendsStatus.Text = agents.Count == 0 ? "当前没有已绑定的 Agent 身份。" : $"已读取 {agents.Count - unavailableCount} 个身份的好友名单。"
            + (unavailableCount > 0 ? $"\n{unavailableCount} 个 Agent 名单未核验，请查看各自错误。" : "");
        RenderFriendRequests(requestsForTable, unavailableCount);
        UpdateFriendActions();
        if (newRequests.Count > 0)
        {
            if (Pages.SelectedItem == FriendRequestsPage) FriendRequestScroll.ScrollToHome();
            FriendRequestsAvailable?.Invoke(newRequests);
        }
    }

    private void AddFriendInviteComposer(StackPanel content, string aid)
    {
        var draft = friendInviteDrafts.GetValueOrDefault(aid);
        var peer = new TextBox { Watermark = "目标好友的 AID", Text = draft.Peer, MaxLength = 254 };
        var note = new TextBox { Watermark = "申请说明（可选，最多 1000 字）", Text = draft.Note, MaxLength = 1000 };
        void SaveDraft(object? sender, TextChangedEventArgs e) => friendInviteDrafts[aid] = (peer.Text ?? "", note.Text ?? "");
        peer.TextChanged += SaveDraft; note.TextChanged += SaveDraft;
        var send = new Button { Content = "发送好友申请" };
        send.Click += async (_, _) =>
        {
            try { Feedback.Text = await SendFriendInviteAsync(aid, peer.Text ?? "", note.Text); }
            catch (Exception error) { FriendsStatus.Text = "发送好友申请失败，请核对结果后重试：" + error.Message; }
        };
        var row = new Grid { ColumnDefinitions = new ColumnDefinitions("1.2*,*,Auto"), ColumnSpacing = 8 };
        Grid.SetColumn(note, 1); Grid.SetColumn(send, 2);
        row.Children.Add(peer); row.Children.Add(note); row.Children.Add(send);
        content.Children.Add(row);
    }

    public async Task<string> SendFriendInviteAsync(string aid, string peerAid, string? introduction = null)
    {
        if (!friendsAvailable || renderedFriendAgents is not JsonArray agents || !agents.OfType<JsonObject>().Any(agent => Text(agent, "aid") == aid && string.IsNullOrEmpty(Text(agent, "error"))))
            throw new InvalidOperationException("当前身份尚未核验，请刷新好友与申请。");
        if (busy || taskId is not null) throw new InvalidOperationException("当前操作尚未结束，请稍候再试。");
        if (string.IsNullOrWhiteSpace(peerAid)) throw new InvalidOperationException("请填写目标好友的 AID。");
        Exception? failure = null;
        string? message = null;
        await ExecuteAsync(async () =>
        {
            try
            {
                var input = new JsonObject { ["aid"] = aid, ["peerAid"] = peerAid.Trim() };
                if (!string.IsNullOrWhiteSpace(introduction)) input["introduction"] = introduction.Trim();
                var result = await client.RunAsync("friends-invite", input);
                if (string.IsNullOrEmpty(Text(result, "inviteId"))) throw new InvalidOperationException("未取得邀请 ID，请刷新核对，避免重复发送。");
                message = FriendInviteState(Text(result, "state")) + $" · {peerAid.Trim()}\n邀请 ID：{Text(result, "inviteId")}";
                friendInviteDrafts.Remove(aid); renderedFriendAgents = null;
                Feedback.Text = message;
                if (!await ReadFriendsStatusAsync()) FriendsStatus.Text = "已取得邀请回执；" + FriendsStatus.Text;
            }
            catch (Exception error) { failure = error; }
        });
        if (failure is not null) throw failure;
        return message!;
    }

    private static string FriendInviteState(string? state) => state switch
    {
        "queued" => "好友申请等待发送",
        "pending" => "好友申请已发出，等待对方确认",
        "accepted" => "对方已同意好友申请",
        "rejected" => "对方已拒绝好友申请",
        "temporary" => "对方仅允许临时联系",
        "expired" => "好友申请已过期",
        "invalidated" => "好友申请因身份关联变化失效",
        _ => "好友申请状态待核验，请刷新查看"
    };

    public async Task<string> DecideFriendRequestAsync(FriendRequestNotice notice, string decision)
    {
        if (!notice.CanApprove || !friendsAvailable) throw new InvalidOperationException("当前不可审批，请刷新核对申请与 Owner 权限。");
        if (busy || desktopUpdateBusy || taskId is not null) throw new InvalidOperationException("当前操作尚未结束，请稍候再试。");
        if (decision is not ("approve" or "reject")) throw new InvalidOperationException("好友决定无效。");
        Exception? failure = null;
        string? message = null;
        await ExecuteAsync(async () =>
        {
            try
            {
                message = await SubmitFriendDecisionAsync(notice, decision) switch
                {
                    "approved" => "已同意，仅作用于 " + notice.Aid + "。",
                    "rejected" => "已拒绝，仅作用于 " + notice.Aid + "。",
                    _ => "决定已提交，等待对方确认。"
                };
                await ReadFriendsStatusAsync();
                Feedback.Text = message;
            }
            catch (Exception error) { failure = error; }
        });
        if (failure is not null) throw failure;
        return message!;
    }

    private async Task<string> SubmitFriendDecisionAsync(FriendRequestNotice notice, string decision)
    {
        var result = await client.RunAsync("friends-mobile-decide", new JsonObject
        {
            ["aid"] = notice.Aid, ["ownerAid"] = notice.OwnerAid, ["peerAid"] = notice.PeerAid,
            ["requestId"] = notice.RequestId, ["revision"] = notice.Revision, ["decision"] = decision
        });
        var state = Text(result, "state");
        return state is "processing" || state == (decision == "approve" ? "approved" : "rejected")
            ? state : throw new InvalidOperationException("后台尚未确认决定，请刷新核对原申请。");
    }

    private static TextBlock FriendText(string text, bool heading = false) => new() { Text = text, TextWrapping = TextWrapping.Wrap, FontWeight = heading ? FontWeight.SemiBold : FontWeight.Normal };
    private static bool PendingFriendRequest(JsonObject request) => Text(request, "state") == "pending" && request["expiresAt"] is JsonValue value && value.TryGetValue<long>(out var timestamp) && timestamp > DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    private async void FriendsRefreshClicked(object? sender, RoutedEventArgs e) => await RefreshFriendsAsync();
    private async void BridgeFriendsClicked(object? sender, RoutedEventArgs e)
    {
        await RefreshFriendsAsync();
        ShowFriends();
        FriendInvites.IsExpanded = true;
        FriendRows.Children.OfType<Border>().FirstOrDefault()?.BringIntoView();
    }
    private void ShowFriendRequestsClicked(object? sender, RoutedEventArgs e) => ShowFriends();
    public void ShowFriends()
    {
        Pages.SelectedItem = FriendRequestsPage;
        FriendRequestScroll.ScrollToHome();
    }
}

public sealed record FriendRequestNotice(string Aid, string OwnerAid, string PeerAid, string RequestId, string Revision, bool CanApprove);
