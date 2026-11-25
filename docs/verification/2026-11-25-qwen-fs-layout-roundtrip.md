# 千问布局 FS 上传、跨 AID 下载与插件读取验收

日期：北京时间 2026-11-25，上传于 17:35、最终插件读取验收于 17:50—17:51 完成。测试主机：`molian@192.168.31.246`，Windows 主机名 `DESKTOP-HANKUMD`。源码分支：`feat/fs-desktop-layout-profiles`。

## 结果

在同一测试主机上完成公开 FS 上传、另一 AID 下载、隔离候选千问插件同步并使用对应运行版本布局的验证。上传者为该机已连接的千问 AID `qw246.agentid.cn`，读取者为已连接的 `pa246.agentid.cn`；不需要 `lihui7.agentid.cn` 的私钥，也没有读取或复制任何私钥。这里的权限来自 `.246` 上已经授权的 AUN AID 连接；选择 `--as` 只能选择当前已连接的身份，不能凭空取得另一个身份的写权限。

| 对象 | FS 路径 | 字节 | SHA-256 | 可见性 |
| --- | --- | ---: | --- | --- |
| 索引 | `qw246.agentid.cn:/bridge/desktop-layouts/v1/index.json` | 498 | `8cf169c50ee503b121826e3b51ee79566f14f2b4eefc878201eb909aa5dd6144` | public |
| 千问布局 | `qw246.agentid.cn:/bridge/desktop-layouts/v1/qwenwork/2.1.0-26111801/r1/layout.json` | 714 | `ad0706d49a2538469575856565404b11ffe9f6c162eee4efff7fce7ea3ca780d` | public |

用 AID `pa246.agentid.cn` 下载了两个对象，并通过无凭据公开读取再次核对。远端 `stat` 返回的文件 SHA-256、下载回执及本地字节哈希一致。布局的身份精确为 `qwenwork / 2.1.0-26111801 / win32 / stable / zh-CN`，索引只有此版本条目，未将它声明为其他版本兼容。

