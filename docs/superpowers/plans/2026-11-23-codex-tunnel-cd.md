# Codex 通道 /cd 实施计划

**目标：** 在同一 Codex 原生线程查询和修改后续任务的工作目录。

**架构：** 插件拦截命令，客户端通过已有 JSON-RPC 连接读取及更新原生线程设置；复用会话绑定与忙碌保护。全部修改在 main，不新增依赖。

## 任务

- [x] 在 `tests-ts/codex-tunnel-client.test.ts` 增加目录查询、路径解析及设置失败的真实 socket 协议回归；在 `tests-ts/codex-tunnel-routing.test.ts` 验证 `/cd` 不进入模型、目录变化后续聊仍指向原线程。
- [x] 运行 `npm run build` 和 `node --test dist/tests-ts/codex-tunnel-{client,routing}.test.js`，先确认新增测试因缺少行为而失败。
- [x] 在 `src-ts/plugins/codex-tunnel/app-server-client.ts` 增加目录查询与原生设置调用，在 `index.ts` 拦截 `/cd`，初次选择才应用配置的目录筛选。
- [x] 更新 `packages/codex-tunnel/README.md` 的命令与旧版错误说明。
- [x] 复用 `AgentTaskAbilities` 增加所有已加载线程的分页目录、正文读取、精确选择与执行；新建返回不支持。补充两线程话题投影、选择隔离和原生回复回归，不改 App。
- [x] 运行专项、完整 `npm test`、包构建及 `git diff --check`；只提交本轮文件。
- [x] 在 `.246` 先安装对应提交的测试插件并核验目录切换；不通过则停止后续部署。通过后更新本机 `.239` 插件，启动后台与 ABWeb，由用户稍后指定线程。

验证记录：[`2026-11-23-codex-tunnel-cd-topics.md`](../../verification/2026-11-23-codex-tunnel-cd-topics.md)。`.246` 使用隔离安装的新测试包连接既有线程，验证目录切换与恢复；`.239` 实际读取 36 个加载线程并验证 AUN 适配器分页。客户端 Owner 话题菜单的人工操作及选中后的 AUN 对话尚待配置线程、关联身份后验收，本轮未发布 npm。

## 验收示例

`/cd` → 原生当前目录；`/cd ..` → 父目录；`/cd "含空格目录"` → 正确解析；`/cd ~` → 当前用户目录。不存在目录不发送设置 RPC；活动任务不改目录；不支持设置接口时明确要求升级 Codex。普通消息与 `/cdfoo` 保持原聊天路径。
