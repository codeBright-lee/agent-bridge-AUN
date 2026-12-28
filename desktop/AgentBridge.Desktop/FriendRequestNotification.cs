using Avalonia;
using Avalonia.Controls;
using Avalonia.Layout;
using Avalonia.Media;
using Avalonia.Threading;

namespace AgentBridge.Desktop;

internal sealed class FriendRequestNotification : Window
{
    internal static readonly TimeSpan DismissAfter = TimeSpan.FromSeconds(30);
    private readonly DispatcherTimer dismiss = new() { Interval = DismissAfter };
    private readonly StackPanel rows = new() { Spacing = 14 };
    private readonly HashSet<string> shown = new();

    public FriendRequestNotification(IReadOnlyList<FriendRequestNotice> requests, Action viewRequests)
    {
        Title = "好友申请 · Agent Bridge 桌面";
        Width = 430; SizeToContent = SizeToContent.Height; MaxHeight = 540; CanResize = false;
        ShowActivated = false; ShowInTaskbar = false; Topmost = true; SystemDecorations = SystemDecorations.BorderOnly;
        var content = new StackPanel { Margin = new Thickness(18), Spacing = 12 };
        content.Children.Add(new TextBlock { Text = "好友申请", FontWeight = FontWeight.SemiBold, FontSize = 18 });
        content.Children.Add(new ScrollViewer { Content = rows, MaxHeight = 370 });
        var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 12 };
        var view = new Button { Content = "查看申请" };
        view.Click += (_, _) => { viewRequests(); Close(); };
        var later = new Button { Content = "稍后处理" };
        later.Click += (_, _) => Close();
        actions.Children.Add(view); actions.Children.Add(later); content.Children.Add(actions); Content = content;
        AddRequests(requests);
        Opened += (_, _) => { PositionNotice(); dismiss.Start(); };
        SizeChanged += (_, _) => { if (IsVisible) PositionNotice(); };
        PointerEntered += (_, _) => dismiss.Stop();
        PointerExited += (_, _) => dismiss.Start();
        dismiss.Tick += (_, _) => Close();
        Closed += (_, _) => dismiss.Stop();
    }

    public void AddRequests(IReadOnlyList<FriendRequestNotice> requests)
    {
        foreach (var request in requests)
        {
            if (!shown.Add(request.Aid + "\n" + request.RequestId)) continue;
            rows.Children.Add(new TextBlock { Text = request.PeerAid + "\n申请添加：" + request.Aid, TextWrapping = TextWrapping.Wrap });
        }
        if (IsVisible && !IsPointerOver) { dismiss.Stop(); dismiss.Start(); }
    }

    private void PositionNotice()
    {
        if (Screens.Primary?.WorkingArea is { } area)
            Position = new PixelPoint(area.Right - (int)Math.Ceiling(Bounds.Width * RenderScaling) - 20, area.Bottom - (int)Math.Ceiling(Bounds.Height * RenderScaling) - 20);
    }
}
