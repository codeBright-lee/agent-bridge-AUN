using Avalonia;
using Avalonia.Controls;
using Avalonia.Controls.ApplicationLifetimes;
using Avalonia.Layout;
using Avalonia.Media;
using Avalonia.Media.Imaging;
using Avalonia.Themes.Fluent;

namespace AgentBridge.Desktop;

public sealed class App : Application
{
    public override void Initialize() => Styles.Add(new FluentTheme());

    public override void OnFrameworkInitializationCompleted()
    {
        if (ApplicationLifetime is IClassicDesktopStyleApplicationLifetime lifetime)
        {
            lifetime.ShutdownMode = ShutdownMode.OnExplicitShutdown;
            var window = new Window
            {
                Title = "Agent Bridge 管理器 · Avalonia 小样", Width = 900, Height = 620,
                Content = new StackPanel
                {
                    Margin = new Thickness(32), Spacing = 16,
                    Children =
                    {
                        new TextBlock { Text = "Agent Bridge", FontSize = 28 },
                        new TextBlock { Text = "独立桌面界面 · 不嵌入网页" },
                        new Button { Content = "创建桥接 AID" },
                        new Button { Content = "扫描并绑定桌面 Agent" },
                        new TextBlock { Text = "小样阶段只验证窗口和托盘，不执行身份创建。", VerticalAlignment = VerticalAlignment.Bottom }
                    }
                }
            };
            lifetime.MainWindow = window;
            using var bitmap = new RenderTargetBitmap(new PixelSize(32, 32));
            var badge = new Border { Width = 32, Height = 32, Background = Brushes.SteelBlue, Child = new TextBlock { Text = "AB", Foreground = Brushes.White, FontSize = 16, HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center } };
            badge.Measure(new Size(32, 32)); badge.Arrange(new Rect(0, 0, 32, 32)); bitmap.Render(badge);
            using var image = new MemoryStream(); bitmap.Save(image); image.Position = 0;
            var open = new NativeMenuItem("打开管理窗口");
            open.Click += (_, _) => { window.Show(); window.Activate(); };
            var exit = new NativeMenuItem("退出管理器（后台继续运行）");
            exit.Click += (_, _) => lifetime.Shutdown();
            var menu = new NativeMenu(); menu.Items.Add(open); menu.Items.Add(exit);
            var tray = new TrayIcon { Icon = new WindowIcon(image), ToolTipText = "Agent Bridge", Menu = menu, IsVisible = true };
            tray.Clicked += (_, _) => { window.Show(); window.Activate(); };
            TrayIcon.SetIcons(this, new TrayIcons { tray });
            window.Closing += (_, e) => { if (e.CloseReason == WindowCloseReason.WindowClosing) { e.Cancel = true; window.Hide(); } };
            lifetime.Exit += (_, _) => tray.Dispose();
        }
        base.OnFrameworkInitializationCompleted();
    }
}
