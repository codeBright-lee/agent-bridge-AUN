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
            var controls = ((StackPanel)Field(installer, "selectionPanel")!).Children.OfType<StackPanel>().Single();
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
            return passed;
        }
        finally { Directory.Delete(root, true); }
    }
    private static object? Field(object target, string name) => target.GetType().GetField(name, BindingFlags.NonPublic | BindingFlags.Instance)!.GetValue(target);
    private static Task Continue(InstallerWindow window, bool skip)
    {
        var method = window.GetType().GetMethod("RunSelectionAsync", BindingFlags.NonPublic | BindingFlags.Instance)!;
        return (Task)method.Invoke(window, [skip])!;
    }
}