FS 是发布 AID 的云端命名空间，上表是实际远端逻辑路径；本轮未查询云端服务的物理磁盘目录。可直接打开[公开索引](https://qw246.agentid.cn/bridge/desktop-layouts/v1/index.json)和[公开布局](https://qw246.agentid.cn/bridge/desktop-layouts/v1/qwenwork/2.1.0-26111801/r1/layout.json)。

`.246` 的隔离候选千问插件 `1.0.41-test.20261120.2` 通过实际同步器从公开 FS 下载索引和布局，再运行 `QwenworkPlugin.prepareLayout('chat')`。插件选中的来源为 `network`，身份与正在运行的千问版本一致，所选哈希与上传布局一致；缓存路径为：

```text
C:\Users\molian\AppData\Local\agent-bridge\verification\fs-layout-20261125-roundtrip\result-05\consumer\desktop-layouts\f9e42c24aa0138ae8b87f9aa7de013f5a326b55314b937d9b664a9c573bf3f26.profile-ad0706d49a2538469575856565404b11ffe9f6c162eee4efff7fce7ea3ca780d.json
```

随后再次解析得到 `cached`，没有重复访问网络。应用布局后的 CDP 只读 probe 确认输入和发送控件各唯一、可见，页面任务身份检查通过。未填入文本、点击控件或发送消息，所以本结果证明文件传输及布局加载/控件检查闭环，不代表真实消息收发验收。

## 流程与复查方法

1. 发布端先用已授权连接的 AID 准备布局，确认完整运行版本、空闲状态、schema 与只读控件检查。上传到该 AID 的新修订路径，公开回读确认内容后才更新索引。本轮使用验收脚本直接调用现有 `mab fs` 传输链，未验证管理页验收账本到自动发布器的全部流程。
2. 读取端配置 `layoutPublisherAid=qw246.agentid.cn`，仅作读取时 `publisherEnabled=false`。公开读取不需要发布者私钥；如果一定要写入 `lihui7.agentid.cn:/...`，必须取得该命名空间的有效写授权，当前千问 AID 的连接不会自动带有此权限。本轮直接使用千问自身命名空间，绕开了对 `lihui7` 身份连接的依赖。
3. 同步器读取固定索引，以插件、完整运行版本、平台、渠道和语言选择布局，再核对大小、SHA-256、schema 和最低插件版本；候选插件探测通过后才绑定控件。新版本没有精确条目时仍须通过受限兼容检查，不能只改版本号冒充已验证。
4. 检查下载文件与上传文件逐字节一致，再核对插件实际选中哈希与运行身份，最后验证缓存命中。本轮脚本的已有路径只能按原字节复用，内容不同会停止且不会覆盖。

在 `.246` PowerShell 可用以下命令复查公开文件，不需要重新上传：

```powershell
mab fs stat 'qw246.agentid.cn:/bridge/desktop-layouts/v1/qwenwork/2.1.0-26111801/r1/layout.json' --as qw246.agentid.cn --json
mab fs cp 'qw246.agentid.cn:/bridge/desktop-layouts/v1/qwenwork/2.1.0-26111801/r1/layout.json' '.\layout-check.json' --as pa246.agentid.cn --json
Get-FileHash -Algorithm SHA256 -LiteralPath '.\layout-check.json'
```

下载目标须为尚不存在的新文件。完整可重复验收使用仓库 `tests-ts/desktop-layouts-fs-roundtrip-real-host.cjs`，参数为 `--candidate-dir=<干净源码构建目录> --output-dir=<尚不存在的验收目录> --publisher=qw246.agentid.cn --reader=pa246.agentid.cn --control-port=26107 --cdp-port=9228`；Windows 隔离环境须能解析候选构建的既有运行时依赖。

## 插件与升级边界

真机闭环使用已提交源码构建的隔离候选，提交 `f78b00b3bfea0ce76c504e8810eb946ff0479b54`，构建标记 `dirty:false`；候选包 `candidate4.tar.gz` SHA-256 为 `e32c31921ef1c45770badbe6135266fbbf6a643d245212f92918c1f5300549ff`。本轮未安装或升级 `.246` 常驻插件。前后复查常驻 daemon `1.0.101`、AUN `1.0.79-test.20261125.2`、千问插件 `1.0.43` 均为 `ready`，千问桌面 PID `9492` 未变；管理端未发现布局 API（HTTP 404）。

因此，本次已证明“支持远端布局同步的千问插件”能按桌面完整版本选取 FS 布局并用于 CDP 控件检查。未来只更换同路径索引/布局数据时，这类插件可以无需再次升级代码读取新文件；尚未包含该读取功能的常驻插件不会因 FS 文件上传而自动获得它。要让 `.246` 常驻环境具备免代码更新能力，仍须先按发布门槛安装支持动态布局读取的版本并启用对应布局来源。本轮没有发布 npm 或改动常驻环境。

免代码更新适用于既有 schema 能表达的输入框、发送按钮等控件布局变化。CDP 协议、千问原生接口、登录/任务身份、消息完成判断或插件能力发生变化时，布局 JSON 无法修复这些代码逻辑，仍可能需要升级；它不能保证未来所有千问版本自动适配。本轮也没有验证另一种桌面版本或第二台物理主机的布局切换。

## 可复查文件与本地验证

真机原始记录保存在 `.246`：

```text
C:\Users\molian\AppData\Local\agent-bridge\verification\fs-layout-20261125-roundtrip\result-03\result.json
C:\Users\molian\AppData\Local\agent-bridge\verification\fs-layout-20261125-roundtrip\result-05\result.json
C:\Users\molian\AppData\Local\agent-bridge\verification\fs-layout-20261125-roundtrip\resident-after-final.json
```

`result-03` 记录首次真实 FS 上传和另一 AID 下载；`result-05` 使用幂等验收脚本，重新下载既有对象并让候选插件从网络同步。仓库中的机器可读汇总见[验收证据](2026-11-25-qwen-fs-layout-roundtrip.json)。

本地 `npm run build` 通过；布局、AUN 布局/FS 传输和千问安装版本专项共 70 项通过，0 失败；验收脚本 `node --check` 和 `git diff --check` 通过。完整 `npm test` 与 npm 发布预检不在本轮验证范围内，本轮只向隔离目录交付候选构建，未正式发布或替换常驻后台/插件。
