using AgentBridge.Desktop;
using Avalonia;
using Avalonia.Controls;
using Avalonia.Interactivity;
using Avalonia.LogicalTree;
using Avalonia.Themes.Fluent;
using Avalonia.Threading;
using Avalonia.VisualTree;
using System.Reflection;
using System.Text.Json.Nodes;

internal static class DesktopFriendsUiTests
{
    public static async Task<int> VerifyAsync(string node)
    {
        var passed = 0;
        void Check(bool value, string label) { if (!value) throw new Exception(label); passed++; }
        var root = Path.Combine(Path.GetTempPath(), "bridge-friends-ui-" + Guid.NewGuid());
        Directory.CreateDirectory(root);
        var entry = Path.Combine(root, "好友界面.cjs");
        await File.WriteAllTextAsync(entry, """
const fs=require('node:fs'),path=require('node:path');
const file=path.join(__dirname,'state.json'),calls=path.join(__dirname,'calls.jsonl');
const state=JSON.parse(fs.readFileSync(file,'utf8')),input=JSON.parse(fs.readFileSync(0,'utf8')),operation=process.argv.at(-1);
fs.appendFileSync(calls,JSON.stringify({operation,input})+'\n');
if(state.fail){console.log(JSON.stringify({protocolVersion:1,ok:false,message:'好友名单暂时不可读取'}));process.exit(1);}
if(operation==='friends-invite'){
 if(state.inviteFail){console.log(JSON.stringify({protocolVersion:1,ok:false,message:'邀请通道离线'}));process.exit(1);}
 const agent=state.agents.find(agent=>agent.aid===input.aid);
 const invite={inviteId:'desktop-invite-'+input.aid,peer:input.peerAid,state:state.inviteState||'queued',createdAt:Date.now(),expiresAt:Date.now()+60000};
 agent.invitations=[invite];fs.writeFileSync(file,JSON.stringify(state));
 console.log(JSON.stringify({protocolVersion:1,ok:true,data:invite}));return;
}
if(operation==='friends-mobile-decide'){
 if(state.failDecision===input.requestId){console.log(JSON.stringify({protocolVersion:1,ok:false,message:'审批通道离线'}));process.exit(1);}
 const agent=state.agents.find(agent=>agent.aid===input.aid),request=agent?.requests.find(request=>request.id===input.requestId);
 if(!agent?.canApprove||!request||agent.ownerAid!==input.ownerAid||request.peer!==input.peerAid||request.state!=='pending'||request.expiresAt<=Date.now())throw Error('申请或归属已变化');
 request.state=input.decision==='approve'?'approved':'rejected';
 if(input.decision==='approve')agent.allowedAids.push(request.peer);
 fs.writeFileSync(file,JSON.stringify(state));
 console.log(JSON.stringify({protocolVersion:1,ok:true,data:{state:request.state}}));return;
}
console.log(JSON.stringify({protocolVersion:1,ok:true,data:{agents:state.agents}}));
""");
        var theme = new FluentTheme();
        Application.Current!.Styles.Add(theme);
        var window = new MainWindow(new BridgeLocation(root, node, entry));
        ((DispatcherTimer)Field(window, "refresh")!).Stop();
        var notices = new List<IReadOnlyList<FriendRequestNotice>>();
        var available = window.GetType().GetEvent("FriendRequestsAvailable");
        if (available is null) throw new Exception("好友待办通知事件尚未实现");
        Action<IReadOnlyList<FriendRequestNotice>> notified = notices.Add;
        available.AddEventHandler(window, notified);
        var statePath = Path.Combine(root, "state.json");
        async Task Save(JsonObject value) => await File.WriteAllTextAsync(statePath, value.ToJsonString());
        JsonObject Read() => JsonNode.Parse(File.ReadAllText(statePath))!.AsObject();
        JsonObject[] Calls(string operation) => File.ReadAllLines(Path.Combine(root, "calls.jsonl")).Select(line => JsonNode.Parse(line)!.AsObject()).Where(item => item["operation"]!.GetValue<string>() == operation).ToArray();
        JsonObject Request(string id, string peer, long expiry, string state = "pending", long? createdAt = null) => new() { ["id"] = id, ["peer"] = peer, ["state"] = state, ["createdAt"] = createdAt ?? DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), ["expiresAt"] = expiry };
        var future = DateTimeOffset.UtcNow.AddHours(1).ToUnixTimeMilliseconds();
        try
        {
            Check(window.GetType().GetMethod("DecideFriendRequestAsync") is not null, "页面和托盘须共用带原申请核验的审批入口");
            var reversePending = Request("done-a", "done-a.agentid.cn", future, "approved", createdAt: 9000);
            reversePending["reciprocal"] = new JsonObject { ["inviteId"] = "reverse-invite-a", ["state"] = "pending", ["expiresAt"] = future };
            await Save(new JsonObject { ["agents"] = new JsonArray
            {
                new JsonObject { ["aid"] = "agent-a.agentid.cn", ["pluginId"] = "doubao", ["label"] = "豆包", ["ownerAid"] = "owner-a.agentid.cn", ["canApprove"] = true, ["allowInternalContacts"] = true, ["allowExternalContacts"] = false, ["allowAllContacts"] = false,
                    ["allowedAids"] = new JsonArray("friend-a.agentid.cn"), ["deniedAids"] = new JsonArray("blocked-a.agentid.cn"),
                    ["requests"] = new JsonArray(Request("reject-a", "reject-a.agentid.cn", future, createdAt: 2000), Request("approve-a", "new-a.agentid.cn", future, createdAt: 3000), Request("expired-a", "expired-a.agentid.cn", 1, createdAt: 8000), reversePending) },
                new JsonObject { ["aid"] = "agent-b.agentid.cn", ["pluginId"] = "hermes", ["ownerAid"] = "owner-b.agentid.cn", ["canApprove"] = false, ["allowInternalContacts"] = true,
                    ["allowedAids"] = new JsonArray("friend-b.agentid.cn"), ["deniedAids"] = new JsonArray(), ["requests"] = new JsonArray(Request("foreign-b", "foreign-b.agentid.cn", future, createdAt: 1000)) }
            } });
            await Invoke(window, "RefreshFriendsAsync");
            var requestRows = window.FindControl<StackPanel>("FriendRequestRows");
            Check(requestRows is not null, "主窗口须提供独立好友申请表");
            Grid[] TableRows() => requestRows!.Children.OfType<Grid>().ToArray();
            Grid RequestRow(string id) => TableRows().Single(row => row.GetLogicalDescendants().OfType<TextBlock>().Any(item => item.Text == id));
            Button RequestButton(string id, string name) => RequestRow(id).GetLogicalDescendants().OfType<Button>().Single(button => button.Content?.ToString() == name);
            Check(TableRows().SequenceEqual(new[] { RequestRow("approve-a"), RequestRow("reject-a"), RequestRow("foreign-b"), RequestRow("done-a"), RequestRow("expired-a") }), "待处理置顶，各组按申请时间倒序，较新的历史也在待处理下方");
            var initialRows = TableRows();
            Check(initialRows.All(row => row.Background is not null) && initialRows[0].Background != initialRows[1].Background
                && initialRows.Select(row => row.Background).SequenceEqual(new[] { initialRows[0].Background, initialRows[1].Background, initialRows[0].Background, initialRows[1].Background, initialRows[0].Background }), "申请表按显示顺序交替底色");
            var badge = window.FindControl<TextBlock>("FriendRequestBadge")!;
            Check(badge.Text == "3", "顶部显示跨身份待处理数量，不含过期和已处理申请");
            window.ShowFriends();
            Check(window.FindControl<TabControl>("Pages")!.SelectedItem == window.FindControl<TabItem>("FriendRequestsPage"), "通知直接打开顶部好友申请表");
            var rows = window.FindControl<StackPanel>("FriendRows")!;
            Check(rows.Children.OfType<Border>().Count() == 2, "好友分组来自已绑定身份而无需程序扫描");
            var text = string.Join("\n", rows.GetLogicalDescendants().OfType<TextBlock>().Select(item => item.Text));
            Check(text.Contains("agent-a.agentid.cn") && text.Contains("owner-a.agentid.cn") && text.Contains("friend-a.agentid.cn") && text.Contains("friend-b.agentid.cn"), "按Agent显示真实Owner与各自显式白名单");
            Check(text.Contains("同 Owner") && text.Contains("自动准入") && text.Contains("显式"), "内部自动准入与显式好友分开说明");
            Check(RequestRow("done-a").GetLogicalDescendants().OfType<TextBlock>().Any(item => item.Text?.Contains("反向好友申请已发出，等待对方 Owner 确认") == true), "历史行保留反向申请状态");
            Check(text.Contains("真实 Owner") && text.Contains("owner-b.agentid.cn"), "非本机Owner提示真实Owner客户端处理");
            var first = rows.Children.OfType<Border>().First();
            Check(first.GetLogicalDescendants().OfType<Button>().Any(button => button.Content?.ToString() == "发送好友申请"), "每个已关联身份均有发送好友申请入口");
            Check(!rows.GetLogicalDescendants().OfType<Button>().Any(button => button.Content?.ToString() is "同意" or "拒绝") && TableRows().Sum(row => row.GetLogicalDescendants().OfType<Button>().Count(button => button.Content?.ToString() is "同意" or "拒绝")) == 6, "审批只在申请表，且只有待处理行存在同意和拒绝按钮");
            var second = rows.Children.OfType<Border>().Last();
            Check(!RequestButton("foreign-b", "同意").IsEnabled && !RequestButton("foreign-b", "拒绝").IsEnabled, "canApprove为false时不能审批");
            await Click(RequestButton("foreign-b", "同意"), window);
            Check(Calls("friends-mobile-decide").Length == 0, "不可审批按钮即使收到点击事件也不提交");
            Check(notices.Count == 1, "收起时首次发现待办产生一次通知");
            second = rows.Children.OfType<Border>().Last();
            var peerInput = second.GetLogicalDescendants().OfType<TextBox>().First();
            peerInput.Text = "invite-peer.agentid.cn";
            second.GetLogicalDescendants().OfType<TextBox>().Last().Text = "主动邀请测试";
            await Click(second.GetLogicalDescendants().OfType<Button>().First(button => button.Content?.ToString() == "发送好友申请"), window);
            var sent = Calls("friends-invite").Single()["input"]!.AsObject();
            Check(sent["aid"]!.GetValue<string>() == "agent-b.agentid.cn" && sent["peerAid"]!.GetValue<string>() == "invite-peer.agentid.cn", "发送使用当前卡片身份，不以审批权限限制邀请");
            Check(window.FindControl<TextBlock>("Feedback")!.Text!.Contains("等待发送") && window.FindControl<TextBlock>("Feedback")!.Text!.Contains("desktop-invite-"), "排队回执显示邀请ID，不误报已经发出");
            Check(rows.GetLogicalDescendants().OfType<TextBlock>().Any(item => item.Text?.Contains("invite-peer.agentid.cn") == true), "出站申请从后台列表回读展示");
            second = rows.Children.OfType<Border>().Last();
            peerInput = second.GetLogicalDescendants().OfType<TextBox>().First();
            peerInput.Text = "retry-peer.agentid.cn";
            var saved = Read(); saved["inviteFail"] = true; await Save(saved);
            await Click(second.GetLogicalDescendants().OfType<Button>().First(button => button.Content?.ToString() == "发送好友申请"), window);
            Check(window.FindControl<TextBlock>("FriendsStatus")!.Text!.Contains("离线") && peerInput.Text == "retry-peer.agentid.cn", "发送失败保留目标并显示真实错误");
            saved = Read(); saved.Remove("inviteFail"); saved["agents"]![0]!["label"] = "豆包更新"; await Save(saved);
            await Invoke(window, "RefreshFriendsAsync");
            Check(rows.Children.OfType<Border>().Last().GetLogicalDescendants().OfType<TextBox>().First().Text == "retry-peer.agentid.cn", "好友列表变化刷新后保留未发送草稿");
            saved = Read(); saved["inviteState"] = "pending"; await Save(saved);
            second = rows.Children.OfType<Border>().Last();
            var sendsBefore = Calls("friends-invite").Length;
            await Click(second.GetLogicalDescendants().OfType<Button>().First(button => button.Content?.ToString() == "发送好友申请"), window);
            Check(Calls("friends-invite").Length == sendsBefore + 1 && window.FindControl<TextBlock>("Feedback")!.Text!.Contains("已发出"), "已投递回执明确显示申请已经发出");
            Check(string.IsNullOrEmpty(rows.Children.OfType<Border>().Last().GetLogicalDescendants().OfType<TextBox>().First().Text), "成功提交后清空对应身份草稿");


            await Invoke(window, "RefreshFriendsAsync");
            Check(notices.Count == 1, "重复刷新同一申请不反复通知");
            await Click(RequestButton("approve-a", "同意"), window);
            var approved = Calls("friends-mobile-decide").Single()["input"]!.AsObject();
            Check(approved.Count == 6 && approved["ownerAid"]!.GetValue<string>() == "owner-a.agentid.cn" && approved["peerAid"]!.GetValue<string>() == "new-a.agentid.cn" && approved["revision"]!.GetValue<string>() == "legacy" && approved["aid"]!.GetValue<string>() == "agent-a.agentid.cn" && approved["requestId"]!.GetValue<string>() == "approve-a" && approved["decision"]!.GetValue<string>() == "approve", "批准仅提交准确Agent和申请凭证");
            await Click(RequestButton("reject-a", "拒绝"), window);
            var rejected = Calls("friends-mobile-decide").Last()["input"]!.AsObject();
            Check(rejected["aid"]!.GetValue<string>() == "agent-a.agentid.cn" && rejected["requestId"]!.GetValue<string>() == "reject-a" && rejected["decision"]!.GetValue<string>() == "reject", "拒绝仅提交准确Agent和申请凭证");
            Check(rows.GetLogicalDescendants().OfType<TextBlock>().Any(item => item.Text?.Contains("new-a.agentid.cn") == true) && Read()["agents"]![1]!["allowedAids"]!.AsArray().Count == 1, "批准刷新对应Agent白名单并保留其他Agent");
            var state = Read(); state["agents"]![0]!["requests"]!.AsArray().Add(Request("new-hidden", "later.agentid.cn", future)); await Save(state);
            var polls = Calls("friends-status").Length;
            await Invoke(window, "RefreshFriendsIfNeededAsync");
            Check(Calls("friends-status").Length == polls, "15秒内不重复轮询");
            window.GetType().GetField("lastFriendsRefresh", BindingFlags.NonPublic | BindingFlags.Instance)!.SetValue(window, DateTime.MinValue);
            await Invoke(window, "RefreshFriendsIfNeededAsync");
            Check(Calls("friends-status").Length == polls + 1 && notices.Count == 2 && badge.Text == "2" && TableRows().First() == RequestRow("new-hidden"), "主窗隐藏时仍轮询、更新角标并把新申请置顶");
            window.GetType().GetField("taskId", BindingFlags.NonPublic | BindingFlags.Instance)!.SetValue(window, "11111111-1111-4111-8111-111111111111");
            window.GetType().GetField("lastFriendsRefresh", BindingFlags.NonPublic | BindingFlags.Instance)!.SetValue(window, DateTime.MinValue);
            polls = Calls("friends-status").Length;
            await Invoke(window, "RefreshFriendsIfNeededAsync");
            Check(Calls("friends-status").Length == polls + 1 && !rows.IsEnabled, "后台维护任务等待期间仍只读轮询但不提交审批");
            window.GetType().GetField("taskId", BindingFlags.NonPublic | BindingFlags.Instance)!.SetValue(window, null);
            state = Read(); state["agents"]![0]!["requests"]!.AsArray().Add(Request("new-visible", "visible.agentid.cn", future)); await Save(state);
            window.Show();
            for (var attempt = 0; attempt < 1000 && (bool)Field(window, "busy")!; attempt++) await Task.Delay(10);
            await Invoke(window, "RefreshFriendsAsync");
            Check(notices.Count == 3, "窗口打开时新申请仍提供一次轻量提示");
            window.Width = window.MinWidth;
            window.ShowFriends();
            await Dispatcher.UIThread.InvokeAsync(() => { }, DispatcherPriority.Background);
            window.UpdateLayout();
            var stripe = TableRows()[1].Background;
            var rejectButton = RequestButton("new-visible", "拒绝");
            var actionRow = (StackPanel)rejectButton.Parent!;
            Check(stripe is not null && TableRows()[0].Background != stripe && rejectButton.Bounds.Width > 0
                && rejectButton.Bounds.Right <= actionRow.Bounds.Width, $"窄窗行尾按钮须完整可见：按钮 {rejectButton.Bounds}，操作列 {actionRow.Bounds}，表格 {requestRows!.Bounds}，窗口 {window.Bounds}，窗口中的表格 {window.GetVisualDescendants().Contains(requestRows)}");
            await Click(RequestButton("done-a", "查看"), window);
            var details = window.OwnedWindows.Single();
            var body = details.GetVisualDescendants().OfType<TextBox>().Single();
            Check(body.IsReadOnly && body.Text!.Contains("申请 ID：done-a") && body.Text.Contains("已同意") && body.Text.Contains("反向申请有效期至"), "历史行查看详情保留准确申请信息，且不允许修改");
            details.Close();
            window.Hide(); await Invoke(window, "RefreshFriendsAsync");
            Check(notices.Count == 3, "已在窗口中出现的申请收起后不再次提示");
            state = Read(); state["agents"]!.AsArray().Add(new JsonObject { ["aid"] = "agent-unknown.agentid.cn", ["pluginId"] = "unknown", ["canApprove"] = false, ["error"] = "归属材料尚未核验", ["requests"] = new JsonArray() }); await Save(state);
            await Invoke(window, "RefreshFriendsAsync");
            var unknown = rows.Children.OfType<Border>().Last();
            text = string.Join("\n", unknown.GetLogicalDescendants().OfType<TextBlock>().Select(item => item.Text));
            Check(rows.Children.OfType<Border>().Count() == 3 && rows.IsEnabled && text.Contains("归属未知") && text.Contains("归属材料尚未核验") && !text.Contains("白名单：暂无") && !unknown.GetLogicalDescendants().OfType<Button>().Any(), "未知归属单独报错且不把未核验策略显示成空白名单");
            Check(rows.Children.OfType<Border>().First().GetLogicalDescendants().OfType<TextBlock>().Any(item => item.Text?.Contains("friend-a.agentid.cn") == true), "单个Agent归属错误不影响其他Agent名单");
            var oldNotice = notices.Last().Single(item => item.PeerAid == "visible.agentid.cn");
            async Task RejectOld(FriendRequestNotice notice, string label)
            {
                var before = Calls("friends-mobile-decide").Length;
                try { await window.DecideFriendRequestAsync(notice, "approve"); throw new Exception("旧申请意外通过"); }
                catch (InvalidOperationException error) when (error.Message.Contains("变化")) { Check(Calls("friends-mobile-decide").Length == before + 1, label); }
            }
            var original = Read();
            state = Read(); state["agents"]![0]!["ownerAid"] = "changed-owner.agentid.cn"; await Save(state);
            await RejectOld(oldNotice, "通知审批由后台重新核对Owner，旧Owner不能批准");
            await Save(original);
            state = Read(); state["agents"]![0]!["requests"]!.AsArray().OfType<JsonObject>().Single(item => item["id"]!.GetValue<string>() == oldNotice.RequestId)["expiresAt"] = 1; await Save(state);
            await RejectOld(oldNotice, "过期通知不能通过审批");
            await Save(original);
            window.GetType().GetField("taskId", BindingFlags.NonPublic | BindingFlags.Instance)!.SetValue(window, "11111111-1111-4111-8111-111111111111");
            var decisionsBefore = Calls("friends-mobile-decide").Length;
            try { await window.DecideFriendRequestAsync(oldNotice, "reject"); throw new Exception("维护期间意外提交"); }
            catch (InvalidOperationException error) when (error.Message.Contains("尚未结束")) { Check(Calls("friends-mobile-decide").Length == decisionsBefore, "维护期间托盘不能绕过界面锁提交"); }
            window.GetType().GetField("taskId", BindingFlags.NonPublic | BindingFlags.Instance)!.SetValue(window, null);
            state = Read(); state["fail"] = true; await Save(state); await Invoke(window, "RefreshFriendsAsync");
            Check(window.FindControl<TextBlock>("FriendsStatus")!.Text!.Contains("失败") && rows.Children.OfType<Border>().Count() == 3 && !rows.IsEnabled, "读取失败明确报错且保留旧名单为不可操作状态");
            var bridgeEntry = window.FindControl<Button>("BridgeFriendsButton");
            Check(bridgeEntry is not null && bridgeEntry.GetLogicalAncestors().OfType<TabItem>().Any(tab => tab.Header?.ToString() == "桥接身份"), "桥接身份页直接提供桥接好友入口");
            state = Read(); state.Remove("fail");
            state["agents"]!.AsArray().Add(new JsonObject { ["aid"] = "bridge-self.agentid.cn", ["pluginId"] = "manager", ["ownerAid"] = "external-owner.agentid.cn", ["canApprove"] = false,
                ["allowedAids"] = new JsonArray(), ["deniedAids"] = new JsonArray(), ["requests"] = new JsonArray() });
            await Save(state);
            await Click(bridgeEntry!, window);
            var bridgeCard = rows.Children.OfType<Border>().First();
            Check(window.FindControl<TabControl>("Pages")!.SelectedIndex == 1 && bridgeCard.GetLogicalDescendants().OfType<TextBlock>().Any(item => item.Text?.Contains("桥接管理员（Bridge / Manager） · bridge-self.agentid.cn") == true), "桥接入口定位首张管理员卡片，不受后台绑定顺序影响");
            bridgeCard.GetLogicalDescendants().OfType<TextBox>().First().Text = "other-bridge.agentid.cn";
            await Click(bridgeCard.GetLogicalDescendants().OfType<Button>().Single(button => button.Content?.ToString() == "发送好友申请"), window);
            var bridgeInvite = Calls("friends-invite").Last()["input"]!.AsObject();
            Check(bridgeInvite["aid"]!.GetValue<string>() == "bridge-self.agentid.cn" && bridgeInvite["peerAid"]!.GetValue<string>() == "other-bridge.agentid.cn", "无已有好友且无审批权的桥接管理员仍可主动邀请另一管理员");
            state = Read();
            var bridge = state["agents"]!.AsArray().OfType<JsonObject>().Single(agent => agent["pluginId"]!.GetValue<string>() == "manager");
            bridge["canApprove"] = true;
            bridge["requests"] = new JsonArray(Request("bridge-pass", "bridge-pass.agentid.cn", future), Request("bridge-fail", "bridge-fail.agentid.cn", future));
            state["failDecision"] = "bridge-fail";
            await Save(state); await window.RefreshFriendsAsync();
            Check(badge.Text == "5" && RequestRow("bridge-pass").GetLogicalDescendants().OfType<TextBlock>().Any(text => text.Text?.Contains("桥接管理员") == true), "桥接与桌面 Agent 申请合并到同一表和角标");
            var batchButton = window.FindControl<Button>("ApproveSelectedFriendRequestsButton")!;
            Check(!batchButton.IsEnabled, "未勾选不能批量同意");
            foreach (var id in new[] { "bridge-pass", "bridge-fail", "new-hidden" })
                RequestRow(id).GetLogicalDescendants().OfType<CheckBox>().Single().IsChecked = true;
            decisionsBefore = Calls("friends-mobile-decide").Length;
            polls = Calls("friends-status").Length;
            await Click(batchButton, window);
            var batch = Calls("friends-mobile-decide").Skip(decisionsBefore).Select(call => call["input"]!.AsObject()).ToArray();
            Check(batch.Length == 3 && batch.All(input => input["decision"]!.GetValue<string>() == "approve") && batch.Select(input => input["aid"]!.GetValue<string>()).Distinct().Count() == 2 && Calls("friends-status").Length == polls + 1, "批量只审批勾选的申请，逐条核对目标，结束后只刷新一次");
            var result = window.FindControl<TextBlock>("FriendRequestResult")!.Text!;
            Check(badge.Text == "3" && result.Contains("已同意 2 条") && result.Contains("bridge-fail") && result.Contains("审批通道离线") && RequestButton("bridge-fail", "同意").IsEnabled, "批量部分失败提示原申请 ID，失败项仍可处理且计入角标");
            var opened = false;
            var noticeType = typeof(MainWindow).Assembly.GetType("AgentBridge.Desktop.FriendRequestNotification") ?? throw new Exception("好友非模态通知窗口尚未实现");
            var requestA = new FriendRequestNotice("agent-a.agentid.cn", "owner-a.agentid.cn", "new-a.agentid.cn", "notice-a", "revision-a", true);
            var requestB = requestA with { Aid = "agent-b.agentid.cn", PeerAid = "new-b.agentid.cn", RequestId = "notice-b" };
            var invoked = new List<(FriendRequestNotice, string)>();
            var completion = new TaskCompletionSource<string>();
            Func<FriendRequestNotice, string, Task<string>> decide = (request, decision) => { invoked.Add((request, decision)); return completion.Task; };
            var notification = (Window)Activator.CreateInstance(noticeType, new List<FriendRequestNotice> { requestA, requestB }, decide, (Action)(() => opened = true))!;
            Check(!notification.ShowActivated && !notification.ShowInTaskbar, "通知不抢焦点且不增加任务栏窗口");
            notification.Show();
            var noticeText = string.Join("\n", notification.GetLogicalDescendants().OfType<TextBlock>().Select(item => item.Text));
            Check(noticeText.Contains(requestA.Aid) && noticeText.Contains(requestB.Aid) && noticeText.Contains(requestA.PeerAid) && noticeText.Contains(requestB.PeerAid), "多条通知分别显示申请人与被添加的Agent");
            var approve = notification.GetLogicalDescendants().OfType<Button>().First(button => button.Content?.ToString() == "同意");
            await Click(approve, window); await Click(approve, window);
            Check(invoked.Count == 1 && invoked[0] == (requestA, "approve") && !opened, "通知直接同意准确原申请，处理中不重复提交且不打开主窗口");
            completion.SetException(new Exception("模拟网络中断")); await Task.Delay(50);
            Check(notification.GetLogicalDescendants().OfType<TextBlock>().Any(item => item.Text?.Contains("模拟网络中断") == true) && ((Control)approve.Parent!).IsEnabled, "通知失败显示原因并恢复操作按钮");
            completion = new TaskCompletionSource<string>();
            await Click(approve, window); completion.SetResult("已同意"); await Task.Delay(50);
            Check(invoked.Count == 2 && !((Control)approve.Parent!).IsVisible && notification.GetLogicalDescendants().OfType<TextBlock>().Any(item => item.Text == "已同意"), "后台确认后显示成功并收起该条操作");
            completion = new TaskCompletionSource<string>();
            var reject = notification.GetLogicalDescendants().OfType<Button>().Last(button => button.Content?.ToString() == "拒绝");
            await Click(reject, window); completion.SetResult("已拒绝"); await Task.Delay(50);
            Check(invoked.Last() == (requestB, "reject"), "通知直接拒绝对应第二条申请");
            noticeType.GetMethod("AddRequests")!.Invoke(notification, [new List<FriendRequestNotice> { requestA, requestB, requestA with { RequestId = "foreign", CanApprove = false } }]);
            Check(notification.GetLogicalDescendants().OfType<Button>().Count(button => button.Content?.ToString() == "同意") == 3 && !notification.GetLogicalDescendants().OfType<Button>().Last(button => button.Content?.ToString() == "同意").IsEnabled, "新通知追加且去重，不可审批的申请禁用按钮");
            await Click(notification.GetLogicalDescendants().OfType<Button>().First(button => button.Content?.ToString() == "查看申请"), window);
            Check(opened && !notification.IsVisible, "通知查看按钮打开申请并关闭轻量提示");
            passed += await WindowsTrayTests.VerifyAsync(window);
        }
        finally { window.Close(); Application.Current!.Styles.Remove(theme); Directory.Delete(root, true); }
        return passed;
    }

    private static object? Field(object target, string name) => target.GetType().GetField(name, BindingFlags.NonPublic | BindingFlags.Instance)?.GetValue(target);
    private static Task Invoke(object target, string name) => (Task)(target.GetType().GetMethod(name, BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance)?.Invoke(target, null) ?? throw new Exception("缺少界面行为：" + name));
    private static async Task Click(Button button, MainWindow window)
    {
        button.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        for (var attempt = 0; attempt < 1000 && (bool)Field(window, "busy")!; attempt++) await Task.Delay(10);
        if ((bool)Field(window, "busy")!) throw new Exception("好友审批界面操作超时");
    }
}
