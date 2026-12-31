using AgentBridge.Desktop;
using Avalonia;
using Avalonia.Controls;
using Avalonia.Interactivity;
using Avalonia.LogicalTree;
using Avalonia.Themes.Fluent;
using Avalonia.Threading;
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
        var entry = Path.Combine(root, "联系人界面.cjs");
        await File.WriteAllTextAsync(entry, """
const fs=require('node:fs'),path=require('node:path');
const file=path.join(__dirname,'state.json'),calls=path.join(__dirname,'calls.jsonl');
const state=JSON.parse(fs.readFileSync(file,'utf8')),input=JSON.parse(fs.readFileSync(0,'utf8')),operation=process.argv.at(-1);
fs.appendFileSync(calls,JSON.stringify({operation,input})+'\n');
const fail=message=>{console.log(JSON.stringify({protocolVersion:1,ok:false,message}));process.exit(1);};
const done=data=>console.log(JSON.stringify({protocolVersion:1,ok:true,data}));
if(state.fail)fail('联系人名单暂时不可读取');
if(operation==='friends-invite'){
 if(state.inviteFail)fail('邀请通道离线');
 const agent=state.agents.find(agent=>agent.aid===input.aid);
 const invite={inviteId:'desktop-invite-'+input.aid,peer:input.peerAid,state:state.inviteState||'queued',createdAt:Date.now(),expiresAt:Date.now()+60000};
 agent.invitations=[invite];fs.writeFileSync(file,JSON.stringify(state));done(invite);return;
}
if(operation==='friends-mobile-decide'){
 if(state.failDecision===input.requestId)fail('审批通道离线');
 const agent=state.agents.find(agent=>agent.aid===input.aid),request=agent?.requests.find(request=>request.id===input.requestId);
 if(!agent?.canApprove||!request||agent.ownerAid!==input.ownerAid||request.peer!==input.peerAid||request.state!=='pending'||request.expiresAt<=Date.now())fail('申请或归属已变化');
 request.state=input.decision==='approve'?'approved':'rejected';
 if(input.decision==='approve'){
  agent.allowedAids.push(request.peer);
  agent.contacts?.push({aid:request.peer,state:'friend',sources:['approved'],canRemove:true,canBlock:true,canUnblock:false});
 }
 fs.writeFileSync(file,JSON.stringify(state));done({state:request.state});return;
}
if(['friends-remove','friends-block','friends-unblock'].includes(operation)){
 const agent=state.agents.find(agent=>agent.aid===input.aid);
 if(state.contactFail)fail('联系人保存失败');
 if(!agent||agent.ownerAid!==input.ownerAid||agent.relationVersion!==input.relationVersion||agent.association!==input.association||agent.accessRevision!==input.expectedAccessRevision)fail('关系版本已变化，请刷新');
 const action=operation.slice('friends-'.length),operationId='contact-'+input.peerAid+'-'+(agent.contactOperations?.length||0);
 const row={...input,action,operationId,phase:'revoking',state:'processing'};delete row.aid;
 (agent.contactOperations??=[]).push(row);
 if(state.processing||state.timeout){row.error='管理授权撤销暂时失败';fs.writeFileSync(file,JSON.stringify(state));if(state.timeout)fail('CLI 调用超时；操作结果未知');done({aid:input.aid,peerAid:input.peerAid,state:'processing',operationId});return;}
 const contact=agent.contacts.find(contact=>contact.aid===input.peerAid);
 const status=operation==='friends-block'?'blocked':'removed';
 const result={...input,operationId,state:operation==='friends-unblock'?'unblocked':status,accessRevision:agent.accessRevision+'-next',contactGeneration:1,managementState:'revoked',phase:'completed'};
 row.phase='completed';row.state=result.state;row.result=result;
 if(state.staleReadback){fs.writeFileSync(file,JSON.stringify(state));done(result);return;}
 if(contact){contact.state=state.upperBlocked&&operation==='friends-unblock'?'blocked':status;contact.contactGeneration=1;contact.canUnblock=status==='blocked';if(state.upperBlocked)contact.reason='上级名录屏蔽，当前身份不能解除';}
 else agent.contacts.push({aid:input.peerAid,state:status,sources:[],contactGeneration:1,canUnblock:status==='blocked'});
 agent.allowedAids=agent.allowedAids.filter(aid=>aid!==input.peerAid);
 agent.deniedAids=agent.deniedAids.filter(aid=>aid!==input.peerAid);
 if(status==='blocked')agent.deniedAids.push(input.peerAid);
 agent.accessRevision=result.accessRevision;
 fs.writeFileSync(file,JSON.stringify(state));
 done(result);return;
}
done({agents:state.agents});
""");
        var theme = new FluentTheme(); Application.Current!.Styles.Add(theme);
        var window = new MainWindow(new BridgeLocation(root, node, entry));
        ((DispatcherTimer)Field(window, "refresh")!).Stop();
        var notices = new List<IReadOnlyList<FriendRequestNotice>>();
        window.FriendRequestsAvailable += notices.Add;
        var trayCount = -1; window.PendingFriendRequestsChanged += count => trayCount = count;
        var statePath = Path.Combine(root, "state.json");
        async Task Save(JsonObject value) => await File.WriteAllTextAsync(statePath, value.ToJsonString());
        JsonObject Read() => JsonNode.Parse(File.ReadAllText(statePath))!.AsObject();
        JsonObject[] Calls(string operation) => File.ReadAllLines(Path.Combine(root, "calls.jsonl")).Select(line => JsonNode.Parse(line)!.AsObject()).Where(item => item["operation"]!.GetValue<string>() == operation).ToArray();
        var future = DateTimeOffset.UtcNow.AddHours(1).ToUnixTimeMilliseconds();
        JsonObject Request(string id, string peer, string state = "pending", long created = 100, long? expiry = null) => new() { ["id"] = id, ["peer"] = peer, ["state"] = state, ["createdAt"] = created, ["expiresAt"] = expiry ?? future };
        JsonObject Contact(string aid, string source = "explicit", string state = "friend") => new() { ["aid"] = aid, ["sources"] = new JsonArray(source), ["state"] = state, ["contactGeneration"] = 0, ["canRemove"] = state == "friend", ["canBlock"] = state == "friend", ["canUnblock"] = state == "blocked" };
        JsonObject Agent(string aid, string plugin, bool canApprove = true) => new()
        {
            ["aid"] = aid, ["pluginId"] = plugin, ["label"] = plugin == "doubao" ? "豆包" : plugin, ["ownerAid"] = "owner.agentid.cn", ["canApprove"] = canApprove,
            ["allowInternalContacts"] = true, ["allowedAids"] = new JsonArray(), ["deniedAids"] = new JsonArray(), ["requests"] = new JsonArray(),
            ["contacts"] = new JsonArray(), ["contactManagementSupported"] = true, ["relationVersion"] = 3, ["association"] = "binding-" + aid, ["accessRevision"] = "access-1"
        };
        T Control<T>(string name) where T : Control => window.FindControl<T>(name)!;
        var selector = Control<ComboBox>("ContactIdentity");
        var rows = Control<StackPanel>("FriendRows");
        var blockedRows = Control<StackPanel>("BlockedContactRows");
        var requests = Control<StackPanel>("FriendRequestRows");
        var views = Control<TabControl>("ContactViews");
        var badge = Control<TextBlock>("FriendRequestBadge");
        string TextOf(Control control) => string.Join("\n", control.GetLogicalDescendants().OfType<TextBlock>().Select(item => item.Text));
        void Select(string aid) => selector.SelectedItem = selector.Items.OfType<ComboBoxItem>().Single(item => item.Tag as string == aid);
        Border ContactRow(StackPanel panel, string aid) => panel.Children.OfType<Border>().Single(row => TextOf(row).Contains(aid));
        Button ButtonIn(Control control, string label) => control.GetLogicalDescendants().OfType<Button>().Single(button => button.Content?.ToString() == label);
        Grid RequestRow(string id) => requests.Children.OfType<Grid>().Single(row => row.GetLogicalDescendants().OfType<TextBlock>().Any(item => item.Text == id));
        async Task Confirm(Button button, bool accept, string aid, string peer)
        {
            await Click(button, window);
            var dialog = window.OwnedWindows.Single();
            Check(TextOf(dialog).Contains(aid) && TextOf(dialog).Contains(peer), "联系人确认框展示当前身份与对方完整 AID");
            Check(!rows.IsEnabled && !selector.IsEnabled, "确认期间禁止重复操作与切换身份");
            await Click(ButtonIn(dialog, accept ? "确认" + dialog.Title : "取消"), window);
            await Settle(window);
        }
        try
        {
            var a = Agent("agent-a.agentid.cn", "doubao");
            a["allowedAids"] = new JsonArray("old-approved.agentid.cn");
            a["contacts"] = new JsonArray(Contact("old-approved.agentid.cn", "approved"), Contact("old-accepted.agentid.cn", "accepted"), Contact("processing.agentid.cn"), Contact("stale.agentid.cn"), Contact("timeout.agentid.cn"), Contact("internal.agentid.cn", "internal"), Contact("owner.agentid.cn", "owner"), Contact("old-removed.agentid.cn", "approved", "removed"), Contact("blocked.agentid.cn", state: "blocked"));
            a["deniedAids"] = new JsonArray("blocked.agentid.cn");
            var reverse = Request("done", "old-approved.agentid.cn", "approved", 900);
            reverse["reciprocal"] = new JsonObject { ["inviteId"] = "reverse", ["state"] = "pending", ["expiresAt"] = future };
            a["requests"] = new JsonArray(Request("approve", "new.agentid.cn", created: 300), Request("reject", "reject.agentid.cn", created: 200), Request("expired", "expired.agentid.cn", expiry: 1), reverse);
            var b = Agent("agent-b.agentid.cn", "hermes", false);
            b["contacts"] = new JsonArray(Contact("friend-b.agentid.cn"));
            b["requests"] = new JsonArray(Request("foreign", "foreign.agentid.cn"));
            var bridge = Agent("bridge.agentid.cn", "manager");
            bridge["contacts"] = new JsonArray(Contact("agent-a.agentid.cn", "internal"));
            await Save(new JsonObject { ["agents"] = new JsonArray(a, b, bridge) });
            window.Show(); await Settle(window); await window.RefreshFriendsAsync();
            Check(Control<TabItem>("FriendRequestsPage").Header is StackPanel heading && TextOf(heading) == "联系人\n2", "原顶部好友申请入口改名联系人并保留角标");
            Check(selector.Items.Count == 3 && selector.Items.OfType<ComboBoxItem>().First().Tag as string == "bridge.agentid.cn", "所有绑定身份可选，桥接身份排在前面且无需扫描程序");
            Check(views.Items.OfType<TabItem>().Select(item => item.Header?.ToString()).SequenceEqual(new[] { "好友", "好友申请", "黑名单" }), "联系人原页包含三个视图");
            Select("agent-a.agentid.cn");
            Check(TextOf(rows).Contains("old-approved.agentid.cn") && TextOf(rows).Contains("old-accepted.agentid.cn") && !TextOf(rows).Contains("old-removed.agentid.cn"), "首次读取展示后台核验的历史批准及接受好友，已删除历史不复活");
            Check(TextOf(rows).Contains("同 Owner 关联 Agent") && TextOf(rows).Contains("已添加好友"), "好友显示已核验的关系来源");
            Check(!ContactRow(rows, "owner.agentid.cn").GetLogicalDescendants().OfType<Button>().Any() && TextOf(rows).Contains("正式转移"), "真实 Owner 无删除和屏蔽按钮并说明正式转移");
            Check(!TextOf(rows).Contains("blocked.agentid.cn") && TextOf(blockedRows).Contains("blocked.agentid.cn"), "黑名单与好友分开显示");
            Check(badge.Text == "2" && trayCount == 2 && notices.Count == 1 && notices[0].Any(item => item.RequestId == "foreign"), "全身份角标只统计有权审批的有效申请，只读新申请仍提醒一次");
            Control<TabControl>("Pages").SelectedItem = Control<TabItem>("FriendRequestsPage");
            await Settle(window);
            Check(views.SelectedItem == Control<TabItem>("ContactsRequestsView") && (selector.SelectedItem as ComboBoxItem)?.Tag as string == "agent-a.agentid.cn", "直接打开联系人时优先定位有未处理申请的身份与申请视图");
            views.SelectedItem = Control<TabItem>("ContactsFriendsView");
            await window.RefreshFriendsAsync();
            Check(views.SelectedItem == Control<TabItem>("ContactsFriendsView") && badge.Text == "2", "打开或刷新联系人不清除待处理红标，也不打断主动切换的视图");
            window.ShowFriends();
            Check(views.SelectedItem == Control<TabItem>("ContactsRequestsView"), "通知与托盘入口直达联系人内好友申请视图");
            Check(requests.Children.OfType<Grid>().Select(row => row.GetLogicalDescendants().OfType<TextBlock>().First(item => item.Text is "approve" or "reject" or "done" or "expired").Text).SequenceEqual(new[] { "approve", "reject", "done", "expired" }), "当前身份的有效待办置顶，同组最新在前");
            Check(requests.Children.OfType<Grid>().First().Background != requests.Children.OfType<Grid>().Skip(1).First().Background, "申请行保留交替底色");
            Check(TextOf(RequestRow("done")).Contains("反向好友申请已发出"), "历史申请保留反向邀请状态");
            views.SelectedItem = Control<TabItem>("ContactsFriendsView");
            rows.GetLogicalDescendants().OfType<TextBox>().First().Text = "draft-a.agentid.cn";
            Select("agent-b.agentid.cn");
            Check(!TextOf(rows).Contains("old-approved.agentid.cn") && TextOf(rows).Contains("friend-b.agentid.cn"), "切换 AID 后好友数据严格隔离");
            rows.GetLogicalDescendants().OfType<TextBox>().First().Text = "draft-b.agentid.cn";
            Select("agent-a.agentid.cn");
            Check(rows.GetLogicalDescendants().OfType<TextBox>().First().Text == "draft-a.agentid.cn", "不同身份保留各自未发送草稿");
            var state = Read(); state["agents"]![0]!["label"] = "豆包更新"; await Save(state); await window.RefreshFriendsAsync();
            Check((selector.SelectedItem as ComboBoxItem)?.Tag as string == "agent-a.agentid.cn" && rows.GetLogicalDescendants().OfType<TextBox>().First().Text == "draft-a.agentid.cn", "后台刷新保留所选身份及邀请草稿");
            await Click(ButtonIn(rows, "发送好友申请"), window);
            Check(Calls("friends-invite").Single()["input"]?["aid"]?.GetValue<string>() == "agent-a.agentid.cn" && Control<TextBlock>("Feedback").Text!.Contains("等待发送"), "当前身份邀请带准确 AID，排队回执不误报已发出");
            Check(string.IsNullOrEmpty(rows.GetLogicalDescendants().OfType<TextBox>().First().Text) && TextOf(Control<StackPanel>("FriendInvitationRows")).Contains("draft-a.agentid.cn"), "邀请成功清空该身份草稿，出站申请放在申请视图");
            Select("agent-b.agentid.cn");
            state = Read(); state["inviteFail"] = true; await Save(state);
            await Click(ButtonIn(rows, "发送好友申请"), window);
            Check(Control<TextBlock>("FriendsStatus").Text!.Contains("邀请通道离线") && rows.GetLogicalDescendants().OfType<TextBox>().First().Text == "draft-b.agentid.cn", "邀请失败保留草稿并显示真实错误");
            state = Read(); state.Remove("inviteFail"); await Save(state);
            Check(!RequestRow("foreign").GetLogicalDescendants().OfType<CheckBox>().Any() && ButtonIn(RequestRow("foreign"), "查看").IsEnabled, "外部 Owner 申请仅可查看");
            Select("agent-a.agentid.cn");
            await Confirm(ButtonIn(ContactRow(rows, "old-approved.agentid.cn"), "删除好友"), false, "agent-a.agentid.cn", "old-approved.agentid.cn");
            Check(Calls("friends-remove").Length == 0 && TextOf(rows).Contains("old-approved.agentid.cn"), "取消删除不调用后台且保留好友");
            await Confirm(ButtonIn(ContactRow(rows, "old-approved.agentid.cn"), "删除好友"), true, "agent-a.agentid.cn", "old-approved.agentid.cn");
            var removal = Calls("friends-remove").Single()["input"]!.AsObject();
            Check(removal.Count == 6 && removal["aid"]!.GetValue<string>() == "agent-a.agentid.cn" && removal["peerAid"]!.GetValue<string>() == "old-approved.agentid.cn" && removal["ownerAid"]!.GetValue<string>() == "owner.agentid.cn" && removal["relationVersion"]!.GetValue<int>() == 3 && removal["association"]!.GetValue<string>() == "binding-agent-a.agentid.cn" && removal["expectedAccessRevision"]!.GetValue<string>() == "access-1", "删除携带双方身份、真实 Owner、归属和关系版本凭证");
            Check(!TextOf(rows).Contains("old-approved.agentid.cn") && Control<TextBlock>("FriendRequestResult").Text!.Contains("以后可以重新申请") && TextOf(RequestRow("done")).Contains("old-approved.agentid.cn"), "删除回读后移除好友，历史申请仍保留");
            Check(Read()["agents"]![1]!["contacts"]![0]!["state"]!.GetValue<string>() == "friend", "修改当前身份不影响其他身份");
            await Confirm(ButtonIn(ContactRow(rows, "internal.agentid.cn"), "加入黑名单"), true, "agent-a.agentid.cn", "internal.agentid.cn");
            Check(!TextOf(rows).Contains("internal.agentid.cn") && TextOf(blockedRows).Contains("internal.agentid.cn") && Control<TextBlock>("FriendRequestResult").Text!.Contains("自动拒绝"), "拉黑回读后从好友移入当前身份黑名单");
            await Confirm(ButtonIn(ContactRow(blockedRows, "internal.agentid.cn"), "移出黑名单"), true, "agent-a.agentid.cn", "internal.agentid.cn");
            Check(!TextOf(blockedRows).Contains("internal.agentid.cn") && !TextOf(rows).Contains("internal.agentid.cn") && Control<TextBlock>("FriendRequestResult").Text!.Contains("不会自动恢复好友"), "解除屏蔽不恢复好友");
            state = Read(); state["upperBlocked"] = true; await Save(state);
            await Confirm(ButtonIn(ContactRow(blockedRows, "blocked.agentid.cn"), "移出黑名单"), true, "agent-a.agentid.cn", "blocked.agentid.cn");
            Check(TextOf(blockedRows).Contains("上级名录屏蔽") && Control<TextBlock>("FriendRequestResult").Text!.Contains("限制仍生效") && !ContactRow(blockedRows, "blocked.agentid.cn").GetLogicalDescendants().OfType<Button>().Any(), "本机解除后仍显示只读上级屏蔽，不能宣称解除全部限制");
            state = Read(); state.Remove("upperBlocked"); await Save(state);
            blockedRows.GetLogicalDescendants().OfType<TextBox>().Single().Text = "unknown-peer.agentid.cn";
            await Confirm(blockedRows.Children.OfType<Button>().Single(), true, "agent-a.agentid.cn", "unknown-peer.agentid.cn");
            Check(TextOf(blockedRows).Contains("unknown-peer.agentid.cn"), "黑名单支持输入尚未列出的完整 AID");
            state = Read(); state["contactFail"] = true; await Save(state);
            var pollsBeforeFailure = Calls("friends-status").Length;
            await Confirm(ButtonIn(ContactRow(rows, "old-accepted.agentid.cn"), "删除好友"), true, "agent-a.agentid.cn", "old-accepted.agentid.cn");
            Check(TextOf(rows).Contains("old-accepted.agentid.cn") && Control<TextBlock>("FriendRequestResult").Text!.Contains("联系人保存失败") && Calls("friends-status").Length == pollsBeforeFailure + 1, "异常后立即查询原操作，保留原好友并报告真实错误");
            Check(!ButtonIn(ContactRow(rows, "old-accepted.agentid.cn"), "删除好友").IsEnabled && Control<TextBlock>("FriendsStatus").Text!.Contains("未找到与原请求凭证一致"), "未找到原操作时保持结果未知并锁定重复操作");
            var callsBeforeUnknown = Calls("friends-remove").Length;
            await Click(ButtonIn(ContactRow(rows, "old-accepted.agentid.cn"), "删除好友"), window);
            Check(!window.OwnedWindows.Any() && Calls("friends-remove").Length == callsBeforeUnknown, "旧按钮事件也不能绕过结果未知锁重复提交");
            state = Read(); state.Remove("contactFail"); state["timeout"] = true; await Save(state);
            pollsBeforeFailure = Calls("friends-status").Length;
            await Confirm(ButtonIn(ContactRow(rows, "timeout.agentid.cn"), "删除好友"), true, "agent-a.agentid.cn", "timeout.agentid.cn");
            Check(Calls("friends-status").Length == pollsBeforeFailure + 1 && !ButtonIn(ContactRow(rows, "timeout.agentid.cn"), "删除好友").IsEnabled && Control<TextBlock>("FriendsStatus").Text!.Contains("revoking") && Control<TextBlock>("FriendsStatus").Text!.Contains("管理授权撤销暂时失败"), "超时后立即精确查回原操作，显示撤权阶段与错误并保持锁定");
            state = Read(); state.Remove("timeout"); state["processing"] = true; await Save(state);
            await Confirm(ButtonIn(ContactRow(rows, "processing.agentid.cn"), "删除好友"), true, "agent-a.agentid.cn", "processing.agentid.cn");
            Check(TextOf(rows).Contains("processing.agentid.cn") && Control<TextBlock>("FriendRequestResult").Text!.Contains("尚未全部完成") && !ButtonIn(ContactRow(rows, "processing.agentid.cn"), "删除好友").IsEnabled, "处理中回执不假称完成且禁止重复删除");
            state = Read(); state.Remove("processing"); state["staleReadback"] = true; await Save(state);
            await Confirm(ButtonIn(ContactRow(rows, "stale.agentid.cn"), "删除好友"), true, "agent-a.agentid.cn", "stale.agentid.cn");
            Check(TextOf(rows).Contains("stale.agentid.cn") && Control<TextBlock>("FriendRequestResult").Text!.Contains("回读尚未确认") && !ButtonIn(ContactRow(rows, "stale.agentid.cn"), "删除好友").IsEnabled, "完成回执仍须核对当前关系，未确认时继续锁定");
            state = Read(); state.Remove("staleReadback");
            var recoveryAgent = state["agents"]![0]!.AsObject();
            var recovery = recoveryAgent["contactOperations"]!.AsArray().OfType<JsonObject>().Single(operation => operation["peerAid"]!.GetValue<string>() == "timeout.agentid.cn");
            recovery["phase"] = "completed"; recovery["state"] = "removed"; recovery.Remove("error");
            recovery["result"] = new JsonObject { ["aid"] = recoveryAgent["aid"]!.DeepClone(), ["peerAid"] = recovery["peerAid"]!.DeepClone(), ["ownerAid"] = recovery["ownerAid"]!.DeepClone(),
                ["relationVersion"] = recovery["relationVersion"]!.DeepClone(), ["association"] = recovery["association"]!.DeepClone(), ["expectedAccessRevision"] = recovery["expectedAccessRevision"]!.DeepClone(),
                ["operationId"] = recovery["operationId"]!.DeepClone(), ["state"] = "removed", ["phase"] = "completed", ["accessRevision"] = "recovered-access", ["contactGeneration"] = 1, ["managementState"] = "revoked" };
            var recoveredContact = recoveryAgent["contacts"]!.AsArray().OfType<JsonObject>().Single(contact => contact["aid"]!.GetValue<string>() == "timeout.agentid.cn");
            recoveredContact["state"] = "removed"; recoveredContact["contactGeneration"] = 1;
            await Save(state); await window.RefreshFriendsAsync();
            Check(!TextOf(rows).Contains("timeout.agentid.cn") && Control<TextBlock>("FriendRequestResult").Text!.Contains("已完成并回读确认") && !Control<TextBlock>("FriendsStatus").Text!.Contains("timeout.agentid.cn"), "后续刷新核验原冻结结果及当前关系后解除该对象锁");
            var sendsBeforeRecovery = Calls("friends-invite").Length;
            await window.SendFriendInviteAsync("agent-a.agentid.cn", "timeout.agentid.cn");
            Check(Calls("friends-invite").Length == sendsBeforeRecovery + 1, "恢复完成后同对象可以重新申请好友");
            var wrongRecovery = Read(); var wrong = wrongRecovery["agents"]![0]!["contactOperations"]!.AsArray().OfType<JsonObject>().Single(operation => operation["peerAid"]!.GetValue<string>() == "processing.agentid.cn");
            wrong["expectedAccessRevision"] = "unrelated-revision"; await Save(wrongRecovery); await window.RefreshFriendsAsync();
            Check(!ButtonIn(ContactRow(rows, "processing.agentid.cn"), "删除好友").IsEnabled && Control<TextBlock>("FriendsStatus").Text!.Contains("未找到与原请求凭证一致"), "对方与动作相同但原版本不符的操作不能解除未知锁");
            var invalidated = Read(); var invalidatedAgent = invalidated["agents"]![0]!.AsObject();
            var invalidatedOperation = invalidatedAgent["contactOperations"]!.AsArray().OfType<JsonObject>().Single(operation => operation["peerAid"]!.GetValue<string>() == "processing.agentid.cn");
            invalidatedOperation["phase"] = "invalidated"; invalidatedOperation["state"] = "unconfirmed"; invalidatedOperation["retryable"] = true; invalidatedOperation["error"] = "联系人策略版本已变化，原操作未应用";
            await Save(invalidated); await window.RefreshFriendsAsync();
            Check(!ButtonIn(ContactRow(rows, "processing.agentid.cn"), "删除好友").IsEnabled, "已失效操作凭证不符时即使可重试也不能解除原未知锁");
            var originalProcessing = state["agents"]![0]!["contactOperations"]!.AsArray().OfType<JsonObject>().Single(operation => operation["peerAid"]!.GetValue<string>() == "processing.agentid.cn");
            invalidatedOperation["expectedAccessRevision"] = originalProcessing["expectedAccessRevision"]!.DeepClone(); invalidatedOperation.Remove("retryable");
            await Save(invalidated); await window.RefreshFriendsAsync();
            Check(!ButtonIn(ContactRow(rows, "processing.agentid.cn"), "删除好友").IsEnabled && Control<TextBlock>("FriendsStatus").Text!.Contains("invalidated"), "失效终态缺少明确可重试声明时继续锁定");
            invalidatedOperation["retryable"] = true; invalidatedOperation["result"] = new JsonObject();
            await Save(invalidated); await window.RefreshFriendsAsync();
            Check(!ButtonIn(ContactRow(rows, "processing.agentid.cn"), "删除好友").IsEnabled, "失效终态仍带结果时不当作已证明未应用");
            invalidatedOperation.Remove("result"); invalidatedAgent["accessRevision"] = "new-version-after-conflict";
            await Save(invalidated); await window.RefreshFriendsAsync();
            Check(ButtonIn(ContactRow(rows, "processing.agentid.cn"), "删除好友").IsEnabled && Control<TextBlock>("FriendRequestResult").Text!.Contains("原操作未生效") && !Control<TextBlock>("FriendRequestResult").Text!.Contains("已完成"), "唯一匹配且明确未应用可重试时解除锁定，提示未生效而不是完成");
            await window.RefreshFriendsAsync();
            Check(ButtonIn(ContactRow(rows, "processing.agentid.cn"), "删除好友").IsEnabled, "后续刷新不把已确认未生效的旧操作重新锁定");
            await Confirm(ButtonIn(ContactRow(rows, "processing.agentid.cn"), "删除好友"), true, "agent-a.agentid.cn", "processing.agentid.cn");
            var retryInput = Calls("friends-remove").Last()["input"]!.AsObject();
            Check(retryInput["expectedAccessRevision"]!.GetValue<string>() == "new-version-after-conflict" && !TextOf(rows).Contains("processing.agentid.cn") && Control<TextBlock>("FriendRequestResult").Text!.Contains("已完成并回读确认"), "原操作明确失效后使用刷新版本新建操作并正常确认");
            var oldNotice = notices[0].Single(notice => notice.RequestId == "approve");
            var unchanged = Read(); state = Read(); state["agents"]![0]!["ownerAid"] = "new-owner.agentid.cn"; await Save(state);
            try { await window.DecideFriendRequestAsync(oldNotice, "approve"); throw new Exception("旧通知意外通过"); }
            catch (InvalidOperationException error) when (error.Message.Contains("变化")) { Check(true, "旧 Owner 通知不能绕过后台归属重查"); }
            await Save(unchanged);
            await Click(ButtonIn(RequestRow("approve"), "同意"), window);
            var approved = Calls("friends-mobile-decide").Last()["input"]!.AsObject();
            Check(approved.Count == 6 && approved["aid"]!.GetValue<string>() == "agent-a.agentid.cn" && approved["requestId"]!.GetValue<string>() == "approve" && approved["revision"]!.GetValue<string>() == "legacy", "审批继续使用准确原申请凭证");
            Check(TextOf(rows).Contains("new.agentid.cn") && badge.Text == "1", "审批回读后显示新好友并更新全局角标");
            await Click(ButtonIn(RequestRow("reject"), "拒绝"), window);
            Check(badge.Text == "0" && trayCount == 0 && notices.Count == 1, "拒绝后清除角标，重复刷新不反复通知");
            state = Read(); state["agents"]![0]!["requests"]!.AsArray().Add(Request("still-processing", "processing-badge.agentid.cn", "processing")); await Save(state); await window.RefreshFriendsAsync();
            Check(badge.Text == "1" && Control<Border>("FriendRequestBadgePill").IsVisible, "已提交但尚未确认完成的申请继续保留红标");
            state = Read(); state["agents"]![0]!["requests"]!.AsArray().OfType<JsonObject>().Single(request => request["id"]!.GetValue<string>() == "still-processing")["state"] = "approved"; await Save(state); await window.RefreshFriendsAsync();
            Check(badge.Text == "0" && !Control<Border>("FriendRequestBadgePill").IsVisible, "最后一条处理中申请确认完成后才隐藏红标");
            state = Read(); state["agents"]![0]!["requests"]!.AsArray().Add(Request("batch-pass", "pass.agentid.cn", created: 600)); state["agents"]![0]!["requests"]!.AsArray().Add(Request("batch-fail", "fail.agentid.cn", created: 700)); state["failDecision"] = "batch-fail"; await Save(state); await window.RefreshFriendsAsync();
            foreach (var id in new[] { "batch-pass", "batch-fail" }) RequestRow(id).GetLogicalDescendants().OfType<CheckBox>().Single().IsChecked = true;
            await Click(Control<Button>("ApproveSelectedFriendRequestsButton"), window);
            Check(Control<TextBlock>("FriendRequestResult").Text!.Contains("已同意 1 条") && Control<TextBlock>("FriendRequestResult").Text!.Contains("batch-fail") && ButtonIn(RequestRow("batch-fail"), "同意").IsEnabled, "批量逐条审批，部分失败保留可处理入口并准确报告");
            views.SelectedItem = Control<TabItem>("ContactsRequestsView"); window.Width = window.MinWidth; window.UpdateLayout();
            Check(Control<StackPanel>("FriendRequestRows").Bounds.Width >= 800 && Control<ScrollViewer>("FriendRequestScroll").HorizontalScrollBarVisibility == Avalonia.Controls.Primitives.ScrollBarVisibility.Auto, "窄窗申请表可横向滚动，不裁剪操作");
            await Click(ButtonIn(RequestRow("done"), "查看"), window);
            var details = window.OwnedWindows.Single();
            Check(details.GetLogicalDescendants().OfType<TextBox>().Single().IsReadOnly && details.GetLogicalDescendants().OfType<TextBox>().Single().Text!.Contains("反向申请有效期至"), "历史申请详情只读并保留回执信息"); details.Close();
            var polls = Calls("friends-status").Length; await Invoke(window, "RefreshFriendsIfNeededAsync");
            Check(Calls("friends-status").Length == polls, "15 秒内不重复轮询");
            window.Hide(); window.GetType().GetField("lastFriendsRefresh", BindingFlags.NonPublic | BindingFlags.Instance)!.SetValue(window, DateTime.MinValue); await Invoke(window, "RefreshFriendsIfNeededAsync");
            Check(Calls("friends-status").Length == polls + 1, "主窗隐藏后仍刷新联系人与待办");
            window.GetType().GetField("taskId", BindingFlags.NonPublic | BindingFlags.Instance)!.SetValue(window, "test-task"); await window.RefreshFriendsAsync();
            Check(!rows.IsEnabled && !Control<Button>("ApproveSelectedFriendRequestsButton").IsEnabled, "后台维护期间只读轮询并锁定修改");
            window.GetType().GetField("taskId", BindingFlags.NonPublic | BindingFlags.Instance)!.SetValue(window, null);
            state = Read(); state["agents"]![0]!["error"] = "归属材料未核验"; await Save(state); await window.RefreshFriendsAsync();
            Check(TextOf(rows).Contains("new.agentid.cn") && !rows.IsEnabled && Control<TextBlock>("FriendsStatus").Text!.Contains("上次读取"), "单个身份核验失败保留上次结果并禁用修改");
            Select("agent-b.agentid.cn"); Check(rows.IsEnabled && TextOf(rows).Contains("friend-b.agentid.cn"), "某个身份失败不影响其他身份");
            state = Read(); state["agents"]!.AsArray().Add(new JsonObject { ["aid"] = "unknown.agentid.cn", ["pluginId"] = "unknown", ["error"] = "归属未知" }); await Save(state); await window.RefreshFriendsAsync(); Select("unknown.agentid.cn");
            Check(selector.Items.Count == 4 && !rows.IsEnabled && !rows.GetLogicalDescendants().OfType<Button>().Any() && Control<TextBlock>("FriendsStatus").Text!.Contains("归属未知"), "未核验身份仍在选择器中，真实错误不伪装为空名单");
            Select("agent-b.agentid.cn"); state = Read(); state["fail"] = true; await Save(state); await window.RefreshFriendsAsync();
            Check(TextOf(rows).Contains("friend-b.agentid.cn") && !rows.IsEnabled && Control<TextBlock>("FriendsStatus").Text!.Contains("上次读取"), "整体读取失败保留旧结果并锁定修改");
            Select("bridge.agentid.cn");
            Check(TextOf(rows).Contains("agent-a.agentid.cn") && !rows.IsEnabled && Control<TextBlock>("FriendsStatus").Text!.Contains("上次读取"), "读取失败后切换身份仍标明上次结果，不能误报核验成功");
            state = Read(); state.Remove("fail"); await Save(state); window.Show(); await Settle(window); await window.RefreshFriendsAsync();
            await Click(Control<Button>("BridgeFriendsButton"), window);
            Check((selector.SelectedItem as ComboBoxItem)?.Tag as string == "bridge.agentid.cn" && views.SelectedItem == Control<TabItem>("ContactsFriendsView") && TextOf(rows).Contains("agent-a.agentid.cn"), "桥接入口打开联系人好友视图并定位桥接 AID 的实际关联好友");
            state = Read(); var legacy = state["agents"]![1]!.AsObject(); legacy.Remove("contacts"); legacy.Remove("contactManagementSupported"); legacy["allowedAids"] = new JsonArray("legacy-friend.agentid.cn"); legacy["deniedAids"] = new JsonArray("legacy-blocked.agentid.cn"); await Save(state); await window.RefreshFriendsAsync(); Select("agent-b.agentid.cn");
            Check(TextOf(rows).Contains("legacy-friend.agentid.cn") && TextOf(blockedRows).Contains("legacy-blocked.agentid.cn") && Control<TextBlock>("FriendsStatus").Text!.Contains("升级后台") && !rows.GetLogicalDescendants().OfType<Button>().Any(button => button.Content?.ToString() is "删除好友" or "加入黑名单"), "旧服务只读显示显式名单并说明升级，不猜测管理能力");
            state = Read(); var resumedBridge = state["agents"]![2]!.AsObject();
            resumedBridge["contactOperations"] = new JsonArray(new JsonObject { ["peerAid"] = "agent-a.agentid.cn", ["action"] = "block", ["operationId"] = "contact-from-previous-window", ["phase"] = "revoking", ["state"] = "processing", ["ownerAid"] = resumedBridge["ownerAid"]!.DeepClone(),
                ["relationVersion"] = resumedBridge["relationVersion"]!.DeepClone(), ["association"] = resumedBridge["association"]!.DeepClone(), ["expectedAccessRevision"] = resumedBridge["accessRevision"]!.DeepClone(), ["error"] = "后台恢复尚未完成" });
            await Save(state); await window.RefreshFriendsAsync(); Select("bridge.agentid.cn");
            Check(!ButtonIn(ContactRow(rows, "agent-a.agentid.cn"), "删除好友").IsEnabled && Control<TextBlock>("FriendsStatus").Text!.Contains("contact-from-previous-window") && Control<TextBlock>("FriendsStatus").Text!.Contains("后台恢复尚未完成"), "首次读取后台未完成操作也恢复对应身份对象锁及阶段错误");
            var lockedNotice = new FriendRequestNotice("bridge.agentid.cn", "owner.agentid.cn", "agent-a.agentid.cn", "locked-request", "revision", true);
            var previousDecisions = Calls("friends-mobile-decide").Length;
            try { await window.DecideFriendRequestAsync(lockedNotice, "approve"); throw new Exception("未知操作对象意外提交审批"); }
            catch (InvalidOperationException error) when (error.Message.Contains("原操作尚未确认")) { Check(Calls("friends-mobile-decide").Length == previousDecisions, "原操作未完成时直接审批入口也不能重建同对象好友"); }
            var opened = false;
            var noticeA = new FriendRequestNotice("agent-a.agentid.cn", "owner.agentid.cn", "notice-a.agentid.cn", "notice-a", "revision", true);
            var notification = new FriendRequestNotification([noticeA, noticeA with { Aid = "agent-b.agentid.cn", RequestId = "notice-b" }], () => opened = true);
            notification.Show();
            Check(!notification.ShowActivated && !notification.ShowInTaskbar && FriendRequestNotification.DismissAfter == TimeSpan.FromSeconds(30), "轻量通知不抢焦点，维持三十秒关闭策略");
            Check(TextOf(notification).Contains("agent-a.agentid.cn") && TextOf(notification).Contains("agent-b.agentid.cn"), "多条通知保留各自目标身份");
            await Click(ButtonIn(notification, "查看申请"), window); Check(opened && !notification.IsVisible, "轻量通知直达申请入口并关闭提示");
            passed += await WindowsTrayTests.VerifyAsync(window);
        }
        finally { window.Close(); Application.Current!.Styles.Remove(theme); Directory.Delete(root, true); }
        return passed;
    }

    private static object? Field(object target, string name) => target.GetType().GetField(name, BindingFlags.NonPublic | BindingFlags.Instance)?.GetValue(target);
    private static Task Invoke(object target, string name) => (Task)(target.GetType().GetMethod(name, BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance)?.Invoke(target, null) ?? throw new Exception("缺少界面行为：" + name));
    private static async Task Settle(MainWindow window)
    {
        await Dispatcher.UIThread.InvokeAsync(() => { }, DispatcherPriority.Background);
        for (var attempt = 0; attempt < 1000 && (bool)Field(window, "busy")!; attempt++) await Task.Delay(10);
        if ((bool)Field(window, "busy")!) throw new Exception("联系人界面操作超时");
    }
    private static async Task Click(Button button, MainWindow window)
    {
        button.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        await Settle(window);
    }
}
