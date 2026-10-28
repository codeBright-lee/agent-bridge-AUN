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
- [x] 执行 `npm run publish:packages -- --only=agent-bridge-qwenwork --publish`，核对 registry 版本与 integrity。
- [x] 经标准管理 API 更新 192.168.31.246，检查千问版本、健康、安装文件和空闲状态，保留其他任务改动。

## 验证记录

原复现测试在修复前确认失败，自动请求文字仍留在输入框；修复后通过。完整测试 703 项，699 通过、4 跳过、0 失败。末轮出现 WorkBuddy 既有 1 毫秒测试时序波动，单独复跑通过，降低并发后的完整测试也通过，未修改 WorkBuddy。最终包预检与 `git diff --check` 通过。

npm 已发布 `agent-bridge-qwenwork@1.0.26`，公开 `latest` 为 1.0.26，tarball SHA-1 为 `3e91bbf80dfd4c02eaef6e84712490ed024fc230`。远端首次升级遇到 npm CDN 缓存 404；下载带校验参数的同一官方 tarball、验证 SHA-512 并加入 npm 内容缓存后，重试标准 `/api/plugins/qwenwork/update` 成功，未直接覆盖插件安装目录。

`molian@192.168.31.246` 最终版本 1.0.26、状态 `ready`、CDP 9228 可连接。已安装 `cdp-client.js` 的 SHA-256 与本地发布构建一致：`4b1c3e728386bdf1e486d3fc9fd8aca8f0d1e67b6fe74ea8c34003dab21dc611`。桌面输入框就绪、无草稿、无生成任务。本轮未再发送真实消息；截图所在其他电脑地址及自动任务上游来源仍未确认。
