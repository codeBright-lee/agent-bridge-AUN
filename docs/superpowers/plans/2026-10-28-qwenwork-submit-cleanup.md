# 千问办公提交失败输入清理实施计划

**目标：** 修复已确认的提交失败残留，保护并发用户输入，发布千问办公独立插件 1.0.26。

**实现：** 在 `complete()` 等待发送条件，记录是否尝试点击；给 `recoverCdpDraft()` 增加可选的原文和 URL 条件，复用原有备份与 React 编辑器清理。

**技术：** TypeScript、Node.js 测试、CDP、模拟 DOM、npm。

## 步骤

- [x] 独立 worktree，读取 `complete()` 全部调用方、共享草稿 helper、测试及打包发布脚本。
- [x] 为“按钮禁用时自动文字残留”增加回归测试，运行 `npx tsc --pretty false` 与对应 Node.js 测试，确认只新增用例失败。
- [x] 修改 `src-ts/plugins/qwenwork/cdp-client.ts` 和 `src-ts/plugins/cdp-draft.ts`，将回归用例从失败变为通过。
- [x] 在 `tests-ts/cdp-draft-recovery.test.ts` 完成发送等待、提交未知、草稿修改和导航一致性验证。
- [x] 同步 `src-ts/plugins/qwenwork/index.ts`、`packages/qwenwork/{package,plugin}.json`、`plugins/qwenwork/{package,plugin}.json` 的版本为 1.0.26，并更新独立包 README。
- [x] 执行 `npm test`、`npm run publish:packages -- --only=agent-bridge-qwenwork` 和 `git diff --check`；独立审查无阻断项。
- [ ] 执行 `npm run publish:packages -- --only=agent-bridge-qwenwork --publish`，核对 registry 版本与 integrity。
- [ ] 经标准管理 API 更新 192.168.31.246，仅检查千问版本、健康和空闲状态，保留其他任务改动。

## 验证记录

原复现测试在修复前确认失败，自动请求文字仍留在输入框；修复后通过。完整测试 703 项，699 通过、4 跳过、0 失败。末轮出现 WorkBuddy 既有 1 毫秒测试时序波动，单独复跑通过，降低并发后的完整测试也通过，未修改 WorkBuddy。最终包预检与 `git diff --check` 通过。
