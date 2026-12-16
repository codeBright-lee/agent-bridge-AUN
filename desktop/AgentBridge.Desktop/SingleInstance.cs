using System.IO.Pipes;
using System.Security.Cryptography;
using System.Text;
using System.Buffers.Binary;

namespace AgentBridge.Desktop;

public sealed class SingleInstance : IDisposable
{
    private readonly string name;
    private readonly Mutex mutex;
    private readonly CancellationTokenSource stopping = new();
    public bool IsPrimary { get; }

    public SingleInstance(string scope)
    {
        if (OperatingSystem.IsWindows()) scope = scope.ToUpperInvariant();
        name = "agent-bridge-" + Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(Environment.UserName + "\0" + scope)))[..24];
        // 对象句柄保留到进程退出，不依赖异步线程间的互斥锁所有权。
        // Windows 跨桌面与维护会话共享实例；作用域及管道仍限制到当前用户。
        mutex = new Mutex(false, OperatingSystem.IsWindows() ? @"Global\" + name : name, out var created); IsPrimary = created;
    }

    public async Task<int> NotifyAsync(bool close = false, bool activate = true)
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        using var client = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous);
        await client.ConnectAsync(deadline.Token);
        await client.WriteAsync(new byte[] { close ? (byte)2 : activate ? (byte)1 : (byte)3 }, deadline.Token);
        var response = new byte[4];
        await client.ReadExactlyAsync(response, deadline.Token);
        return BinaryPrimitives.ReadInt32LittleEndian(response);
    }

    public async Task ListenAsync(Action<bool> handle)
    {
        // 复用监听器，避免连续请求连接到即将释放的 Unix 管道套接字。
        using var server = new NamedPipeServerStream(name, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);
        while (!stopping.IsCancellationRequested)
        {
            try
            {
                await server.WaitForConnectionAsync(stopping.Token);
                using var deadline = CancellationTokenSource.CreateLinkedTokenSource(stopping.Token);
                deadline.CancelAfter(TimeSpan.FromSeconds(5));
                var command = new byte[1];
                await server.ReadExactlyAsync(command, deadline.Token);
                if (command[0] is not (1 or 2 or 3)) continue;
                var response = new byte[4]; BinaryPrimitives.WriteInt32LittleEndian(response, Environment.ProcessId);
                await server.WriteAsync(response, deadline.Token);
                if (command[0] != 3) handle(command[0] == 2);
            }
            catch (OperationCanceledException) { }
            catch (IOException) { /* 客户端提前退出时继续等待下一次请求。 */ }
            finally { if (server.IsConnected) server.Disconnect(); }
        }
    }

    public void Dispose() { stopping.Cancel(); mutex.Dispose(); }
}
