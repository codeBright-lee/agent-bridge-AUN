using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Windows.Forms;

[DataContract]
internal sealed class BundleInfo
{
    [DataMember] public string version { get; set; }
    [DataMember] public string installerVersion { get; set; }
    [DataMember] public string sourceCommit { get; set; }
    [DataMember] public string packaging { get; set; }
    [DataMember] public string sha256 { get; set; }
    [DataMember] public string nodeVersion { get; set; }
    [DataMember] public string nodeArchiveSha256 { get; set; }
    [DataMember] public string nativeSourceSha256 { get; set; }
    [DataMember] public string nativeSha256 { get; set; }
}

[DataContract]
internal sealed class PackageInfo
{
    [DataMember] public string name { get; set; }
    [DataMember] public string version { get; set; }
}

internal static class WorkBuddyUninstall
{
    private static readonly string Local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
    private static readonly string InstallRoot = Path.GetFullPath(Path.Combine(Local, "mu-agent-bridge"));
    private static readonly string LogFile = Path.Combine(Local, "workbuddy-uninstall.log");
    private static readonly object LogLock = new object();
    private static Form form;
    private static Label status;
    private static TextBox preview;
    private static CheckBox removeBindings;
    private static CheckBox removeData;
    private static CheckBox removeInstallFiles;
    private static Button uninstallButton;

    [STAThread]
    private static int Main(string[] args)
    {
        if (args.Length == 1 && args[0] == "--self-test") return RunSelfTest();
        if (args.Length == 1 && args[0] == "--verify-install")
        {
            try { VerifyInstall(); return 0; }
            catch (Exception error) { Console.Error.WriteLine(error.Message); return 1; }
        }
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        form = new Form { Text = "Agent Bridge WorkBuddy 卸载", StartPosition = FormStartPosition.CenterScreen, MinimumSize = new Size(620, 510), Size = new Size(700, 580), Font = new Font("Microsoft YaHei UI", 9F) };
        BuildWindow();
        RefreshPreview();
        Application.Run(form);
        return 0;
    }

    private static void BuildWindow()
    {
        var layout = new TableLayoutPanel { Dock = DockStyle.Fill, Padding = new Padding(18), ColumnCount = 1, RowCount = 7 };
        layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        layout.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
        layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        var heading = new Label { Text = "Agent Bridge 清理", AutoSize = true, Font = new Font(form.Font, FontStyle.Bold), Margin = new Padding(0, 0, 0, 10) };
        preview = new TextBox { Dock = DockStyle.Fill, Multiline = true, ReadOnly = true, ScrollBars = ScrollBars.Vertical, WordWrap = true };
        removeBindings = new CheckBox { Text = "清除 Bridge 创建的办公 Agent 关联", AutoSize = true, Margin = new Padding(0, 10, 0, 0) };
        removeData = new CheckBox { Text = "同时清除本工程用户数据及本工程创建的 AID 本地密钥", AutoSize = true, Margin = new Padding(0, 8, 0, 0) };
        removeInstallFiles = new CheckBox { Text = "删除同目录下同版本的 WorkBuddy 安装脚本和载荷 ZIP", AutoSize = true, Margin = new Padding(0, 8, 0, 0) };
        status = new Label { Text = "", AutoSize = true, Margin = new Padding(0, 12, 0, 0) };
        var buttons = new FlowLayoutPanel { AutoSize = true, Dock = DockStyle.Fill, FlowDirection = FlowDirection.RightToLeft, Margin = new Padding(0, 16, 0, 0) };
        var closeButton = new Button { Text = "关闭", AutoSize = true };
        uninstallButton = new Button { Text = "卸载并清理", AutoSize = true, Margin = new Padding(0, 0, 8, 0) };
        buttons.Controls.Add(closeButton);
        buttons.Controls.Add(uninstallButton);
        layout.Controls.Add(heading, 0, 0);
        layout.Controls.Add(preview, 0, 1);
        layout.Controls.Add(removeBindings, 0, 2);
        layout.Controls.Add(removeData, 0, 3);
        layout.Controls.Add(removeInstallFiles, 0, 4);
        layout.Controls.Add(status, 0, 5);
        layout.Controls.Add(buttons, 0, 6);
        form.Controls.Add(layout);
        removeData.CheckedChanged += (sender, e) => { if (removeData.Checked) removeBindings.Checked = true; RefreshPreview(); };
        removeBindings.CheckedChanged += (sender, e) => { if (removeData.Checked && !removeBindings.Checked) removeBindings.Checked = true; else RefreshPreview(); };
        removeInstallFiles.CheckedChanged += (sender, e) => RefreshPreview();
        closeButton.Click += (sender, e) => form.Close();
        uninstallButton.Click += async (sender, e) => await RunUninstall();
    }

