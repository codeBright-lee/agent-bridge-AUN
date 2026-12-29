# 桌面托盘服务使用说明

桌面管理器使用 Avalonia，只提供桥接身份、桌面 Agent、诊断与设置三页。日常收起到托盘，在手机等客户端聊天。桌面窗口不加载 ABWeb，也不携带 Electron。

## 聊天巡检

在“诊断与设置”启用每日巡检并保存本机时间，或点击“立即巡检”。每次对当前绑定的非管理员 Agent 各发送一道随机加法题，附带随机校验码，要求只回复精确答案且不使用工具。题目、预期答案、实际回复和错误按 Agent 分开保存；设置页显示最近一次结果和记录目录。

状态包括通过、回答不符、超时、状态未知、等待和处理错误。通过只代表这次简单文本往返正确，不代表全部工具功能可用。失败时保留原始回答，状态未知只查询原请求，不自动重发。每日自动批次同一天只领取一次；手动巡检可重复执行，也会占用当天自动批次名额，避免随后自动再发一遍。

每日调度需要托盘管理器保持运行；收起窗口不影响调度。退出管理器会暂停后续调度，已经启动的独立巡检进程继续执行。机器关机或后台离线时无法巡检；离线不会消耗当天自动执行名额。

“巡检历史”复用已保存的 JSON 记录，按开始时间从新到旧分页，每页 20 批，显示全部六种状态的数量和批次级错误。“查看详情”展示每个目标的问题、预期、实际回复、错误、AID、消息批次号和话题编号，可复制全部，也可打开原始报告。“打开日志目录”打开当前状态目录对应的巡检根目录；“刷新结果”同时刷新最近结果与当前历史页，查询失败保留已显示内容。缺失或损坏的报告仍在列表显示明确错误，不删除原文件。

### 供其他 Agent 使用的命令行

能在安装 Agent Bridge 的 Windows 主机上以桌面用户身份执行命令的 Agent，可以直接调用桌面使用的维护 CLI。启动巡检需要后台在线。查询状态、列表和报告可以离线执行。远程 Agent 可通过已授权的 SSH 执行相同命令。

以下 PowerShell 示例中的 `$installRoot` 是原安装根目录，`$desktopExe` 是当前使用的桌面程序完整路径。若后台使用了自定义 `AGENT_BRIDGE_STATE_DIR`，调用时也使用同一目录，确保与桌面读取相同的关联和报告。

```powershell
$env:AGENT_BRIDGE_INSTALL_ROOT = $installRoot
$node = Join-Path $installRoot 'runtime\node.exe'
$env:NODE_PATH = Join-Path $installRoot 'node_modules'
$entry = Join-Path (Split-Path -Parent $desktopExe) 'maintenance\entry.js'
if (-not (Test-Path -LiteralPath $entry -PathType Leaf)) {
    $entry = Join-Path $installRoot 'node\entry.js'
}

function Invoke-BridgeDesktop($operation, $json = '{}') {
    $response = $json | & $node $entry desktop $operation | ConvertFrom-Json
    if ($LASTEXITCODE -ne 0 -or $response.protocolVersion -ne 1 -or $response.ok -ne $true) {
        throw "维护命令 $operation 失败：$($response.message)"
    }
    $response.data
}
```

全量巡检先从 `chat-list` 取出当前已关联的 AID，再显式传入 `aids`。该列表已排除桥接自身和管理员，包含已关联的个人助理。省略 `aids` 会沿用已保存的名单，无保存名单时默认跳过个人助理。

```powershell
$aids = @((Invoke-BridgeDesktop chat-list).agents | ForEach-Object { $_.aid })
if ($aids.Count -eq 0) { throw '当前没有关联的巡检目标。' }
$batch = Invoke-BridgeDesktop inspection-run (@{ aids = $aids } | ConvertTo-Json -Compress)
$runId = $batch.report.runId
```

`inspection-run` 启动后台批次并返回 `data.report.runId`。已有批次运行时会拒绝再次启动。调用方可以用 `inspection-status` 刷新运行状态，并用 `inspection-read` 按原批次号查询，直到 `report.finishedAt` 有值。最终查看 `report.error` 和各个 `report.agents[].status`，其中 `passed` 表示该目标通过。

```powershell
Invoke-BridgeDesktop inspection-status
Invoke-BridgeDesktop inspection-list '{"page":1}'
Invoke-BridgeDesktop inspection-read (@{ runId = $runId } | ConvertTo-Json -Compress)
```

