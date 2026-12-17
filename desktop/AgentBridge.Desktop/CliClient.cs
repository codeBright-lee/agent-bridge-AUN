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
        info.Environment["AGENT_BRIDGE_INSTALL_ROOT"] = location.InstallRoot;
        info.Environment["NODE_PATH"] = Path.Combine(location.InstallRoot, "node_modules")
            + (info.Environment.TryGetValue("NODE_PATH", out var dependencies) && !string.IsNullOrEmpty(dependencies) ? Path.PathSeparator + dependencies : "");
        foreach (var argument in new[] { location.Entry, "desktop", operation }) info.ArgumentList.Add(argument);
        using var process = Process.Start(info) ?? throw new InvalidOperationException("无法启动安装维护 CLI。");
        try
        {
            var output = ReadOutputAsync(process.StandardOutput, process, deadline.Token);
            var errors = ReadOutputAsync(process.StandardError, process, deadline.Token);
            await process.StandardInput.WriteAsync((input?.ToJsonString() ?? "{}").AsMemory(), deadline.Token);
            process.StandardInput.Close();
            var exited = process.WaitForExitAsync(deadline.Token);
            await Task.WhenAll(output, errors, exited);
            var stdout = await output; var stderr = await errors;
            if (string.IsNullOrWhiteSpace(stdout))
                throw new InvalidOperationException($"维护 CLI 未返回结果（退出码 {process.ExitCode}），可能不支持桌面协议或配套不完整，请安装或修复配套的 Agent Bridge。{Shorten(stderr)}");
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
            Terminate(process);
            throw new InvalidOperationException(cancellationToken.IsCancellationRequested ? "CLI 调用已取消。" : "CLI 调用超时；独立任务仍可从桌面查询。");
        }
        finally { Terminate(process); }
    }

    private static void Terminate(Process process)
    {
        try { if (!process.HasExited) process.Kill(); }
        catch (InvalidOperationException) { }
        catch (System.ComponentModel.Win32Exception) { }
    }

    private static async Task<string> ReadOutputAsync(StreamReader reader, Process process, CancellationToken cancellationToken)
    {
        try { return await ReadBoundedAsync(reader, cancellationToken); }
        catch { Terminate(process); throw; }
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
