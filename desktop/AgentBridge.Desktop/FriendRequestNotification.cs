using Avalonia;
using Avalonia.Controls;
using Avalonia.Layout;
using Avalonia.Media;
using Avalonia.Threading;

namespace AgentBridge.Desktop;

internal sealed class FriendRequestNotification : Window
{
    private readonly DispatcherTimer dismiss = new() { Interval = TimeSpan.FromSeconds(20) };

    public FriendRequestNotification(string message, Action viewRequests)
    {
        Title = "好友申请 · Agent Bridge 桌面";
        Width = 380; SizeToContent = SizeToContent.Height; CanResize = false;
        ShowActivated = false; ShowInTaskbar = false; Topmost = true; SystemDecorations = SystemDecorations.BorderOnly;
        var content = new StackPanel { Margin = new Thickness(18), Spacing = 12 };
        content.Children.Add(new TextBlock { Text = "新的好友申请", FontWeight = FontWeight.SemiBold, FontSize = 18 });
        content.Children.Add(new TextBlock { Text = message, TextWrapping = TextWrapping.Wrap });
        var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 12 };
        var view = new Button { Content = "查看申请" };
        view.Click += (_, _) => { viewRequests(); Close(); };
        var later = new Button { Content = "稍后处理" };
        later.Click += (_, _) => Close();
        actions.Children.Add(view); actions.Children.Add(later); content.Children.Add(actions); Content = content;
        Opened += (_, _) =>
        {
            if (Screens.Primary?.WorkingArea is { } area)
                Position = new PixelPoint(area.Right - (int)Math.Ceiling(Bounds.Width * RenderScaling) - 20, area.Bottom - (int)Math.Ceiling(Bounds.Height * RenderScaling) - 20);
            dismiss.Start();
        };
        dismiss.Tick += (_, _) => Close();
        Closed += (_, _) => dismiss.Stop();
    }
}