历史查询不读取巡检配置、不依赖 daemon 在线、不发送消息，也不领取或重启批次。详情输出原始 `report.json`、worker 日志及启动、退出回执路径；预览有截断时标明，完整内容仍保存在原文件。记录属于当前用户和后台状态目录，不聚合其它安装实例。本机 10:15 自动修复任务的阶段日志仍在本机 `~/.agent-bridge/daily-repair-loop/days/`，与 `.246` 桌面巡检历史分别保存。

## 手机共享

在“诊断与设置”点击“开启手机共享”。服务会创建本桥接专属的共享身份，建立独立 T3 环境，并把当前已绑定 Agent 注册为手机可选择的入口。等待共享显示“已就绪”后，点击生成二维码，用支持 AUN 配对的 T3 Code 手机端添加环境。

手机选择单个 Agent 即与该 Agent 聊天；“全部桌面 Agent”入口将同一正文分别发给各成员，各成员使用独立话题和上下文，回复附带来源。手机上的聚合会话用于展示，不会把某个成员的回复发给其他成员。原版手机端没有多选控件。需要指定多个成员时，在“全部桌面 Agent”会话的正文首行填写 `/to aid1.agentid.cn,aid2.agentid.cn`，从下一行开始填写消息；只允许选择本组成员，未选成员不会收到正文。普通消息默认发给本组全部成员。单 Agent 入口不解释 `/to`。

二维码是短期配对凭证，只在窗口里展示；过期或隐藏窗口后隐藏。已授权手机列在设置页，可以逐个撤销。关闭共享会撤销当前共享连接并退出本工程启动的独立 T3 后台，原桥接 daemon 继续运行。再次开启时沿用同一共享身份、环境和原授权列表。

本共享环境仅提供已绑定的桥接 Agent；本机 T3 默认 Codex、Claude 等入口在此环境中关闭。它不读取或改写用户原有 `.t3` 环境，也不修改 ACP-APP、EvolCore 或 T3code-aun 工程。

## 数据与交付

巡检记录保存在用户 `.agent-bridge/desktop-inspection/` 下；手机环境保存在 `.agent-bridge/mobile-environment/` 下；ACP 会话映射与各 Agent 话题存放在各自独立的持久目录。升级便携目录不删除这些记录。

便携交付必须包含 `desktop/`、`node/`、`runtime/`、维护依赖及 `mobile/`；只复制 EXE 无法运行后台管理与共享功能。`portable-build.json` 记录本工程源码提交与逐文件 SHA256，`mobile/provenance.json` 和 `scripts/desktop-mobile.lock.json` 记录复用 T3 的固定来源及依赖，许可保留在 `mobile/licenses/`。

共享组件只交付服务端，不带网页客户端或 Electron。原版服务端启动必需的现成原生依赖随包保留，无需用户现场编译；其它 T3 工具扩展不在本工程的验收范围内。

## 桌面版本、关于与好友通知

主窗口标题、页眉和托盘提示显示桌面版本。“关于”可从主窗口页眉或托盘菜单打开，展示真实程序集版本、构建提交和安装位置。桌面版本独立于 npm 后台版本；桌面 MSI 必须与其包含的桌面程序版本一致。

收到新的好友申请时会弹出轻量提醒，默认约 30 秒后关闭；点击“查看申请”进入顶部“好友申请”页。页签和 Windows 托盘图标显示已核验的待处理数量。收到的申请在表格中按待处理优先、组内时间倒序显示，按真实 Owner 权限同意、拒绝或批量同意。主动添加 AID 与已有好友名单在同页的“发送好友申请 / 好友名单”一栏，不在“桌面 Agent”里重复显示。

同一手机共享环境若仍被其它安装目录或旧便携版占用，会明确报告冲突，保留进程凭证并停止重复启动。应先退出旧版共享，再从当前安装开启；共享身份、授权和会话沿用原环境。不能仅因当前安装无法核验旧进程就把它当作已关闭。


## 关联表格与手机授权列表

桌面 Agent 按客户端逐行显示关联勾选、状态、AID 和接入方式，与 AB Web 共用后台关联数据。勾选发起关联任务，取消勾选解除该客户端当前关联，保留 AID、身份材料和会话。解绑失败或后台关联已变化时回读真实状态，不把未成功的操作显示为成功。重新扫描和进入本页会读取最新关联。

诊断与设置按手机 AID 展示已授权设备数量与列表。可连续生成扫码凭证添加多台手机，每台分别撤销；撤销一台不影响其他授权。

桌面空闲时不再轮询整页状态；活动任务继续读取进度，好友通知检测和每日巡检调度继续在后台运行。列表内容不变时保留控件；共享连接、扫码配对与执行中的巡检仅更新对应数据，不重建整页。
