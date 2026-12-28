# abweb 管理插件

## 安装与源码

提供浏览器中的后台和插件管理页面。安装器默认包含；已安装时跳过下载步骤。

先完成[后台安装及环境检查](../../docs/手动安装与源码构建.md#方式一从-npm-安装已发布版本)，再在后台所在主机的 PowerShell 中按需运行。已有插件不重复安装，升级请用 ABWeb 的“插件设置”；需要配置时先填写配置再启动。

```powershell
# 查询实际后台地址，不假定端口。
$BridgeUrl = (npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- aba address --json | ConvertFrom-Json).url

# 只下载并校验 agent-bridge-abweb，不安装第三方桌面客户端。
Invoke-RestMethod -Uri "$BridgeUrl/api/plugins/install" -Method Post -ContentType 'application/json' -Body '{"packageName":"agent-bridge-abweb"}' -TimeoutSec 600

# 配置和桌面准备完成后，启动 ID 为 abweb 的插件。
Invoke-RestMethod -Uri "$BridgeUrl/api/plugins/abweb/start" -Method Post -TimeoutSec 180
```

[npm 包](https://www.npmjs.com/package/agent-bridge-abweb)；实现源码在 [src-ts/plugins/abweb/](../../src-ts/plugins/abweb/)，本目录保存包清单与配置 schema。修改源码后在仓库根目录运行 `npm run build:packages`；完整步骤见[源码构建指南](../../docs/手动安装与源码构建.md#方式二下载-github-源码并本地构建)。

## 使用说明

供 `agent-bridge-aun` 总包使用的网页管理插件。当前版本：`1.0.33`。本插件独立发布，由安装器与 AUN Core、Manager 分别下载并启动；默认页面为 `http://127.0.0.1:26107/abweb/`。

首页默认打开“通道设置”，AUN 排在通道列表最前；手动切换通道后，自动刷新保留当前选择。版本更新、升级信任和插件安装操作集中在“插件设置”；“信息展示”提供版本概览与通道会话。版本概览使用表格对齐各组件版本、最新更新时间、状态和备注，按最新发布时间倒序排列，未知时间置于末尾。通信记录和运行日志各有独立标签。

已安装插件的类型区分为 `Agent · CLI` 和 `Agent · 桌面`；旧桌面插件未提供运行方式字段时也显示为桌面。此显示调整可通过独立升级 ABWeb 插件生效。

来源、时间日志筛选需要核心包提供对应的日志 API 参数支持；旧版核心不会执行这两类筛选。

通道会话在打开“信息展示”时才加载，按最近活跃时间倒序、每页 50 条。会话区独立滚动，触底追加下一页，也可点击“加载更多”；“刷新会话”重新读取最新的 50 条并回到列表顶部。页面定时刷新不会重置已加载会话。该功能需要后台支持 `/api/sessions?page=1&pageSize=50` 分页接口；不带参数的旧接口继续返回原结构。只升级 ABWeb 时，旧后台会显示“后台暂不支持会话分页，请先升级后台”，其余管理标签照常使用；本插件包不包含后台更新。

信息展示、通信记录和运行日志表格使用交替行底色，便于在多行数据中横向查看。
