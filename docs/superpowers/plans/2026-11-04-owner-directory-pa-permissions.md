# 个人助理合并与名录使用权限实施计划

**目标：** 合并 `feat/personal-assistant-extensions` 到 `main`，将联系人描述的 PA 使用权限与聊天准入分开。

**依据：** 用户提供的《2026-11-04 10:51 名录治理与 owner 刷新策略》，重点落实第 4 节；联系人关闭时保留 AID、名字、类型和称呼，不提供描述或调用备注。开关不删除联系人、不阻止聊天。

## 实现范围

- `agent_bridge`：合并个人助理已有实现，保留原有独立 AUN 文件读取；不重新引入 `ec` 命令。保存本计划及验证结果。
- `evolcore/src/directory/`：这里才是附件所述 `directory.md`、`find/show/list` 的实际消费端。复用现有名录快照、摘要校验、内外分类与原子写入。
- Owner 发布的 `contacts.json` 条目新增可选布尔字段 `allow_pa_use`，本地归一化为 `allowPaUse`。缺省值固定为内部 `true`、外部 `false`，不从消息准入配置推导。只接收已通过现有 Owner 身份与摘要校验的快照；无效字段类型拒绝，不按字符串真值转换。
- 渲染与查询统一执行逐条控制。关闭后仍可按名字/AID 查到身份，但不按描述或调用备注检索，也不返回这些内容。
- 保留消息准入的 `allowInternalContacts`、`allowExternalContacts`、白名单等原有语义。名录使用开关不参与消息准入。
- AUN App 的联系人开关、描述发布、批量删除与设置页不在这两个仓库；本次不虚构这些页面已完成。App 后续可在 Owner 名录发布链路写入 `allow_pa_use`，无需新增本地可绕过 Owner 的写权限入口。

## 执行步骤

- [x] 合并个人助理分支；构建并完成 bridge 全量测试。
- [x] 增加名录回归测试：内部默认允许、外部默认关闭、单条覆盖、备注不绕过、聊天开关不干预、查询不泄露、旧缓存迁移与非法值拒绝。
- [x] 修改共享判据、快照归一化、名录渲染和查询，保留现有联系人身份与聊天准入。
- [x] 运行名录专项测试、构建、完整测试与 `git diff --check`；审查后只提交本次文件。

## 完成记录

- `agent_bridge` 已在 `main` 合并 `feat/personal-assistant-extensions`，合并提交 `6dc75fe`；`npm test` 构建通过，1302 项中 1297 通过、5 跳过、0 失败。
- `evolcore` 权限专项 17/17、名录缓存 46/46、准入 28/28 通过；代码提交 `a454cd01`，协议与机制文档提交 `7c351dd9`。
- `evolcore` 隔离构建通过。全量测试 261 项中 247 通过、13 失败、1 跳过；失败在 5 个既有测试文件。将本次名录代码替换回 `HEAD` 后，原 5 个失败文件仍复现完全相同的 13 项失败、36 项通过、1 项跳过，证明这些失败不由本次权限改动造成。
- 工作区现有依赖未同步，直接运行 `npm run build` 会因缺少 `canonicalize`、AUN SDK 类型版本不匹配而失败；未改动或重装该工作区依赖。
- 两仓库 `git diff --check` 通过。本次未发布 npm 包、未部署远程主机、未做真机验收。
- AUN Owner 发布端尚未提供 `allow_pa_use` 写入控件；当前消费端支持该字段并按缺省值运行，前端编辑入口仍待单独实现。

## 验证命令

在 `agent_bridge`：`npm run build`、`npm test`、`git diff --check`。

在 `evolcore`：使用独立 `TMPDIR` 运行 `npx vitest run tests/owner-directory-pa-permissions.test.ts`、`npm run test:owner-directory-cache`、`npm run test:owner-directory-admission`、`npm test`、`git diff --check`。测试只能写入临时运行目录，不使用真实 daemon 资料。

本次不包含 npm 发布或远程部署，未做真机验收的功能不得描述为已在测试主机生效。
