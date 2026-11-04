# AUN 新建 AID 后同步 Owner 名录

## 目标

AUN 通道创建并连接新 AID 后，将该 AID 幂等加入指定 Owner 的 `/data/directories/v2/contacts.json`。条目标记为 Owner 名下的 `agent`，使其作为内部联系人被个人助理按现有默认权限使用。个人助理的 `allowedPeers`、`allowedAgents` 留空表示不限制；保持现有默认值，不增加第二套权限配置。

## 边界与协议依据

- 所有代码改动只在 `agent_bridge`。`evolcore` 只读，用于核对 `contacts.json` 的格式、摘要和联系人归属判据。
- AUN Owner 名录仍由 Owner 的 AUN Storage 管理。只有本机密钥库中可加载、且能建立 AUN Storage 连接的 Owner AID 才能写入。新 AID 创建成功但 Owner 名录写入失败时，保留 AID，并在返回结果、ABWeb 和日志中说明名录未同步的具体原因。
- 新名录遵循 `schema_version: 2`、`scope: "contacts"`、Owner 身份块、联系人／群组／屏蔽列表、数量和摘要字段；摘要覆盖 `owner`、`entries`、`groups`、`blocked_aids` 及可选的 `personal_assistant`。
- 已存在的名录先校验 Owner、结构和摘要，再保留原数据并追加联系人。遇到版本冲突时重新读取、合并后重试；写入结果不明确时先回读确认，不盲目重放。
- 新对象使用 `expectedVersion: 0`；已存在对象使用 Storage 读取到的版本和覆盖意图。仅 `stat` 明确报告对象不存在时才走新建路径，读文件或校验失败不得降级成版本 0。
- 参考 SDK 为 `/home/lihui/dev-lih/kite` 的 `master_1.0.0`，提交 `2df732673b179abb433ffe62f5723b65308c4900`，包含 AUN SDK 0.5.31。Bridge 当前锁定的 SDK 0.5.18 已暴露 `expectedVersion` 和 `mkdir` 接口，本次只使用兼容的 Storage API，不升级 Bridge 依赖。

## 执行步骤

- [x] 将 `kite` 的 `master_1.0.0` 快进到最新 0.5.31 提交，并核对两份 SDK 指南中的 Storage 版本写入规则。
- [x] 在 AUN AID 创建流程加入 Owner 名录同步；同步失败不回滚已创建 AID，结果对 CLI、管理 API 和 ABWeb 可见。
- [x] 增加联系人格式、原联系人保留、Owner 不可用、初次创建、并发版本冲突、读失败和写入结果不明回读的回归测试。
- [x] 运行 AUN 专项测试、Bridge 全量测试、包构建和 `git diff --check`。
- [x] 核对工作区差异，仅提交本计划涉及的 Bridge 文件；不修改或提交 `evolcore`、`kite`。

## 当前实现说明

- 新联系人条目的 `owner_aid` 等于顶层 `owner.aid`，并显式写入 `allow_pa_use: true`。已有联系人和用户关闭的权限原样保留，不因重试创建而覆盖。
- 个人助理配置 schema 已将 `allowedPeers`、`allowedAgents` 默认设为空数组；现有运行逻辑把空数组解释为不启用白名单。因此本次不新增或改写个人助理权限代码。
- 本次不实现 Owner 名录编辑页面、外部联系人的逐条授权开关，也不改变消息准入配置。
- 未在指定真实 AUN 主机验证前，不发布 npm 包、不宣称远端生效。

## 验证记录

- `npm run build` 通过；混合工作区 AUN 与个人助理扩展专项测试 70/70 通过。
- 混合工作区 `npm test` 通过：1322 项中 1317 通过、5 跳过、0 失败；随后新增的“重复联系人保留已关闭权限”用例通过专项及隔离快照全量验证。
- 仅提取本次暂存内容，在独立临时目录执行 `npm test` 通过：1318 项中 1313 通过、5 跳过、0 失败；包含 AUN 62 项。用例数差异来自其他未提交功能未纳入提交快照。跳过项是 Windows 专属测试，本次运行环境为 Linux。
- `npm run build:packages` 通过；`git diff --check` 通过。
- 未在真实 AUN 主机验证、未发布 npm 包、未部署远程环境；Owner 名录写入的真机闭环仍待验收。
