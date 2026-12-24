using System.Formats.Tar;
using System.IO.Compression;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace AgentBridge.Desktop;

public sealed record DesktopRelease(string Version, Uri Tarball, string Integrity);
public sealed record DesktopRuntime(string Framework, string MinimumVersion);
public sealed record DesktopManifest(int ProtocolVersion, string Version, string Rid, string SourceCommit, Dictionary<string, string> Files, DesktopRuntime? Runtime);

public sealed class DesktopUpdates
{
    public const string PackageName = "agent-bridge-desktop-win32-x64";
    public static readonly string[] RequiredFiles = ["agent-bridge-desktop.exe", "agent-bridge-desktop.dll", "agent-bridge-desktop.deps.json", "agent-bridge-desktop.runtimeconfig.json", "Avalonia.Controls.dll", "Avalonia.Base.dll", "libSkiaSharp.dll"];
    private static readonly JsonSerializerOptions json = new() { PropertyNameCaseInsensitive = true, PropertyNamingPolicy = JsonNamingPolicy.CamelCase };
    private static readonly HttpClient sharedHttp = new(new HttpClientHandler { AllowAutoRedirect = false }) { Timeout = TimeSpan.FromMinutes(3) };
    private readonly HttpClient http;
    public string Root { get; }
    public string PointerPath => Path.Combine(Root, "current.json");
    public string InstallRoot { get; }

