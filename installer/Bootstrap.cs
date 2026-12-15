using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Windows.Forms;

// 解包后等待向导结束，保证内嵌脚本和 npm 包在安装期间始终可用。
internal static class Bootstrap
{
    [STAThread]
    private static int Main(string[] args)
    {
        string directory = null;
        bool acquired = false;
        using (var mutex = new Mutex(false, "Local\\MuAgentBridgeSetup-" + WindowsIdentity.GetCurrent().User.Value))
        {
            try
            {
                acquired = mutex.WaitOne(0);
                if (!acquired) throw new InvalidOperationException("已有配置向导正在运行，请先关闭原窗口。");
                string temporary = Environment.GetEnvironmentVariable("TMPDIR");
                if (String.IsNullOrWhiteSpace(temporary))
                {
                    temporary = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "agent-bridge-aun", "temporary", Guid.NewGuid().ToString("N"));
                    Environment.SetEnvironmentVariable("TMPDIR", temporary);
                }
                Directory.CreateDirectory(temporary);
                bool extractOnly = args.Length == 2 && args[0] == "--extract-only";
                string operation = "install";
                if (args.Length > 0)
                {
                    if (args[0].Equals("/uninstall", StringComparison.OrdinalIgnoreCase) || args[0].Equals("--uninstall", StringComparison.OrdinalIgnoreCase)) operation = "uninstall";
                    else if (args[0].Equals("/modify", StringComparison.OrdinalIgnoreCase) || args[0].Equals("--modify", StringComparison.OrdinalIgnoreCase)) operation = "modify";
                    else if (args[0].Equals("/repair", StringComparison.OrdinalIgnoreCase) || args[0].Equals("--repair", StringComparison.OrdinalIgnoreCase)) operation = "repair";
                }
                directory = extractOnly ? Path.GetFullPath(args[1]) : Path.Combine(temporary, "mab-setup-" + Guid.NewGuid().ToString("N"));
                Directory.CreateDirectory(directory);
                using (Stream resource = Assembly.GetExecutingAssembly().GetManifestResourceStream("payload.zip"))
                using (var archive = new ZipArchive(resource, ZipArchiveMode.Read))
                {
                    foreach (ZipArchiveEntry entry in archive.Entries)
                    {
                        if (Path.GetFileName(entry.FullName) != entry.FullName) throw new InvalidDataException("安装资源路径无效。");
                        entry.ExtractToFile(Path.Combine(directory, entry.FullName), true);
                    }
                }
                if (extractOnly) { directory = null; return 0; }
                var start = new ProcessStartInfo(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "WindowsPowerShell", "v1.0", "powershell.exe"));
                string launcher = Path.Combine(directory, "launcher.ps1");
                string source = Process.GetCurrentProcess().MainModule.FileName;
                start.Arguments = "-NoLogo -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \"" + launcher + "\" -Operation " + operation + " -SourceExe \"" + source + "\" -BootstrapProcessId " + Process.GetCurrentProcess().Id;
                start.WorkingDirectory = directory;
                start.UseShellExecute = false;
                start.CreateNoWindow = true;
                start.RedirectStandardOutput = true;
                start.RedirectStandardError = true;
                start.StandardOutputEncoding = Encoding.UTF8;
                start.StandardErrorEncoding = Encoding.UTF8;
                using (Process child = Process.Start(start))
                {
                    var output = child.StandardOutput.ReadToEndAsync();
                    var errors = child.StandardError.ReadToEndAsync();
                    child.WaitForExit();
                    string detail = output.GetAwaiter().GetResult() + errors.GetAwaiter().GetResult();
                    if (child.ExitCode != 0)
                    {
                        string logDirectory = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "agent-bridge-aun");
                        Directory.CreateDirectory(logDirectory);
                        string log = Path.Combine(logDirectory, "maintenance-error.log");
                        File.AppendAllText(log, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + " 维护退出码：" + child.ExitCode + Environment.NewLine + detail + Environment.NewLine, Encoding.UTF8);
                        MessageBox.Show("维护未完成，请查看窗口中的详细信息。\r\n错误日志：" + log, "Bridge 安装与维护", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    }
                    return child.ExitCode;
                }
            }
            catch (Exception error)
            {
                MessageBox.Show("维护未完成：" + error.Message, "Bridge 安装与维护", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }
            finally
            {
                if (directory != null) { try { Directory.Delete(directory, true); } catch { } }
                if (acquired) mutex.ReleaseMutex();
            }
        }
    }
}
