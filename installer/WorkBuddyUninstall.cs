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
    private static readonly string LogFile = Path.Combine(Local, "agent-bridge-uninstall.log");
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
            Console.SetOut(new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true });
            Console.SetError(new StreamWriter(Console.OpenStandardError(), new UTF8Encoding(false)) { AutoFlush = true });
            try { Console.Write(RunMaintenance(true, false, false)); return 0; }
            catch (Exception error) { Console.Error.WriteLine(error.Message); return 1; }
        }
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        form = new Form { Text = "Agent Bridge 卸载", StartPosition = FormStartPosition.CenterScreen, MinimumSize = new Size(620, 510), Size = new Size(700, 580), Font = new Font("Microsoft YaHei UI", 9F) };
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
        removeInstallFiles = new CheckBox { Text = "删除同目录下同版本的 Agent Bridge 离线安装脚本和 ZIP", AutoSize = true, Margin = new Padding(0, 8, 0, 0) };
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
            (package.name != "agent-bridge-aun" && package.name != "mu-agent-daemon" && package.name != "mu-agent-bridge") ||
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
            throw new InvalidOperationException("安装清单既不是离线脚本载荷，也不符合 MSI 载荷格式。");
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
        if (!File.Exists(Path.Combine(InstallRoot, "bundle.json"))) return null;
        if ((File.GetAttributes(InstallRoot) & FileAttributes.ReparsePoint) != 0) throw new InvalidOperationException("安装目录是链接或重解析点，已停止清理。");
        var bundle = ReadBundle();
        PackageInfo package = null;
        foreach (var name in new[] { "agent-bridge-aun", "mu-agent-daemon", "mu-agent-bridge" })
        {
            var path = Path.Combine(InstallRoot, "app", "node_modules", name, "package.json");
            if (File.Exists(path)) { package = ReadJson<PackageInfo>(path); break; }
        }
        ValidateBundle(bundle, package);
        return bundle;
    }

    private static void RefreshPreview()
    {
        try
        {
            var discovered = RunMaintenance(true, false, false);
            BundleInfo bundle = null;
            try { bundle = VerifyInstall(); }
            catch (Exception) { discovered += "未能确认完整的离线安装，仅清理扫描确认的项目包和入口。" + Environment.NewLine; }
            removeInstallFiles.Enabled = bundle != null;
            if (bundle == null) removeInstallFiles.Checked = false;
            preview.Text = discovered + Environment.NewLine +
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

    private static void AppendLog(string message)
    {
        try { lock (LogLock) File.AppendAllText(LogFile, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + " " + message + Environment.NewLine, new UTF8Encoding(false)); } catch { }
    }

    private static async Task RunUninstall()
    {
        if (!uninstallButton.Enabled) return;
        if (removeData.Checked) removeBindings.Checked = true;
        RefreshPreview();
        if (!uninstallButton.Enabled) return;
        var answer = MessageBox.Show(form, preview.Text + Environment.NewLine + Environment.NewLine + "确认卸载并执行以上清理？", "确认卸载", MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2);
        if (answer != DialogResult.Yes) return;

        uninstallButton.Enabled = false;
        status.Text = "正在停止 Bridge 并清理文件，请稍候。";
        try
        {
            BundleInfo bundle = null;
            try { bundle = VerifyInstall(); } catch (Exception) { }
            var clearData = removeData.Checked;
            var clearBindings = removeBindings.Checked;
            await Task.Run(() => RunMaintenance(false, clearData, clearBindings));
            if (bundle != null)
            {
                DeleteTree(InstallRoot);
                if (removeInstallFiles.Checked) RemoveInstallFiles(bundle.installerVersion);
            }
            AppendLog("Agent Bridge 卸载完成。");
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

    private static string RunMaintenance(bool previewOnly, bool clearData, bool clearBindings)
    {
        var work = Path.Combine(Path.GetTempPath(), "agent-bridge-uninstall-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(work);
        try
        {
            var script = Path.Combine(work, "uninstall.ps1");
            using (var resource = typeof(WorkBuddyUninstall).Assembly.GetManifestResourceStream("BridgeUninstall"))
            using (var file = File.Create(script))
            {
                if (resource == null) throw new InvalidOperationException("卸载程序缺少内嵌清理脚本。");
                resource.CopyTo(file);
            }
            var powershell = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "WindowsPowerShell", "v1.0", "powershell.exe");
            var command = "$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';& '" + script.Replace("'", "''") + "'" +
                (previewOnly ? " -Preview" : (clearData ? " -RemoveUserData" : "") + (clearBindings ? " -RemoveBindings" : ""));
            var encoded = Convert.ToBase64String(Encoding.Unicode.GetBytes(command));
            var start = new ProcessStartInfo(powershell, "-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand " + encoded) { WorkingDirectory = work, UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true, StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8 };
            using (var process = new Process { StartInfo = start })
            {
                if (!process.Start()) throw new InvalidOperationException("无法启动内嵌卸载器。");
                var output = process.StandardOutput.ReadToEndAsync();
                var errors = process.StandardError.ReadToEndAsync();
                process.WaitForExit();
                var result = output.GetAwaiter().GetResult();
                var error = errors.GetAwaiter().GetResult();
                if (!previewOnly) AppendLog(result + error);
                if (process.ExitCode != 0) throw new InvalidOperationException("目录扫描或清理失败：" + error + result);
                return result;
            }
        }
        finally { Directory.Delete(work, true); }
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
