# dsh-linux 远程目录与代码验收计划

**目标：** 通用 Peer 经 AUN Ability 调用 `dsh-linux.agentid.cn`，让其在新临时目录切换工作路径、编写并运行小段 Python，收到可核查的最终结构化结果。

**设计：** 复用现有 `RemoteAbilityClient`、`AunPeerMessagingStore` 和 SDK，增加一个独立验收脚本。既有 `agent/task/run` 接收明确任务，由 DSH 自身使用工具切换目录和写代码；不增加远端任意 cwd 或管理接口。用户已选择新建临时目录。优先使用已公开索引及精确在线设备；缺失索引按既有实现做在线发现，未发布或未授权必须明确失败，不退回聊天伪造能力成功。

**技术：** Node.js ESM、现有 SDK、编译后的 TypeScript Ability 客户端，沿用 `AUN_TEST_AID`、`AUN_TEST_PATH`、`AUN_TEST_SEED` 测试身份配置。

## 一、验收脚本

- [x] 新增 `scripts/verify-remote-code.mjs`，默认目标为 `dsh-linux.agentid.cn`；运行前检查构建产物和测试身份。
- [x] 复用现有消息账本接收加密回包；写入唯一临时验收目录，保存请求及最终结果，最长观察 10 分钟。观察结束未收到终态时保留原始 ID，不能自动重发。
- [x] 任务要求 DSH 自身创建临时目录，使用正式工具切换 cwd，编写 `sum_demo.py` 计算 17 + 25 并运行；输出 JSON 证据，包含真实 cwd、文件绝对路径、输出 `42` 和随机标记。
- [x] `pending` 只表示等待，不当成功；匹配最终 `ok`、`execution_state`、`result.text`，并解析和校验证据 JSON。
- [x] 在 `tests-ts/remote-code-verification.test.ts` 覆盖待确认不能通过、输出值不符不能通过、正确证据可通过；先运行失败用例，再实现最小校验函数。

## 二、授权和真机调用

- [x] 检查真实运行状态：DSH Chrome 候选已注册任务能力；最初没有发布选择和 Owner 验证记录。
- [x] 经正式管理 API 请求 Owner 验证；收到真实回复后，管理接口确认 `ownerVerified: true`。
- [x] 通过管理 API 发布 `agent/status/readiness` 与 `agent/task/run`；核对 L1 FS 索引、两个 L3 定义和 Peer 在线 Discover。
- [x] 本地构建、33 项专项测试及 `git diff --check` 通过后提交当前分支；脚本不作为运行时插件部署，也不发布 npm。
- [x] 使用 `devproj.agentid.cn` 发起远端任务，保留 request/call/operation ID；核对本次临时目录测试参数后批准，收到加密终态回包。
- [x] 检查 DSH 持久日志中的目录切换、文件写入、代码重读和 Python 运行，以及保留文件的独立复跑结果。
- [x] 保存脱敏验收记录并提交分支，给出可人工复跑的一条命令。

## 范围

本次优先完成已有 MAB 协议下真实远程调用，不升级 SDK、不发布 npm、不合并 main、不改参考仓库。此前审计的 EvolCore 全协议互通问题仍单独记录，不能以本测试通过宣称已经修复。

## 人工复跑

先在当前源码目录执行 `npm run build`，通过环境变量配置已有 Peer：`AUN_TEST_AID`、`AUN_TEST_PATH`、`AUN_TEST_SEED`（沿用现有文件验收脚本的配置，不将口令写进文档）。然后执行：

```bash
node scripts/verify-remote-code.mjs dsh-linux.agentid.cn
```

脚本输出本机 `result.json` 和消息账本路径。未发布时明确失败；已提交但未批准时保留请求，不自动重发。`passed` 仅表示对端结构化报告符合本次测试的格式和预期；本次另已核对 DSH v4 工具日志与实际文件，完整结果见[验收记录](../../verification/2026-11-09-dsh-linux-remote-code.md)。