    private static BundleInfo ReadBundle()
    {
        using (var stream = File.OpenRead(Path.Combine(InstallRoot, "bundle.json")))
            return (BundleInfo)new DataContractJsonSerializer(typeof(BundleInfo)).ReadObject(stream);
    }

    private static T ReadJson<T>(string path)
    {
        using (var stream = File.OpenRead(path)) return (T)new DataContractJsonSerializer(typeof(T)).ReadObject(stream);
    }

    private static void ValidateBundle(BundleInfo bundle, PackageInfo package)
    {
        if (bundle == null || package == null ||
            !Regex.IsMatch(bundle.installerVersion ?? "", @"^\d+\.\d+\.\d+$") ||
            !Regex.IsMatch(bundle.version ?? "", @"^\d+\.\d+\.\d+$") ||
            !Regex.IsMatch(bundle.sourceCommit ?? "", @"^[a-fA-F0-9]{40}$") ||
            package.name != "agent-bridge-aun" ||
            !Regex.IsMatch(package.version ?? "", @"^\d+\.\d+\.\d+$") ||
            package.version != bundle.version)
            throw new InvalidOperationException("安装清单与后台包名、版本或源码提交不匹配。");

        if (bundle.packaging == "script") return;
        if (!String.IsNullOrEmpty(bundle.packaging))
            throw new InvalidOperationException("安装清单标记了不支持的载荷类型。");

        // MSI 清单由构建器生成，不带 packaging 字段，但包含这些载荷校验值。
        if (!Regex.IsMatch(bundle.sha256 ?? "", @"^[a-fA-F0-9]{64}$") ||
            !Regex.IsMatch(bundle.nodeVersion ?? "", @"^\d+\.\d+\.\d+$") ||
            !Regex.IsMatch(bundle.nodeArchiveSha256 ?? "", @"^[a-fA-F0-9]{64}$") ||
            !Regex.IsMatch(bundle.nativeSourceSha256 ?? "", @"^[a-fA-F0-9]{64}$") ||
            !Regex.IsMatch(bundle.nativeSha256 ?? "", @"^[a-fA-F0-9]{64}$"))
            throw new InvalidOperationException("安装清单既不是 WorkBuddy 脚本载荷，也不符合 MSI 载荷格式。");
    }

    private static BundleInfo CreateSelfTestBundle(bool script)
    {
        return new BundleInfo
        {
            version = "1.0.100",
            installerVersion = "1.0.104",
            sourceCommit = new string('a', 40),
            packaging = script ? "script" : null,
            sha256 = new string('b', 64),
            nodeVersion = "22.16.0",
            nodeArchiveSha256 = new string('c', 64),
            nativeSourceSha256 = new string('d', 64),
            nativeSha256 = new string('e', 64)
        };
    }

