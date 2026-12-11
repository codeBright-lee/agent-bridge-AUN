using Avalonia.Controls;
using Avalonia.Interactivity;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;

namespace AgentBridge.Desktop;

public partial class MainWindow
{
    private string automaticInitializationFile = "";
    private string? renderedRepairOwner;
    private bool ownerRepairDirty;
    private bool renderingRepairOwner;

    private void InitializeIdentityUi()
    {
        var state = Environment.GetEnvironmentVariable("AGENT_BRIDGE_STATE_DIR");
        var scope = location.InstallRoot + "\0" + state;
        if (OperatingSystem.IsWindows()) scope = scope.ToUpperInvariant();
        var key = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(scope)))[..24];
        var root = !string.IsNullOrEmpty(state) ? state : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "mu-agent-bridge");
        automaticInitializationFile = Path.Combine(root, "desktop-ui", key + ".json");
    }

    private void RefreshIdentityFields()
    {
        var aid = Text(status, "bridgeAid"); var owner = Text(status, "ownerAid");
        if (!string.IsNullOrEmpty(aid)) { BridgeAid.Text = aid; BridgeAid.IsReadOnly = true; }
        if (!string.IsNullOrEmpty(aid)) { OwnerAid.Text = owner ?? ""; OwnerAid.IsReadOnly = true; }
        else if (Flag(status, "bindingsAvailable"))
        {
            if (BridgeAid.IsReadOnly) BridgeAid.Text = "";
            if (OwnerAid.IsReadOnly) OwnerAid.Text = "";
            BridgeAid.IsReadOnly = false; OwnerAid.IsReadOnly = false;
        }
        var ownership = Text(status, "ownershipStatus");
        IdentitySummary.Text = string.IsNullOrEmpty(aid) ? "管理员尚未初始化。" : $"管理员：{aid}\n当前 Owner：{owner ?? "尚未确认"}\n归属状态：{OwnershipLabel(ownership)}";
        OwnerRepairPanel.IsVisible = !string.IsNullOrEmpty(aid);
        var locked = Flag(status, "ownerTargetLocked");
        var record = status["ownerRepair"] as JsonObject;
        var repairOwner = record is not null ? Text(record, "ownerAid") ?? owner : owner;
        if (record is not null)
        {
            var stage = Text(record, "stage") switch
            {
                "intent" => "已保存提交意图", "submitted" => "已提交通知", "waiting" => "等待 Owner 确认",
                "unknown" => "通知结果尚未确认，请继续查询", "confirmed" => "已确认", _ => "等待核验"
            };
            IdentitySummary.Text += $"\n修复目标：{repairOwner}\n修复记录：{stage}"
                + (Text(record, "operationId") is { Length: > 0 } operation ? "\n操作凭证：" + operation : "");
        }
        OwnerRepairButton.Content = locked ? "继续查询 Owner 修复" : "提交 Owner 修复";
        if (locked || !ownerRepairDirty && (OwnerRepairAid.Text == renderedRepairOwner || string.IsNullOrEmpty(OwnerRepairAid.Text)))
        {
            renderingRepairOwner = true;
            try { renderedRepairOwner = repairOwner ?? ""; OwnerRepairAid.Text = renderedRepairOwner; if (locked) ownerRepairDirty = false; }
            finally { renderingRepairOwner = false; }
        }
    }

    private static string OwnershipLabel(string? value) => value switch
    {
        "self_owned" or "self-owned" or "self" => "管理员自身持有，可按后台核验结果修复",
        "repair_pending" or "pending" or "single_sided" => "等待 Owner 确认",
        "owned" or "confirmed" or "verified" or "consensus" => "已确认",
        "unowned" or "none" or "unbound" => "尚未设置 Owner",
        "conflict" => "归属材料存在冲突",
        "unknown" or null or "" => "尚未确认",
        _ => value
    };

    private void OwnerRepairAidChanged(object? sender, TextChangedEventArgs e)
    {
        if (!renderingRepairOwner && OwnerRepairAid.Text != renderedRepairOwner) ownerRepairDirty = true;
    }

    private async void OwnerRepairClicked(object? sender, RoutedEventArgs e) => await ExecuteAsync(async () =>
    {
        if (!Flag(status, "ownerEditable")) throw new InvalidOperationException("后台尚未确认此身份允许修复 Owner，请先刷新状态核对。");
        var target = Flag(status, "ownerTargetLocked")
            ? status["ownerRepair"] is JsonObject record ? Text(record, "ownerAid") ?? Text(status, "ownerAid") : Text(status, "ownerAid")
            : OwnerRepairAid.Text?.Trim();
        if (string.IsNullOrEmpty(target)) throw new InvalidOperationException("请填写目标 Owner 的完整 AID。");
        await BeginTaskAsync("owner-repair", new JsonObject { ["ownerAid"] = target });
    });

    private void RememberIdentityTask(JsonObject task)
    {
        if (Text(task, "operation") == "owner-repair" && Text(task, "status") == "completed") ownerRepairDirty = false;
    }

    private void SynchronizeBoundChoices(JsonArray? agents)
    {
        foreach (var agent in (agents ?? []).OfType<JsonObject>())
        {
            var id = Text(agent, "id");
            if (id is null || !choices.TryGetValue(id, out var choice) || agent["bound"] is not JsonValue) continue;
            var bound = Flag(agent, "bound");
            if (bound || choice.bound) choice.selected.IsChecked = bound;
            choice.selected.IsEnabled = !bound && (choice.detected || choice.selected.Tag is Button { Tag: string });
            if (bound)
            {
                choice.aid.Text = Text(agent, "aid"); choice.aid.IsReadOnly = true; choice.mode.SelectedIndex = 1; choice.mode.IsEnabled = false;
            }
            else if (choice.bound)
            {
                choice.aid.IsReadOnly = false; choice.aid.Text = Text(agent, "aid");
                choice.mode.IsEnabled = choice.selected.IsEnabled; choice.mode.SelectedIndex = string.IsNullOrEmpty(choice.aid.Text) ? 0 : 1;
            }
            choices[id] = (choice.selected, choice.mode, choice.aid, choice.detected, bound);
        }
    }

    private async Task ContinueAutomaticInitializationAsync()
    {
        if (!Flag(status, "installed") || !Flag(status, "running") || !string.IsNullOrEmpty(Text(status, "bridgeAid"))
            || !string.IsNullOrEmpty(Text(status, "ownerAid")) || !string.IsNullOrEmpty(Text(status, "error")) || taskId is not null) return;
        if (File.Exists(automaticInitializationFile))
        {
            if (new FileInfo(automaticInitializationFile).Length > 65536) throw new InvalidOperationException("自动初始化凭证无效，请核对原任务。");
            var receipt = JsonNode.Parse(await File.ReadAllTextAsync(automaticInitializationFile)) as JsonObject
                ?? throw new InvalidOperationException("自动初始化凭证无效，请核对原任务。");
            var savedId = Text(receipt, "taskId");
            if (!string.IsNullOrEmpty(savedId) && Text(status["task"] as JsonObject ?? new(), "id") != savedId)
            {
                var data = await client.RunAsync("task", new JsonObject { ["taskId"] = savedId });
                if (data["task"] is JsonObject task) UpdateTask(task);
                else IdentityProgress.Text = "已有自动初始化提交记录，但尚未取得任务状态。请刷新核对，不会重复提交。";
            }
            else if (string.IsNullOrEmpty(savedId)) IdentityProgress.Text = "自动初始化提交结果尚未确认，请刷新核对原任务；不会自动重复提交。";
            return;
        }
        if (status["task"] is JsonObject previous && Text(previous, "operation") == "onboard") return;
        if (!Flag(status, "needsInitialization")) return;
        if (!string.IsNullOrWhiteSpace(BridgeAid.Text) || !string.IsNullOrWhiteSpace(OwnerAid.Text)) return;
        Directory.CreateDirectory(Path.GetDirectoryName(automaticInitializationFile)!);
        // 先记录提交意图；窗口或 CLI 中断后只恢复原任务，不自动重复创建身份。
        using (var file = new FileStream(automaticInitializationFile, FileMode.CreateNew, FileAccess.Write, FileShare.None))
        {
            await file.WriteAsync(Encoding.UTF8.GetBytes("{\"submitted\":true}")); file.Flush(true);
        }
        var dataResult = await client.RunAsync("onboard", new JsonObject { ["agents"] = new JsonObject(), ["noDesktopRestart"] = true }, TimeSpan.FromMinutes(2));
        if (dataResult["task"] is not JsonObject result) throw new InvalidOperationException("自动初始化未返回任务凭证，请刷新核对，不要重复提交。");
        var receiptResult = new JsonObject { ["submitted"] = true, ["taskId"] = Text(result, "id") };
        var temporary = automaticInitializationFile + ".new";
        await File.WriteAllTextAsync(temporary, receiptResult.ToJsonString()); File.Move(temporary, automaticInitializationFile, true);
        UpdateTask(result);
    }
}
