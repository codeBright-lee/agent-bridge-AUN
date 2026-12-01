# Codex Tunnel 1.0.8 发布记录

`agent-bridge-codex-tunnel` 从 npm 正式 `1.0.7` 升级为 `1.0.8`。实际构建源码为 `main` 的 `057985b6cef5bfa67f3eb18bd470f446b857d1cb`，正式标签为 `agent-bridge-codex-tunnel@1.0.8`。

## 行为变化

- 无关线程在列举与读取之间退出时，只跳过明确对应的 `thread not loaded/not found`，不再阻断当前话题续聊；权限、存储和连接错误仍保留。
- 插件连接或事件游标改变时返回结构化 `CODEX_EVENTS_RESET`，供配套 AUN 自动恢复订阅。
- 新增 `agent/session/files`，识别回答中的本地 Markdown 文件链接，读取当前话题工作目录内的文件，经宿主认证上传到公开 AUN FS，返回可下载的 HTTPS 链接。保留目录边界、凭据文件过滤、数量大小限制和上传结果核验。

实际比较 npm `1.0.7` tarball：增加 `local-file-links.js`，修改编译后的 `app-server-client.js`、`index.js`、`package.json`、`plugin.json`、`README.md`，没有删除文件。新增依赖为 0。包清单、内置清单和运行时版本同步为 `1.0.8`；根锁文件未登记独立插件版本，无对应锁文件项需要改动。

发布前核对：registry `1.0.7`、主线及 `.239` 为 `1.0.8-test.20261130.2`，`.246` 已安装 `1.0.5-test.20261127.3`，`.225` 已安装 `1.0.7`。正式 `1.0.8` 高于以上版本。

## 验证

完整 `npm test` 共 2718 项：2691 通过、0 失败、27 项 Windows 条件跳过。Codex 专项 110 项：108 通过、0 失败、2 项 Windows 条件跳过。`npm run build:packages`、相关包发布预检、`npm pack --dry-run`、隔离安装、入口/清单/运行时一致性、JSON Schema 2020-12 编译和 `git diff --check` 通过。

2026-12-01 10:33–10:34（北京时间），在 `.246` 独立目录中加载正式候选 `1.0.8`，由 `devproj.agentid.cn` 向已存在测试 Provider `sdk31-246-100932.agentid.cn` 发出两轮加密消息。话题 `thread-83ed2171-f3c2-406c-b597-32af320b17d0` 映射到同一 Codex 线程 `01a22f73-4d45-7581-a842-fe95ed593bf0`；两轮均为 `completed`，第二轮保留第一轮校验码。两轮约 14.8 秒、16.4 秒收到回包。没有修改在线身份绑定或关闭用户线程。

远端候选包 19 个文件 SHA256 与本地逐一相同。本轮测试终端及隔离计划任务已清理。精确列表卸载竞态仍由自动化回归覆盖，不冒称此次真机稳定制造了该竞态。本地文件 FS 交付的既有真机证据见[文件链接验收](2026-11-30-codex-local-file-links-test.md)。

## npm 复核

发布由既有脚本限定 `--only=agent-bridge-codex-tunnel` 执行，发布账号为 `m2lihui`。npm 处理完成后，公开 registry 的 `latest` 为 `1.0.8`，integrity 与已验收候选完全一致。

- tarball SHA256：`6de62dc80b314006a59b67afd9593660669a892f1f02e98612fc24ebb62f8409`。
- integrity：`sha512-Y7qzugyv3cKczANhTtBFUWHocLg3/tnIv5RVJJu9k99hjVdaaBnTNcDxbk4T9lJ5ZcOnbsrnDSj+KEkY7wTnxg==`。
- shasum：`bf679c9b427a9a5c5975fdda4d2eeb00166c1826`。
- 包文件数：19。

全新目录从 registry 安装后，19 个文件与 `.246` 候选逐一一致；入口、清单、运行时和 schema 均通过。直接针对 registry 安装包复测客户端、文件交付、终端识别与终端启动相关测试：67 项，66 通过、0 失败、1 项 Windows 条件跳过。

本轮仅发布 Codex Tunnel。没有重载 `.239` 正在执行的任务；既有测试包仍可继续测试。本地文件自动交付需要配套 AUN，本次验收使用 `1.0.85-test.20261130.1`，本轮没有发布 AUN。

结构化证据见[发布 JSON](2026-12-01-codex-tunnel-1.0.8.json)。
