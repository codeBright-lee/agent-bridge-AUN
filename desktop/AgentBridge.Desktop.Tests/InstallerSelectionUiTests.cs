using AgentBridge.Desktop;
using Avalonia.Controls;
using Avalonia.Interactivity;
using System.Reflection;
using System.Text.Json.Nodes;

internal static class InstallerSelectionUiTests
{
    public static async Task<int> VerifyAsync(string node)
    {
        var root = Path.Combine(Path.GetTempPath(), "bridge-install-selection-" + Guid.NewGuid());
        Directory.CreateDirectory(root);
        var passed = 0;
        void Check(bool value, string name) { if (!value) throw new Exception(name); passed++; }
        try
        {
            var entry = Path.Combine(root, "fixture.cjs");
            await File.WriteAllTextAsync(entry, """
const fs=require('node:fs'),path=require('node:path');
const op=process.argv.at(-1),input=JSON.parse(fs.readFileSync(0,'utf8'));
fs.appendFileSync(path.join(__dirname,'calls'),JSON.stringify({op,input})+'\n');
const agents=[{id:'workbuddy',label:'WorkBuddy',detected:true,bound:false,identityPrepared:true,aid:'workbuddy-abc123.agentid.cn'},
{id:'doubao',label:'豆包',detected:true,bound:true,aid:'doubao-def456.agentid.cn'},
{id:'dsh',label:'DSH',detected:false,bound:false}];
console.log(JSON.stringify({protocolVersion:1,ok:true,data:op==='scan'?{agents}:{task:{id:'test',status:'completed',message:'身份已准备',steps:[]}}}));
""");
            JsonObject[] Calls() => File.ReadAllLines(Path.Combine(root, "calls")).Select(line => JsonNode.Parse(line)!.AsObject()).ToArray();
            var location = new BridgeLocation(root, node, entry);
            var installer = new InstallerWindow(location);
            await installer.InitializeAsync();
            var panel = (StackPanel)Field(installer, "agentRows")!;
            var rows = panel.Children.OfType<Grid>().ToArray();
            Check(rows.Length == 2, "安装仅显示已发现或已关联 Agent 的选择行");
            Check(!installer.Succeeded, "准备身份完成后等待用户确认，不能直接结束安装");
            Check(rows.All(row => row.Children.OfType<CheckBox>().Single().IsChecked != true), "所有连接默认不选，保留正在执行的桌面任务");
            Check(Calls().All(call => call["op"]!.GetValue<string>() != "onboard"), "展示选择页不自动关联");
            var controls = ((StackPanel)Field(installer, "selectionPanel")!).Children.OfType<StackPanel>().First(row => row.Children.OfType<Button>().Any(button => button.Content?.ToString() == "全选"));
            controls.Children.OfType<Button>().First().RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            Check(rows.All(row => row.Children.OfType<CheckBox>().Single().IsChecked == true), "全选勾选所有可关联项");
            controls.Children.OfType<Button>().ElementAt(1).RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            Check(rows.All(row => row.Children.OfType<CheckBox>().Single().IsChecked != true), "全不选保留各 Agent 的身份");
            await Continue(installer, true);
            Check(installer.Succeeded && Calls().All(call => call["op"]!.GetValue<string>() != "onboard"), "全不选仍可完成，原身份和客户端保持不变");
            installer.Close();
            installer = new InstallerWindow(location);
            await installer.InitializeAsync();
            rows = ((StackPanel)Field(installer, "agentRows")!).Children.OfType<Grid>().ToArray();
            rows[0].Children.OfType<CheckBox>().Single().IsChecked = true;
            await Continue(installer, false);
            var selected = Calls().Last(call => call["op"]!.GetValue<string>() == "onboard")["input"]!.AsObject();
            Check(selected["agents"]!.AsObject().Count == 1 && selected["agents"]!["workbuddy"]!["aid"]!.GetValue<string>() == "workbuddy-abc123.agentid.cn", "只关联选中项并复用预创建 AID");
            Check(selected["agents"]!["workbuddy"]!["mode"]!.GetValue<string>() == "bind" && !selected["noDesktopRestart"]!.GetValue<bool>(), "明确确认后允许后台按需恢复 CDP 连接");
            Check(installer.Succeeded, "关联处理完成后可以进入 MSI 完成页");
            installer.Close();
            passed += await VerifyItemRecoveryAsync(node);
            return passed;
        }
        finally { Directory.Delete(root, true); }
    }

