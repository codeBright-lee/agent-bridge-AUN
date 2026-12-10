using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace AgentBridge.Desktop;

public sealed class CliClient(BridgeLocation location)
{
    public async Task<JsonObject> RunAsync(string operation, JsonObject? input = null, TimeSpan? timeout = null, CancellationToken cancellationToken = default)
    {
        if (!location.Available) throw new InvalidOperationException("未找到安装维护 CLI，请安装或修复 Agent Bridge；也可使用 --install-root 指定安装目录。");
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        deadline.CancelAfter(timeout ?? TimeSpan.FromSeconds(45));
        var info = new ProcessStartInfo(location.Node)
        {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true,
            RedirectStandardOutput = true, RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8,
            WorkingDirectory = location.InstallRoot
        };
        foreach (var argument in new[] { location.Entry, "desktop", operation }) info.ArgumentList.Add(argument);
        using var process = Process.Start(info) ?? throw new InvalidOperationException("无法启动安装维护 CLI。");
        try
        {
            var output = ReadBoundedAsync(process.StandardOutput, deadline.Token);
            var errors = ReadBoundedAsync(process.StandardError, deadline.Token);
            await process.StandardInput.WriteAsync((input?.ToJsonString() ?? "{}").AsMemory(), deadline.Token);
            process.StandardInput.Close();
            var exited = process.WaitForExitAsync(deadline.Token);
            // 读取失败时立即释放子进程，避免输出管道填满后只能等待超时。
            var first = await Task.WhenAny(output, errors, exited);
            if (first.IsFaulted) await first;
            await Task.WhenAll(output, errors, exited);
            var stdout = await output; var stderr = await errors;
            JsonObject result;
            try { result = JsonNode.Parse(stdout) as JsonObject ?? throw new JsonException(); }
            catch (JsonException error) { throw new InvalidOperationException($"CLI 返回的 JSON 无效（退出码 {process.ExitCode}）：{Shorten(stderr.Length > 0 ? stderr : stdout)}", error); }
            if (result["protocolVersion"]?.GetValue<int>() != 1) throw new InvalidOperationException("CLI 协议版本不匹配，请修复安装包。");
            if (process.ExitCode != 0 || result["ok"]?.GetValue<bool>() != true)
                throw new InvalidOperationException($"{result["message"]?.GetValue<string>() ?? "CLI 执行失败"}（退出码 {process.ExitCode}）{Shorten(stderr)}");
            return result["data"] as JsonObject ?? new JsonObject();
        }
        catch (OperationCanceledException)
        {
            // 只结束查询子进程；持久任务的取消使用独立 cancel 命令。
            if (!process.HasExited) process.Kill();
            throw new InvalidOperationException(cancellationToken.IsCancellationRequested ? "CLI 调用已取消。" : "CLI 调用超时；独立任务仍可从管理器查询。");
        }
        finally { if (!process.HasExited) process.Kill(); }
    }

    private static async Task<string> ReadBoundedAsync(StreamReader reader, CancellationToken cancellationToken)
    {
        var result = new StringBuilder(); var buffer = new char[4096]; int count;
        while ((count = await reader.ReadAsync(buffer.AsMemory(), cancellationToken)) > 0)
        {
            if (result.Length + count > 1024 * 1024) throw new InvalidOperationException("CLI 输出超过 1 MiB，请查看日志。");
            result.Append(buffer, 0, count);
        }
        return result.ToString();
    }

    private static string Shorten(string text) => text.Length > 1500 ? text[..1500] : text;
}
