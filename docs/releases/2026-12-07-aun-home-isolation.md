# AUN 身份目录隔离发布

实际构建源码为 `main` 的 `7acc847a3d281f4152725f68b48f0934e385e944`，干净工作树构建，构建标记为 `dirty:false`。发布使用已经在 `.246` 验收的固定 tarball；后续文档更正不重建或覆盖同版本产物。完整性及原始结果见[同名 JSON](2026-12-07-aun-home-isolation.json)。

| 用途 | 上一正式版本 | 本次版本 | 发布状态 |
| --- | --- | --- | --- |
| 总包 | `agent-bridge-aun@1.0.105` | `agent-bridge-aun@1.0.106` | npm 已接收，registry 仍在异步处理，尚未完成正式安装复核 |
| AUN 通道 | `agent-bridge-auncore@1.0.86` | `agent-bridge-auncore@1.0.87` | registry `latest`，正式安装与完整性复核通过 |

总包和插件名称不同，内部插件 ID 仍为 `aun`。新宿主拒绝将总包当作插件安装，托管 AUN 更新使用 `agent-bridge-auncore`。

## 变更及目录

默认身份根改为 `~/agent-bridge/aun`；Windows 为 `%USERPROFILE%\agent-bridge\aun`。合法的独立 `aun_path`、`AUN_HOME` 继续有效；不再读取 `EVOLCORE_HOME`。旧路径自动切换且清除旧关联、监听及创建记录，不复制、枚举、加载或删除 `.evolcore` 身份。符号链接、Windows 目录联接和库内别名同样受检查。

移除外部身份扫描及 EvolCore 接管模块，构建主动清理退役编译文件。管理接口只读取 AUN 插件提供的身份。CLI、安装器、卸载器、Python 桥接和当前真机脚本均使用独立身份目录并保护旧目录。程序、后台状态与安装器的历史目录继续沿用平台约定；详细布局见[目录分析](../validation/2026-12-07-agent-bridge-directories.md)。

## 本地与真机验收

- 新增并验证默认路径、旧配置、环境变量、目录别名、旧关联清除、新建后重载等回归。隔离专项 43 项，40 通过、0 失败、3 项 Windows 条件跳过。
- 完整 `npm test` 2899 项，2870 通过、0 失败、29 跳过。28 项为 Windows 平台或工具条件，1 项为既有飞书跳过用例；相关 Windows 安装器及卸载检查在 `.246` 补验。
- `npm run build:packages`、两包发布预检、`npm pack --dry-run`、固定 tarball 打包、隔离安装、入口和全部内置插件清单加载、SDK `0.5.47` 官方补丁及 `git diff --check` 通过。包清单、运行时和锁文件版本一致，产物不包含环境文件、工作树或工作小结。
- 按最近发布标签与 npm 实际 tarball 比较：总包 720 个文件，新增 3、删除 3、修改 16；插件 52 个文件，新增 1、删除 1、修改 5，具体路径保存在同名 JSON。

`.246` 验收目录为 `C:\Users\molian\agent-bridge-validation\20261207-home-7acc847a`，没有替换在线旧实例。

- 两个固定 tarball 实际安装、启动、停止、进程重启、旧后台包名升级、注入健康失败后的回滚及再次启动通过，在线后台保持健康。
- Windows Node 专项 4 项全部通过；PowerShell 安装、失败回滚及卸载选项专项通过。
- 新身份根为 `C:\Users\molian\agent-bridge\aun`。CLI 与 HTTP 创建全新 AID 通过，真实 AUN 加密请求与回执通过，重载后只恢复独立身份；新 AID 数据库位于该根的 `AIDs` 下，旧 `.evolcore/AIDs` 名称清单前后相同。
- 真机安装树逐文件与固定产物核对：总包 720、插件 52 个文件一致；SDK `0.5.47` 加载与官方补丁验证通过。

## 发布与追溯状态

`agent-bridge-auncore@1.0.87` 已由 `m2lihui` 发布。使用新目录、新缓存从 registry 安装，SHA-512、52 个文件、包入口、插件 ID/版本及 SDK 加载均复核通过。附注标签 `agent-bridge-auncore@1.0.87` 指向实际构建源码提交。

`agent-bridge-aun@1.0.106` 已提交一次发布请求，npm 返回异步处理中；两轮等待后公开 registry 仍为 `1.0.105`。继续只读查询，不重复提交同版本；未完成 registry 完整性及安装复核前不创建该版本正式标签，也不声称总包发布完成。

发布请求后复核发现两份使用说明及插件 README 下部仍描述旧共享身份与接管流程，已按运行代码修正仓库文档；正式 tarball 保持原有字节与完整性，不复用同版本发布不同产物。历史验收及发布记录保持原貌。

没有迁移旧身份、升级在线主机或生成 MSI；已有 `.evolcore` 身份在新版停止使用，需在独立目录创建新身份。
