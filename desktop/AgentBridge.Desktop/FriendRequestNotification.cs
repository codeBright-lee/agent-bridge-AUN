using Avalonia;
using Avalonia.Controls;
using Avalonia.Layout;
using Avalonia.Media;
using Avalonia.Threading;

namespace AgentBridge.Desktop;

internal sealed class FriendRequestNotification : Window
{
    private readonly DispatcherTimer dismiss = new() { Interval = TimeSpan.FromSeconds(20) };
    private readonly StackPanel rows = new() { Spacing = 14 };
    private readonly HashSet<string> shown = new();
    private readonly Func<FriendRequestNotice, string, Task<string>> decide;
    private int submitting;

    public FriendRequestNotification(IReadOnlyList<FriendRequestNotice> requests, Func<FriendRequestNotice, string, Task<string>> decide, Action viewRequests)
    {
        this.decide = decide;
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
        PointerExited += (_, _) => { if (submitting == 0) dismiss.Start(); };
        dismiss.Tick += (_, _) => { if (submitting == 0) Close(); };
        Closed += (_, _) => dismiss.Stop();
    }

    public void AddRequests(IReadOnlyList<FriendRequestNotice> requests)
    {
        foreach (var request in requests)
        {
            if (!shown.Add(request.Aid + "\n" + request.RequestId)) continue;
            var row = new StackPanel { Spacing = 6 };
            row.Children.Add(new TextBlock { Text = request.PeerAid + "\n申请添加：" + request.Aid, TextWrapping = TextWrapping.Wrap });
            var status = new TextBlock { TextWrapping = TextWrapping.Wrap, Text = request.CanApprove ? "等待处理" : "请由真实 Owner 客户端处理申请。" };
            var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 12 };
            foreach (var (decision, label) in new[] { ("approve", "同意"), ("reject", "拒绝") })
            {
                var button = new Button { Content = label, IsEnabled = request.CanApprove };
                button.Click += async (_, _) =>
                {
                    if (!request.CanApprove || !actions.IsEnabled || !button.IsEnabled) return;
                    actions.IsEnabled = false; submitting++; dismiss.Stop(); status.Text = "正在提交…";
                    try { status.Text = await decide(request, decision); actions.IsVisible = false; }
                    catch (Exception error) { status.Text = "处理失败：" + error.Message; actions.IsEnabled = true; }
                    finally { submitting--; if (IsVisible && !IsPointerOver && submitting == 0) dismiss.Start(); }
                };
                actions.Children.Add(button);
            }
            row.Children.Add(status); row.Children.Add(actions); rows.Children.Add(row);
        }
        if (IsVisible && !IsPointerOver && submitting == 0) { dismiss.Stop(); dismiss.Start(); }
    }

    private void PositionNotice()
    {
        if (Screens.Primary?.WorkingArea is { } area)
            Position = new PixelPoint(area.Right - (int)Math.Ceiling(Bounds.Width * RenderScaling) - 20, area.Bottom - (int)Math.Ceiling(Bounds.Height * RenderScaling) - 20);
    }
}