    private static int RunSelfTest()
    {
        var package = new PackageInfo { name = "agent-bridge-aun", version = "1.0.100" };
        ValidateBundle(CreateSelfTestBundle(false), package);
        ValidateBundle(CreateSelfTestBundle(true), package);

        var unsupported = CreateSelfTestBundle(false);
        unsupported.packaging = "msi";
        ExpectInvalidBundle(unsupported, package);

        var mismatched = CreateSelfTestBundle(false);
        mismatched.version = "1.0.99";
        ExpectInvalidBundle(mismatched, package);

        var incompleteMsi = CreateSelfTestBundle(false);
        incompleteMsi.nativeSha256 = "";
        ExpectInvalidBundle(incompleteMsi, package);
        return 0;
    }

    private static void ExpectInvalidBundle(BundleInfo bundle, PackageInfo package)
    {
        try { ValidateBundle(bundle, package); }
        catch (InvalidOperationException) { return; }
        throw new InvalidOperationException("卸载器自检失败：错误安装清单未被拒绝。");
    }

    private static BundleInfo VerifyInstall()
    {
        if (String.IsNullOrWhiteSpace(Local) || !Path.IsPathRooted(Local)) throw new InvalidOperationException("无法确认当前用户的 LOCALAPPDATA 路径。");
        if (!Directory.Exists(InstallRoot)) throw new DirectoryNotFoundException("未找到本机 Agent Bridge 安装目录：" + InstallRoot);
        if ((File.GetAttributes(InstallRoot) & FileAttributes.ReparsePoint) != 0) throw new InvalidOperationException("安装目录是链接或重解析点，已停止清理。");
        var bundle = ReadBundle();
        var package = ReadJson<PackageInfo>(Path.Combine(InstallRoot, "app", "node_modules", "agent-bridge-aun", "package.json"));
        ValidateBundle(bundle, package);
        if (!File.Exists(Path.Combine(InstallRoot, "runtime", "node.exe")) || !File.Exists(Path.Combine(InstallRoot, "node", "entry.js")))
            throw new InvalidOperationException("安装目录缺少卸载所需的运行环境，未删除任何文件。");
        return bundle;
    }

    private static void RefreshPreview()
    {
        try
        {
            var bundle = VerifyInstall();
            preview.Text = "已核验安装目录：" + InstallRoot + Environment.NewLine +
                "安装器版本：" + bundle.installerVersion + Environment.NewLine +
                "后台版本：" + bundle.version + Environment.NewLine + Environment.NewLine +
                "清理范围：停止 Bridge，移除其启动项、命令入口、项目插件和安装文件。" + Environment.NewLine +
                (removeBindings.Checked ? "将清除 Bridge 创建的办公 Agent 关联。" : "保留办公 Agent 关联。") + Environment.NewLine +
                (removeData.Checked ? "将清除本工程用户数据和本工程创建的 AID 本地密钥。" : "保留用户配置、会话和 AID 私钥。") + Environment.NewLine +
                (removeInstallFiles.Checked ? "将删除同目录下同版本安装脚本与载荷 ZIP。" : "保留同目录下的安装脚本与载荷 ZIP。") + Environment.NewLine + Environment.NewLine +
                "卸载日志：" + LogFile;
            uninstallButton.Enabled = true;
        }
        catch (DirectoryNotFoundException error)
        {
            preview.Text = error.Message;
            uninstallButton.Enabled = false;
        }
        catch (Exception error)
        {
            preview.Text = "安装核验失败，未执行清理。" + Environment.NewLine + error.Message;
            uninstallButton.Enabled = false;
        }
    }