    public DesktopUpdates(string installRoot, string? root = null, HttpClient? http = null)
    {
        InstallRoot = Path.GetFullPath(installRoot);
        Root = root ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "agent-bridge-aun", "desktop-update", Scope(installRoot));
        this.http = http ?? sharedHttp;
    }

    public static string Scope(string installRoot) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(Path.TrimEndingDirectorySeparator(Path.GetFullPath(installRoot)).ToUpperInvariant())))[..24].ToLowerInvariant();
    public static Version ParseVersion(string version) => Regex.IsMatch(version, @"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$") && Version.TryParse(version, out var parsed) ? parsed : throw new InvalidDataException("桌面版本无效。");
    public string VersionPath(string version) { ParseVersion(version); return Path.Combine(Root, "versions", version); }

    public async Task<DesktopRelease?> CheckAsync(string currentVersion, CancellationToken cancellationToken = default)
    {
        // latest 保留旧更新器能接收的过渡版，迁移后的桌面从 stable 获取精简版。
        using var response = await http.GetAsync($"https://registry.npmjs.org/{PackageName}/stable", cancellationToken);
        if (response.StatusCode == System.Net.HttpStatusCode.NotFound) return null;
        response.EnsureSuccessStatusCode();
        using var document = JsonDocument.Parse(await response.Content.ReadAsStringAsync(cancellationToken));
        var value = document.RootElement;
        if (value.GetProperty("name").GetString() != PackageName) throw new InvalidDataException("桌面 npm 包名不匹配。");
        var version = value.GetProperty("version").GetString()!;
        if (ParseVersion(version) <= ParseVersion(currentVersion)) return null;
        var dist = value.GetProperty("dist");
        var url = new Uri(dist.GetProperty("tarball").GetString()!);
        if (url.Scheme != "https" || url.Host != "registry.npmjs.org" || !url.IsDefaultPort || url.UserInfo != "") throw new InvalidDataException("桌面下载来源无效。");
        return new(version, url, dist.GetProperty("integrity").GetString()!);
    }

    public async Task<string?> CurrentVersionAsync()
    {
        if (!File.Exists(PointerPath)) return null;
        using var document = JsonDocument.Parse(await File.ReadAllTextAsync(PointerPath));
        var version = document.RootElement.GetProperty("version").GetString()!;
        ParseVersion(version); return version;
    }

    internal FileStream AcquireLock()
    {
        Directory.CreateDirectory(Root); CheckDirectory(Root);
        // 锁放在作用域目录外，卸载可持锁删除目录，避免 Windows 文件占用。
        try { return new FileStream(Root + ".lock", FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None); }
        catch (IOException error) { throw new IOException("已有桌面更新正在执行，请稍后重试。", error); }
    }

    public async Task<string> StageAsync(DesktopRelease release, CancellationToken cancellationToken = default)
    {
        using var updateLock = AcquireLock();
        var staging = Path.Combine(Root, "staging-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(staging);
        try
        {
            var archive = Path.Combine(staging, "download.tgz");
            using (var response = await http.GetAsync(release.Tarball, HttpCompletionOption.ResponseHeadersRead, cancellationToken))
            {
                response.EnsureSuccessStatusCode();
                await using var input = await response.Content.ReadAsStreamAsync(cancellationToken);
                await using var output = File.Create(archive);
                using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA512);
                var bytes = new byte[81920]; long total = 0; int count;
                while ((count = await input.ReadAsync(bytes, cancellationToken)) > 0)
                {
                    total += count; if (total > 256L * 1024 * 1024) throw new InvalidDataException("桌面下载超过大小限制。");
                    hash.AppendData(bytes, 0, count); await output.WriteAsync(bytes.AsMemory(0, count), cancellationToken);
                }
                if (release.Integrity != "sha512-" + Convert.ToBase64String(hash.GetHashAndReset())) throw new InvalidDataException("桌面下载完整性校验失败。");
            }
            var package = Path.Combine(staging, "package"); Directory.CreateDirectory(package);
            using (var input = File.OpenRead(archive))
            using (var gzip = new GZipStream(input, CompressionMode.Decompress))
            using (var tar = new TarReader(gzip))
            {
                long total = 0; int count = 0;
                while (await tar.GetNextEntryAsync(cancellationToken: cancellationToken) is { } entry)
                {
                    if (++count > 4096 || (total += entry.Length) > 1024L * 1024 * 1024) throw new InvalidDataException("桌面解包超过大小限制。");
                    if (entry.EntryType == TarEntryType.Directory) continue;
                    if (entry.EntryType is not (TarEntryType.RegularFile or TarEntryType.V7RegularFile) || !entry.Name.StartsWith("package/", StringComparison.Ordinal)) throw new InvalidDataException("桌面包文件类型无效。");
                    var name = entry.Name[8..]; var destination = SafePath(package, name);
                    Directory.CreateDirectory(Path.GetDirectoryName(destination)!);
                    await using var output = new FileStream(destination, FileMode.CreateNew);
                    if (entry.DataStream is not null) await entry.DataStream.CopyToAsync(output, cancellationToken);
                }
            }
            using (var metadata = JsonDocument.Parse(await File.ReadAllTextAsync(Path.Combine(package, "package.json"), cancellationToken)))
                if (metadata.RootElement.GetProperty("name").GetString() != PackageName || metadata.RootElement.GetProperty("version").GetString() != release.Version) throw new InvalidDataException("桌面包名称或版本不匹配。");
            var payload = Path.Combine(package, "payload");
            await VerifyAsync(payload, release.Version);
            var destinationPath = VersionPath(release.Version);
            Directory.CreateDirectory(Path.GetDirectoryName(destinationPath)!);
            if (Directory.Exists(destinationPath))
            {
                try { await VerifyAsync(destinationPath, release.Version); return destinationPath; }
                catch (Exception error) when (error is IOException or InvalidDataException or JsonException)
                {
                    var damaged = Path.Combine(staging, "damaged");
                    Directory.Move(destinationPath, damaged);
                    try { Directory.Move(payload, destinationPath); }
                    catch { Directory.Move(damaged, destinationPath); throw; }
                }
            }
            else Directory.Move(payload, destinationPath);
            return destinationPath;
        }
        finally { Directory.Delete(staging, true); }
    }

    public async Task ActivateAsync(string version, Func<string, Task<bool>> startAndConfirm)
    {
        using var updateLock = AcquireLock();
        await ActivateLockedAsync(version, startAndConfirm);
    }

    internal async Task ActivateLockedAsync(string version, Func<string, Task<bool>> startAndConfirm)
    {
        var candidate = VersionPath(version);
        await VerifyAsync(candidate, version);
        var previous = File.Exists(PointerPath) ? await File.ReadAllTextAsync(PointerPath) : null;
        if (!await startAndConfirm(candidate)) throw new IOException("新桌面启动确认失败，已恢复旧版本。");
        await WritePointerAsync(JsonSerializer.Serialize(new { version }));
        // 清理发生在提交之后；损坏的旧记录或文件占用不得撤销已就绪的新版本。
        try
        {
            string? previousVersion = null;
            try
            {
                if (previous is not null)
                {
                    using var document = JsonDocument.Parse(previous);
                    if (document.RootElement.TryGetProperty("version", out var value) && value.ValueKind == JsonValueKind.String) previousVersion = value.GetString();
                }
            }
            catch (Exception error) when (error is JsonException or InvalidOperationException) { }
            foreach (var directory in Directory.EnumerateDirectories(Path.Combine(Root, "versions")))
            {
                var name = Path.GetFileName(directory);
                if (name == version || name == previousVersion) continue;
                try { await VerifyAsync(directory, name); Directory.Delete(directory, true); }
                catch (Exception error) when (error is IOException or UnauthorizedAccessException or InvalidDataException or JsonException or ArgumentException) { /* 只清理本更新器登记且未被占用的完整旧版本。 */ }
            }
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { System.Diagnostics.Trace.TraceWarning("桌面旧版本清理失败：" + error.Message); }
    }

    public async Task RemoveAsync(Func<Task> stopDesktop, CancellationToken cancellationToken = default)
    {
        using var lockTimeout = new CancellationTokenSource(TimeSpan.FromMinutes(5));
        using var lockWait = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, lockTimeout.Token);
        FileStream updateLock;
        while (true)
        {
            try { updateLock = AcquireLock(); break; }
            catch (IOException) { await Task.Delay(200, lockWait.Token); }
        }
        using (updateLock)
        {
            await stopDesktop();
            // 助手释放锁后还需退出进程，短暂等待 Windows 解除 EXE/DLL 映射。
            var deadline = DateTime.UtcNow.AddSeconds(15);
            while (Directory.Exists(Root))
            {
                try { Directory.Delete(Root, true); }
                catch (Exception error) when ((error is IOException or UnauthorizedAccessException) && DateTime.UtcNow < deadline) { await Task.Delay(200, cancellationToken); }
            }
        }
    }

    private async Task WritePointerAsync(string content)
    {
        var temporary = PointerPath + "." + Guid.NewGuid().ToString("N");
        try { await File.WriteAllTextAsync(temporary, content); File.Move(temporary, PointerPath, true); }
        finally { File.Delete(temporary); }
    }

    public static async Task<DesktopManifest> VerifyAsync(string directory, string? expectedVersion = null)
    {
        CheckDirectory(directory);
        var manifest = JsonSerializer.Deserialize<DesktopManifest>(await File.ReadAllTextAsync(Path.Combine(directory, "desktop-build.json")), json) ?? throw new InvalidDataException("桌面清单缺失。");
        ParseVersion(manifest.Version);
        if (manifest.ProtocolVersion != 1 || manifest.Rid != "win-x64" || expectedVersion is not null && manifest.Version != expectedVersion || !Regex.IsMatch(manifest.SourceCommit, "^[a-f0-9]{40}$")) throw new InvalidDataException("桌面清单平台、版本或源码提交无效。");
        if (manifest.Files is null || RequiredFiles.Any(name => !manifest.Files.ContainsKey(name))) throw new InvalidDataException("桌面程序文件不完整。");
        if (manifest.Runtime?.Framework != "Microsoft.NETCore.App" || manifest.Runtime.MinimumVersion != "10.0.0") throw new InvalidDataException("桌面 .NET 运行时要求无效。");
        using (var runtime = JsonDocument.Parse(await File.ReadAllTextAsync(Path.Combine(directory, "agent-bridge-desktop.runtimeconfig.json"))))
        {
            var options = runtime.RootElement.GetProperty("runtimeOptions");
            JsonElement[] frameworks;
            if (options.TryGetProperty("frameworks", out var list)) frameworks = list.EnumerateArray().ToArray();
            else if (options.TryGetProperty("framework", out var single)) frameworks = [single];
            else frameworks = Array.Empty<JsonElement>();
            if (!frameworks.Any(item => item.TryGetProperty("name", out var name) && name.GetString() == manifest.Runtime.Framework && item.TryGetProperty("version", out var version) && version.GetString() == manifest.Runtime.MinimumVersion)) throw new InvalidDataException("桌面 .NET 运行时配置与清单不一致。");
        }
        var actual = EnumerateFiles(directory).Select(file => Path.GetRelativePath(directory, file).Replace('\\', '/')).Where(name => name != "desktop-build.json").ToHashSet(StringComparer.OrdinalIgnoreCase);
        if (actual.Count != manifest.Files.Count || !actual.SetEquals(manifest.Files.Keys)) throw new InvalidDataException("桌面文件与清单不一致。");
        foreach (var (name, expected) in manifest.Files)
        {
            var file = SafePath(directory, name);
            if (!Regex.IsMatch(expected, "^[a-f0-9]{64}$")) throw new InvalidDataException("桌面文件摘要无效。");
            using var input = File.OpenRead(file);
            if (Convert.ToHexString(await SHA256.HashDataAsync(input)).ToLowerInvariant() != expected) throw new InvalidDataException("桌面文件校验失败：" + name);
        }
        return manifest;
    }

    private static IEnumerable<string> EnumerateFiles(string directory)
    {
        CheckDirectory(directory);
        foreach (var path in Directory.EnumerateFileSystemEntries(directory))
        {
            var attributes = File.GetAttributes(path);
            if ((attributes & FileAttributes.ReparsePoint) != 0) throw new InvalidDataException("桌面目录不接受文件链接。");
            if ((attributes & FileAttributes.Directory) != 0) { foreach (var file in EnumerateFiles(path)) yield return file; }
            else yield return path;
        }
    }
    private static void CheckDirectory(string path)
    {
        if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0) throw new InvalidDataException("桌面目录不接受链接。");
    }
    private static string SafePath(string directory, string name)
    {
        if (string.IsNullOrEmpty(name) || name.Contains('\\') || name.Contains(':') || Path.IsPathRooted(name) || name.Split('/').Any(part => part is "" or "." or ".." || part.EndsWith('.') || part.EndsWith(' '))) throw new InvalidDataException("桌面包文件路径无效。");
        return Path.Combine(directory, name.Replace('/', Path.DirectorySeparatorChar));
    }
}
