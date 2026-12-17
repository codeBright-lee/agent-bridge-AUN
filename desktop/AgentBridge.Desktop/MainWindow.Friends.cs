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

    private void InitializeFriends()
    {
        Pages.SelectionChanged += async (_, change) =>
        {
            if (change.Source == Pages && Pages.SelectedIndex == 1 && !friendsLoaded) await RefreshFriendsAsync();
        };
    }

    private async Task RefreshFriendsIfNeededAsync()
    {
        if (!busy && DateTime.UtcNow - lastFriendsRefresh >= TimeSpan.FromSeconds(15)) await RefreshFriendsAsync();
    }

    public Task RefreshFriendsAsync() => ExecuteAsync(async () =>
    {
        lastFriendsRefresh = DateTime.UtcNow;
        try { ApplyFriendsStatus(await client.RunAsync("friends-status")); }
        catch (Exception error)
        {
            friendsAvailable = false; renderedFriendAgents = null;
            FriendsStatus.Text = "读取好友与申请失败：" + error.Message + (friendsLoaded ? "\n下方保留上次读取的结果，暂不可操作。" : "");
        }
    }, background: true);

    private void UpdateFriendActions()
    {
        if (FriendsRefreshButton is null) return;
        var available = !mutating && taskId is null;
        FriendsRefreshButton.IsEnabled = !mutating;
        FriendRows.IsEnabled = available && friendsAvailable;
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
        var pendingKey = string.Join("\n", agents.OfType<JsonObject>().SelectMany(agent => (agent["requests"] as JsonArray ?? []).OfType<JsonObject>()).Where(PendingFriendRequest).Select(request => Text(request, "id")));
        if (JsonNode.DeepEquals(renderedFriendAgents, agents) && renderedPendingFriends == pendingKey)
        {
            friendsLoaded = true; friendsAvailable = true; UpdateFriendActions(); return;
        }
        renderedFriendAgents = agents.DeepClone(); renderedPendingFriends = pendingKey;
        FriendRows.Children.Clear();
        var newRequests = new List<FriendRequestNotice>();
        var pendingCount = 0;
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
                var state = Text(request, "state");
                var label = pending ? "等待审批" : state == "pending" ? "已过期" : state switch { "approved" => "已同意", "rejected" => "已拒绝", "expired" => "已过期", _ => "已处理" };
                var row = new StackPanel { Spacing = 6, Margin = new Thickness(0, 5, 0, 0) };
                row.Children.Add(FriendText($"{Text(request, "peer")} · {label}\n申请时间：{ServiceTimestamp(request["createdAt"])}\n有效期至：{ServiceTimestamp(request["expiresAt"])}"));
                if (request["reciprocal"] is JsonObject reciprocal)
                {
                    var reciprocalLabel = Text(reciprocal, "state") switch
                    {
                        "queued" => "反向好友申请等待发送",
                        "pending" => "反向好友申请已发出，等待对方 Owner 确认",
                        "accepted" => "对方 Owner 已同意反向好友申请，双向好友已确认",
                        "rejected" => "对方 Owner 拒绝了反向好友申请",
                        "temporary" => "对方 Owner 仅允许临时联系",
                        "expired" => "反向好友申请已过期",
                        "invalidated" => "反向好友申请因 Owner 或关联变化失效",
                        _ => "反向好友申请已处理：" + Text(reciprocal, "state")
                    };
                    row.Children.Add(FriendText(reciprocalLabel + $"\n申请有效期至：{ServiceTimestamp(reciprocal["expiresAt"])}"));
                }
                if (pending)
                {
                    pendingCount++;
                    var requestId = Text(request, "id")!;
                    var notice = new FriendRequestNotice(aid, Text(agent, "ownerAid")!, Text(request, "peer")!, requestId, Text(request, "revision") ?? "legacy", canApprove);
                    if (notifiedFriendRequests.Add(aid + "\n" + requestId)) newRequests.Add(notice);
                    var actions = new WrapPanel { Orientation = Orientation.Horizontal };
                    foreach (var (decision, name) in new[] { ("approve", "同意"), ("reject", "拒绝") })
                    {
                        var button = new Button { Content = name, IsEnabled = canApprove, Margin = new Thickness(0, 0, 10, 0) };
                        button.Click += async (_, _) =>
                        {
                            try { Feedback.Text = await DecideFriendRequestAsync(notice, decision); }
                            catch (Exception error) { FriendsStatus.Text = "处理好友申请失败，请刷新核对结果：" + error.Message; }
                        };
                        actions.Children.Add(button);
                    }
                    row.Children.Add(actions);
                }
                content.Children.Add(row);
            }
        }
        friendsLoaded = true; friendsAvailable = true;
        FriendsStatus.Text = agents.Count == 0 ? "当前没有已绑定的 Agent 身份。" : $"已读取 {agents.Count - unavailableCount} 个 Agent 的好友名单，{pendingCount} 条申请等待处理。"
            + (unavailableCount > 0 ? $"\n{unavailableCount} 个 Agent 名单未核验，请查看各自错误。" : "");
        UpdateFriendActions();
        if (newRequests.Count > 0) FriendRequestsAvailable?.Invoke(newRequests);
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
        content.Children.Add(peer); content.Children.Add(note); content.Children.Add(send);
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
                try { ApplyFriendsStatus(await client.RunAsync("friends-status")); }
                catch (Exception error)
                {
                    friendsAvailable = false;
                    FriendsStatus.Text = "已取得邀请回执，刷新列表失败：" + error.Message;
                }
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
        if (busy || taskId is not null) throw new InvalidOperationException("当前操作尚未结束，请稍候再试。");
        if (decision is not ("approve" or "reject")) throw new InvalidOperationException("好友决定无效。");
        Exception? failure = null;
        string? message = null;
        await ExecuteAsync(async () =>
        {
            try
            {
                var result = await client.RunAsync("friends-mobile-decide", new JsonObject
                {
                    ["aid"] = notice.Aid, ["ownerAid"] = notice.OwnerAid, ["peerAid"] = notice.PeerAid,
                    ["requestId"] = notice.RequestId, ["revision"] = notice.Revision, ["decision"] = decision
                });
                message = Text(result, "state") switch
                {
                    "approved" => "已同意，仅作用于 " + notice.Aid + "。",
                    "rejected" => "已拒绝，仅作用于 " + notice.Aid + "。",
                    "processing" => "决定已提交，等待对方确认。",
                    _ => throw new InvalidOperationException("后台尚未确认决定，请刷新核对原申请。")
                };
                ApplyFriendsStatus(await client.RunAsync("friends-status"));
                Feedback.Text = message;
            }
            catch (Exception error) { failure = error; }
        });
        if (failure is not null) throw failure;
        return message!;
    }

    private static TextBlock FriendText(string text, bool heading = false) => new() { Text = text, TextWrapping = TextWrapping.Wrap, FontWeight = heading ? FontWeight.SemiBold : FontWeight.Normal };
    private static bool PendingFriendRequest(JsonObject request) => Text(request, "state") == "pending" && request["expiresAt"] is JsonValue value && value.TryGetValue<long>(out var timestamp) && timestamp > DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    private async void FriendsRefreshClicked(object? sender, RoutedEventArgs e) => await RefreshFriendsAsync();
    private async void BridgeFriendsClicked(object? sender, RoutedEventArgs e)
    {
        await RefreshFriendsAsync();
        ShowFriends();
        FriendRows.Children.OfType<Border>().FirstOrDefault()?.BringIntoView();
    }
    public void ShowFriends() => Pages.SelectedIndex = 1;
}

public sealed record FriendRequestNotice(string Aid, string OwnerAid, string PeerAid, string RequestId, string Revision, bool CanApprove);
