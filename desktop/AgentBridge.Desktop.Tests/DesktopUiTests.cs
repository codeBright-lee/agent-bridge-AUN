using AgentBridge.Desktop;
using Avalonia;
using Avalonia.Headless;
using Avalonia.Controls;
using Avalonia.Controls.Documents;
using Avalonia.Interactivity;
using Avalonia.Media;
using Avalonia.Media.TextFormatting;
using Avalonia.Threading;
using Avalonia.VisualTree;
using System.Reflection;
using System.Text.Json.Nodes;

internal static class DesktopUiTests
{
    private static int passed;

    public static void Run(string node, bool friendsOnly = false)
    {
        var builder = AppBuilder.Configure<TestApplication>();
        if (OperatingSystem.IsWindows()) builder.UsePlatformDetect();
        else builder.UseHeadless(new AvaloniaHeadlessPlatformOptions());
        builder.SetupWithoutStarting();
        using var stop = new CancellationTokenSource();
        Exception? failure = null;
        Dispatcher.UIThread.Post(async () =>
        {
            try { if (friendsOnly) passed += await DesktopFriendsUiTests.VerifyAsync(node); else await VerifyAsync(node); }
            catch (Exception error) { failure = error; }
            finally { stop.Cancel(); }
        });
        Dispatcher.UIThread.MainLoop(stop.Token);
        if (failure is not null) throw new Exception("桌面界面回归失败。", failure);
        Console.WriteLine($"通过：{passed} 项桌面界面回归验证。");
    }

