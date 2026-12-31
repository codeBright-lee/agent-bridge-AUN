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
    private string? friendsReadError;
    private readonly Dictionary<string, (string Peer, string Note)> friendInviteDrafts = new();
    private (string Aid, TextBox Peer, TextBox Note)? friendInviteComposer;
    public event Action<IReadOnlyList<FriendRequestNotice>>? FriendRequestsAvailable;
    internal event Action<int>? PendingFriendRequestsChanged;

    private void InitializeFriends()
    {
        ContactIdentity.SelectionChanged += (_, _) => { if (!updatingContactIdentity) RenderSelectedContacts(); };
        Pages.SelectionChanged += async (_, change) =>
        {
            if (change.Source != Pages) return;
            if (Pages.SelectedItem != FriendRequestsPage) return;
            FriendRequestScroll.ScrollToHome();
            if (!friendsLoaded) await RefreshFriendsAsync();
            if ((renderedFriendAgents as JsonArray)?.OfType<JsonObject>().Any(agent => Flag(agent, "canApprove") && agent["requests"] is JsonArray requests && requests.OfType<JsonObject>().Any(UnresolvedFriendRequest)) == true) ShowFriends();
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
            friendsAvailable = false;
            friendsReadError = error.Message;
            FriendsStatus.Text = "读取好友与申请失败：" + error.Message + (friendsLoaded ? "\n下方保留上次读取的结果，暂不可操作。" : "");
            FriendRequestStatus.Text = FriendsStatus.Text;
            UpdateFriendActions();
            return false;
        }
    }

    private sealed class ContactChange(JsonObject input, string action)
    {
        public JsonObject Input { get; } = input;
        public string Action { get; } = action;
        public string? OperationId { get; set; }
        public string? Error { get; set; }
        public string Message { get; set; } = "联系人结果未知；正在查询原操作，禁止重复提交。";
    }
    private readonly Dictionary<string, ContactChange> pendingContactChanges = new();
    private static string ContactKey(string aid, string peer) => aid + "\n" + peer;
    private bool ContactChangePending(string aid, string peer) => pendingContactChanges.ContainsKey(ContactKey(aid, peer));
    private bool updatingContactIdentity;
    private bool contactConfirmationOpen;
    private readonly Dictionary<string, JsonObject> lastVerifiedFriendAgents = new();
    private string? SelectedContactAid => (ContactIdentity.SelectedItem as ComboBoxItem)?.Tag as string;

    private void UpdateFriendActions()
    {
        if (RefreshFriendRequestsButton is null) return;
        var available = !mutating && !desktopUpdateBusy && taskId is null && !contactConfirmationOpen;
        var verified = CurrentContactAgent() is { } agent && string.IsNullOrEmpty(Text(agent, "error"));
        FriendRows.IsEnabled = BlockedContactRows.IsEnabled = available && friendsAvailable && verified;
        ContactIdentity.IsEnabled = !mutating && !contactConfirmationOpen;
        RefreshFriendRequestsButton.IsEnabled = !mutating && !contactConfirmationOpen;
        foreach (var entry in friendRequestActions)
            entry.Selection.IsEnabled = entry.Approve.IsEnabled = entry.Reject.IsEnabled = available && friendsAvailable && verified && !ContactChangePending(entry.Notice.Aid, entry.Notice.PeerAid);
        UpdateBatchFriendRequestAction();
    }

    private JsonObject? CurrentContactAgent() => (renderedFriendAgents as JsonArray)?.OfType<JsonObject>().FirstOrDefault(agent => Text(agent, "aid") == SelectedContactAid);
    private static string ContactIdentityLabel(JsonObject agent) => Text(agent, "pluginId") == "manager" ? "桥接管理员" : Text(agent, "label") ?? Text(agent, "pluginId") ?? "桌面 Agent";
    private static bool HasContactVersion(JsonObject agent) => agent["relationVersion"] is JsonValue version && version.TryGetValue<long>(out var value) && value > 0
        && !string.IsNullOrEmpty(Text(agent, "association")) && !string.IsNullOrEmpty(Text(agent, "accessRevision"));
    private static bool CanManageContacts(JsonObject agent) => Flag(agent, "contactManagementSupported") && HasContactVersion(agent) && agent["contacts"] is JsonArray;

    private void ApplyFriendsStatus(JsonObject data)
    {
        if (data["agents"] is not JsonArray agents) throw new InvalidOperationException("后台未返回有效的联系人名单。");
        var seen = new HashSet<string>();
        foreach (var node in agents)
        {
            if (node is not JsonObject agent || string.IsNullOrEmpty(Text(agent, "aid")) || !seen.Add(Text(agent, "aid")!)) throw new InvalidOperationException("后台联系人身份记录无效。");
            if (!string.IsNullOrEmpty(Text(agent, "error"))) continue;
            if (string.IsNullOrEmpty(Text(agent, "ownerAid")) || agent["allowedAids"] is not JsonArray allowed || allowed.Any(value => value is not JsonValue text || !text.TryGetValue<string>(out _))
                || agent["deniedAids"] is not JsonArray denied || denied.Any(value => value is not JsonValue text || !text.TryGetValue<string>(out _)) || agent["requests"] is not JsonArray requests
                || requests.Any(value => value is not JsonObject request || string.IsNullOrEmpty(Text(request, "id")) || string.IsNullOrEmpty(Text(request, "peer"))
                    || string.IsNullOrEmpty(Text(request, "state")) || request["expiresAt"] is not JsonValue expiry || !expiry.TryGetValue<long>(out _)
                    || request["reciprocal"] is JsonObject reciprocal && (string.IsNullOrEmpty(Text(reciprocal, "inviteId"))
                        || string.IsNullOrEmpty(Text(reciprocal, "state")) || reciprocal["expiresAt"] is not JsonValue reciprocalExpiry || !reciprocalExpiry.TryGetValue<long>(out _)))
                || agent["contacts"] is not null && (agent["contacts"] is not JsonArray contacts || contacts.Any(value => value is not JsonObject contact
                    || string.IsNullOrEmpty(Text(contact, "aid")) || Text(contact, "state") is not ("friend" or "blocked" or "removed")
                    || contact["sources"] is not JsonArray sources || sources.Any(source => source is not JsonValue sourceText || !sourceText.TryGetValue<string>(out _)))))
                throw new InvalidOperationException("后台联系人或申请记录无效。");
        }
        var resolvedChanges = ReconcileContactChanges(agents);
        var newRequests = new List<FriendRequestNotice>();
        var pendingCount = 0;
        foreach (var agent in agents.OfType<JsonObject>().Where(agent => string.IsNullOrEmpty(Text(agent, "error"))))
        {
            lastVerifiedFriendAgents[Text(agent, "aid")!] = (JsonObject)agent.DeepClone();
            if (Flag(agent, "canApprove")) pendingCount += ((JsonArray)agent["requests"]!).OfType<JsonObject>().Count(UnresolvedFriendRequest);
            foreach (var request in ((JsonArray)agent["requests"]!).OfType<JsonObject>().Where(PendingFriendRequest))
            {
                if (notifiedFriendRequests.Add(Text(agent, "aid") + "\n" + Text(request, "id"))) newRequests.Add(RequestNotice(agent, request));
            }
        }
        FriendRequestBadge.Text = pendingCount.ToString();
        FriendRequestBadgePill.IsVisible = pendingCount > 0;
        PendingFriendRequestsChanged?.Invoke(pendingCount);
        Avalonia.Automation.AutomationProperties.SetName(FriendRequestsPage, $"联系人，{pendingCount} 条本机待处理好友申请");
        var pendingKey = string.Join("\n", agents.OfType<JsonObject>().Where(agent => string.IsNullOrEmpty(Text(agent, "error")))
            .SelectMany(agent => ((JsonArray)agent["requests"]!).OfType<JsonObject>().Where(PendingFriendRequest).Select(request => Text(agent, "aid") + "\n" + Text(request, "id"))));
        var unchanged = friendsAvailable && JsonNode.DeepEquals(renderedFriendAgents, agents) && renderedPendingFriends == pendingKey;
        var selected = SelectedContactAid;
        renderedFriendAgents = agents.DeepClone(); renderedPendingFriends = pendingKey;
        friendsLoaded = true; friendsAvailable = true; friendsReadError = null;
        if (!unchanged || pendingContactChanges.Count > 0 || resolvedChanges)
        {
            updatingContactIdentity = true;
            ContactIdentity.Items.Clear();
            foreach (var agent in agents.OfType<JsonObject>().OrderBy(agent => Text(agent, "pluginId") == "manager" ? 0 : 1))
            {
                var item = new ComboBoxItem { Content = ContactIdentityLabel(agent) + " · " + Text(agent, "aid"), Tag = Text(agent, "aid") };
                ContactIdentity.Items.Add(item);
                if (Text(agent, "aid") == selected) ContactIdentity.SelectedItem = item;
            }
            if (ContactIdentity.SelectedItem is null && ContactIdentity.Items.Count > 0) ContactIdentity.SelectedIndex = 0;
            updatingContactIdentity = false;
            RenderSelectedContacts();
        }
        UpdateFriendActions();
        if (newRequests.Count > 0) FriendRequestsAvailable?.Invoke(newRequests);
    }

    private static FriendRequestNotice RequestNotice(JsonObject agent, JsonObject request) => new(Text(agent, "aid")!, Text(agent, "ownerAid")!, Text(request, "peer")!, Text(request, "id")!, Text(request, "revision") ?? "legacy", Flag(agent, "canApprove"));

    private void RenderSelectedContacts()
    {
        if (friendInviteComposer is { } composer) friendInviteDrafts[composer.Aid] = (composer.Peer.Text ?? "", composer.Note.Text ?? "");
        friendInviteComposer = null;
        FriendRows.Children.Clear(); BlockedContactRows.Children.Clear(); FriendInvitationRows.Children.Clear();
        var current = CurrentContactAgent();
        if (current is null)
        {
            FriendsStatus.Text = "当前没有已绑定的桥接或桌面 Agent 身份。";
            RenderFriendRequests([], 0); UpdateFriendActions(); return;
        }
        var aid = Text(current, "aid")!;
        var error = friendsReadError ?? Text(current, "error");
        var stale = !string.IsNullOrEmpty(error);
        var agent = stale ? lastVerifiedFriendAgents.GetValueOrDefault(aid) : current;
        FriendsStatus.Text = "当前身份：" + ContactIdentityLabel(current) + " · " + aid + (stale ? (friendsReadError is not null ? "\n联系人读取失败，暂不可操作。" : "\n归属未知或尚未连接，联系人未核验，暂不可操作。") + error : "\n真实 Owner：" + Text(current, "ownerAid"));
        if (agent is null) { RenderFriendRequests([], 1); UpdateFriendActions(); return; }
        if (stale) FriendsStatus.Text += "\n下方为上次读取的结果。";
        var management = CanManageContacts(agent);
        if (!management) FriendsStatus.Text += "\n当前身份暂不支持联系人修改，请核对 Owner 权限或升级后台；名单仅供查看。";
        if (Text(agent, "contactManagementReason") is { Length: > 0 } reason) FriendsStatus.Text += "\n" + reason;
        foreach (var change in pendingContactChanges.Values.Where(change => Text(change.Input, "aid") == aid))
            FriendsStatus.Text += "\n" + Text(change.Input, "peerAid") + " · " + ContactActionLabel(change.Action) + "：" + change.Message;
        if (Text(agent, "directoryError") is { Length: > 0 } directoryError) FriendsStatus.Text += "\n名录联系人核验失败：" + directoryError;
        var contacts = agent["contacts"] as JsonArray;
        var rows = contacts?.OfType<JsonObject>().ToArray() ?? ((JsonArray)agent["allowedAids"]!).Where(value => !((JsonArray)agent["deniedAids"]!).Any(denied => JsonNode.DeepEquals(value, denied))).Select(value => new JsonObject
            { ["aid"] = value!.GetValue<string>(), ["state"] = "friend", ["sources"] = new JsonArray("explicit") }).ToArray();
        foreach (var contact in rows.Where(contact => Text(contact, "state") == "friend").GroupBy(contact => Text(contact, "aid")).Select(group => group.First())) AddContactRow(FriendRows, agent, contact, management && !stale);
        if (!rows.Any(contact => Text(contact, "state") == "friend")) FriendRows.Children.Add(FriendText("当前身份暂无已核验好友。"));
        FriendRows.Children.Add(FriendText(Flag(agent, "allowAllContacts") ? "当前策略允许全部联系人；此策略无法枚举所有 AID，删除和黑名单仍优先生效。"
            : Flag(agent, "allowExternalContacts") ? "当前策略允许外部联系人；列表只显示已经核验的已知关系。" : "外部联系人须按当前身份的好友准入规则处理。"));
        FriendRows.Children.Add(FriendText(Flag(agent, "allowInternalContacts") ? "同 Owner 关联 Agent 按后台核验的自动准入关系显示。" : "同 Owner 关联 Agent 的自动准入已关闭。"));
        AddFriendInviteComposer(FriendRows, aid);
        var blocked = contacts?.OfType<JsonObject>().Where(contact => Text(contact, "state") == "blocked").ToArray()
            ?? ((JsonArray)agent["deniedAids"]!).Select(value => new JsonObject { ["aid"] = value!.GetValue<string>(), ["state"] = "blocked", ["sources"] = new JsonArray() }).ToArray();
        foreach (var contact in blocked.GroupBy(contact => Text(contact, "aid")).Select(group => group.First())) AddContactRow(BlockedContactRows, agent, contact, management && !stale);
        if (blocked.Length == 0) BlockedContactRows.Children.Add(FriendText("当前身份暂无黑名单记录。"));
        BlockedContactRows.Children.Add(FriendText("加入黑名单将撤销好友准入并持续屏蔽，后续新申请自动拒绝。移出黑名单不会自动恢复好友。"));
        if (management && !stale)
        {
            var peer = new TextBox { Watermark = "填写要屏蔽的完整 AID", MaxLength = 254 };
            var block = new Button { Content = "加入黑名单", HorizontalAlignment = HorizontalAlignment.Left };
            block.Click += async (_, _) => await ConfirmContactChangeAsync(agent, peer.Text?.Trim() ?? "", "block");
            BlockedContactRows.Children.Add(peer); BlockedContactRows.Children.Add(block);
        }
        RenderFriendRequests(((JsonArray)agent["requests"]!).OfType<JsonObject>().Select(request => (request, RequestNotice(agent, request), ContactIdentityLabel(agent), PendingFriendRequest(request))).ToList(), stale ? 1 : 0);
        if (!Flag(agent, "canApprove")) FriendInvitationRows.Children.Add(FriendText("当前桌面不可审批，请由真实 Owner 客户端处理申请。"));
        if (agent["invitations"] is JsonArray invitations)
            foreach (var invite in invitations.OfType<JsonObject>()) FriendInvitationRows.Children.Add(FriendText($"发给 {Text(invite, "peer")} · {FriendInviteState(Text(invite, "state"))}\n邀请 ID：{Text(invite, "inviteId")}\n有效期至：{ServiceTimestamp(invite["expiresAt"])}"));
        UpdateFriendActions();
    }

    private void AddContactRow(StackPanel target, JsonObject agent, JsonObject contact, bool management)
    {
        var aid = Text(contact, "aid")!;
        var content = new StackPanel { Spacing = 7 };
        content.Children.Add(FriendText(Text(contact, "label") is { Length: > 0 } label ? label + " · " + aid : aid, true));
        content.Children.Add(FriendText("关系来源：" + string.Join("、", ((JsonArray)contact["sources"]!).Select(value => ContactSource(value?.GetValue<string>())).Distinct())));
        if (Text(contact, "reason") is { Length: > 0 } reason) content.Children.Add(FriendText(reason));
        if (aid == Text(agent, "ownerAid")) content.Children.Add(FriendText("Owner 管理身份；变更归属需要正式转移。"));
        else if (management)
        {
            var actions = new WrapPanel { Orientation = Orientation.Horizontal };
            void Action(string label, string action)
            {
                var button = new Button { Content = label, Margin = new Thickness(0, 0, 8, 4), IsEnabled = !ContactChangePending(Text(agent, "aid")!, aid) };
                Avalonia.Automation.AutomationProperties.SetName(button, label + " " + aid);
                button.Click += async (_, _) => await ConfirmContactChangeAsync(agent, aid, action);
                actions.Children.Add(button);
            }
            if (Text(contact, "state") == "friend" && Flag(contact, "canRemove")) Action("删除好友", "remove");
            if (Text(contact, "state") == "friend" && Flag(contact, "canBlock")) Action("加入黑名单", "block");
            if (Text(contact, "state") == "blocked" && Flag(contact, "canUnblock")) Action("移出黑名单", "unblock");
            content.Children.Add(actions);
        }
        target.Children.Add(new Border { Child = content, Padding = new Thickness(12), CornerRadius = new CornerRadius(7), Background = TableRowBackground(target.Children.Count) });
    }

    private static string ContactSource(string? source) => source switch
    {
        "explicit" or "approved" or "accepted" => "已添加好友",
        "internal" => "同 Owner 关联 Agent",
        "owner" => "Owner",
        "personal_assistant" => "个人助理",
        "directory" => "名录联系人",
        _ => "其他已核验来源"
    };

    private async Task ConfirmContactChangeAsync(JsonObject agent, string peerAid, string action)
    {
        if (contactConfirmationOpen) return;
        if (ContactChangePending(Text(agent, "aid")!, peerAid)) { FriendRequestResult.Text = "该联系人仍有原操作未确认，只能刷新查询，不能重复提交。"; return; }
        if (string.IsNullOrWhiteSpace(peerAid)) { FriendRequestResult.Text = "请填写对方完整 AID。"; return; }
        if (peerAid == Text(agent, "ownerAid")) { FriendRequestResult.Text = "Owner 管理身份需正式转移归属。"; return; }
        var label = action == "remove" ? "删除好友" : action == "block" ? "加入黑名单" : "移出黑名单";
        var impact = action == "remove" ? "撤销当前身份对该对象的好友准入，以后可以重新申请。不会解除桌面关联、删除身份或清除会话。"
            : action == "block" ? "撤销好友准入并持续阻止通信；已有待办不再可审批，后续好友申请自动拒绝。" : "解除持续屏蔽；不会自动恢复好友，也不会批准旧申请。";
        var content = new StackPanel { Margin = new Thickness(20), Spacing = 16 };
        content.Children.Add(FriendText($"当前身份：{Text(agent, "aid")}\n对方 AID：{peerAid}\n\n{impact}\n仅作用于当前身份，不代表远端已同步删除。"));
        var buttons = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10, HorizontalAlignment = HorizontalAlignment.Right };
        var cancel = new Button { Content = "取消", IsCancel = true };
        var confirm = new Button { Content = "确认" + label };
        buttons.Children.Add(cancel); buttons.Children.Add(confirm); content.Children.Add(buttons);
        var dialog = new Window { Title = label, Width = 560, SizeToContent = SizeToContent.Height, WindowStartupLocation = WindowStartupLocation.CenterOwner, Content = content };
        cancel.Click += (_, _) => dialog.Close(false); confirm.Click += (_, _) => dialog.Close(true);
        contactConfirmationOpen = true; UpdateFriendActions();
        try
        {
            if (!await dialog.ShowDialog<bool>(this)) return;
            contactConfirmationOpen = false;
            FriendRequestResult.Text = await ChangeContactAsync(agent, peerAid, action);
        }
        catch (Exception error) { FriendRequestResult.Text = label + "未确认完成：" + error.Message; }
        finally { contactConfirmationOpen = false; UpdateFriendActions(); }
    }

    private static string ContactActionLabel(string action) => action == "remove" ? "删除好友" : action == "block" ? "加入黑名单" : "移出黑名单";
    private static string ContactResultState(string action) => action == "remove" ? "removed" : action == "block" ? "blocked" : "unblocked";
    private static bool ContactNotApplied(JsonObject operation) => Text(operation, "phase") == "invalidated" && Text(operation, "state") == "unconfirmed"
        && Flag(operation, "retryable") && operation["result"] is null;
    private static JsonObject ContactInput(JsonObject agent, string peer) => new()
    {
        ["aid"] = Text(agent, "aid"), ["peerAid"] = peer, ["ownerAid"] = Text(agent, "ownerAid"), ["relationVersion"] = agent["relationVersion"]!.DeepClone(),
        ["association"] = Text(agent, "association"), ["expectedAccessRevision"] = Text(agent, "accessRevision")
    };
    private static bool MatchesContactInput(JsonObject row, ContactChange change) => Text(row, "peerAid") == Text(change.Input, "peerAid")
        && Text(row, "ownerAid") == Text(change.Input, "ownerAid") && JsonNode.DeepEquals(row["relationVersion"], change.Input["relationVersion"])
        && Text(row, "association") == Text(change.Input, "association") && Text(row, "expectedAccessRevision") == Text(change.Input, "expectedAccessRevision");

    private static bool ContactResultConfirmed(JsonObject agent, JsonObject operation, ContactChange change)
    {
        if (Text(operation, "phase") != "completed" || Text(operation, "state") != ContactResultState(change.Action) || operation["result"] is not JsonObject result || !MatchesContactInput(result, change)
            || Text(result, "aid") != Text(change.Input, "aid") || Text(result, "operationId") != Text(operation, "operationId")
            || Text(result, "state") != ContactResultState(change.Action) || Text(result, "phase") != "completed"
            || Text(result, "managementState") is not ("revoked" or "retained" or "none" or "not_applicable") || !string.IsNullOrEmpty(Text(result, "error"))
            || string.IsNullOrEmpty(Text(result, "accessRevision")) || result["contactGeneration"] is not JsonValue generation || !generation.TryGetValue<long>(out var value) || value < 0
            || Text(agent, "ownerAid") != Text(change.Input, "ownerAid") || !JsonNode.DeepEquals(agent["relationVersion"], change.Input["relationVersion"])
            || Text(agent, "association") != Text(change.Input, "association") || !string.IsNullOrEmpty(Text(agent, "error")) || agent["contacts"] is not JsonArray contacts
            || agent["allowedAids"] is not JsonArray allowed || agent["deniedAids"] is not JsonArray denied) return false;
        var peer = Text(change.Input, "peerAid");
        var contact = contacts.OfType<JsonObject>().Where(row => Text(row, "aid") == peer).ToArray();
        return contact.Length == 1 && JsonNode.DeepEquals(contact[0]["contactGeneration"], result["contactGeneration"])
            && Text(contact[0], "state") != "friend" && !allowed.Any(row => row?.GetValue<string>() == peer)
            && (change.Action == "block" ? Text(contact[0], "state") == "blocked" && denied.Any(row => row?.GetValue<string>() == peer)
                : change.Action != "unblock" || !denied.Any(row => row?.GetValue<string>() == peer));
    }

    private bool ReconcileContactChanges(JsonArray agents)
    {
        foreach (var agent in agents.OfType<JsonObject>().Where(agent => string.IsNullOrEmpty(Text(agent, "error"))))
        {
            foreach (var operation in (agent["contactOperations"] as JsonArray ?? []).OfType<JsonObject>().Where(row => Text(row, "phase") != "completed" && !ContactNotApplied(row)))
            {
                if (Text(operation, "action") is not ("remove" or "block" or "unblock") || string.IsNullOrEmpty(Text(operation, "peerAid"))
                    || string.IsNullOrEmpty(Text(operation, "operationId")) || string.IsNullOrEmpty(Text(operation, "ownerAid")) || operation["relationVersion"] is null
                    || string.IsNullOrEmpty(Text(operation, "association")) || string.IsNullOrEmpty(Text(operation, "expectedAccessRevision"))) continue;
                var input = (JsonObject)operation.DeepClone(); input["aid"] = Text(agent, "aid");
                pendingContactChanges.TryAdd(ContactKey(Text(agent, "aid")!, Text(operation, "peerAid")!), new ContactChange(input, Text(operation, "action")!) { OperationId = Text(operation, "operationId") });
            }
        }
        var resolved = false;
        foreach (var (key, change) in pendingContactChanges.ToArray())
        {
            var agent = agents.OfType<JsonObject>().FirstOrDefault(row => Text(row, "aid") == Text(change.Input, "aid") && string.IsNullOrEmpty(Text(row, "error")));
            var operations = (agent?["contactOperations"] as JsonArray ?? []).OfType<JsonObject>().Where(row => Text(row, "action") == change.Action && MatchesContactInput(row, change)
                && (change.OperationId is null || Text(row, "operationId") == change.OperationId)).ToArray();
            if (operations.Length != 1 || string.IsNullOrEmpty(Text(operations[0], "operationId")))
            {
                change.Message = "未找到与原请求凭证一致的唯一操作，结果未知；只查询原操作，禁止重复提交。" + (change.Error is null ? "" : "\n" + change.Error);
                continue;
            }
            var operation = operations[0]; change.OperationId = Text(operation, "operationId");
            var phase = Text(operation, "phase");
            var operationError = Text(operation, "error") ?? change.Error;
            if (ContactNotApplied(operation))
            {
                change.Message = ContactActionLabel(change.Action) + "原操作未生效，请刷新核对最新关系后重新操作。" + (operationError is null ? "" : "\n" + operationError);
                pendingContactChanges.Remove(key); resolved = true;
                if (Text(change.Input, "aid") == SelectedContactAid) FriendRequestResult.Text = change.Message;
                continue;
            }
            change.Message = $"原操作 {change.OperationId} · 阶段 {phase} · 处理状态 {Text(operation, "state")}；尚未全部完成，禁止重复提交。"
                + (operationError is null ? "" : "\n" + operationError);
            if (phase != "completed") continue;
            if (agent is null || !ContactResultConfirmed(agent, operation, change)) { change.Message += "\n完成回执或当前关系回读尚未确认。"; continue; }
            var result = (JsonObject)operation["result"]!;
            change.Message = ContactActionLabel(change.Action) + "已完成并回读确认。" + (change.Action == "remove" ? "以后可以重新申请。" : change.Action == "block" ? "后续新申请自动拒绝。" : "不会自动恢复好友。");
            if (Text(result, "managementState") == "retained") change.Message += "\n对方的独立管理授权仍保留，本次仅撤销好友来源授权。";
            if (change.Action == "unblock" && (agent["contacts"] as JsonArray)!.OfType<JsonObject>().Any(row => Text(row, "aid") == Text(change.Input, "peerAid") && Text(row, "state") == "blocked"))
                change.Message += "\n上级名录或其他屏蔽限制仍生效，请查看黑名单中的原因。";
            pendingContactChanges.Remove(key); resolved = true;
            if (Text(change.Input, "aid") == SelectedContactAid) FriendRequestResult.Text = change.Message;
        }
        return resolved;
    }

    private async Task<string> ChangeContactAsync(JsonObject agent, string peerAid, string action)
    {
        if (!friendsAvailable || !CanManageContacts(agent)) throw new InvalidOperationException("当前联系人尚未核验或后台不支持，请刷新。");
        if (busy || desktopUpdateBusy || taskId is not null) throw new InvalidOperationException("当前操作尚未结束，请稍候再试。");
        var key = ContactKey(Text(agent, "aid")!, peerAid);
        if (pendingContactChanges.ContainsKey(key)) throw new InvalidOperationException("该联系人仍有原操作未确认，只能刷新查询。");
        var change = new ContactChange(ContactInput(agent, peerAid), action);
        pendingContactChanges.Add(key, change);
        await ExecuteAsync(async () =>
        {
            try
            {
                var result = await client.RunAsync("friends-" + action, change.Input);
                if (Text(result, "aid") != Text(change.Input, "aid") || Text(result, "peerAid") != peerAid) throw new InvalidOperationException("后台联系人回执身份不匹配。");
                change.OperationId = Text(result, "operationId");
                if (Text(result, "state") == "processing") change.Error = "操作处理中，正在查询原操作。";
            }
            catch (Exception error) { change.Error = error.Message; }
            await ReadFriendsStatusAsync();
            if (pendingContactChanges.ContainsKey(key) && !friendsAvailable) change.Message = "原操作结果未知，查询失败；禁止重复提交。\n" + change.Error;
            RenderSelectedContacts();
        });
        return change.Message;
    }

    private void AddFriendInviteComposer(StackPanel content, string aid)
    {
        var draft = friendInviteDrafts.GetValueOrDefault(aid);
        var peer = new TextBox { Watermark = "目标好友的 AID", Text = draft.Peer, MaxLength = 254 };
        var note = new TextBox { Watermark = "申请说明（可选，最多 1000 字）", Text = draft.Note, MaxLength = 1000 };
        void SaveDraft(object? sender, TextChangedEventArgs e)
        {
            if (friendInviteComposer?.Peer == peer) friendInviteDrafts[aid] = (peer.Text ?? "", note.Text ?? "");
        }
        peer.TextChanged += SaveDraft; note.TextChanged += SaveDraft;
        friendInviteComposer = (aid, peer, note);
        var send = new Button { Content = "发送好友申请" };
        send.Click += async (_, _) =>
        {
            try { Feedback.Text = await SendFriendInviteAsync(aid, peer.Text ?? "", note.Text); }
            catch (Exception error) { FriendsStatus.Text = "发送好友申请失败，请核对结果后重试：" + error.Message; }
        };
        var row = new StackPanel { Spacing = 8 };
        send.HorizontalAlignment = HorizontalAlignment.Left;
        row.Children.Add(peer); row.Children.Add(note); row.Children.Add(send);
        content.Children.Add(row);
    }

    public async Task<string> SendFriendInviteAsync(string aid, string peerAid, string? introduction = null)
    {
        if (!friendsAvailable || renderedFriendAgents is not JsonArray agents || !agents.OfType<JsonObject>().Any(agent => Text(agent, "aid") == aid && string.IsNullOrEmpty(Text(agent, "error"))))
            throw new InvalidOperationException("当前身份尚未核验，请刷新好友与申请。");
        if (busy || desktopUpdateBusy || taskId is not null) throw new InvalidOperationException("当前操作尚未结束，请稍候再试。");
        if (string.IsNullOrWhiteSpace(peerAid)) throw new InvalidOperationException("请填写目标好友的 AID。");
        if (ContactChangePending(aid, peerAid.Trim())) throw new InvalidOperationException("该联系人原操作尚未确认，不能重新邀请。");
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
                friendInviteDrafts.Remove(aid);
                if (friendInviteComposer is { } composer && composer.Aid == aid) { composer.Peer.Text = ""; composer.Note.Text = ""; }
                friendInviteComposer = null; renderedPendingFriends = null;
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
        if (ContactChangePending(notice.Aid, notice.PeerAid)) throw new InvalidOperationException("该联系人原操作尚未确认，暂不可审批。");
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
    private static bool UnresolvedFriendRequest(JsonObject request) => Text(request, "state") == "processing" || PendingFriendRequest(request);
    private static bool PendingFriendRequest(JsonObject request) => Text(request, "state") == "pending" && request["expiresAt"] is JsonValue value && value.TryGetValue<long>(out var timestamp) && timestamp > DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    private async void FriendsRefreshClicked(object? sender, RoutedEventArgs e) => await RefreshFriendsAsync();
    private async void BridgeFriendsClicked(object? sender, RoutedEventArgs e)
    {
        await RefreshFriendsAsync();
        Pages.SelectedItem = FriendRequestsPage;
        ContactViews.SelectedItem = ContactsFriendsView;
        var bridge = ContactIdentity.Items.OfType<ComboBoxItem>().FirstOrDefault(item => (renderedFriendAgents as JsonArray)?.OfType<JsonObject>().Any(agent => Text(agent, "aid") == item.Tag as string && Text(agent, "pluginId") == "manager") == true);
        if (bridge is not null) ContactIdentity.SelectedItem = bridge;
    }
    private void ShowFriendRequestsClicked(object? sender, RoutedEventArgs e) => ShowFriends();
    public void ShowFriends()
    {
        Pages.SelectedItem = FriendRequestsPage;
        ContactViews.SelectedItem = ContactsRequestsView;
        var pending = (renderedFriendAgents as JsonArray)?.OfType<JsonObject>().FirstOrDefault(agent => Flag(agent, "canApprove") && agent["requests"] is JsonArray requests && requests.OfType<JsonObject>().Any(UnresolvedFriendRequest));
        if (pending is not null && !(CurrentContactAgent() is { } current && Flag(current, "canApprove") && current["requests"] is JsonArray currentRequests && currentRequests.OfType<JsonObject>().Any(UnresolvedFriendRequest)))
            ContactIdentity.SelectedItem = ContactIdentity.Items.OfType<ComboBoxItem>().FirstOrDefault(item => item.Tag as string == Text(pending, "aid"));
        FriendRequestScroll.ScrollToHome();
    }
}

public sealed record FriendRequestNotice(string Aid, string OwnerAid, string PeerAid, string RequestId, string Revision, bool CanApprove);
