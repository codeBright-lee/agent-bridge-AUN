using Avalonia;
using Avalonia.Controls;
using Avalonia.Interactivity;
using Avalonia.Layout;
using Avalonia.Media;
using System.Reflection;

namespace AgentBridge.Desktop;

public partial class MainWindow
{
    private Window? aboutWindow;
    private static readonly string buildVersion = typeof(MainWindow).Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion ?? "版本未知";
    internal static string DesktopVersion => buildVersion.Split('+')[0];

    public void ShowAbout()
    {
        if (aboutWindow is { } existing) { existing.Show(); existing.Activate(); return; }
        var panel = new StackPanel { Margin = new Thickness(24), Spacing = 14 };
        panel.Children.Add(new TextBlock { Text = "Agent Bridge 桌面", FontSize = 23, FontWeight = FontWeight.SemiBold });
        panel.Children.Add(new SelectableTextBlock
        {
            Text = $"桌面版本：{DesktopVersion}\n程序：{typeof(MainWindow).Assembly.GetName().Name}\n构建：{buildVersion}\n安装目录：{location.InstallRoot}\n界面：Avalonia 11.3.23 / .NET {Environment.Version}",
            TextWrapping = TextWrapping.Wrap
        });
        var about = new Window { Title = "关于 Agent Bridge 桌面", Width = 540, SizeToContent = SizeToContent.Height, CanResize = false, Content = panel, WindowStartupLocation = WindowStartupLocation.CenterOwner };
        desktopUpdateStatus = new TextBlock { Text = "桌面通过 npm 独立更新，后台与插件继续使用原升级机制。", TextWrapping = TextWrapping.Wrap };
        desktopUpdateButton = new Button { Content = desktopRelease is null ? "检查桌面更新" : "下载并重启更新" };
        desktopUpdateButton.Click += async (_, _) => await CheckDesktopUpdateAsync();
        panel.Children.Add(desktopUpdateStatus); panel.Children.Add(desktopUpdateButton);
        var close = new Button { Content = "关闭", HorizontalAlignment = HorizontalAlignment.Right };
        close.Click += (_, _) => about.Close(); panel.Children.Add(close);
        aboutWindow = about;
        about.Closed += (_, _) => aboutWindow = null;
        if (IsVisible) about.Show(this); else about.Show();
    }

    private void AboutClicked(object? sender, RoutedEventArgs e) => ShowAbout();
}
