using AgentBridge.Desktop;
using Avalonia;
using Avalonia.Controls;
using Avalonia.Media.Imaging;
using System.Runtime.InteropServices;

internal static class WindowsTrayTests
{
    public static async Task<int> VerifyAsync(Window window)
    {
        if (!OperatingSystem.IsWindows()) return 0;
        using var bitmap = new RenderTargetBitmap(new PixelSize(32, 32));
        using var stream = new MemoryStream(); bitmap.Save(stream);
        var opened = false; var requested = false;
        var type = typeof(MainWindow).Assembly.GetType("AgentBridge.Desktop.WindowsTray")!;
        using var tray = (IDisposable)Activator.CreateInstance(type, window, stream.ToArray(), "桌面托盘回归测试", new List<(string?, Action?)>(), (Action)(() => opened = true), (Action)(() => requested = true))!;
        var handle = window.TryGetPlatformHandle()!.Handle;
        type.GetMethod("SetTooltip")!.Invoke(tray, ["桌面托盘回归测试 1.0.128"]);
        if (type.GetMethod("SetPendingCount")!.Invoke(tray, [123]) is not true || type.GetMethod("SetPendingCount")!.Invoke(tray, [0]) is not true)
            throw new Exception("Windows 托盘未接受数字角标或未恢复原图标");
        if (type.GetMethod("Notify")!.Invoke(tray, ["这是一条隔离验证通知，不添加真实好友。点击查看好友与申请。"]) is not true) throw new Exception("Windows 系统未接受托盘通知");
        SendMessage(handle, 0x8000 + 91, 1, 0x405);
        SendMessage(handle, 0x8000 + 91, 1, 0x202);
        await Task.Delay(100);
        if (!opened || !requested) throw new Exception("系统托盘和通知点击未进入对应操作");
        SendMessage(handle, RegisterWindowMessage("TaskbarCreated"), IntPtr.Zero, IntPtr.Zero);
        if (type.GetMethod("Notify")!.Invoke(tray, ["托盘重建后的隔离验证通知。"]) is not true) throw new Exception("Explorer 重建后托盘通知失效");
        tray.Dispose(); tray.Dispose();
        if (type.GetMethod("Notify")!.Invoke(tray, ["退出后不应继续通知"]) is not false) throw new Exception("托盘退出未释放通知资源");
        return 5;
    }
    [DllImport("user32.dll", EntryPoint = "SendMessageW")] private static extern IntPtr SendMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll", EntryPoint = "RegisterWindowMessageW", CharSet = CharSet.Unicode)] private static extern uint RegisterWindowMessage(string name);
}