    private static string Quote(string value)
    {
        var result = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in value)
        {
            if (c == '\\') { slashes++; continue; }
            if (c == '"') { result.Append('\\', slashes * 2 + 1).Append(c); slashes = 0; continue; }
            result.Append('\\', slashes).Append(c);
            slashes = 0;
        }
        result.Append('\\', slashes * 2).Append('"');
        return result.ToString();
    }

    private static void AppendLog(string message)
    {
        try { lock (LogLock) File.AppendAllText(LogFile, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + " " + message + Environment.NewLine, new UTF8Encoding(false)); } catch { }
    }

    private static async Task RunUninstall()
    {
        if (!uninstallButton.Enabled) return;
        if (removeData.Checked) removeBindings.Checked = true;
        RefreshPreview();
        var answer = MessageBox.Show(form, preview.Text + Environment.NewLine + Environment.NewLine + "确认卸载并执行以上清理？", "确认卸载", MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2);
        if (answer != DialogResult.Yes) return;

        uninstallButton.Enabled = false;
        status.Text = "正在停止 Bridge 并清理文件，请稍候。";
        try
        {
            var bundle = VerifyInstall();
            var args = " uninstall" + (removeBindings.Checked ? " --remove-bindings=1" : "") + (removeData.Checked ? " --remove-data=1" : "");
            var result = await Task.Run(() => RunNodeUninstall(args));
            if (result != 0) throw new InvalidOperationException("卸载程序退出代码为 " + result + "；安装目录已保留，请查看维护日志后重试。");
            DeleteTree(InstallRoot);
            if (removeInstallFiles.Checked) RemoveInstallFiles(bundle.installerVersion);
            AppendLog("卸载完成；安装器版本 " + bundle.installerVersion + "，后台版本 " + bundle.version + "。");
            status.Text = "卸载与清理完成。日志位于：" + LogFile;
            MessageBox.Show(form, status.Text, "完成", MessageBoxButtons.OK, MessageBoxIcon.Information);
            uninstallButton.Enabled = false;
        }
        catch (Exception error)
        {
            try { AppendLog("卸载未完成：" + error); } catch { }
            status.Text = "卸载未完成，请查看日志：" + LogFile;
            MessageBox.Show(form, error.Message + Environment.NewLine + Environment.NewLine + "详细日志：" + LogFile, "卸载未完成", MessageBoxButtons.OK, MessageBoxIcon.Error);
            RefreshPreview();
        }
    }

    private static int RunNodeUninstall(string arguments)
    {
        var node = Path.Combine(InstallRoot, "runtime", "node.exe");
        var entry = Path.Combine(InstallRoot, "node", "entry.js");
        var start = new ProcessStartInfo(node, Quote(entry) + arguments) { WorkingDirectory = InstallRoot, UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true };
        using (var process = new Process { StartInfo = start })
        {
            process.OutputDataReceived += (sender, eventArgs) => { if (eventArgs.Data != null) AppendLog(eventArgs.Data); };
            process.ErrorDataReceived += (sender, eventArgs) => { if (eventArgs.Data != null) AppendLog(eventArgs.Data); };
            AppendLog("开始调用安装目录内的卸载器。");
            if (!process.Start()) throw new InvalidOperationException("无法启动安装目录内的卸载器。");
            process.BeginOutputReadLine();
            process.BeginErrorReadLine();
            process.WaitForExit();
            process.WaitForExit();
            return process.ExitCode;
        }
    }

    private static void DeleteTree(string path)
    {
        foreach (var child in Directory.GetFileSystemEntries(path))
        {
            var attributes = File.GetAttributes(child);
            if ((attributes & FileAttributes.ReparsePoint) != 0)
            {
                if ((attributes & FileAttributes.Directory) != 0) Directory.Delete(child, false);
                else File.Delete(child);
            }
            else if ((attributes & FileAttributes.Directory) != 0) DeleteTree(child);
            else File.Delete(child);
        }
        Directory.Delete(path, false);
    }

    private static void RemoveInstallFiles(string installerVersion)
    {
        var directory = Path.GetDirectoryName(Application.ExecutablePath);
        foreach (var name in new[] { installerVersion + "-WorkBuddy-Install.mjs", installerVersion + "-WorkBuddy-Payload.zip" })
        {
            var file = Path.GetFullPath(Path.Combine(directory, name));
            if (Path.GetDirectoryName(file) == Path.GetFullPath(directory) && File.Exists(file)) File.Delete(file);
        }
    }
}
