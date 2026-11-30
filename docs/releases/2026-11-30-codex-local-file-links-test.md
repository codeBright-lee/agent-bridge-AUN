# Codex 本地文件链接 FS 交付验收

日期：2026-11-30（北京时间）
源码提交：`46da8f5367938e53e1ffc829d366450c308502ae`

## 本地验证

- 完整测试：2710 项，2683 通过，0 失败，27 项因平台条件跳过。
- 相关专项：136 项，135 通过，0 失败，1 项 Windows 条件跳过；WorkBuddy 127 项全部通过。
- `npm run build:packages`、两个插件发布预检、`npm pack --dry-run`、隔离安装及入口/清单版本核对通过。
- 测试包：AUN `1.0.85-test.20261130.1`，Codex Tunnel `1.0.8-test.20261130.1`。

## .246 真机

主机：`.246`，隔离 Provider：`sdk31-246-100932.agentid.cn`，Peer：`devproj.agentid.cn`。

- AUN 首轮生成中文 Markdown 文件，收到了文件卡片和正文中的 HTTPS 地址。
- 原生终端侧继续生成第二个中文 Markdown 文件，也收到了文件卡片和 HTTPS 地址。
- 两个 HTTPS 地址匿名下载均返回 HTTP 200；文件大小和 SHA-256 与原文件匹配。
- 两个原生 Codex 轮次均为 `completed`，工具调用和工具结果均回传 AUN。
- 普通语音网页链接保持原样，没有被当作文件上传。
- Windows 路径测试 10/10 通过。

证据：`/tmp/codex-file-links-20261130/peer-result.json`；包完整性：

- AUN：53 个文件，目录摘要 `16560f47a3ede30d64e54a1e2093ca90a98dac5c3f24a59e5c2f7c192437ae56`
- Codex Tunnel：38 个文件，目录摘要 `545f1bdd04a210263bacd80b5d4496ee86dca12b8fb6e31216bfc7a5e160fd40`

## .239 部署状态

已启动标准插件升级流程，未停止后台、AUN 或 Codex 终端。升级前发现一个绑定线程仍为 `active`，因此插件管理器正在等待原生任务和在途回包结束；当前版本暂未变化。升级成功后将保留配置、线程映射和原生终端，并在本地部署记录中核对版本和健康状态。

本轮没有发布 npm 正式版本，也没有给测试包创建正式发布标签。
