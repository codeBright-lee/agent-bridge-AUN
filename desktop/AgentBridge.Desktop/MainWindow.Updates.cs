using Avalonia.Controls;
using Avalonia.Threading;

namespace AgentBridge.Desktop;

public partial class MainWindow
{
    private readonly DispatcherTimer desktopUpdateTimer = new() { Interval = TimeSpan.FromSeconds(30) };
    private DesktopRelease? desktopRelease;
    private bool desktopUpdateBusy;
    private TextBlock? desktopUpdateStatus;
    private Button? desktopUpdateButton;
    internal bool CanAutomaticallyUpdateDesktop => !IsVisible || WindowState == WindowState.Minimized;

    private void InitializeDesktopUpdates()
    {
        if (!OperatingSystem.IsWindows() || Program.Instance is null) return;
        desktopUpdateTimer.Tick += async (_, _) =>
        {
            await CheckDesktopUpdateAsync(automatic: true);
        };
        Closed += (_, _) => desktopUpdateTimer.Stop();
        desktopUpdateTimer.Start();
    }

    public async Task CheckDesktopUpdateAsync(bool automatic = false)
    {
        // 忙碌、窗口可见和临时下载失败均需自动重试，只有确认最新才延长周期。
        desktopUpdateTimer.Interval = TimeSpan.FromMinutes(1);
        if (desktopUpdateBusy) return;
        if (busy || HasActiveTask) { if (!automatic) Feedback.Text = "请等待当前维护任务结束后更新桌面。"; return; }
        if (!OperatingSystem.IsWindows()) { SetDesktopUpdateStatus("桌面自更新目前仅支持 Windows x64。"); return; }
        desktopUpdateBusy = true;
        if (desktopUpdateButton is not null) desktopUpdateButton.IsEnabled = false;
        try
        {
            var updates = new DesktopUpdates(location.InstallRoot);
            using var deadline = new CancellationTokenSource(TimeSpan.FromMinutes(5));
            var installing = desktopRelease is not null && !automatic;
            desktopRelease = await updates.CheckAsync(DesktopVersion, deadline.Token);
            if (desktopRelease is null) { desktopUpdateTimer.Interval = TimeSpan.FromHours(6); SetDesktopUpdateStatus("当前桌面已是最新版本。"); return; }
            if (busy || HasActiveTask) { SetDesktopUpdateStatus("发现桌面新版本，等待当前维护任务结束。"); return; }
            if (!installing && !(automatic && CanAutomaticallyUpdateDesktop))
            {
                SetDesktopUpdateStatus("发现桌面新版本 " + desktopRelease.Version + "，点击下载并重启更新。"); return;
            }
            SetDesktopUpdateStatus("正在下载并校验桌面 " + desktopRelease.Version + "…");
            await updates.StageAsync(desktopRelease, deadline.Token);
            if (busy || HasActiveTask) { SetDesktopUpdateStatus("新版本已下载，等待维护任务结束后重启。"); return; }
            SetDesktopUpdateStatus("校验完成，正在重启桌面；后台继续运行。");
            using var helper = DesktopUpdateRuntime.RequestApply(location, desktopRelease.Version);
            await helper.WaitForExitAsync(deadline.Token);
            if (helper.ExitCode != 0) DesktopUpdateRuntime.Log(location, "桌面更新助手退出码：" + helper.ExitCode + "，一分钟后自动重试。");
            SetDesktopUpdateStatus(helper.ExitCode == 0 ? "桌面版本已切换，若当前窗口仍打开请退出并重新启动。" : "桌面更新未完成，继续使用当前版本；请查看更新日志后重试。");
        }
        catch (Exception error)
        {
            SetDesktopUpdateStatus("桌面更新未完成，继续使用当前版本：" + error.Message);
            DesktopUpdateRuntime.Log(location, error.ToString());
        }
        finally
        {
            desktopUpdateBusy = false;
            if (desktopUpdateButton is not null) { desktopUpdateButton.IsEnabled = true; desktopUpdateButton.Content = desktopRelease is null ? "检查桌面更新" : "下载并重启更新"; }
        }
    }

    private void SetDesktopUpdateStatus(string message)
    {
        if (desktopUpdateStatus is not null) desktopUpdateStatus.Text = message;
        Feedback.Text = message;
    }
}
