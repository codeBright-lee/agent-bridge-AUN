using Avalonia;
using Avalonia.Controls;
using Avalonia.Controls.ApplicationLifetimes;
using Avalonia.Layout;
using Avalonia.Media;
using Avalonia.Media.Imaging;
using Avalonia.Styling;
using Avalonia.Themes.Fluent;
using Avalonia.Threading;

namespace AgentBridge.Desktop;

public sealed class App : Application
{
    public override void Initialize() { Styles.Add(new FluentTheme()); RequestedThemeVariant = ThemeVariant.Default; }

    public override void OnFrameworkInitializationCompleted()
    {
        if (ApplicationLifetime is IClassicDesktopStyleApplicationLifetime lifetime)
        {
            lifetime.ShutdownMode = ShutdownMode.OnExplicitShutdown;
            if (Program.InstallationRequested)
            {
                var installer = new InstallerWindow(Program.Location!, lifetime.Args?.Contains("--installation-history") == true);
                lifetime.MainWindow = installer;
                installer.Closed += (_, _) => lifetime.Shutdown(installer.Succeeded ? 0 : 1);
                base.OnFrameworkInitializationCompleted();
                return;
            }
            var window = new MainWindow(Program.Location!);
            lifetime.MainWindow = window;
            void Show() { window.Show(); window.WindowState = WindowState.Normal; window.Activate(); }
            var exiting = false;
            FriendRequestNotification? friendNotice = null;
            void Exit() { exiting = true; lifetime.Shutdown(); }
            var menu = new NativeMenu();
            var actions = new List<(string? name, Action? action)>();
            void Separator() { menu.Items.Add(new NativeMenuItemSeparator()); actions.Add((null, null)); }
            void ViewRequests() { Show(); window.ShowFriends(); _ = window.RefreshFriendsAsync(); }
            void Item(string name, Action action) { var item = new NativeMenuItem(name); item.Click += (_, _) => action(); menu.Items.Add(item); actions.Add((name, action)); }
            Item("打开桌面窗口", Show);
            Item("扫描并绑定桌面 Agent…", async () => { Show(); await window.ScanAsync(); });
            Item("好友与申请…", ViewRequests);
            Item("复制桥接 AID", async () => await window.CopyAidAsync());
            Separator();
            Item("启动后台", async () => await window.ControlAsync("start"));
            Item("停止后台", async () => await window.ControlAsync("stop"));
            Item("重启后台", async () => await window.ControlAsync("restart"));
            Separator();
            Item("登录启动设置…", () => { Show(); window.ShowSettings(); });
            Item("查看诊断与日志", () => { Show(); window.ShowSettings(); window.OpenLogs(); });
            Item("在浏览器中打开 ABWeb", window.OpenWeb);
            Item("关于 Agent Bridge 桌面…", () => { Show(); window.ShowAbout(); });
            Separator();
            Item("退出桌面（后台继续运行）", Exit);
            Item("停止后台并退出", async () => { if (await window.ControlAsync("stop")) Exit(); });
            using var bitmap = new RenderTargetBitmap(new PixelSize(32, 32));
            var badge = new Border { Width = 32, Height = 32, Background = new SolidColorBrush(Color.Parse("#315D9E")), Child = new TextBlock { Text = "AB", Foreground = Brushes.White, FontSize = 16, HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center } };
            badge.Measure(new Size(32, 32)); badge.Arrange(new Rect(0, 0, 32, 32)); bitmap.Render(badge);
            using var image = new MemoryStream(); bitmap.Save(image); image.Position = 0;
            var tooltip = "Agent Bridge 桌面 " + MainWindow.DesktopVersion;
            WindowsTray? windowsTray = null;
            TrayIcon? tray = null;
            if (OperatingSystem.IsWindows()) windowsTray = new WindowsTray(window, image.ToArray(), tooltip, actions, Show, ViewRequests);
            else
            {
                tray = new TrayIcon { Icon = new WindowIcon(image), ToolTipText = tooltip, Menu = menu, IsVisible = true };
                tray.Clicked += (_, _) => Show(); TrayIcon.SetIcons(this, new TrayIcons { tray });
            }
            window.StatusChanged += state => { windowsTray?.SetTooltip(tooltip + " · " + state); if (tray is not null) tray.ToolTipText = tooltip + " · " + state; };
            window.FriendRequestsAvailable += requests =>
            {
                if (exiting) return;
                if (friendNotice is not null) { friendNotice.AddRequests(requests); return; }
                var notice = new FriendRequestNotification(requests, window.DecideFriendRequestAsync, ViewRequests);
                friendNotice = notice;
                notice.Closed += (_, _) => { if (friendNotice == notice) friendNotice = null; };
                notice.Show();
            };
            window.Closing += (_, e) => { if (!exiting && e.CloseReason == WindowCloseReason.WindowClosing) { e.Cancel = true; window.Hide(); } };
            lifetime.Exit += (_, _) => { exiting = true; friendNotice?.Close(); windowsTray?.Dispose(); tray?.Dispose(); };
            _ = Program.Instance!.ListenAsync(close => Dispatcher.UIThread.Post(() => { if (close) { if (!window.HasActiveTask) Exit(); } else Show(); }));
            if (lifetime.Args?.Contains("--tray") == true)
            {
                ConfigureTrayStartup(window);
            }
        }
        base.OnFrameworkInitializationCompleted();
        if (!Program.InstallationRequested && Program.Location is { } location)
            Dispatcher.UIThread.Post(() => DesktopUpdateRuntime.MarkReady(location, Environment.GetCommandLineArgs()));
    }

    internal static void ConfigureTrayStartup(Window window)
    {
        void HideInitially(object? sender, EventArgs args)
        {
            window.Opened -= HideInitially;
            window.Hide();
        }
        window.Opened += HideInitially;
    }
}
