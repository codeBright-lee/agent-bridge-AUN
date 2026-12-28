using Avalonia.Controls;
using Avalonia.Threading;
using System.ComponentModel;
using System.Runtime.InteropServices;
using SkiaSharp;

namespace AgentBridge.Desktop;

// Avalonia 尚未公开系统气泡通知；使用同一个 Windows 托盘图标接收菜单与通知点击。
internal sealed class WindowsTray : IDisposable
{
    private const uint CallbackMessage = 0x8000 + 91;
    private readonly Window owner;
    private readonly IReadOnlyList<(string? name, Action? action)> actions;
    private readonly Action open, viewRequests;
    private readonly byte[] originalIcon;
    private readonly uint taskbarCreated = RegisterWindowMessage("TaskbarCreated");
    private NotifyIconData data;
    private bool disposed;
    private int pendingCount;

    public WindowsTray(Window owner, byte[] icon, string tooltip, IReadOnlyList<(string? name, Action? action)> actions, Action open, Action viewRequests)
    {
        this.owner = owner; this.actions = actions; this.open = open; this.viewRequests = viewRequests;
        originalIcon = icon;
        data = new NotifyIconData
        {
            Size = (uint)Marshal.SizeOf<NotifyIconData>(), Window = owner.TryGetPlatformHandle()!.Handle,
            Id = 1, Flags = 1 | 2 | 4, Callback = CallbackMessage, Tip = tooltip, Info = "", InfoTitle = "",
            Icon = CreateIcon(icon)
        };
        if (data.Icon == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "无法创建桌面托盘图标。");
        Win32Properties.AddWndProcHookCallback(owner, WndProc);
        if (!ShellNotifyIcon(0, ref data))
        {
            Dispose(); throw new InvalidOperationException("无法创建 Windows 托盘图标。");
        }
    }

    public bool SetPendingCount(int count)
    {
        if (disposed) return false;
        if (count == pendingCount) return true;
        var icon = count > 0 ? CreateIcon(BadgeIcon(count)) : CreateIcon(originalIcon);
        if (icon == IntPtr.Zero) return false;
        var previous = data.Icon;
        data.Icon = icon; data.Flags = 2;
        if (!ShellNotifyIcon(1, ref data)) { data.Icon = previous; DestroyIcon(icon); return false; }
        pendingCount = count; DestroyIcon(previous);
        return true;
    }

    private byte[] BadgeIcon(int count)
    {
        using var source = SKBitmap.Decode(originalIcon);
        using var bitmap = new SKBitmap(32, 32);
        using var canvas = new SKCanvas(bitmap);
        using var paint = new SKPaint { IsAntialias = true, Color = SKColor.Parse("#B42335") };
        var text = count > 99 ? "99+" : count.ToString();
        var width = text.Length == 1 ? 17 : 24;
        canvas.DrawBitmap(source, new SKRect(0, 0, 32, 32));
        canvas.DrawRoundRect(new SKRect(32 - width, 14, 32, 32), 6, 6, paint);
        paint.Color = SKColors.White; paint.TextAlign = SKTextAlign.Center; paint.TextSize = 13; paint.FakeBoldText = true;
        canvas.DrawText(text, 32 - width / 2f, 28, paint);
        using var encoded = bitmap.Encode(SKEncodedImageFormat.Png, 100);
        return encoded.ToArray();
    }

    private static IntPtr CreateIcon(byte[] icon) => CreateIconFromResourceEx(icon, (uint)icon.Length, true, 0x00030000, 32, 32, 0);

    public void SetTooltip(string text)
    {
        if (disposed) return;
        data.Flags = 4; data.Tip = text.Length > 127 ? text[..127] : text;
        ShellNotifyIcon(1, ref data);
    }

    public bool Notify(string message)
    {
        if (disposed) return false;
        data.Flags = 0x10; data.InfoTitle = "好友与申请 · Agent Bridge 桌面";
        data.Info = message.Length > 255 ? message[..255] : message;
        data.InfoFlags = 1; data.Timeout = 20000;
        return ShellNotifyIcon(1, ref data);
    }

    private IntPtr WndProc(IntPtr hwnd, uint message, IntPtr wParam, IntPtr lParam, ref bool handled)
    {
        if (disposed) return IntPtr.Zero;
        if (message == taskbarCreated)
        {
            data.Flags = 1 | 2 | 4; ShellNotifyIcon(0, ref data);
        }
        if (message != CallbackMessage || wParam.ToInt32() != 1) return IntPtr.Zero;
        handled = true;
        switch (lParam.ToInt32())
        {
            case 0x202: Dispatcher.UIThread.Post(open); break;
            case 0x205: ShowMenu(); break;
            case 0x405: Dispatcher.UIThread.Post(viewRequests); break;
        }
        return IntPtr.Zero;
    }

    private void ShowMenu()
    {
        var menu = CreatePopupMenu();
        if (menu == IntPtr.Zero) return;
        try
        {
            for (var i = 0; i < actions.Count; i++)
                AppendMenu(menu, actions[i].name is null ? 0x800u : 0u, (nuint)(i + 1), actions[i].name);
            GetCursorPos(out var point); SetForegroundWindow(data.Window);
            var command = TrackPopupMenu(menu, 0x100 | 2, point.X, point.Y, 0, data.Window, IntPtr.Zero);
            PostMessage(data.Window, 0, IntPtr.Zero, IntPtr.Zero);
            if (command > 0 && command <= actions.Count && actions[(int)command - 1].action is { } action)
                Dispatcher.UIThread.Post(action);
        }
        finally { DestroyMenu(menu); }
    }

    public void Dispose()
    {
        if (disposed) return;
        disposed = true;
        ShellNotifyIcon(2, ref data);
        Win32Properties.RemoveWndProcHookCallback(owner, WndProc);
        if (data.Icon != IntPtr.Zero) DestroyIcon(data.Icon);
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct NotifyIconData
    {
        public uint Size; public IntPtr Window; public uint Id, Flags, Callback; public IntPtr Icon;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string Tip;
        public uint State, StateMask;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string Info;
        public uint Timeout;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string InfoTitle;
        public uint InfoFlags; public Guid Guid; public IntPtr BalloonIcon;
    }
    [StructLayout(LayoutKind.Sequential)] private struct Point { public int X, Y; }
    [DllImport("shell32.dll", EntryPoint = "Shell_NotifyIconW", CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)] private static extern bool ShellNotifyIcon(uint operation, ref NotifyIconData data);
    [DllImport("user32.dll", SetLastError = true)] private static extern IntPtr CreateIconFromResourceEx(byte[] data, uint size, [MarshalAs(UnmanagedType.Bool)] bool icon, uint version, int width, int height, uint flags);
    [DllImport("user32.dll")] private static extern bool DestroyIcon(IntPtr icon);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "RegisterWindowMessageW")] private static extern uint RegisterWindowMessage(string name);
    [DllImport("user32.dll")] private static extern IntPtr CreatePopupMenu();
    [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "AppendMenuW")] private static extern bool AppendMenu(IntPtr menu, uint flags, nuint id, string? text);
    [DllImport("user32.dll")] private static extern uint TrackPopupMenu(IntPtr menu, uint flags, int x, int y, int reserved, IntPtr owner, IntPtr rect);
    [DllImport("user32.dll")] private static extern bool DestroyMenu(IntPtr menu);
    [DllImport("user32.dll")] private static extern bool GetCursorPos(out Point point);
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll", EntryPoint = "PostMessageW")] private static extern bool PostMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
}
