using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Security.Principal;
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
                    temporary = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "mu-agent-bridge", "temporary", Guid.NewGuid().ToString("N"));
                    Environment.SetEnvironmentVariable("TMPDIR", temporary);
                }
                Directory.CreateDirectory(temporary);
                bool extractOnly = args.Length == 2 && args[0] == "--extract-only";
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
                start.Arguments = "-NoLogo -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \"" + Path.Combine(directory, "setup.ps1") + "\"";
                start.WorkingDirectory = directory;
                start.UseShellExecute = false;
                start.CreateNoWindow = true;
                using (Process child = Process.Start(start)) { child.WaitForExit(); return child.ExitCode; }
            }
            catch (Exception error)
            {
                MessageBox.Show("安装未完成：" + error.Message, "Bridge 自动配置", MessageBoxButtons.OK, MessageBoxIcon.Error);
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