    private static async Task<int> VerifyItemRecoveryAsync(string node)
    {
        var root = Path.Combine(Path.GetTempPath(), "bridge-install-items-" + Guid.NewGuid());
        Directory.CreateDirectory(root);
        var previousState = Environment.GetEnvironmentVariable("AGENT_BRIDGE_STATE_DIR");
        Environment.SetEnvironmentVariable("AGENT_BRIDGE_STATE_DIR", root);
        var passed = 0;
        void Check(bool value, string name) { if (!value) throw new Exception(name); passed++; }
        try
        {
            var entry = Path.Combine(root, "fixture.cjs");
            await File.WriteAllTextAsync(entry, """
const fs=require('node:fs'),path=require('node:path');
const op=process.argv.at(-1),input=JSON.parse(fs.readFileSync(0,'utf8'));
const file=name=>path.join(__dirname,name),prepared=fs.existsSync(file('prepared'));
fs.appendFileSync(file('calls'),JSON.stringify({op,input})+'\n');
if(op==='plugin-update'&&!fs.existsSync(file('retried'))){fs.writeFileSync(file('retried'),'');console.log(JSON.stringify({protocolVersion:1,ok:false,message:'HTTP 400：版本检查暂时失败'}));return;}
const aid=id=>id+'-abc123.agentid.cn';
const step=(id,status,error)=>({id,label:id,status,detail:id+' 本项详情',...(error?{error}:{})});
let data={};
if(op==='scan') data={agents:['workbuddy','dsh','doubao'].map(id=>({id,label:id,detected:true,bound:false,identityPrepared:id!=='doubao'||prepared,...(id!=='doubao'||prepared?{aid:aid(id)}:{error:'身份创建失败'})}))};
else {
 let steps=[],status='completed';
 if(op==='setup') steps=[step('backend','done'),step('plugin-update:qwenwork','failed','npm 查询失败'),step('doubao','failed','身份创建失败'),step('workbuddy','done'),step('dsh','preserved')];
 if(op==='setup-agent'){status='running';steps=[step(input.pluginId,'running')];}
 if(op==='task'){fs.writeFileSync(file('prepared'),'');steps=[step('doubao','done')];}
 if(op==='plugin-update') steps=[step('plugin-update:'+input.pluginId,'failed','npm 查询仍失败')];
 if(op==='onboard') steps=Object.keys(input.agents).map(id=>step(id,id==='workbuddy'||Object.keys(input.agents).length===1?'done':'failed',id==='workbuddy'||Object.keys(input.agents).length===1?undefined:'桌面连接失败：'+id));
 data={task:{id:'fixture',status,message:'本批处理结束；部分连接待处理',partial:steps.some(s=>s.status==='failed'),steps}};
}
console.log(JSON.stringify({protocolVersion:1,ok:true,data}));
""");
            JsonObject[] Calls() => File.ReadAllLines(Path.Combine(root, "calls")).Select(line => JsonNode.Parse(line)!.AsObject()).ToArray();
            Dictionary<string, JsonObject> Results(InstallerWindow window) => (Dictionary<string, JsonObject>)Field(window, "itemResults")!;
            var installer = new InstallerWindow(new BridgeLocation(root, node, entry));
            await installer.InitializeAsync();
            var results = Results(installer);
            Check(results.Values.Count(item => item["status"]?.GetValue<string>() == "failed") == 2 && results.Values.Any(item => item["status"]?.GetValue<string>() == "done"), "初始化同时保留多项失败和成功结果");
            Check(((StackPanel)Field(installer, "selectionPanel")!).IsVisible && !((Button)Field(installer, "retry")!).IsVisible && !installer.Succeeded, "普通单项失败继续扫描和选择，其它可用 Agent 不被阻断");
            var pending = ItemAction(installer, "RetryItemAsync", "setup-agent:doubao");
            Check((bool)Field(installer, "busy")! && !((Button)Field(installer, "finish")!).IsEnabled && !((StackPanel)Field(installer, "resultRows")!).IsEnabled, "单项重试执行期间禁止其它操作");
            await ItemAction(installer, "RetryItemAsync", "plugin-update:qwenwork");
            await ItemAction(installer, "SkipItemAsync", "plugin-update:qwenwork");
            await Continue(installer, true);
            await pending;
            Check(Calls().Count(call => call["op"]?.GetValue<string>() == "setup-agent") == 1 && Calls().All(call => call["op"]?.GetValue<string>() != "plugin-update"), "busy 阻止其它重试、跳过和完成操作重入");
            var preparation = Calls().Single(call => call["op"]?.GetValue<string>() == "setup-agent")["input"]!.AsObject();
            Check(preparation.Count == 1 && preparation["pluginId"]?.GetValue<string>() == "doubao" && results["setup-agent:doubao"]["status"]?.GetValue<string>() == "done", "身份失败仅调用 setup-agent 准备原项");
            await ItemAction(installer, "RetryItemAsync", "plugin-update:qwenwork");
            Check(!(bool)Field(installer, "backendFailed")! && ((StackPanel)Field(installer, "resultRows")!).IsEnabled && results["plugin-update:qwenwork"]["error"]!.GetValue<string>().Contains("HTTP 400"), "单项任务异常只更新本项失败，不锁定其它项和跳过操作");
            await ItemAction(installer, "RetryItemAsync", "plugin-update:qwenwork");
            Check(Calls().Last(call => call["op"]?.GetValue<string>() == "plugin-update")["input"]?["pluginId"]?.GetValue<string>() == "qwenwork" && !((Button)Field(installer, "retry")!).IsVisible, "插件更新单项重试仍失败时保留逐项操作");
            await ItemAction(installer, "SkipItemAsync", "plugin-update:qwenwork");
            Check(results["plugin-update:qwenwork"]["status"]?.GetValue<string>() == "skipped" && results["plugin-update:qwenwork"]["error"]?.GetValue<string>() == "npm 查询仍失败", "跳过插件更新仍保留失败详情");
            var rows = ((StackPanel)Field(installer, "agentRows")!).Children.OfType<Grid>().ToArray();
            foreach (var row in rows) row.Children.OfType<CheckBox>().Single().IsChecked = true;
            await Continue(installer, false);
            Check(!installer.Succeeded && results["onboard:workbuddy"]["status"]?.GetValue<string>() == "done" && results["onboard:dsh"]["status"]?.GetValue<string>() == "failed" && results["onboard:doubao"]["status"]?.GetValue<string>() == "failed", "关联一项成功两项失败时不能误报全成功");
            Check(!((Button)Field(installer, "retry")!).IsVisible && ((StackPanel)Field(installer, "resultRows")!).Children.OfType<StackPanel>().Count(row => row.Children.OfType<Button>().Any(button => button.Content?.ToString() == "只重试此项")) == 2, "关联失败项分别提供重试和跳过，不提供全量重试");
            await ItemAction(installer, "RetryItemAsync", "onboard:dsh");
            var requests = Calls().Where(call => call["op"]?.GetValue<string>() == "onboard").Select(call => call["input"]!.AsObject()).ToArray();
            Check(requests.Length == 2 && requests[1]["agents"]!.AsObject().Count == 1 && requests[1]["agents"]?["dsh"]?["aid"]?.GetValue<string>() == "dsh-abc123.agentid.cn" && requests[1]["noDesktopRestart"]?.GetValue<bool>() == false, "关联重试仅携带原失败 Agent 和原 AID，允许该项必要重启");
            Check(!installer.Succeeded, "还有失败项未处理时不允许完成安装");
            var count = Calls().Length;
            await ItemAction(installer, "RetryItemAsync", "onboard:workbuddy");
            await ItemAction(installer, "SkipItemAsync", "onboard:doubao");
            Check(Calls().Length == count && installer.Succeeded && ((Button)Field(installer, "finish")!).Content?.ToString() == "下一步", "成功项不重跑，跳过剩余失败项可完成 MSI");
            var report = await File.ReadAllTextAsync((string)Field(installer, "historyPath")!);
            Check(report.Contains("成功：") && report.Contains("失败：") && report.Contains("跳过：") && report.Contains("npm 查询失败") && report.Contains("npm 查询仍失败") && report.Contains("桌面连接失败：doubao") && report.Contains("只重试此项") && report.Contains("跳过此项"), "原 historyPath 持久化最终分类结果和全部单项操作及失败详情");
            Check(((TextBlock)Field(installer, "heading")!).Text?.Contains("跳过") == true, "存在跳过项时完成标题明确说明，不能显示全成功");
            installer.Close();
            return passed;
        }
        finally
        {
            Environment.SetEnvironmentVariable("AGENT_BRIDGE_STATE_DIR", previousState);
            Directory.Delete(root, true);
        }
    }

    private static object? Field(object target, string name) => target.GetType().GetField(name, BindingFlags.NonPublic | BindingFlags.Instance)!.GetValue(target);
    private static Task ItemAction(InstallerWindow window, string name, string key) => (Task)window.GetType().GetMethod(name, BindingFlags.NonPublic | BindingFlags.Instance)!.Invoke(window, [key])!;
    private static Task Continue(InstallerWindow window, bool skip)
    {
        var method = window.GetType().GetMethod("RunSelectionAsync", BindingFlags.NonPublic | BindingFlags.Instance)!;
        return (Task)method.Invoke(window, [skip])!;
    }
}
