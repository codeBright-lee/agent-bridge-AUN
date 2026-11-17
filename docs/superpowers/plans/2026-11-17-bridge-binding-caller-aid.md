# 按上级管家 AID 创建绑定邀请实施计划

> 执行方式：使用子 Agent 分别实现 AUN 绑定后端与页面，主 Agent 负责整合、审查、验证、提交和 `.246` 验收。

**目标：** 用户直接输入上级管家的 AID，网页和 `mab` CLI 创建限定该身份的邀请；用户把引导技能交给管家 Agent 执行，认证申请、本机确认、长期技能登记沿用现有流程。

**实现边界：** 仅修改 AUN 插件、对应测试及说明；不修改 EvolCore、ACP-APP、manager 或共享核心。不增加依赖，不增加独立 HTTP 接口，不自动授予输入的 AID 调用权限。

## 1. AUN 后端与 CLI

- 修改 `src-ts/plugins/aun/bridge-binding.ts`、`src-ts/plugins/aun/index.ts`，复用 `pair create`，要求 `--self <BridgeAID> --caller <上级管家AID>`；移除新建邀请的 `--alias` 参数。
- 新邀请保存 `expectedCallerAid`，与申请后才写入的认证 `callerAid` 分开。申请须与预期 AID 相同；不同 AID 的普通申请不消耗邀请，也不改变状态。邀请、命令和临时技能包含确定的目标 AID，管家执行前核对自身身份。
- 旧账本没有 `expectedCallerAid` 时继续可读，保留原别名和绑定，不迁移或重新授权。新建必须提供合法目标 AID。
- 先补 `tests-ts/aun-bridge-binding.test.ts`、`tests-ts/aun-bridge-protocol.test.ts` 的失败回归，再实现：目标限制、重启保留、旧记录兼容、缺失/格式错误/重复 CLI 参数、正确命令与技能材料。CLI 动态路由复用现有注册，不修改核心。

## 2. 页面入口

- 修改 `src-ts/plugins/aun/public/index.html` 和 `app.js`，将桥别名替换为必填“上级管家 AID”，提示填写管家 Agent 自身的 AID。
- 创建请求传 `--caller`，校验空值及基本 AID 格式；卡片区分预期身份和实际认证身份。创建成功后引导复制或下载临时技能交给管家 Agent 执行，本机批准后由管家继续保存长期技能。
- 更新 `tests-ts/aun-bridge-page.test.ts`，先验证失败再实现；保留既有管理登录、二维码、技能下载、确认和撤销行为。

## 3. 文档、整合与部署

- 同步绑定方案及 AUN README，写明新 CLI 示例、输入 AID 的含义和旧记录兼容边界。
- 审查专项回归，运行完整 `npm test`、`npm run build:packages`、AUN 发布预检、打包清单、隔离安装与入口加载、`git diff --check`。
- 核对 registry、main 和 `.246` 的 AUN 版本；候选版本高于三者。提交本轮文件到 `main` 后部署同提交的 AUN 候选包到 `.246`，保留线上 state 与回滚备份。
- `.246` 验证网页输入 AID、CLI 生成指定身份邀请、真实加密 AUN 申请/确认/目录/桌面结果、重载恢复和撤销；记录证据。未验证的管家原生技能保存及新会话发现不能标记完成。本轮不主动发布 npm，不升级其它主机。

## 完成记录

- 已完成 AUN 后端、网页和对应 CLI/技能引导修改，源码提交 `458ad9f`；真机诊断提示补充为 `3356936`。
- 专项 84 项、完整 2084 项（2076 通过、8 项 Windows 专项跳过）及构建、AUN 预检、隔离安装通过。
- `.246` 的独立真实 AUN/WorkBuddy/DSH 闭环、重载恢复及撤销通过；已上线 AUN `1.0.72`，实际 CLI 和真实浏览器验收通过。
- 详细结果及限制见 [验证记录](../../verification/2026-11-17-bridge-binding-caller-aid.md)。未发布 npm，未升级其它主机；管家原生技能跨会话登记未验收。