    private static async Task VerifyAsync(string node)
    {
        var trayWindow = new Window();
        typeof(App).GetMethod("ConfigureTrayStartup", BindingFlags.NonPublic | BindingFlags.Static)!.Invoke(null, [trayWindow]);
        trayWindow.Show();
        Check(!trayWindow.IsVisible, "托盘启动时首次打开自动收起");
        trayWindow.Show();
        Check(trayWindow.IsVisible, "托盘启动后可重新打开主窗口");
        trayWindow.Hide(); trayWindow.Show();
        Check(trayWindow.IsVisible, "关闭收起后仍可重复打开主窗口");
        trayWindow.Close();
        var root = Path.Combine(Path.GetTempPath(), "bridge-ui-" + Guid.NewGuid());
        Directory.CreateDirectory(root);
        var previousState = Environment.GetEnvironmentVariable("AGENT_BRIDGE_STATE_DIR");
        Environment.SetEnvironmentVariable("AGENT_BRIDGE_STATE_DIR", root);
        var windows = new List<MainWindow>();
        try
        {
            passed += await DesktopBackendUiTests.VerifyAsync(node);
            passed += await InstallerSelectionUiTests.VerifyAsync(node);
            passed += await DesktopInspectionUiTests.VerifyAsync(node);
            passed += await DesktopTableUiTests.VerifyAsync(node);
            passed += await DesktopCallsUiTests.VerifyAsync(node);
            var installEntry = Path.Combine(root, "安装测试.cjs");
            await File.WriteAllTextAsync(installEntry, """
const fs=require('node:fs');
const input=JSON.parse(fs.readFileSync(0,'utf8'));
const failed=fs.existsSync(__filename+'.fail'),pending=fs.existsSync(__filename+'.pending');
fs.appendFileSync(__filename+'.calls',process.argv.at(-1)+'\n');
const agents=[{id:'workbuddy',label:'WorkBuddy',detected:true,bound:false,identityPrepared:true,aid:'workbuddy-abc123.agentid.cn'}, {id:'doubao',label:'豆包',detected:true,bound:true,aid:'doubao-def456.agentid.cn'}];
if(process.argv.at(-1)==='scan') console.log(JSON.stringify({protocolVersion:1,ok:true,data:{agents}}));
else console.log(JSON.stringify({protocolVersion:1,ok:true,data:{task:{id:'test',status:failed?'failed':'completed',message:failed?'消息验证失败':pending?'身份初始化完成；CDP 连接待处理':'身份准备完成',steps:[]}}}));
""");
            var installer = new InstallerWindow(new BridgeLocation(root, node, installEntry));
            Check(installer.Icon is not null, "安装初始化窗口加载内嵌 AB 图标");
            await installer.InitializeAsync();
            Check(!installer.Succeeded, "身份准备完成后先显示 Agent 选择页");
            var installerRows = ((StackPanel)Field(installer, "agentRows")!).Children.OfType<Grid>().ToArray();
            Check(installerRows.Length == 2 && installerRows[0].Children.OfType<CheckBox>().Single().IsChecked != true, "安装页显示已发现 Agent 且默认不关联");
            installerRows[0].Children.OfType<CheckBox>().Single().IsChecked = true;
            await (Task)installer.GetType().GetMethod("ContinueAsync", BindingFlags.NonPublic | BindingFlags.Instance)!.Invoke(installer, null)!;
            Check(installer.Succeeded, "选择 Agent 后安装初始化成功");
            Check(((Button)Field(installer, "finish")!).Content?.ToString() == "下一步", "关联完成后使用下一步进入安装完成页");
            installer.Close();
            await File.WriteAllTextAsync(installEntry + ".fail", "");
            installer = new InstallerWindow(new BridgeLocation(root, node, installEntry));
            await installer.InitializeAsync();
            Check(!installer.Succeeded, "初始化或消息验证失败不能显示安装成功");
            Check((((SelectableTextBlock)Field(installer, "progress")!).Text ?? string.Concat(((SelectableTextBlock)Field(installer, "progress")!).Inlines!.OfType<Run>().Select(run => run.Text))).Contains("消息验证失败"), "安装失败窗口保留详细原因供重试");
            File.Delete(installEntry + ".fail");
            await installer.InitializeAsync();
            await (Task)installer.GetType().GetMethod("ContinueAsync", BindingFlags.NonPublic | BindingFlags.Instance)!.Invoke(installer, null)!;
            var progress = (SelectableTextBlock)Field(installer, "progress")!;
            var history = string.Concat(progress.Inlines!.OfType<Run>().Select(run => run.Text));
            Check(installer.Succeeded && history.Contains("消息验证失败") && history.Contains("身份准备完成"), "重试成功后仍保留前次失败和本次进度，便于选择复制历史");
            Check(Field(installer, "copyProgress") is Button, "安装历史提供复制全部记录按钮");
            foreach (var foreground in new[] { Brushes.Black, Brushes.White })
            {
                progress.Foreground = foreground;
                progress.Measure(new Size(700, double.PositiveInfinity));
                progress.Arrange(new Rect(progress.DesiredSize));
                var runs = progress.TextLayout.TextLines.SelectMany(line => line.TextRuns).OfType<ShapedTextRun>().ToArray();
                Check(runs.Any(run => run.Text.ToString().Contains("身份准备完成") && Equals(run.Properties.ForegroundBrush, foreground)), "初始化正文在浅色和深色背景下都使用可见的文字画刷");
                Check(runs.Any(run => run.Text.ToString().Contains("消息验证失败") && Equals(run.Properties.ForegroundBrush, Brushes.Firebrick)), "失败记录仍以红色突出显示");
            }
            var savedHistory = Field(installer, "history")!.ToString();
            var setupCalls = await File.ReadAllTextAsync(installEntry + ".calls");
            var review = (InstallerWindow)Activator.CreateInstance(typeof(InstallerWindow), new BridgeLocation(root, node, installEntry), true)!;
            await review.InitializeAsync();
            Check(((SelectableTextBlock)Field(review, "progress")!).Text == savedHistory, "上一步恢复本次失败重试和成功后的完整日志");
            Check(Field(review, "history")!.ToString() == savedHistory && ((Button)Field(review, "copyProgress")!).IsVisible, "回看记录保留复制全部内容");
            Check(await File.ReadAllTextAsync(installEntry + ".calls") == setupCalls, "返回记录不能重复调用初始化或其它 CLI");
            Check(((Button)Field(review, "finish")!).Content?.ToString() == "下一步" && review.Succeeded, "回看日志可下一步返回 MSI 完成页");
            review.Close();
            var missingHistory = (InstallerWindow)Activator.CreateInstance(typeof(InstallerWindow), new BridgeLocation(Path.Combine(root, "missing-history"), node, installEntry), true)!;
            await missingHistory.InitializeAsync();
            Check(((SelectableTextBlock)Field(missingHistory, "progress")!).Text?.Contains("未能读取") == true && await File.ReadAllTextAsync(installEntry + ".calls") == setupCalls, "记录缺失时只说明原因，不重新初始化");
            missingHistory.Close();
            installer.Close();
            await File.WriteAllTextAsync(installEntry + ".pending", "");
            var pendingInstaller = new InstallerWindow(new BridgeLocation(root, node, installEntry));
            await pendingInstaller.InitializeAsync();
            ((StackPanel)Field(pendingInstaller, "agentRows")!).Children.OfType<Grid>().First().Children.OfType<CheckBox>().Single().IsChecked = true;
            await (Task)pendingInstaller.GetType().GetMethod("ContinueAsync", BindingFlags.NonPublic | BindingFlags.Instance)!.Invoke(pendingInstaller, null)!;
            Check(pendingInstaller.Succeeded && ((TextBlock)Field(pendingInstaller, "heading")!).Text!.Contains("连接待处理") && ((Button)Field(pendingInstaller, "finish")!).Content?.ToString() == "下一步", "CDP 未连接不困在初始化失败页，可进入桌面管理后重连");
            pendingInstaller.Close();

            var entry = Path.Combine(root, "桌面测试.cjs");
            await File.WriteAllTextAsync(entry, """
const fs=require('node:fs'),path=require('node:path');
const file=path.join(__dirname,'state.json'),calls=path.join(__dirname,'calls.jsonl');
const input=JSON.parse(fs.readFileSync(0,'utf8')),operation=process.argv.at(-1);
const state=JSON.parse(fs.readFileSync(file,'utf8'));
fs.appendFileSync(calls,JSON.stringify({operation,input})+'\n');
let data={};
const active=(kind)=>({id:'11111111-1111-4111-8111-111111111111',operation:kind,status:'running',message:'等待后台处理',steps:[]});
if(['status','ensure-running'].includes(operation))data={installed:true,running:true,supported:true,bridgeAid:state.bridgeAid,ownerAid:state.ownerAid,ownerEditable:state.ownerEditable??true,ownerTargetLocked:state.ownerTargetLocked??false,ownerRepair:state.ownerRepair,ownershipStatus:state.ownershipStatus??'consensus',bindingsAvailable:true,needsInitialization:state.needsInitialization??(!state.bridgeAid&&!state.ownerAid),agents:state.agents??[],task:state.task};
if(operation==='scan')data={agents:state.agents??[]};
if(operation==='setup'){state.task=active('setup');data={task:state.task};}
if(operation==='onboard'){state.task=active('onboard');data={task:state.task};}
if(operation==='owner-repair'){const at=Date.now();state.task={...active('owner-repair'),message:'已发送通知，等待 Owner 确认',events:[{at,state:'success',message:'已发送通知 operation_id=operation-owner-123'},{at:at+1,state:'waiting',message:'等待 Owner 确认'}]};data={task:state.task};}
if(operation==='task')data={task:state.task};
fs.writeFileSync(file,JSON.stringify(state));
console.log(JSON.stringify({protocolVersion:1,ok:true,data}));
""");
            var statePath = Path.Combine(root, "state.json");
            async Task Save(JsonObject state) => await File.WriteAllTextAsync(statePath, state.ToJsonString());
            async Task<JsonObject> State() => JsonNode.Parse(await File.ReadAllTextAsync(statePath))!.AsObject();
            JsonObject[] Calls(string operation) => File.Exists(Path.Combine(root, "calls.jsonl"))
                ? File.ReadAllLines(Path.Combine(root, "calls.jsonl")).Select(line => JsonNode.Parse(line)!.AsObject()).Where(item => item["operation"]!.GetValue<string>() == operation).ToArray() : [];
            string[] IdentityLines(MainWindow window) => Control<StackPanel>(window, "IdentityProgress").Children.OfType<SelectableTextBlock>().Select(row => row.Text!).ToArray();
            MainWindow Window(string install = "install")
            {
                Directory.CreateDirectory(Path.Combine(root, install));
                var window = new MainWindow(new BridgeLocation(Path.Combine(root, install), node, entry));
                Check(window.Icon is not null, "主窗口加载内嵌 AB 图标");
                ((DispatcherTimer)Field(window, "refresh")!).Stop(); windows.Add(window); return window;
            }
            await Save(new JsonObject
            {
                ["bridgeAid"] = "bridge.agentid.cn", ["ownerAid"] = "bridge.agentid.cn",
                ["agents"] = new JsonArray
                {
                    new JsonObject { ["id"] = "doubao", ["label"] = "豆包", ["bound"] = true, ["detected"] = true, ["aid"] = "doubao.agentid.cn" },
                    new JsonObject { ["id"] = "dsh", ["label"] = "DSH", ["bound"] = false, ["detected"] = true }
                }
            });
            var window = Window();
            Check(window.CanAutomaticallyUpdateDesktop, "托盘隐藏时允许自动更新桌面");
            window.Show();
            Check(!window.CanAutomaticallyUpdateDesktop, "正在查看主窗口时保留更新确认");
            window.WindowState = WindowState.Minimized;
            Check(window.CanAutomaticallyUpdateDesktop, "最小化窗口时继续自动更新桌面");
            window.WindowState = WindowState.Normal;
            Check(!window.CanAutomaticallyUpdateDesktop, "恢复主窗口后重新保留更新确认");
            window.Hide();
            var updateTimer = (DispatcherTimer)Field(window, "desktopUpdateTimer")!;
            updateTimer.Interval = TimeSpan.FromHours(6);
            window.GetType().GetField("busy", BindingFlags.NonPublic | BindingFlags.Instance)!.SetValue(window, true);
            await window.CheckDesktopUpdateAsync(automatic: true);
            Check(updateTimer.Interval <= TimeSpan.FromMinutes(1), "维护任务阻挡桌面更新时一分钟内自动重试");
            window.GetType().GetField("busy", BindingFlags.NonPublic | BindingFlags.Instance)!.SetValue(window, false);
            var version = typeof(MainWindow).Assembly.GetName().Version!.ToString(3);
            Check(window.Title?.Contains(version) == true, "窗口标题显示实际桌面版本");
            await Click(window, "AboutClicked");
            var about = (Window?)Field(window, "aboutWindow");
            Check(about is not null && about.IsVisible, "主窗口关于入口打开版本窗口");
            var aboutText = string.Join("\n", about!.GetVisualDescendants().OfType<SelectableTextBlock>().Select(item => item.Text));
            Check(aboutText.Contains(version) && aboutText.Contains(window.GetType().Assembly.GetName().Name!) && aboutText.Contains(root), "关于显示程序集真实版本、程序名和安装路径");
            about!.Close();
            await window.RefreshAsync(); await window.ScanAsync();
            var selected = Control<StackPanel>(window, "AgentRows").Children.OfType<Grid>().Select(row => row.Children.OfType<CheckBox>().First()).ToArray();
            Check(selected[0].IsChecked == true, "已发现且已关联的程序显示勾选");
            Check(selected[1].IsChecked != true, "未关联客户端不默认勾选");
            selected[1].IsChecked = true;
            await Click(window, "ConnectClicked");
            var onboard = Calls("onboard").Single()["input"]!["agents"]!.AsObject();
            Check(onboard.Count == 1 && onboard.ContainsKey("dsh"), "接入请求排除已关联客户端，避免作为新建重交");
            var current = await State(); current["task"]!["status"] = "completed"; await Save(current);
            await window.RefreshAsync();
            current = await State(); current["agents"]![1]!["bound"] = true; current["agents"]![1]!["aid"] = "dsh.agentid.cn"; await Save(current);
            await window.RefreshAsync();
            Check(selected[1].IsChecked == true && selected[1].IsEnabled, "状态刷新同步新建立的关联");
            await window.ScanAsync();
            selected = Control<StackPanel>(window, "AgentRows").Children.OfType<Grid>().Select(row => row.Children.OfType<CheckBox>().First()).ToArray();
            Check(selected.All(item => item.IsChecked == true), "重新扫描恢复后端关联的勾选状态");
            Control<TabControl>(window, "Pages").SelectedIndex = 0;
            for (var i = 0; i < 1000 && (bool)Field(window, "busy")!; i++) await Task.Delay(10);
            var target = Control<TextBox>(window, "OwnerRepairAid");
            target.Text = "owner-new.agentid.cn";
            await Task.Yield();
            current = await State(); current["ownerAid"] = "owner-live.agentid.cn"; current["ownershipStatus"] = "repair_pending"; await Save(current);
            await window.RefreshAsync();
            Check(target.Text == "owner-new.agentid.cn", "刷新不覆盖正在编辑的修复目标");
            Check(Control<TextBlock>(window, "IdentitySummary").Text!.Contains("owner-live.agentid.cn"), "第1页显示实时Owner");
            await Click(window, "OwnerRepairClicked");
            Check(Calls("owner-repair").Single()["input"]!["ownerAid"]!.GetValue<string>() == "owner-new.agentid.cn", "修复提交明确目标Owner");
            Check(Control<TabControl>(window, "Pages").SelectedIndex == 0, "归属修复保持在第1页");
            var identityLines = IdentityLines(window);
            var sentAt = DateTimeOffset.FromUnixTimeMilliseconds((await State())["task"]!["events"]![0]!["at"]!.GetValue<long>()).ToLocalTime();
            var ownerLines = identityLines.Where(line => line.Contains("开始核验 Owner") || line.Contains("operation-owner-123") || line.Contains("等待 Owner 确认")).ToArray();
            Check(ownerLines.Length == 3 && ownerLines[0].Contains("owner-new.agentid.cn") && ownerLines[1].StartsWith(sentAt.ToString("yyyy-MM-dd HH:mm:ss"))
                && ownerLines[1].Contains("operation-owner-123") && ownerLines[2].Contains("等待"), "提交、发送凭证与等待按实际时间独立成行");
            Check(Control<Button>(window, "CopyIdentityLog").IsEnabled, "存在归属事件时提供复制日志操作");
            await window.RefreshAsync();
            Check(IdentityLines(window).SequenceEqual(identityLines), "轮询不重复打印操作日志");
            Check(!target.IsReadOnly, "等待 Owner 确认时仍允许编辑新目标草稿");
            current = await State(); current["ownerAid"] = "owner-new.agentid.cn"; current["ownershipStatus"] = "single_sided";
            current["ownerTargetLocked"] = true;
            current["ownerRepair"] = new JsonObject { ["ownerAid"] = "owner-new.agentid.cn", ["stage"] = "waiting", ["operationId"] = "operation-owner-123" }; await Save(current);
            target.Text = "other-owner.agentid.cn"; await Task.Yield(); await window.RefreshAsync();
            Check(!target.IsReadOnly && target.Text == "other-owner.agentid.cn", "已有修复记录时允许编辑且刷新保留新目标草稿");
            var queried = Calls("task").Length;
            var repairResumed = Window(); await repairResumed.RefreshAsync();
            Check(repairResumed.HasActiveTask && Calls("task").Length == queried + 1 && Calls("owner-repair").Length == 1, "外部Owner声明未达共识时重新打开仍查询原任务");
            Check(!Control<TextBox>(repairResumed, "OwnerRepairAid").IsReadOnly && Control<TextBox>(repairResumed, "OwnerRepairAid").Text == "owner-new.agentid.cn", "重新打开后显示原申请目标并允许编辑草稿");
            current = await State(); current.Remove("task"); await Save(current);
            var receiptOnly = Window(); await receiptOnly.RefreshAsync();
            Check(Control<TextBlock>(receiptOnly, "IdentitySummary").Text!.Contains("operation-owner-123") && Control<TextBlock>(receiptOnly, "IdentitySummary").Text!.Contains("等待"), "没有任务回执时仍显示原修复记录和操作凭证");
            current["task"] = new JsonObject { ["id"] = "11111111-1111-4111-8111-111111111111", ["operation"] = "owner-repair", ["status"] = "running", ["message"] = "等待 Owner 确认", ["steps"] = new JsonArray() }; await Save(current);
            current = await State(); current["task"]!["status"] = "failed"; await Save(current); await repairResumed.RefreshAsync();
            Check(Control<Button>(repairResumed, "OwnerRepairButton").IsEnabled && Control<Button>(repairResumed, "OwnerRepairButton").Content?.ToString() == "继续查询 Owner 修复", "任务停止后允许继续查询原修复");
            var resumedTarget = Control<TextBox>(repairResumed, "OwnerRepairAid");
            resumedTarget.Text = "other-owner.agentid.cn"; await Task.Yield();
            var repairCalls = Calls("owner-repair").Length;
            await Click(repairResumed, "OwnerRepairClicked");
            Check(Calls("owner-repair").Length == repairCalls && Control<TextBlock>(repairResumed, "Feedback").Text!.Contains("原目标"), "新草稿与原申请不同时说明原因，不偷偷提交旧 Owner");
            await repairResumed.RefreshAsync();
            Check(IdentityLines(repairResumed).Any(line => line.Contains("失败") && line.Contains("原目标")), "提交错误作为独立日志保留，不被刷新覆盖");
            Check(resumedTarget.Text == "other-owner.agentid.cn", "提交受限后仍保留新目标草稿");
            resumedTarget.Text = "owner-new.agentid.cn"; await Task.Yield();
            await Click(repairResumed, "OwnerRepairClicked");
            Check(Calls("owner-repair").Last()["input"]!["ownerAid"]!.GetValue<string>() == "owner-new.agentid.cn", "继续查询只提交记录中的原目标");
            target.Text = ""; await Task.Yield();
            current = await State(); current["ownerAid"] = "owner-new.agentid.cn"; current["task"]!["status"] = "completed"; current["task"]!["message"] = "Owner 修复成功"; current["task"]!.AsObject().Remove("events"); await Save(current);
            var originalSubmission = new DateTimeOffset(2026, 12, 28, 6, 54, 48, TimeSpan.Zero);
            current["ownerRepair"]!["stage"] = "confirmed";
            current["ownerRepair"]!["submittedAt"] = originalSubmission.ToString("O"); await Save(current);
            await window.RefreshAsync();
            Check(IdentityLines(window).Any(line => line.StartsWith("时间未记录") && line.Contains("修复成功")), "旧任务继续显示结果，不补造时间");
            await window.RefreshAsync();
            Check(IdentityLines(window).Count(line => line.StartsWith(originalSubmission.ToLocalTime().ToString("yyyy-MM-dd HH:mm:ss"))
                && line.Contains("Owner 修复提交回执") && line.Contains("owner-new.agentid.cn") && line.Contains("operation-owner-123")) == 1, "旧 Owner 修复的原始提交时间转为本地时间并且只显示一条");
            Check(target.Text == "", "原任务完成后的连续刷新仍保留清空的 Owner 草稿");
            Check(Calls("onboard").Length == 1, "已有身份刷新绝不自动变更");

            await Save(new JsonObject { ["bridgeAid"] = "bridge.agentid.cn", ["ownerAid"] = "owner-existing.agentid.cn", ["ownerEditable"] = true, ["ownerTargetLocked"] = true });
            var confirmedOwner = Window("confirmed"); await confirmedOwner.RefreshAsync();
            var confirmedTarget = Control<TextBox>(confirmedOwner, "OwnerRepairAid");
            Check(confirmedTarget.Text == "owner-existing.agentid.cn" && !confirmedTarget.IsReadOnly, "已有外部 Owner 时仍可编辑目标输入框");
            confirmedTarget.Text = ""; await Task.Yield(); await confirmedOwner.RefreshAsync();
            Check(confirmedTarget.Text == "", "清空 Owner 后刷新不会自动填回旧值");
            var beforeEmpty = Calls("owner-repair").Length;
            await Click(confirmedOwner, "OwnerRepairClicked");
            Check(Calls("owner-repair").Length == beforeEmpty && Control<TextBlock>(confirmedOwner, "Feedback").Text!.Contains("原目标"), "外部锁定归属留空时不偷偷改用旧目标提交");
            confirmedTarget.Text = "replacement.agentid.cn"; await Task.Yield(); await confirmedOwner.RefreshAsync();
            Check(confirmedTarget.Text == "replacement.agentid.cn", "清空后填写新的 Owner 并保留草稿");

            await Save(new JsonObject { ["bridgeAid"] = "bridge.agentid.cn", ["ownerAid"] = "bridge.agentid.cn", ["ownerEditable"] = true });
            var selfOwner = Window("self-owner"); await selfOwner.RefreshAsync();
            Control<TextBox>(selfOwner, "OwnerRepairAid").Text = ""; await Task.Yield(); await selfOwner.RefreshAsync();
            Check(Control<TextBox>(selfOwner, "OwnerRepairAid").Text == "", "自身 Owner 的空草稿刷新后保留");
            await Click(selfOwner, "OwnerRepairClicked");
            Check(Calls("owner-repair").Last()["input"]!["ownerAid"]!.GetValue<string>() == "bridge.agentid.cn", "留空通过归属任务提交为桥接自身 Owner");

            await Save(new JsonObject { ["needsInitialization"] = false });
            await confirmedOwner.RefreshAsync();
            Check(string.IsNullOrEmpty(Control<TextBox>(confirmedOwner, "BridgeAid").Text) && string.IsNullOrEmpty(Control<TextBox>(confirmedOwner, "OwnerAid").Text) && !Control<TextBox>(confirmedOwner, "BridgeAid").IsReadOnly, "后台明确解绑后清除旧身份展示并恢复手动输入");
            var unconfirmed = Window("unconfirmed"); await unconfirmed.RefreshAsync();
            Check(Calls("onboard").Length == 1, "后台未明确允许首次初始化时不自动提交");

            await Save(new JsonObject());
            var fresh = Window("fresh");
            var before = Calls("onboard").Length;
            await fresh.RefreshAsync();
            Check(Calls("onboard").Length == before + 1, "全新后台首次自动初始化");
            var automatic = Calls("onboard").Last()["input"]!.AsObject();
            Check(automatic["agents"]!.AsObject().Count == 0 && automatic["noDesktopRestart"]!.GetValue<bool>() && automatic["autoDiscover"]?.GetValue<bool>() == true && automatic["identitiesOnly"]?.GetValue<bool>() == true && !automatic.ContainsKey("bridgeAid") && !automatic.ContainsKey("ownerAid"), "自动初始化只准备已发现 Agent 身份，不关联或重启");
            await fresh.RefreshAsync();
            var resumed = Window("fresh"); await resumed.RefreshAsync();
            Check(Calls("onboard").Length == before + 1, "刷新和重启恢复任务，不重复提交");
            current = await State(); current.Remove("task"); await Save(current);
            var uncertain = Window("fresh"); await uncertain.RefreshAsync();
            Check(Calls("onboard").Length == before + 1, "丢失任务回执时保留提交意图，不自动重试");

            await Save(new JsonObject());
            var afterSetup = Window("setup");
            await Click(afterSetup, "PrepareClicked");
            current = await State(); current["task"]!["status"] = "completed"; current["task"]!["message"] = "后台准备完成"; await Save(current);
            before = Calls("onboard").Length;
            await afterSetup.RefreshAsync();
            Check(Calls("onboard").Length == before + 1, "后台准备完成自动继续身份初始化");
            Check(window.Title == "Agent Bridge 桌面 " + version, "统一用户可见桌面名称");
            await Save(new JsonObject
            {
                ["bridgeAid"] = "bridge.agentid.cn", ["ownerAid"] = "bridge.agentid.cn",
                ["agents"] = new JsonArray(new JsonObject { ["id"] = "workbuddy", ["label"] = "WorkBuddy", ["detected"] = true, ["bound"] = false, ["autoBindEligible"] = true })
            });
            before = Calls("onboard").Length;
            var upgraded = Window("upgraded"); await upgraded.RefreshAsync();
            Check(Calls("onboard").Length == before, "已有 Bridge 的电脑打开桌面或扫描不自动关联新发现程序");
            await upgraded.RefreshAsync();
            Check(Calls("onboard").Length == before, "刷新不重复提交或自动关联");
            passed += await DesktopFriendsUiTests.VerifyAsync(node);
        }
        finally
        {
            foreach (var window in windows)
            {
                window.Close();
            }
            Environment.SetEnvironmentVariable("AGENT_BRIDGE_STATE_DIR", previousState);
            Directory.Delete(root, true);
        }
    }

    private static T Control<T>(MainWindow window, string name) where T : Control => window.FindControl<T>(name) ?? throw new Exception("缺少界面控件：" + name);
    private static object? Field(object target, string name) => target.GetType().GetField(name, BindingFlags.NonPublic | BindingFlags.Instance)?.GetValue(target);
    private static async Task Click(MainWindow window, string name)
    {
        window.GetType().GetMethod(name, BindingFlags.NonPublic | BindingFlags.Instance)!.Invoke(window, [null, new RoutedEventArgs()]);
        for (var i = 0; i < 1000 && (bool)Field(window, "busy")!; i++) await Task.Delay(10);
        if ((bool)Field(window, "busy")!) throw new Exception("界面操作超时：" + name);
    }
    private static void Check(bool value, string label) { if (!value) throw new Exception(label); passed++; }
    private sealed class TestApplication : Application { }
}
